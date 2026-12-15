import type { FileContext, FileLocation } from '../../shared/files';
import type { FilesApi } from './api';
import type { FileMode, FileTab, FileWorkspaceModel } from './model';
import { resolveClientFileLocation } from './paths';
import { downloadFile } from './download';
import { fileActionPolicy } from './path-actions';
import { createFileDocumentView } from './panel-editor';
import { filePathName } from '../../shared/file-path-identity';

/** 原生 dialog 提供保存、放弃、取消，默认取消，完整路径避免误关草稿。 */
function chooseClose(tab: FileTab): Promise<'save' | 'discard' | 'cancel'> {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog'); dialog.className = 'files-close-dialog';
    const title = document.createElement('p'); title.textContent = `文件有未保存修改：${tab.path}`; dialog.append(title);
    for (const [choice, label] of [['save', '保存并关闭'], ['discard', '放弃修改'], ['cancel', '取消']] as const) {
      const button = document.createElement('button'); button.textContent = label; button.type = 'button';
      button.onclick = () => dialog.close(choice); dialog.append(button);
    }
    dialog.addEventListener('close', () => { const choice = dialog.returnValue; dialog.remove(); resolve(choice === 'save' || choice === 'discard' ? choice : 'cancel'); }, { once: true });
    document.body.append(dialog); dialog.showModal();
    (dialog.lastElementChild as HTMLButtonElement)?.focus();
  });
}

