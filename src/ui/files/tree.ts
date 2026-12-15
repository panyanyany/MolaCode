import type { FileContext, FileEntry, FileListing } from '../../shared/files';
import { validFileName } from '../../shared/files';
import { FileRequestError, type FilesApi } from './api';
import { downloadFile } from './download';
import type { FileWorkspaceModel } from './model';
import { fileActionPolicy } from './path-actions';
import { FileTreeOperations, fileSiblingPath } from './tree-operations';
import { fileDirectoryPaths, filePathContains, filePathKey, filePathParent } from '../../shared/file-path-identity';

interface FileTreeOptions {
  host: HTMLElement;
  api: FilesApi;
  model?: FileWorkspaceModel;
  getContext: () => FileContext | undefined;
  open: (path: string, mode: 'view' | 'edit') => void;
  onRenamed: (oldPath: string, newPath: string, context: FileContext) => void;
  onDeleted: (path: string, context: FileContext) => void;
  beforeDelete?: (path: string, context: FileContext) => boolean | Promise<boolean>;
  toast: (message: string) => void;
}

/** 按项目隔离目录请求；展开态与筛选偏好归属 FileWorkspaceModel 统一持久化，支持刷新与切会话恢复。 */
export function setupFileTree(options: FileTreeOptions): { sync: (context?: FileContext) => void; refresh: () => void; navigate: (path: string) => void; destroy: () => void } {
  const { host, api, model } = options;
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
  let downloading = false;
  let pendingScrollTop: number | null = null;
  let scrollTimer: ReturnType<typeof setTimeout> | undefined;
  const actionButtons = new Map<string, HTMLButtonElement>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let searchAbort: AbortController | undefined;
  let results: FileEntry[] | null = null;
  const listings = new Map<string, FileListing>();
  const loadErrors = new Map<string, string>();
  const expanded = new Set<string>();
  const extraRoots = new Map<string, FileEntry>();
  const pending = new Map<string, AbortController>();
  const operations = new FileTreeOperations(api, (message) => window.confirm(message));
  const sameContext = (snapshot: FileContext) => !destroyed && context?.projectId === snapshot.projectId && context.root === snapshot.root;
  const errorMessage = (error: unknown) => error instanceof Error ? error.message : '文件操作失败';
  const isRoot = (entry: FileEntry) => extraRoots.has(entry.path) || context && filePathKey(entry.path) === filePathKey(context.root);
  const rootEntry = (): FileEntry | undefined => context ? { name: context.root, path: context.root, identityPath: context.root, kind: 'directory', isDirectory: true, size: 0 } : undefined;
  const setExpanded = (path: string, open: boolean) => {
    if (open) expanded.add(path);
    else expanded.delete(path);
    if (context) model?.setTreeExpanded(path, open, context);
  };
  const setSelection = (entry: FileEntry | undefined, path = entry?.path || '') => {
    selected = entry;
    selectionPath = path;
    if (context) model?.setTreeSelected(path, context);
  };

  /** 汇总当前加载、截断、空目录与错误状态，避免并发子目录响应覆盖根目录状态。 */
  const updateStatus = () => {
    if (!context) { status.textContent = '请先选择项目'; return; }
    if (results) return;
    if (loadErrors.size) {
      status.textContent = loadErrors.get(context.root) || [...loadErrors.values()][0] || '';
      return;
    }
    if (pending.size) {
      status.textContent = '正在加载目录…';
      return;
    }
    for (const listing of listings.values()) {
      if (listing.truncated) {
        status.textContent = '目录条目过多，已限制显示数量';
        return;
      }
    }
    const rootListing = listings.get(context.root);
    status.textContent = rootListing && !rootListing.entries.length ? '目录为空' : '';
  };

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
    const canDownload = !!selected && fileActionPolicy(selected).download;
    actionButtons.forEach((button, action) => {
      if (action === 'download') {
        button.disabled = busy || downloading || !context || !canDownload;
        return;
      }
      button.disabled = busy || !context || !selected || ((action === 'delete' || action === 'rename') && isRoot(selected));
    });
    if (!context) { status.textContent = '请先选择项目'; return; }
    if (results) { results.forEach((entry) => appendEntry(content, entry, 0)); return; }
    const root = rootEntry();
    if (root) appendEntry(content, root, 0);
    extraRoots.forEach((entry) => appendEntry(content, entry, 0));
    if (pendingScrollTop !== null && pending.size === 0) {
      content.scrollTop = pendingScrollTop;
      pendingScrollTop = null;
    }
  };
  const load = async (path: string, { pruneMissing = false } = {}) => {
    if (!context || pending.has(path)) return;
    const snapshot = { ...context };
    const epoch = generation;
    const controller = new AbortController();
    pending.set(path, controller);
    loadErrors.delete(path);
    updateStatus();
    try {
      const listing = await api.list(snapshot, path, hidden.checked, controller.signal);
      if (epoch !== generation || !sameContext(snapshot)) return;
      listings.set(path, listing);
      if (selectionPath === path) selected = listing.directory;
      else if (selectionPath) {
        const matched = listing.entries.find((item) => item.path === selectionPath);
        if (matched) selected = matched;
      }
    } catch (error) {
      if (epoch !== generation || controller.signal.aborted || !sameContext(snapshot)) return;
      // 仅对明确 404 的非根目录自动剪枝；401/403/5xx/断网保留用户展开态并报告错误。
      if (pruneMissing && error instanceof FileRequestError && error.status === 404 && filePathKey(path) !== filePathKey(snapshot.root)) {
        for (const dir of [...expanded]) {
          if (filePathContains(path, dir)) expanded.delete(dir);
        }
        model?.pruneTreeExpanded(path, snapshot);
      } else {
        loadErrors.set(path, errorMessage(error));
      }
    } finally {
      if (pending.get(path) === controller) pending.delete(path);
      if (epoch === generation && sameContext(snapshot)) {
        updateStatus();
        render();
      }
    }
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
      setSelection(entry);
      if (entry.isDirectory) {
        if (expanded.has(entry.path)) setExpanded(entry.path, false);
        else { setExpanded(entry.path, true); if (!listings.has(entry.path)) void load(entry.path); }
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
    if (!context || !query) { results = null; updateStatus(); render(); return; }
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
  /** 刷新仅重新拉取当前已展开目录与根节点，保留用户的展开状态与滚动位置。 */
  const refresh = () => {
    clearTimeout(scrollTimer);
    if (context && pendingScrollTop === null) pendingScrollTop = content.scrollTop;
    generation++;
    pending.forEach((controller) => controller.abort());
    pending.clear();
    listings.clear();
    loadErrors.clear();
    if (!context) return;
    if (search.value.trim()) { void runSearch(); return; }
    expanded.add(context.root);
    extraRoots.forEach((entry) => expanded.add(entry.path));
    for (const directory of [...expanded]) {
      void load(directory, { pruneMissing: filePathKey(directory) !== filePathKey(context.root) });
    }
    render();
  };
  const mutate = async (action: 'new-file' | 'new-directory' | 'rename' | 'delete' | 'download') => {
    if (!context) { options.toast('请先选择项目'); return; }
    if (busy) return;
    const snapshot = { ...context };
    const entry = selected;
    if (!entry) return;
    if (action === 'download') {
      if (downloading) return;
      if (!fileActionPolicy(entry).download) {
        options.toast('目录不支持直接下载');
        return;
      }
      downloading = true;
      render();
      try { await downloadFile(api, snapshot, entry.path); }
      catch (error) { options.toast(errorMessage(error)); }
      finally { downloading = false; if (!destroyed) render(); }
      return;
    }
    busy = true;
    render();
    try {
      if (action === 'delete') {
        if (isRoot(entry)) throw new Error('不能删除目录浏览根节点');
        const deleted = await operations.remove(snapshot, entry, options.beforeDelete);
        if (!deleted) return;
        options.onDeleted(deleted.identityPath, snapshot);
        if (sameContext(snapshot)) {
          for (const dir of [...expanded]) {
            if (filePathContains(entry.path, dir) || filePathContains(deleted.identityPath, dir)) expanded.delete(dir);
          }
          setSelection(rootEntry(), context.root);
        }
      } else if (action === 'rename') {
        if (isRoot(entry)) throw new Error('不能重命名项目根目录');
        const name = window.prompt(`重命名\n${entry.path}`, entry.name);
        if (name === null) return;
        const target = fileSiblingPath(entry.path, name);
        const response = await api.rename(snapshot, entry.path, target);
        options.onRenamed(response.identityPath, response.newIdentityPath, snapshot);
        if (sameContext(snapshot)) {
          const updatedTree = model?.current?.tree;
          if (updatedTree) {
            expanded.clear();
            updatedTree.expandedPaths.forEach((dir) => expanded.add(dir));
          }
          // 保留重命名后的新路径作为选中目标，待 refresh() 加载目录后自动匹配。
          setSelection(undefined, response.newIdentityPath);
        }
      } else {
        const directory = entry.isDirectory ? entry.path : filePathParent(entry.path);
        const name = window.prompt(`新建${action === 'new-file' ? '文件' : '文件夹'}\n${directory}`);
        if (name === null) return;
        if (!validFileName(name)) throw new Error('文件名称无效');
        await api.create(snapshot, directory, name.trim(), action === 'new-file' ? 'file' : 'directory');
        if (sameContext(snapshot)) setExpanded(directory, true);
      }
      if (sameContext(snapshot)) refresh();
    } catch (error) { options.toast(errorMessage(error)); if (sameContext(snapshot)) status.textContent = errorMessage(error); }
    finally { busy = false; if (!destroyed) render(); }
  };
  for (const [label, action] of [
    ['新建文件', 'new-file'],
    ['新建文件夹', 'new-directory'],
    ['重命名', 'rename'],
    ['删除', 'delete'],
    ['下载', 'download'],
  ] as const) {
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
  hidden.addEventListener('change', () => {
    if (context) model?.setTreeShowHidden(hidden.checked, context);
    refresh();
  });
  content.addEventListener('scroll', () => {
    const snapshot = context ? { ...context } : undefined;
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      if (!destroyed && snapshot && sameContext(snapshot)) model?.setTreeScrollTop(content.scrollTop, snapshot);
    }, 150);
  });
  const sync = (next?: FileContext) => {
    if (next?.projectId === context?.projectId && next?.root === context?.root) return;
    clearTimeout(scrollTimer);
    // 显式传入旧项目 context，避免 model.selectProject 已切到新项目导致旧滚动位置串味写入新项目。
    if (context) model?.setTreeScrollTop(content.scrollTop, context);
    resetSearch();
    context = next ? { ...next } : undefined;
    extraRoots.clear();
    expanded.clear();
    const persisted = context && model?.current?.context.projectId === context.projectId && model.current.context.root === context.root
      ? model.current.tree
      : undefined;
    hidden.checked = persisted?.showHidden ?? false;
    pendingScrollTop = persisted?.scrollTop ?? 0;
    if (persisted?.expandedPaths.length) {
      persisted.expandedPaths.forEach((dir) => {
        if (!context?.root || filePathContains(context.root, dir)) expanded.add(dir);
      });
    } else if (context?.root) {
      expanded.add(context.root);
    }
    selected = rootEntry();
    selectionPath = persisted?.selectedPath && (!context?.root || filePathContains(context.root, persisted.selectedPath))
      ? persisted.selectedPath
      : context?.root || '';
    refresh();
    render();
  };
  // 目录气泡定位只扩展显式目标；项目外目录单独展示且不持久化，项目默认根始终不变。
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
    if (filePathContains(context.root, path)) {
      model?.setTreeSelected(path, context);
      model?.addTreeExpanded(paths, context);
    }
    for (const directory of paths) { expanded.add(directory); if (!listings.has(directory)) void load(directory); }
    render();
  };
  sync(options.getContext());
  render();
  return {
    sync,
    refresh,
    navigate,
    destroy: () => {
      destroyed = true;
      generation++;
      searchGeneration++;
      clearTimeout(timer);
      clearTimeout(scrollTimer);
      searchAbort?.abort();
      pending.forEach((controller) => controller.abort());
      host.replaceChildren();
    },
  };
}
