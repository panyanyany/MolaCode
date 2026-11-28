import type { FileContext, FileDocument, FileLocation } from '../../shared/files';
import { filePathContains, replaceFilePathPrefix } from '../../shared/file-path-identity';

export type FileMode = 'view' | 'edit';
export interface FileTab {
  path: string; file: FileDocument; draft: string; dirty: boolean; mode: FileMode;
  saving: boolean; error: string; location?: FileLocation;
  versionPending?: boolean;
}
export interface FileWorkspaceState {
  context: FileContext; tabs: FileTab[]; activePath: string; visible: boolean; error: string;
}
export interface WorkspaceApi {
  read(context: FileContext, path: string): Promise<FileDocument>;
  save(context: FileContext, path: string, content: string, version: string): Promise<FileDocument>;
}
type DirectoryDocument = Extract<FileDocument, { kind: 'directory' }>;
type OpenResult = FileTab | DirectoryDocument | undefined;
interface OpenRequest { path: string; invalidatedPaths: Set<string> }
interface PendingOpen { token: OpenRequest; result: Promise<OpenResult> }
interface Workspace extends FileWorkspaceState { intent: number; pending: Map<string, PendingOpen>; reads: Set<OpenRequest> }

/** 文件草稿只存在当前页面内存，独立于聊天会话和持久存储。 */
export class FileWorkspaceModel {
  private readonly projects = new Map<string, Workspace>();
  private readonly listeners = new Set<() => void>();
  private selected?: Workspace;
  constructor(private readonly api: WorkspaceApi) {}
  get current(): FileWorkspaceState | undefined { return this.selected; }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private emit() { for (const listener of this.listeners) listener(); }
  selectProject(context: FileContext | undefined) {
    if (!context) { this.selected = undefined; this.emit(); return; }
    const key = JSON.stringify([context.projectId, context.root]);
    if (!this.projects.has(key)) this.projects.set(key, { context: { ...context }, tabs: [], activePath: '', visible: false, error: '', intent: 0, pending: new Map(), reads: new Set() });
    this.selected = this.projects.get(key); this.emit();
  }
  show() { if (this.selected) { this.selected.visible = true; this.emit(); } }
  hide() { if (this.selected) { this.selected.visible = false; this.emit(); } }
  activate(path: string) { if (this.selected?.tabs.some((tab) => tab.path === path)) { this.selected.intent++; this.selected.activePath = path; this.emit(); } }

  /** 每个打开者保留自己的意图；去重只共享读取，迟到结果不能抢走新焦点。 */
  async open(path: string, mode: FileMode = 'view', location?: FileLocation, openDirectory?: (path: string) => void): Promise<FileTab | undefined> {
    const workspace = this.selected; if (!workspace) return;
    const intent = ++workspace.intent;
    workspace.visible = true;
    const existing = workspace.tabs.find((tab) => tab.path === path);
    if (existing) { this.present(workspace, existing, mode, location); return existing; }
    let pending = workspace.pending.get(path);
    // 入口可能经过链接：发生管理操作后的旧请求不能再供新的打开操作去重。
    if (!pending || pending.token.invalidatedPaths.size) pending = this.readForOpen(workspace, path);
    this.emit();
    const result = await pending.result;
    if (!result || this.invalidated(pending.token, result.path)) return;
    if ('kind' in result) {
      if (intent === workspace.intent) openDirectory?.(result.path);
      return;
    }
    if (workspace.tabs.includes(result) && intent === workspace.intent) this.present(workspace, result, mode, location);
    return result;
  }

  /** 统一管理读取生命周期；即使去重映射被新请求替换，旧请求仍参加路径失效检查。 */
  private readForOpen(workspace: Workspace, path: string): PendingOpen {
    const token: OpenRequest = { path, invalidatedPaths: new Set() };
    workspace.reads.add(token);
    const result = (async (): Promise<OpenResult> => {
      try {
        const file = await this.api.read(workspace.context, path);
        if (this.invalidated(token, file.path)) return;
        workspace.error = '';
        if (file.kind === 'directory') { this.emit(); return file; }
        let tab = workspace.tabs.find((candidate) => candidate.path === file.path);
        if (!tab) { tab = { path: file.path, file, draft: file.content ?? '', dirty: false, mode: 'view', saving: false, error: '' }; workspace.tabs.push(tab); }
        this.emit(); return tab;
      } catch (error) {
        if (!this.invalidated(token, path)) { workspace.error = error instanceof Error ? error.message : String(error); this.emit(); }
      } finally {
        workspace.reads.delete(token);
        // 错误示范：按路径无条件删除，会清掉失效后重新打开所创建的新请求。
        if (workspace.pending.get(path)?.token === token) workspace.pending.delete(path);
      }
    })();
    const pending = { token, result };
    workspace.pending.set(path, pending);
    return pending;
  }

  /** 同时检查入口及返回的规范路径，防止链接别名复活已删除的标签。 */
  private invalidated(token: OpenRequest, resolvedPath: string): boolean {
    return [...token.invalidatedPaths].some(path => filePathContains(path, token.path) || filePathContains(path, resolvedPath));
  }
  private invalidateReads(workspace: Workspace, path: string): void {
    for (const token of workspace.reads) token.invalidatedPaths.add(path);
  }
  private present(workspace: Workspace, tab: FileTab, mode: FileMode, location?: FileLocation) {
    tab.mode = mode === 'edit' && tab.file.kind === 'text' && !tab.file.readonly ? 'edit' : 'view';
    tab.location = location; workspace.activePath = tab.path; this.emit();
  }
  setMode(path: string, mode: FileMode) { const tab = this.selected?.tabs.find((item) => item.path === path); if (tab) this.present(this.selected, tab, mode, tab.location); }
  edit(path: string, content: string) {
    const tab = this.selected?.tabs.find((item) => item.path === path);
    if (!tab || tab.mode !== 'edit') return;
    tab.draft = content; tab.dirty = content !== (tab.file.content ?? ''); this.emit();
  }
  async save(path: string): Promise<boolean> { return this.selected ? this.saveIn(this.selected, path) : false; }