/** 所有入口共用工作区模型；面板隐藏不会销毁标签、编辑器或草稿。 */
export function setupFileWorkspace(options: {
  api: FilesApi; model: FileWorkspaceModel; getContext(): FileContext | undefined; toast(message: string): void;
}) {
  const { model, api } = options;
  const panel = document.createElement('aside'); panel.id = 'file-workspace'; panel.className = 'file-workspace'; panel.hidden = true;
  panel.setAttribute('aria-label', '文件工作区'); panel.setAttribute('role', 'region');
  // 此模板只有静态结构；所有文件名、路径与错误均通过 textContent 安全渲染。
  panel.innerHTML = `
    <div class="files-header">
      <strong>文件</strong><span class="files-project"></span>
      <button type="button" data-action="tree" aria-expanded="true">文件树</button>
      <button type="button" data-action="refresh" title="刷新文件树">刷新</button>
      <button type="button" data-action="fullscreen" title="切换全屏">全屏</button>
      <button type="button" data-action="hide" aria-label="关闭文件面板">×</button>
    </div>
    <nav class="files-tabs" role="tablist" aria-label="打开的文件"></nav>
    <div class="files-body">
      <aside class="files-tree" aria-label="项目文件树"></aside>
      <section class="files-document">
        <div class="files-toolbar">
          <button type="button" data-action="mode">编辑</button>
          <button type="button" data-action="save">保存</button>
          <button type="button" data-action="search">查找 / 替换</button>
          <button type="button" data-action="reload">重新加载</button>
          <button type="button" data-action="copy">复制草稿</button>
          <button type="button" data-action="download">下载</button>
        </div>
        <div class="files-path"></div><div class="files-editor"></div>
      </section>
    </div>
    <div class="files-status" role="status" aria-live="polite"></div>`;
  (document.querySelector('.workspace-main') || document.body).append(panel);
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => panel.querySelector<T>(selector);
  const treeHost = find('.files-tree'); const tabsHost = find('.files-tabs'); const status = find('.files-status');
  const documentView = createFileDocumentView(find('.files-editor'), { api, model });
  let treeRefresh: (context?: FileContext) => void = () => {};
  let directoryOpen: (path: string, context: FileContext) => void = () => {};
  let openGeneration = 0;
  let downloading = false;
  const active = () => model.current?.tabs.find((tab) => tab.path === model.current.activePath);
  const closeTab = async (tab: FileTab) => {
    const workspace = model.current; const choice = tab.dirty ? await chooseClose(tab) : 'discard';
    if (model.current !== workspace) return;
    if (!await model.close(tab.path, choice) && choice === 'save') options.toast(tab.error || '文件仍有未保存修改');
  };
  const render = () => {
    const state = model.current; const tab = active(); panel.hidden = !state?.visible;
    document.querySelector('.workspace-main')?.classList.toggle('files-open', !!state?.visible);
    find('.files-project').textContent = state?.context.root || ''; find('.files-project').title = state?.context.root || '';
    tabsHost.replaceChildren();
    for (const item of state?.tabs ?? []) {
      const group = document.createElement('span'); group.className = 'files-tab'; group.classList.toggle('is-active', tab === item);
      const button = document.createElement('button'); button.type = 'button'; button.setAttribute('role', 'tab'); button.setAttribute('aria-selected', String(item === tab));
      button.textContent = `${item.dirty ? '● ' : ''}${filePathName(item.path)}`; button.title = item.path; button.onclick = () => model.activate(item.path);
      const close = document.createElement('button'); close.type = 'button'; close.textContent = '×'; close.setAttribute('aria-label', `关闭 ${item.path}`); close.onclick = () => { void closeTab(item); };
      group.append(button, close); tabsHost.append(group);
    }
    const mode = find<HTMLButtonElement>('[data-action="mode"]'); mode.textContent = tab?.mode === 'edit' ? '只读查看' : '编辑';
    mode.disabled = !tab || tab.file.kind !== 'text' || tab.file.readonly;
    find<HTMLButtonElement>('[data-action="save"]').disabled = !tab?.dirty || tab.saving || tab.versionPending || tab.mode !== 'edit' || tab.file.kind !== 'text';
    for (const action of ['search', 'copy']) find<HTMLButtonElement>(`[data-action="${action}"]`).disabled = !tab || tab.file.kind !== 'text';
    find<HTMLButtonElement>('[data-action="reload"]').disabled = !tab || tab.saving;
    find<HTMLButtonElement>('[data-action="download"]').disabled = downloading || !tab || !fileActionPolicy(tab.file).download;
    find('.files-path').textContent = tab?.path || '';
    status.textContent = tab?.error || state?.error || (tab?.saving ? '正在保存…' : tab?.dirty ? '未保存修改 · Ctrl/Cmd+S 保存' : tab ? tab.mode === 'edit' ? '已保存' : '只读查看' : '选择文件开始浏览');
    status.classList.toggle('is-error', !!(tab?.error || state?.error)); documentView.update(state);
  };
  const unsubscribe = model.subscribe(render);
  panel.addEventListener('click', async (event) => {
    const action = (event.target as Element).closest<HTMLButtonElement>('[data-action]')?.dataset.action; if (!action) return;
    const tab = active();
    try {
      if (action === 'hide') model.hide();
      if (action === 'tree') { const hidden = panel.classList.toggle('tree-hidden'); find('[data-action="tree"]').setAttribute('aria-expanded', String(!hidden)); }
      if (action === 'fullscreen') { const full = panel.classList.toggle('is-fullscreen'); find('[data-action="fullscreen"]').textContent = full ? '退出全屏' : '全屏'; }
      if (action === 'refresh') treeRefresh(model.current?.context);
      if (!tab) return;
      if (action === 'mode') model.setMode(tab.path, tab.mode === 'edit' ? 'view' : 'edit');
      if (action === 'save') { if (!await model.save(tab.path)) options.toast(tab.error || '保存失败'); }
      if (action === 'search') documentView.search();
      if (action === 'copy') { await navigator.clipboard.writeText(tab.draft); options.toast('草稿已复制'); }
      if (action === 'download' && model.current && !downloading) {
        downloading = true;
        render();
        try { await downloadFile(api, model.current.context, tab.path); }
        finally { downloading = false; render(); }
      }
      if (action === 'reload' && (!tab.dirty || confirm(`放弃未保存草稿并重新加载？\n${tab.path}`))) await model.reload(tab.path, true);
    } catch (error) { options.toast(error instanceof Error ? error.message : String(error)); }
  });
  const beforeUnload = (event: BeforeUnloadEvent) => { if (model.hasDirty()) { event.preventDefault(); event.returnValue = ''; } };
  window.addEventListener('beforeunload', beforeUnload);
  const syncProject = (context?: FileContext) => {
    if (model.current?.context.projectId === context?.projectId && model.current?.context.root === context?.root) return;
    openGeneration++; model.selectProject(context); treeRefresh(context);
  };
  render();
  return {
    treeHost,
    setTreeRefresh(callback: typeof treeRefresh) { treeRefresh = callback; },
    setDirectoryOpen(callback: typeof directoryOpen) { directoryOpen = callback; },
    syncProject,
    async open(raw: string, mode: FileMode = 'view', location?: FileLocation, context = options.getContext()) {
      if (!context) { options.toast('请先选择项目'); return; }
      syncProject(context); model.show();
      const generation = ++openGeneration;
      try {
        const resolved = resolveClientFileLocation(raw, context.root);
        // 完整读取同时判断目录和文本，不再先 stat 全文后再 read 同一文件。
        const result = await model.open(resolved.path, mode, { ...resolved, ...location }, (path) => {
          if (generation === openGeneration) directoryOpen(path, context);
        });
        if (generation !== openGeneration) return;
        if (result && matchMedia('(max-width: 768px)').matches) { panel.classList.add('tree-hidden'); find('[data-action="tree"]').setAttribute('aria-expanded', 'false'); }
      } catch (error) { if (generation === openGeneration) { status.textContent = error instanceof Error ? error.message : String(error); status.classList.add('is-error'); options.toast(status.textContent); } }
    },
    toggle() { if (!model.current) syncProject(options.getContext()); if (!model.current) { options.toast('请先选择项目'); return; } if (model.current.visible) model.hide(); else model.show(); },
    hide() { model.hide(); },
    destroy() { unsubscribe(); window.removeEventListener('beforeunload', beforeUnload); documentView.destroy(); panel.remove(); document.querySelector('.workspace-main')?.classList.remove('files-open'); },
  };
}
