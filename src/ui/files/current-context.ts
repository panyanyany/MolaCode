import { projects, sessionState } from '../../state';
import { resolveFileContext } from './context';
import type { FileContext } from '../../shared/files';

/** 仅在绘制消息或显式切换文件面板时采集当前会话归属。 */
export function getCurrentFileContext(): FileContext | undefined {
  const session = sessionState.sessions.find((item) => item.id === sessionState.currentSessionId);
  return resolveFileContext({ cwd: sessionState.currentCwd, projectId: session?.projectId, projects });
}

/** 根节点保存归属，流式替换正文时仍保留同一消息的路径基准。 */
export function stampMessageFileContext(element: HTMLElement): void {
  const context = getCurrentFileContext();
  element.dataset.fileProjectId = context?.projectId || '';
  element.dataset.fileRoot = context?.root || '';
}
