import type { FileContext, FileDocument, FileEntry, FileMetadata, FileLocation } from '../../shared/files';
import type { FilesApi } from './api';
import { downloadFile } from './download';
import { resolveClientFileLocation } from './paths';

/** 全站统一的文件动作策略：聊天气泡、文件树、文档工具栏共用，已知目录与非文本按类型约束可用动作。 */
export function fileActionPolicy(file?: FileDocument | FileMetadata | FileEntry): { copy: boolean; view: boolean; edit: boolean; download: boolean } {
  const isDirectory = file?.kind === 'directory' || (file != null && 'isDirectory' in file && file.isDirectory);
  const readonly = file != null && 'readonly' in file && Boolean(file.readonly);
  return {
    copy: true,
    view: true,
    download: !isDirectory,
    edit: !file || (!isDirectory && (file.kind === 'text' || file.kind === 'file') && !readonly),
  };
}

/** 捕获消息自己的项目归属，不把异步返回绑定到之后切换的项目。 */
export function prepareFilePathAction(raw: string, source: FileContext | null): { location: FileLocation; context: FileContext } {
  const context = source ? { ...source } : { projectId: '', root: '' };
  return { location: resolveClientFileLocation(raw, context.root), context };
}

/** 窗口边缘优先把菜单翻到路径上方，并限制在当前可见视口中。 */
export function clampFileToolbar(rect: { left: number; top: number; bottom: number }, width: number, height: number, viewportWidth: number, viewportHeight: number): { left: number; top: number } {
  const top = rect.bottom + 8 + height <= viewportHeight - 8 ? rect.bottom + 8 : rect.top - height - 8;
  return { left: Math.max(8, Math.min(rect.left, viewportWidth - width - 8)), top: Math.max(8, Math.min(top, viewportHeight - height - 8)) };
}

/** 路径先显式进入工具栏；Tab 保持浏览器自然导航，不能困住键盘焦点。 */
export function filePathKeyIntent(key: string, origin: 'path' | 'toolbar' | 'other'): 'activate' | 'restore' | 'hide' | 'next' | 'previous' | null {
  if (key === 'Escape') return origin === 'toolbar' ? 'restore' : 'hide';
  if (origin === 'path' && ['Enter', ' ', 'ArrowDown'].includes(key)) return 'activate';
  if (origin === 'toolbar' && key === 'ArrowRight') return 'next';
  if (origin === 'toolbar' && key === 'ArrowLeft') return 'previous';
  return null;
}

interface FilePathActionsOptions {
  api: Pick<FilesApi, 'stat' | 'contentUrl'>;
  getContext: (element: HTMLElement) => FileContext | null;
  open: (raw: string, mode: 'view' | 'edit', location: FileLocation, context: FileContext) => void | Promise<void>;
  copy: (text: string) => void;
  toast: (message: string) => void;
}

