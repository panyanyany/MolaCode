import { sessionState } from '../../state';
import { AGENT_LABELS, AGENT_ORDER } from '../../constants';
import { send } from '../../ws/connection';
import { createUserMetaBar } from '../message-meta-bar';
import { appendMessageAttachments } from './attachments';
import { copyText } from './clipboard';
import { hasQuickMessage, saveQuickMessage } from './context';
import { getMessagesDiv } from './dom';
import { renderMarkdown } from './markdown';
import { renderPlaintextFilePaths } from '../files/path-markup';
import { stampMessageFileContext } from '../files/current-context';
import { requestScrollToBottomFromUserAction } from './scrollbar';
import { getActiveVirtualMessageList } from './virtual-list-registry';
import type { ChatMessage, MessageRole } from './types';

function normalizeOutlineText(text: string): string {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

// 与常量单一真源 AGENT_ORDER 保持同步，避免新增 Agent 时聊天气泡头像静默回退。
const KNOWN_AGENT_ICON_IDS = new Set<string>(AGENT_ORDER);

function resolveMessageAgentId(message: ChatMessage | null): string {
  return String(message?.agent || sessionState.currentAgent || '').trim().toLowerCase();
}

function getAgentLabel(message: ChatMessage | null): string {
  const agent = resolveMessageAgentId(message);
  return AGENT_LABELS[agent] || agent || 'Agent';
}

function getMessageSenderLabel(role: MessageRole, message: ChatMessage | null): string {
  return role === 'user' ? 'You' : getAgentLabel(message);
}

export function createTextSegmentElement(text = '', options: { phase?: 'process' | 'final'; format?: 'user-input-failure' } = {}): HTMLDivElement {
  const phase = options.phase === 'process' ? 'process' : 'final';
  const textDiv = document.createElement('div');
  textDiv.className = `msg-text msg-segment msg-segment-text msg-segment-${phase}`;
  textDiv.dataset.phase = phase;
  textDiv.dataset.rawText = text;
  if (options.format === 'user-input-failure') {
    // 错误示范：交给聊天 Markdown 后，文件路径仍可能被装饰成操作入口。
    const body = text.replace(/^\n*---\n\n/, '').replace(/\n\n$/, '');
    const firstBreak = body.indexOf('\n');
    const title = document.createElement('strong');
    title.textContent = firstBreak === -1 ? body : body.slice(0, firstBreak);
    const copy = document.createElement('div');
    copy.className = 'user-input-failure-copy';
    copy.textContent = firstBreak === -1 ? '' : body.slice(firstBreak + 1);
    textDiv.append(document.createElement('hr'), title, copy);
  } else {
    textDiv.innerHTML = text ? renderMarkdown(text) : '';
  }
  return textDiv;
}

function appendSystemRetryAction(bubble: HTMLElement, message: ChatMessage | null): void {
  const action = message?.retryAction;
  if (action?.type !== 'codex_compact_retry' || action.used || !action.id) return;
  const actions = document.createElement('div');
  actions.className = 'msg-actions';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'msg-action-btn';
  btn.textContent = action.label || '清线程并携带历史重试';
  btn.addEventListener('click', () => {
    btn.disabled = true;
    btn.textContent = '正在重试…';
    send({
      type: 'retry_failed_session',
      sessionId: sessionState.currentSessionId,
      retryActionId: action.id,
    });
  });
  actions.appendChild(btn);
  bubble.appendChild(actions);
}

export function createMsgElement(
  role: MessageRole,
  content: string,
  attachments: unknown[] = [],
  message: ChatMessage | null = null,
): HTMLDivElement {
  const div = document.createElement('div');
  div.className = `msg ${role}`;
  stampMessageFileContext(div);
  if (role === 'user') {
    div.dataset.outlineText = normalizeOutlineText(content);
    const identity = String(message?.clientMessageId || message?.timestamp || '').trim();
    if (identity) div.dataset.messageIdentity = identity;
  }

  if (role === 'system') {
    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';
    // 历史中断提示保留正文，去掉已经下线的按钮说明。
    bubble.textContent = message?.retryAction?.type === 'codex_interrupted_retry'
      ? content.replace(/；请点击重试继续。$/, '。')
      : content;
    appendSystemRetryAction(bubble, message);
    div.appendChild(bubble);
    return div;
  }

  const avatar = document.createElement('div');
  avatar.className = 'msg-avatar';
  if (role === 'user') {
    avatar.textContent = 'U';
  } else {
    const agentId = resolveMessageAgentId(message);
    if (KNOWN_AGENT_ICON_IDS.has(agentId)) {
      avatar.classList.add('has-agent-icon');
      avatar.dataset.agent = agentId;
      avatar.setAttribute('aria-label', getAgentLabel(message));
      const icon = document.createElement('span');
      icon.className = 'msg-avatar-icon session-item-agent-icon';
      icon.dataset.agent = agentId;
      icon.setAttribute('aria-hidden', 'true');
      avatar.appendChild(icon);
    } else {
      avatar.textContent = (getAgentLabel(message)[0] || 'A').toUpperCase();
    }
  }

  const senderLabel = document.createElement('div');
  senderLabel.className = 'msg-sender-label';
  senderLabel.textContent = getMessageSenderLabel(role, message);

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';

  if (role === 'user') {
    if (content) {
      const textNode = document.createElement('div');
      textNode.className = 'msg-text';
      textNode.style.whiteSpace = 'pre-wrap';
      // 用户正文仍按纯文本显示，只增加安全转义后的路径交互节点。
      textNode.innerHTML = renderPlaintextFilePaths(content);
      bubble.appendChild(textNode);
    }
    appendMessageAttachments(bubble, attachments);
  } else {
    if (content && message?.format === 'user-input-failure') {
      bubble.append(createTextSegmentElement(content, { format: message.format }));
    } else {
      bubble.innerHTML = content ? renderMarkdown(content) : '';
    }
    appendMessageAttachments(bubble, attachments);
  }

  if (role === 'user') {
    const header = document.createElement('div');
    header.className = 'msg-header';
    header.appendChild(avatar);
    header.appendChild(senderLabel);
    div.appendChild(header);
    div.appendChild(bubble);
    bubble.appendChild(createUserMetaBar({
      content,
      message,
      copyText,
      saveQuickMessage,
      hasQuickMessage,
    }));
  } else {
    const contentCol = document.createElement('div');
    contentCol.className = 'msg-content-col';
    contentCol.appendChild(senderLabel);
    contentCol.appendChild(bubble);
    div.appendChild(avatar);
    div.appendChild(contentCol);
  }
  return div;
}

export function appendUserMessage(text: string, attachments: unknown[] = [], message: ChatMessage | null = null, placement?: { beforeStreaming: boolean }): void {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return;
  const welcome = messagesDiv.querySelector('.welcome-msg');
  if (welcome) welcome.remove();
  const element = createMsgElement('user', text, attachments, message);
  const liveMessage: ChatMessage = {
    ...(message || {}),
    role: 'user',
    content: text,
    attachments,
  };
  // steer 显式消费状态层的插入决定；未传 placement 的旧调用保持原有行为。
  // 错误示范：steer 在这里独立判断 DOM 会与缓存顺序分叉，随后重绘丢失回复前缀。
  const list = getActiveVirtualMessageList();
  if (list) {
    list.appendLiveMessage(sessionState.currentSessionId || null, liveMessage, element, {
      beforeStreaming: placement?.beforeStreaming ?? true,
      followBottom: true,
    });
  } else {
    const streamingBubble = document.getElementById('streaming-msg');
    if ((placement?.beforeStreaming ?? true) && streamingBubble && streamingBubble.parentElement === messagesDiv) {
      messagesDiv.insertBefore(element, streamingBubble);
    } else {
      messagesDiv.appendChild(element);
    }
  }
  // 用户主动发送是明确的贴底意图；滚动接口会统一委托给虚拟列表。
  requestScrollToBottomFromUserAction();
}
