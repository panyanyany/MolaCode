import type { FileContext, FileEntry, FileListing } from '../../shared/files';
import { validFileName } from '../../shared/files';
import type { FilesApi } from './api';
import { FileTreeOperations, fileSiblingPath } from './tree-operations';
import { fileDirectoryPaths, filePathKey, filePathParent } from '../../shared/file-path-identity';

interface FileTreeOptions {
  host: HTMLElement;
  api: FilesApi;
  getContext: () => FileContext | undefined;
  open: (path: string, mode: 'view' | 'edit') => void;
  onRenamed: (oldPath: string, newPath: string, context: FileContext) => void;
  onDeleted: (path: string, context: FileContext) => void;
  beforeDelete?: (path: string, context: FileContext) => boolean | Promise<boolean>;
  toast: (message: string) => void;
}

/** 按项目隔离目录请求；所有路径与文件名用 textContent 呈现，不接受文件名中的 HTML。 */
export function setupFileTree(options: FileTreeOptions): { sync: (context?: FileContext) => void; refresh: () => void; navigate: (path: string) => void; destroy: () => void } {
  const { host, api } = options;
  host.classList.add('file-tree');
  host.dataset.testid = 'file-tree';
  const controls = document.createElement('div');
  controls.className = 'file-tree-controls';
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = '按文件名查找';
  search.setAttribute('aria-label', '按文件名查找');
  search.dataset.testid = 'file-tree-search';
  const hiddenLabel = document.createElement('label');
  const hidden = document.createElement('input');
  hidden.type = 'checkbox';
  hidden.dataset.testid = 'file-tree-hidden';
  hiddenLabel.append(hidden, document.createTextNode('显示隐藏文件'));
  const actions = document.createElement('div');
  actions.className = 'file-tree-actions';
  const content = document.createElement('div');
  content.className = 'file-tree-content';
  const status = document.createElement('div');
  status.className = 'file-tree-status';
  status.setAttribute('role', 'status');
  controls.append(search, hiddenLabel, actions);
  host.append(controls, status, content);
  let context: FileContext | undefined;
  let selected: FileEntry | undefined;
  let selectionPath = '';
  let generation = 0;
  let searchGeneration = 0;
  let destroyed = false;
  let busy = false;
  const actionButtons = new Map<string, HTMLButtonElement>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let searchAbort: AbortController | undefined;
  let results: FileEntry[] | null = null;
  const listings = new Map<string, FileListing>();
  const expanded = new Set<string>();
  const extraRoots = new Map<string, FileEntry>();
  const pending = new Map<string, AbortController>();
  const operations = new FileTreeOperations(api, (message) => window.confirm(message));
  const sameContext = (snapshot: FileContext) => !destroyed && context?.projectId === snapshot.projectId && context.root === snapshot.root;
  const errorMessage = (error: unknown) => error instanceof Error ? error.message : '文件操作失败';
  const isRoot = (entry: FileEntry) => extraRoots.has(entry.path) || context && filePathKey(entry.path) === filePathKey(context.root);
  const rootEntry = (): FileEntry | undefined => context ? { name: context.root, path: context.root, identityPath: context.root, kind: 'directory', isDirectory: true, size: 0 } : undefined;

  /** 切项目和目录定位共用取消顺序，先淘汰迟到搜索再清空展示状态。 */
  const resetSearch = () => {
    searchAbort?.abort();
    searchAbort = undefined;
    searchGeneration++;
    clearTimeout(timer);
    search.value = '';
    results = null;
  };

  const render = () => {
    content.replaceChildren();
    actionButtons.forEach((button, action) => { button.disabled = busy || !context || !selected || ((action === 'delete' || action === 'rename') && isRoot(selected)); });
    if (!context) { status.textContent = '请先选择项目'; return; }
    if (results) { results.forEach((entry) => appendEntry(content, entry, 0)); return; }
    const root = rootEntry();
    if (root) appendEntry(content, root, 0);
    extraRoots.forEach((entry) => appendEntry(content, entry, 0));
  };
  const load = async (path: string) => {
    if (!context || pending.has(path)) return;
    const snapshot = { ...context };
    const epoch = generation;
    const controller = new AbortController();
    pending.set(path, controller);
    status.textContent = '正在加载目录…';
    try {
      const listing = await api.list(snapshot, path, hidden.checked, controller.signal);
      if (epoch !== generation || !sameContext(snapshot)) return;
      listings.set(path, listing);
      if (selectionPath === path) selected = listing.directory;
      status.textContent = listing.truncated ? '目录条目过多，已限制显示数量' : listing.entries.length ? '' : '目录为空';
      render();
    } catch (error) { if (epoch === generation && !controller.signal.aborted) status.textContent = errorMessage(error); }
    finally { if (pending.get(path) === controller) pending.delete(path); }
  };
  // 函数声明供递归展开使用；点击目录只读取下一层，点击文件复用统一查看入口。
  function appendEntry(parent: HTMLElement, entry: FileEntry, depth: number): void {
    const row = document.createElement('div');
    row.className = `file-tree-row${selected?.path === entry.path ? ' selected' : ''}`;
    row.style.paddingLeft = `${depth * 14}px`;
    row.dataset.path = entry.path;
    const button = document.createElement('button');
    button.type = 'button';
    button.title = entry.path;
    button.className = 'file-tree-entry';
    button.textContent = `${entry.isDirectory ? expanded.has(entry.path) ? '▾ ' : '▸ ' : '· '}${results ? entry.path : entry.name}`;
    if (entry.isDirectory) button.setAttribute('aria-expanded', String(expanded.has(entry.path)));
    button.addEventListener('click', () => {
      selected = entry;
      selectionPath = entry.path;
      if (entry.isDirectory) {
        if (expanded.has(entry.path)) expanded.delete(entry.path);
        else { expanded.add(entry.path); if (!listings.has(entry.path)) void load(entry.path); }
      } else options.open(entry.path, 'view');
      render();
    });
    row.appendChild(button);
    parent.appendChild(row);
    if (!results && expanded.has(entry.path)) listings.get(entry.path)?.entries.forEach((child) => appendEntry(parent, child, depth + 1));
  }
  const runSearch = async () => {
    searchAbort?.abort();
    const id = ++searchGeneration;
    const query = search.value.trim();
    if (!context || !query) { results = null; status.textContent = ''; render(); return; }
    const snapshot = { ...context };
    const controller = new AbortController();
    searchAbort = controller;
    status.textContent = '正在查找文件…';
    try {
      const response = await api.search(snapshot, snapshot.root, query, hidden.checked, controller.signal);
      if (id !== searchGeneration || !sameContext(snapshot)) return;
      results = response.entries;
      status.textContent = response.truncated ? '结果过多，已限制数量，请缩小文件名范围' : results.length ? '' : '未找到匹配文件';
      render();
    } catch (error) { if (id === searchGeneration && !controller.signal.aborted) status.textContent = errorMessage(error); }
  };
  const refresh = () => {
    generation++;
    pending.forEach((controller) => controller.abort());
    pending.clear();
    listings.clear();
    expanded.clear();
    if (!context) return;
    if (search.value.trim()) void runSearch();
    else { expanded.add(context.root); void load(context.root); extraRoots.forEach((entry) => { expanded.add(entry.path); void load(entry.path); }); render(); }
  };
  const mutate = async (action: 'new-file' | 'new-directory' | 'rename' | 'delete') => {
    if (!context) { options.toast('请先选择项目'); return; }
    if (busy) return;
    const snapshot = { ...context };
    const entry = selected;
    if (!entry) return;
    busy = true;
    render();
    try {
      if (action === 'delete') {
        if (isRoot(entry)) throw new Error('不能删除目录浏览根节点');
        const deleted = await operations.remove(snapshot, entry, options.beforeDelete);
        if (!deleted) return;
        options.onDeleted(deleted.identityPath, snapshot);
        if (sameContext(snapshot)) { selected = rootEntry(); selectionPath = context.root; }
      } else if (action === 'rename') {
        if (isRoot(entry)) throw new Error('不能重命名项目根目录');
        const name = window.prompt(`重命名\n${entry.path}`, entry.name);
        if (name === null) return;
        const target = fileSiblingPath(entry.path, name);
        const response = await api.rename(snapshot, entry.path, target);
        options.onRenamed(response.identityPath, response.newIdentityPath, snapshot);
        if (sameContext(snapshot)) { selected = rootEntry(); selectionPath = context.root; }
      } else {
        const directory = entry.isDirectory ? entry.path : filePathParent(entry.path);
        const name = window.prompt(`新建${action === 'new-file' ? '文件' : '文件夹'}\n${directory}`);
        if (name === null) return;
        if (!validFileName(name)) throw new Error('文件名称无效');
        await api.create(snapshot, directory, name.trim(), action === 'new-file' ? 'file' : 'directory');
        if (sameContext(snapshot)) expanded.add(directory);
      }
      if (sameContext(snapshot)) refresh();
    } catch (error) { options.toast(errorMessage(error)); if (sameContext(snapshot)) status.textContent = errorMessage(error); }
    finally { busy = false; if (!destroyed) render(); }
  };
  for (const [label, action] of [['新建文件', 'new-file'], ['新建文件夹', 'new-directory'], ['重命名', 'rename'], ['删除', 'delete']] as const) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.dataset.testid = `file-tree-${action}`;
    actionButtons.set(action, button);
    button.addEventListener('click', () => { void mutate(action); });
    actions.appendChild(button);
  }
  const refreshButton = document.createElement('button');
  refreshButton.type = 'button';
  refreshButton.textContent = '刷新';
  refreshButton.addEventListener('click', refresh);
  actions.appendChild(refreshButton);
  search.addEventListener('input', () => { searchAbort?.abort(); searchGeneration++; clearTimeout(timer); timer = setTimeout(() => { void runSearch(); }, 200); });
  hidden.addEventListener('change', refresh);
  const sync = (next?: FileContext) => {
    if (next?.projectId === context?.projectId && next?.root === context?.root) return;
    resetSearch();
    context = next ? { ...next } : undefined;
    selected = rootEntry();
    selectionPath = context?.root || '';
    expanded.clear();
    extraRoots.clear();
    refresh();
    render();
  };
  // 目录气泡定位只扩展显式目标；项目外目录单独展示，项目默认根始终不变。
  const navigate = (path: string) => {
    if (!context) return;
    resetSearch();
    const paths = fileDirectoryPaths(context.root, path);
    if (!paths.length) {
      extraRoots.set(path, { name: path, path, identityPath: path, kind: 'directory', isDirectory: true, size: 0 });
      paths.push(context.root, path);
    }
    // 定位节点先等待服务端目录项；错误示范：直接令 identityPath = path 会漏掉链接下的脏草稿。
    selectionPath = path;
    selected = listings.get(path)?.directory;
    for (const directory of paths) { expanded.add(directory); if (!listings.has(directory)) void load(directory); }
    render();
  };
  sync(options.getContext());
  render();
  return { sync, refresh, navigate, destroy: () => { destroyed = true; generation++; searchGeneration++; clearTimeout(timer); searchAbort?.abort(); pending.forEach((controller) => controller.abort()); host.replaceChildren(); } };
}