  /** 保存捕获发送内容；网络往返期间继续输入的草稿不会被旧结果清掉。 */
  private async saveIn(workspace: Workspace, path: string): Promise<boolean> {
    const tab = workspace.tabs.find((item) => item.path === path);
    if (!tab || tab.saving || tab.versionPending || tab.file.kind !== 'text' || tab.file.readonly) return false;
    if (!tab.dirty) return true;
    const content = tab.draft;
    tab.saving = true; tab.error = ''; this.emit();
    try {
      const file = await this.api.save(workspace.context, path, content, tab.file.version);
      if (!workspace.tabs.includes(tab) || tab.path !== path) return false;
      tab.file = file; tab.dirty = tab.draft !== file.content; return true;
    } catch (error) { if (workspace.tabs.includes(tab)) tab.error = error instanceof Error ? error.message : String(error); return false; }
    finally { tab.saving = false; this.emit(); }
  }
  async close(path: string, choice: 'save' | 'discard' | 'cancel' = 'cancel'): Promise<boolean> {
    const workspace = this.selected; const tab = workspace?.tabs.find((item) => item.path === path);
    if (!tab) return true;
    if (tab.dirty && (choice === 'cancel' || (choice === 'save' && (!await this.saveIn(workspace, path) || tab.dirty)))) return false;
    workspace.tabs = workspace.tabs.filter((item) => item !== tab);
    if (workspace.activePath === path) workspace.activePath = workspace.tabs[workspace.tabs.length - 1]?.path ?? '';
    this.emit(); return true;
  }
  async reload(path: string, discard = false): Promise<boolean> {
    const workspace = this.selected; const tab = workspace?.tabs.find((item) => item.path === path);
    if (!tab || tab.saving || (tab.dirty && !discard)) return false;
    const draft = tab.draft; const original = tab.file;
    try {
      const file = await this.api.read(workspace.context, path);
      if (!workspace.tabs.includes(tab) || tab.draft !== draft || tab.file !== original || tab.saving) return false;
      tab.file = file; tab.draft = file.content ?? ''; tab.dirty = false; tab.versionPending = false; tab.error = ''; this.emit(); return true;
    } catch (error) { tab.error = error instanceof Error ? error.message : String(error); this.emit(); return false; }
  }
  /** 删除检查使用发起操作时的项目，不读取等待网络期间后来选中的项目。 */
  affected(identityPath: string, context = this.selected?.context): FileTab[] {
    const workspace = context ? this.projects.get(JSON.stringify([context.projectId, context.root])) : undefined;
    return workspace?.tabs.filter((tab) => filePathContains(identityPath, tab.path)) ?? [];
  }
  /** 仅在服务器确认管理操作成功后调用，目录后代标签一并更新。 */
  async renamed(path: string, newPath: string, context = this.selected?.context) {
    const refreshes: Promise<void>[] = [];
    for (const workspace of this.projects.values()) {
      if (context && (workspace.context.projectId !== context.projectId || workspace.context.root !== context.root)) continue;
      this.invalidateReads(workspace, path);
      // 错误示范：入口链接路径与规范标签路径比较，会漏掉草稿保护和目录后代同步。
      for (const tab of workspace.tabs) if (filePathContains(path, tab.path)) {
        const replacement = replaceFilePathPrefix(tab.path, path, newPath);
        if (workspace.activePath === tab.path) workspace.activePath = replacement;
        const previous = tab.file;
        tab.path = replacement; tab.file = { ...previous, path: replacement }; tab.versionPending = true; tab.error = '';
        const waiting = tab.file;
        // 错误示范：旧请求失败也必须检查归属，否则会覆盖下一次重命名的成功状态。
        const current = () => workspace.tabs.includes(tab) && tab.path === replacement && tab.file === waiting;
        // 版本包含真实路径：重命名后重新读取基线，绝不能用旧版本保存或覆盖期间的外部修改。
        refreshes.push(this.api.read(workspace.context, replacement).then((file) => {
          if (!current()) return;
          if (tab.dirty && file.content !== previous.content) { tab.error = '外部版本已变化，请复制草稿或放弃后重新加载'; return; }
          tab.file = file;
          tab.versionPending = false; tab.error = '';
          if (!tab.dirty) tab.draft = file.content ?? '';
          tab.dirty = tab.draft !== (file.content ?? '');
        }).catch((error) => { if (current()) tab.error = error instanceof Error ? error.message : String(error); }));
      }
    }
    this.emit(); await Promise.all(refreshes); this.emit();
  }
  deleted(path: string, context = this.selected?.context) {
    for (const workspace of this.projects.values()) {
      if (context && (workspace.context.projectId !== context.projectId || workspace.context.root !== context.root)) continue;
      this.invalidateReads(workspace, path); workspace.tabs = workspace.tabs.filter((tab) => !filePathContains(path, tab.path));
      if (!workspace.tabs.some((tab) => tab.path === workspace.activePath)) workspace.activePath = workspace.tabs[workspace.tabs.length - 1]?.path ?? '';
    }
    this.emit();
  }
  hasDirty(): boolean { return [...this.projects.values()].some((workspace) => workspace.tabs.some((tab) => tab.dirty)); }
}
