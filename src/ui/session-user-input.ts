import { connectionState, sessionState, subscribeAuthToken, subscribeWorkspaceContext } from '../state';
import { send } from '../ws/connection';
import { onWsEvent } from '../ws/events';
import { logSessionDebug } from './session-debug';
import { createUserInputPanel, type InlineQuestionMount } from './user-input-panel';
import { createQuestionHistoryElement } from './user-input-card';
import { questionHistorySegmentSchema } from '../shared/question-history';
import { userInputStateSchema, userInputResultSchema, type UserInputRequest } from '../shared/user-input';
import { getActiveVirtualMessageList } from './chat/virtual-list-registry';

let panel: ReturnType<typeof createUserInputPanel> | null = null;
const questionMountSelector = '.msg.assistant, .msg-bubble, [data-question-batch-id], [data-live-question-batch-id]';

function historicalNode(bubble: HTMLElement, questionBatchId: string): HTMLElement | undefined {
  return Array.from(bubble.querySelectorAll<HTMLElement>('[data-question-batch-id]'))
    .find(node => node.dataset.questionBatchId === questionBatchId);
}

/** 统一助手消息 ID 与会话归属，供身份恢复和卡片挂载检查重复目标。 */
function findAssistantBubbles(messages: HTMLElement, sessionId: string, assistantMessageId: string): HTMLElement[] {
  return Array.from(messages.querySelectorAll<HTMLElement>('.msg.assistant[data-assistant-message-id]'))
    .filter(node => node.dataset.assistantMessageId === assistantMessageId
      && (node.dataset.sessionId || messages.dataset.renderSessionId) === sessionId);
}

/** 活卡只挂到同会话、同助手消息。 */
export function resolveInlineQuestionMount(messages: HTMLElement, request: UserInputRequest): InlineQuestionMount | null {
  if (!request.assistantMessageId) return null;
  const matches = findAssistantBubbles(messages, request.sessionId, request.assistantMessageId);
  // 同一身份短暂出现在渐进重绘的两棵 DOM 中时，等到唯一目标再挂载。
  if (matches.length !== 1) return null;
  const bubble = matches[0].querySelector<HTMLElement>('.msg-bubble');
  return bubble ? { bubble, historical: historicalNode(bubble, request.requestId) } : null;
}

type AppliedQuestionSnapshot = {
  sessionId: string;
  isRunning?: boolean;
  messages?: Array<{ role?: string; status?: string; messageId?: string; segments?: unknown[] }>;
};

/** 气泡重建后可能错过 assistant_started；只从同会话运行快照绑定无身份的流式占位。 */
function restorePendingQuestionMount(messages: HTMLElement, streaming: HTMLElement, snapshot: AppliedQuestionSnapshot): void {
  if (streaming.dataset.assistantMessageId || snapshot.isRunning !== true
    || streaming.dataset.freshStreamingPlaceholder !== 'true' || streaming.dataset.sessionId !== snapshot.sessionId) return;
  const candidates = (snapshot.messages ?? []).filter(message => message.role === 'assistant' && message.status === 'streaming');
  const message = candidates[0];
  if (candidates.length !== 1 || typeof message.messageId !== 'string' || !message.messageId
    || !message.segments?.some(raw => {
      if ((raw as { type?: unknown } | null)?.type !== 'question_history') return false;
      const { data } = questionHistorySegmentSchema.safeParse(raw);
      return data?.mode === 'blocking' && data.status === 'pending';
    })) return;
  // 错误示范：直接取最近一条助手消息，会把迟到的待答请求挂进旧回复。
  if (findAssistantBubbles(messages, snapshot.sessionId, message.messageId).length) return;
  streaming.dataset.assistantMessageId = message.messageId;
  logSessionDebug('user-input:inline-identity-restored', {
    sessionId: streaming.dataset.sessionId, assistantMessageId: message.messageId,
  });
}