/** 全页面仅有一个委托菜单，历史与流式替换节点不必重新绑定监听器。 */
export function setupFilePathActions(options: FilePathActionsOptions): () => void {
  const toolbar = document.createElement('div');
  toolbar.className = 'file-path-toolbar';
  toolbar.dataset.testid = 'file-path-toolbar';
  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', '文件操作');
  toolbar.hidden = true;
  Object.assign(toolbar.style, { position: 'fixed', zIndex: '10010', maxWidth: 'calc(100vw - 16px)' });
  const buttons = ['复制', '查看', '编辑', '下载'].map((label) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    toolbar.appendChild(button);
    return button;
  });
  const status = document.createElement('span');
  status.className = 'file-path-toolbar-status';
  status.setAttribute('role', 'status');
  toolbar.appendChild(status);
  document.body.appendChild(toolbar);
  let active: HTMLElement | null = null;
  let captured: ReturnType<typeof prepareFilePathAction> | null = null;
  let raw = '';
  let generation = 0;
  let abort: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cancelHide = () => { clearTimeout(timer); };
  const hide = () => {
    cancelHide();
    generation++;
    abort?.abort();
    toolbar.hidden = true;
    active = null;
    captured = null;
  };
  const position = () => {
    if (!active) return;
    const point = clampFileToolbar(active.getBoundingClientRect(), toolbar.offsetWidth, toolbar.offsetHeight, window.innerWidth, window.innerHeight);
    toolbar.style.left = `${point.left}px`;
    toolbar.style.top = `${point.top}px`;
  };
  const targetPath = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return null;
    const element = target.closest<HTMLElement>('.file-path[data-file-path], .local-file-link[data-path]');
    return element && !element.closest('pre,.tool-call,.tool-group,.code-block-wrapper,.code-preview-pane') ? element : null;
  };
  const show = (element: HTMLElement) => {
    cancelHide();
    if (active === element && !toolbar.hidden) return;
    abort?.abort();
    const current = ++generation;
    active = element;
    raw = element.dataset.filePath || element.dataset.path || '';
    captured = null;
    status.textContent = '';
    buttons.forEach((button) => { button.disabled = false; });
    try { captured = prepareFilePathAction(raw, options.getContext(element)); }
    catch (error) {
      status.textContent = error instanceof Error ? error.message : '无效文件路径';
      buttons.forEach((button) => { button.disabled = true; });
    }
    toolbar.hidden = false;
    position();
    if (!captured) return;
    abort = new AbortController();
    const snapshot = captured;
    void options.api.stat(snapshot.context, snapshot.location.path, abort.signal).then((file) => {
      if (current !== generation) return;
      const policy = fileActionPolicy(file);
      buttons[2].disabled = !policy.edit;
      buttons[3].disabled = !policy.download;
      status.textContent = file.kind === 'directory' ? '目录仅可查看' : file.kind === 'video' ? '视频只读预览'
        : file.kind === 'unsupported' ? '无法预览，可下载' : file.kind !== 'file' ? '此类型仅可查看' : file.readonly ? '只读文件' : '';
      position();
    }).catch((error: unknown) => {
      if (current !== generation) return;
      status.textContent = error instanceof Error ? error.message : '无法读取文件';
      position();
    });
  };
  const scheduleHide = () => { cancelHide(); timer = setTimeout(hide, 180); };
  const onOver = (event: MouseEvent) => {
    if (toolbar.contains(event.target as Node)) { cancelHide(); return; }
    const element = targetPath(event.target);
    if (element) show(element);
  };
  const onOut = (event: MouseEvent) => {
    const next = event.relatedTarget;
    if (next instanceof Node && (toolbar.contains(next) || active?.contains(next))) return;
    if (toolbar.contains(event.target as Node) || targetPath(event.target)) scheduleHide();
  };
  const onFocus = (event: FocusEvent) => {
    if (toolbar.contains(event.target as Node)) { cancelHide(); return; }
    const element = targetPath(event.target);
    if (element) show(element);
  };
  const onBlur = (event: FocusEvent) => {
    if (event.relatedTarget instanceof Node && (toolbar.contains(event.relatedTarget) || active?.contains(event.relatedTarget))) return;
    if (toolbar.contains(event.target as Node) || targetPath(event.target)) scheduleHide();
  };
  const onClick = (event: MouseEvent) => {
    const element = targetPath(event.target);
    if (element) {
      event.preventDefault();
      event.stopPropagation();
      show(element);
      return;
    }
    if (!toolbar.contains(event.target as Node)) hide();
  };
  buttons.forEach((button, index) => button.addEventListener('click', () => {
    const snapshot = captured;
    if (!snapshot || button.disabled) return;
    if (index === 0) { options.copy(snapshot.location.path); return; }
    const original = raw;
    hide();
    try {
      void Promise.resolve(index === 3
        ? downloadFile(options.api, snapshot.context, snapshot.location.path)
        : options.open(original, index === 1 ? 'view' : 'edit', snapshot.location, snapshot.context))
        .catch((error: unknown) => options.toast(error instanceof Error ? error.message : index === 3 ? '下载文件失败' : '打开文件失败'));
    } catch (error) { options.toast(error instanceof Error ? error.message : index === 3 ? '下载文件失败' : '打开文件失败'); }
  }));
  const onKey = (event: KeyboardEvent) => {
    const element = targetPath(event.target);
    const inside = event.target instanceof Node && toolbar.contains(event.target);
    const intent = filePathKeyIntent(event.key, inside ? 'toolbar' : element ? 'path' : 'other');
    if (!intent) return;
    if (intent === 'activate' && element) {
      event.preventDefault();
      show(element);
      buttons.find((button) => !button.disabled)?.focus();
    } else if (intent === 'next' || intent === 'previous') {
      event.preventDefault();
      const available = buttons.filter((button) => !button.disabled);
      const index = available.indexOf(document.activeElement as HTMLButtonElement);
      available[(index + (intent === 'next' ? 1 : available.length - 1)) % available.length]?.focus();
    } else {
      if (toolbar.hidden) return;
      event.preventDefault();
      // 先返回原路径，再隐藏；同步 focusin 即使触发 show，也会被最后的 hide 收起。
      if (intent === 'restore') active?.focus();
      hide();
    }
  };
  document.addEventListener('mouseover', onOver);
  document.addEventListener('mouseout', onOut);
  document.addEventListener('focusin', onFocus);
  document.addEventListener('focusout', onBlur);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKey);
  window.addEventListener('scroll', hide, true);
  window.addEventListener('resize', hide);
  return () => {
    hide();
    toolbar.remove();
    document.removeEventListener('mouseover', onOver);
    document.removeEventListener('mouseout', onOut);
    document.removeEventListener('focusin', onFocus);
    document.removeEventListener('focusout', onBlur);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('scroll', hide, true);
    window.removeEventListener('resize', hide);
  };
}
