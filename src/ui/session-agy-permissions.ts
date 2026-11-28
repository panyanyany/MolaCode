import { connectionState, sessionState, subscribeAuthToken, subscribeWorkspaceContext } from '../state';
import { send } from '../ws/connection';
import { showToast } from './toast';
import { onWsEvent } from '../ws/events';
import type { AgyPermissionState, AgyPermissionView } from '../shared/agy-permissions';

type SendPermission = (requestId: string, optionId: string) => boolean;

/** 审批说明与命令用纯文本展示，避免工具输出成为页面标记。 */
export function renderAgyPermissions(root: HTMLElement, requests: AgyPermissionView[], submit: SendPermission): void {
  root.replaceChildren();
  root.hidden = requests.length === 0;
  for (const request of requests) {
    const card = document.createElement('section');
    card.className = 'user-input-card';
    const heading = document.createElement('strong');
    heading.textContent = 'Antigravity 工具审批';
    const title = document.createElement('p');
    title.className = 'user-input-question-copy user-input-question-copy-plain';
    title.textContent = request.title;
    card.append(heading, title);
    if (request.detail) {
      const detail = document.createElement('pre');
      detail.className = 'user-input-question-copy user-input-question-copy-plain';
      detail.textContent = request.detail;
      card.append(detail);
    }
    const actions = document.createElement('div');
    actions.className = 'user-input-actions';
    let submitted = false;
    for (const option of request.options) {
      const button = document.createElement('button');
      button.type = 'button';
      const allow = option.kind === 'allow_once';
      button.className = allow ? 'user-input-submit' : '';
      button.textContent = allow ? '允许一次' : '拒绝';
      button.addEventListener('click', () => {
        if (submitted || !card.isConnected || !submit(request.requestId, option.optionId)) return;
        submitted = true;
        for (const action of actions.querySelectorAll('button')) action.disabled = true;
      });
      actions.append(button);
    }
    card.append(actions);
    root.append(card);
  }
}

/** 切换或断线时撤下旧审批；恢复后只从当前会话服务器读取待处理请求。 */
export function setupSessionAgyPermissions(): void {
  const mount = document.getElementById('session-agy-permissions');
  if (!mount) return;
  const root = mount;
  let active: string | null = null;
  const connected = () => !!connectionState.authToken && connectionState.ws?.readyState === WebSocket.OPEN;
  function refresh() {
    if (active && connected()) send({ type: 'get_agy_permissions', sessionId: active });
  }
  function activate() {
    const next = sessionState.currentAgent === 'agy' ? sessionState.currentSessionId : null;
    if (next === active) return;
    active = next;
    renderAgyPermissions(root, [], () => false);
    refresh();
  }
  subscribeWorkspaceContext(activate);
  subscribeAuthToken(() => renderAgyPermissions(root, [], () => false));
  onWsEvent('connection_disconnected', () => renderAgyPermissions(root, [], () => false));
  onWsEvent('session_focused', refresh);
  onWsEvent('session_info', raw => {
    const message = raw as { sessionId?: string; preloadOnly?: boolean };
    if (message.sessionId === active && !message.preloadOnly) refresh();
  });
  onWsEvent('agy_permission_rejected', raw => {
    if ((raw as { sessionId?: string }).sessionId === active) showToast('Antigravity 审批已失效或选项不可用。', active);
  });
  onWsEvent('agy_permission_state', raw => {
    const message = raw as AgyPermissionState;
    if (!active || message.sessionId !== active || !Array.isArray(message.requests)) return;
    renderAgyPermissions(root, message.requests, (requestId, optionId) => {
      if (message.sessionId !== active || !connected()) return false;
      try {
        send({ type: 'answer_agy_permission', sessionId: active, requestId, optionId });
        return true;
      } catch {
        showToast('连接不可用，审批尚未发送。', active);
        return false;
      }
    });
  });
  activate();
}