/** 保留流式气泡时，从权威快照同步挂载身份和结束后的只读问答。 */
export function syncInlineQuestionHistory(messages: HTMLElement, currentSessionId: string | null, snapshot: AppliedQuestionSnapshot): void {
  if (!currentSessionId || snapshot.sessionId !== currentSessionId) return;
  // 会话切换期间仍可能保留旧渲染树，不能用应用后的会话字段替换其归属。
  if (messages.dataset.renderSessionId && messages.dataset.renderSessionId !== currentSessionId) return;
  const streaming = messages.querySelector<HTMLElement>('#streaming-msg');
  if (!streaming || (streaming.dataset.sessionId || messages.dataset.renderSessionId) !== currentSessionId) return;
  restorePendingQuestionMount(messages, streaming, snapshot);
  if (!streaming.dataset.assistantMessageId) return;
  const message = snapshot.messages?.find(item => item.role === 'assistant'
    && item.messageId === streaming.dataset.assistantMessageId);
  const bubble = streaming.querySelector<HTMLElement>('.msg-bubble');
  if (!message || !bubble || !Array.isArray(message.segments)) return;
  for (const raw of message.segments) {
    if ((raw as { type?: unknown } | null)?.type !== 'question_history') continue;
    const { data: segment } = questionHistorySegmentSchema.safeParse(raw);
    if (!segment || segment.mode !== 'blocking' || segment.status === 'pending') continue;
    const previous = historicalNode(bubble, segment.questionBatchId);
    if (previous?.dataset.questionStatus === segment.status) continue;
    const record = createQuestionHistoryElement(segment);
    if (previous) previous.replaceWith(record);
    else {
      // 已答快照可能先于活卡退场，用同批活卡保留原位，再回退到正文末尾。
      const live = Array.from(bubble.querySelectorAll<HTMLElement>('[data-live-question-batch-id]'))
        .find(node => node.dataset.liveQuestionBatchId === segment.questionBatchId);
      bubble.insertBefore(record, live ?? bubble.querySelector('.msg-meta-bar'));
    }
  }
}

/** 页面装配一次；题目不依赖模型提示词，也不从普通正文猜测问答。 */
export function setupSessionUserInput(): void {
  if (panel) return;
  const root = document.getElementById('session-user-input');
  if (!root) return;
  const messages = document.getElementById('messages');
  panel = createUserInputPanel({ root, diagnose: logSessionDebug,
    ...(messages ? { resolveInlineMount: (request: UserInputRequest) => resolveInlineQuestionMount(messages, request) } : {}),
    send(message) {
      if (connectionState.ws?.readyState !== WebSocket.OPEN) return false;
      try { send(message); return true; } catch (error) {
        console.error('[user-input] send failed', error); return false;
      }
    },
  });
  const pinnedBySession = new Map<string, string[]>();
  const syncPinnedQuestionBubbles = () => {
    const currentId = sessionState.currentSessionId || '';
    const ids = currentId ? (pinnedBySession.get(currentId) ?? []) : [];
    getActiveVirtualMessageList()?.setPinnedAssistantMessageIds(ids);
  };
  onWsEvent('user_input_state', raw => {
    const message = userInputStateSchema.parse(raw);
    const activeIds = message.requests
      .filter(req => (req.status === 'pending' || req.status === 'stopping') && typeof req.assistantMessageId === 'string' && req.assistantMessageId)
      .map(req => req.assistantMessageId as string);
    if (activeIds.length > 0) pinnedBySession.set(message.sessionId, activeIds);
    else pinnedBySession.delete(message.sessionId);
    syncPinnedQuestionBubbles();
    panel?.receive(message.sessionId, message.requests);
  });
  onWsEvent('user_input_result', raw => {
    const message = userInputResultSchema.parse(raw);
    panel?.result(message.sessionId, message.requestId, message.accepted, message.message);
  });
  onWsEvent('session_focused', () => panel?.connection(true));
  onWsEvent('session_info', raw => {
    if (!(raw as { preloadOnly?: boolean }).preloadOnly) panel?.connection(true);
  });
  onWsEvent('connection_disconnected', () => panel?.connection(false));
  if (messages) {
    document.addEventListener('webcoding-session-snapshot-applied', event => {
      const detail = (event as CustomEvent<AppliedQuestionSnapshot>).detail;
      if (detail) {
        syncInlineQuestionHistory(messages, sessionState.currentSessionId, detail);
        panel?.refreshMounts();
      }
    });
    // 观察挂载点和身份变化，复用原表单节点，不随每次增量销毁输入框。
    const observer = new MutationObserver(records => {
      // Markdown 内部文本变化与任何卡片挂载点无关；只重查结构和身份变动。
      const changed = records.some(record => record.type === 'attributes'
        || Array.from(record.addedNodes).concat(Array.from(record.removedNodes)).some(node =>
          node instanceof Element && (node.matches(questionMountSelector) || node.querySelector(questionMountSelector))));
      if (changed) panel?.refreshMounts();
    });
    observer.observe(messages, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['data-assistant-message-id', 'data-session-id', 'data-render-session-id'] });
  }
  subscribeAuthToken(() => { pinnedBySession.clear(); syncPinnedQuestionBubbles(); panel?.reset(); });
  subscribeWorkspaceContext(() => { syncPinnedQuestionBubbles(); panel?.activate(sessionState.currentSessionId); });
  panel.activate(sessionState.currentSessionId);
  panel.connection(!!connectionState.authToken && connectionState.ws?.readyState === WebSocket.OPEN);
}
