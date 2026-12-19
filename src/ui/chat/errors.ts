import { sessionState } from '../../state';
import { escapeHtml } from '../../utils';
import { getMessagesDiv } from './dom';
import { createMsgElement } from './message-element';
import { isAutoScrollPinned, scrollToBottom } from './scrollbar';
import { getActiveVirtualMessageList } from './virtual-list-registry';
import type { AppendErrorOptions, ChatMessage } from './types';

export function appendSystemMessage(message: string | ChatMessage): void {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return;
  const welcome = messagesDiv.querySelector('.welcome-msg');
  if (welcome) welcome.remove();
  const normalized = typeof message === 'string'
    ? { role: 'system', content: message }
    : { role: 'system', ...(message || {}) };
  const element = createMsgElement('system', normalized.content || '', [], normalized);
  const list = getActiveVirtualMessageList();
  if (list) {
    list.appendLiveMessage(sessionState.currentSessionId || null, normalized, element, {
      followBottom: isAutoScrollPinned(),
    });
  } else {
    messagesDiv.appendChild(element);
  }
  scrollToBottom();
}

export function appendError(message: string, options: AppendErrorOptions = {}): void {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return;
  const errorType = options.type || 'error';
  const dismissible = options.dismissible !== false;

  const div = document.createElement('div');
  div.className = 'msg system error-msg';
  div.setAttribute('data-error-type', errorType);

  const bubbleStyle = options.style || 'border-color:var(--danger);color:var(--danger)';
  const icon = options.icon || '⚠';

  div.innerHTML = `<div class="msg-bubble" style="${bubbleStyle}">${icon} ${escapeHtml(message)}${dismissible ? '<button class="error-dismiss-btn" aria-label="关闭">×</button>' : ''}</div>`;

  if (dismissible) {
    const dismissBtn = div.querySelector('.error-dismiss-btn');
    if (dismissBtn) {
      dismissBtn.addEventListener('click', () => {
        const activeList = getActiveVirtualMessageList();
        if (activeList && activeList.releaseLiveMessage(div, true)) return;
        div.remove();
      });
    }
  }

  const list = getActiveVirtualMessageList();
  if (list?.isActive()) {
    const errorMessage: ChatMessage = {
      role: 'system',
      content: message,
      timestamp: new Date().toISOString(),
    };
    // 错误提示属于当前已挂载的消息舞台；会话状态暂缺时不能用 null 清空另一会话的视图。
    const ownerSessionId = list.getSessionId() ?? sessionState.currentSessionId ?? null;
    list.appendLiveMessage(ownerSessionId, errorMessage, div, {
      followBottom: isAutoScrollPinned(),
    });
  } else {
    messagesDiv.appendChild(div);
  }
  scrollToBottom();
}
