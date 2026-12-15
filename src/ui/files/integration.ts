import { connectionState, subscribeAuthToken, subscribeWorkspaceContext } from '../../state';
import { FilesApi } from './api';
import { FileWorkspaceModel } from './model';
import { getCurrentFileContext } from './current-context';
import { readMessageFileContext } from './context';
import { setupFileWorkspace } from './panel';
import { setupFileTree } from './tree';
import { setupFilePathActions } from './path-actions';
import { copyText } from '../chat/clipboard';
import { showToast } from '../toast';

/** 装配独立文件工作区；聊天只提供渲染时捕获的路径归属，不接管会话状态。 */
export function setupChatFileWorkspace() {
  const api = new FilesApi(window.fetch.bind(window), () => connectionState.authToken || '');
  const model = new FileWorkspaceModel(api);
  const panel = setupFileWorkspace({ api, model, getContext: getCurrentFileContext, toast: showToast });
  subscribeAuthToken(() => {
    panel.hide();
    void api.clearContentAccess().catch(error => console.error('[files] clear content access failed', error));
  });
  const tree = setupFileTree({
    host: panel.treeHost, api, model, getContext: () => model.current?.context,
    open: (path, mode) => { void panel.open(path, mode, undefined, model.current?.context); },
    onRenamed: (path, newPath, context) => { model.renamed(path, newPath, context); },
    onDeleted: (path, context) => { model.deleted(path, context); },
    // 删除目标中有未保存标签时，先明确告知草稿也将丢失。
    beforeDelete: (path, context) => !model.affected(path, context).some((tab) => tab.dirty)
      || window.confirm(`以下路径的未保存草稿也将丢失，继续删除？\n${path}`),
    toast: showToast,
  });
  let treeContextKey = '';
  panel.setTreeRefresh((context) => {
    const key = JSON.stringify(context);
    tree.sync(context);
    if (key === treeContextKey) tree.refresh();
    treeContextKey = key;
  });
  panel.setDirectoryOpen((path, context) => { tree.sync(context); tree.navigate(path); });
  // 文件上下文由状态入口显式通知，不依赖 cwd 徽标是否存在或何时刷新。
  subscribeWorkspaceContext(() => panel.syncProject(getCurrentFileContext()));
  setupFilePathActions({
    api,
    getContext: (element) => readMessageFileContext(element.closest<HTMLElement>('.msg')?.dataset || {}),
    open: (raw, mode, location, context) => panel.open(raw, mode, location, context),
    copy: (text) => copyText(text, () => showToast('路径已复制'), () => showToast('复制失败')),
    toast: showToast,
  });
  const button = document.getElementById('file-panel-btn');
  button?.addEventListener('click', () => panel.toggle());
  model.subscribe(() => button?.setAttribute('aria-expanded', String(!!model.current?.visible)));
  return panel;
}
