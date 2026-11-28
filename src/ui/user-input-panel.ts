import { isUserInputActive, type UserInputAnswers, type UserInputRequest } from '../shared/user-input';
import { createQuestionHistoryElement, createUserInputCard, element, type UserInputDraft } from './user-input-card';

/** 只展示真实阻塞请求；旧异步记录仍可留在会话数据中，不提供可回答入口。 */
function isLiveBlockingRequest(request: UserInputRequest): boolean {
  return request.replyMode === 'native' && request.isBlocking && isUserInputActive(request);
}

export type InlineQuestionMount = { bubble: HTMLElement; historical?: HTMLElement };
type InlineQuestionCard = {
  request: UserInputRequest;
  holder: HTMLElement;
  shadowed?: { element: HTMLElement; wasHidden: boolean };
};

/** 草稿和提交状态跟随请求身份，气泡重绘只重挂卡片。 */
export function createUserInputPanel(deps: {
  root: HTMLElement;
  resolveInlineMount?: (request: UserInputRequest) => InlineQuestionMount | null;
  send: (message: Record<string, unknown>) => boolean;
  diagnose?: (event: string, details: Record<string, unknown>) => void;
}) {
  const states = new Map<string, UserInputRequest[]>();
  const drafts = new Map<string, UserInputDraft>();
  const operations = new Map<string, 'answer' | 'stop'>();
  // 断线或失败回执只表示结果待核对；不能据此认定原 RPC 未执行。
  const recheck = new Set<string>();
  const expanded = new Map<string, boolean>();
  // 仅由终态或权威遗漏形成墓碑，保留至认证 reset；不能以时间或气泡数量猜测任务失效。
  const retired = new Set<string>();
  let sessionId: string | null = null;
  let connected = false;
  let confirmed = false;
  let signature = '';
  const errors = new Map<string, string>();
  const inlineCards = new Map<string, InlineQuestionCard>();
  const inlineMountStates = new Map<string, boolean>();

  /** 只记录挂载状态转换，正文重绘的重复查询保持安静。 */
  function reportInlineMount(request: UserInputRequest, mounted: boolean): void {
    if (inlineMountStates.get(request.requestId) === mounted) return;
    inlineMountStates.set(request.requestId, mounted);
    deps.diagnose?.('user-input:inline-mount', {
      sessionId: request.sessionId, requestId: request.requestId, mounted,
    });
  }

  function restoreHistorical(card: InlineQuestionCard): void {
    if (!card.shadowed) return;
    card.shadowed.element.hidden = card.shadowed.wasHidden;
    card.shadowed = undefined;
  }

  /** 原请求确认后立即保留题面，完整回答仍由权威快照提供。 */
  function showConfirmedQuestion(request: UserInputRequest): void {
    const card = inlineCards.get(request.requestId);
    const mount = card && deps.resolveInlineMount?.(card.request);
    if (!card || !mount || card.holder.parentNode !== mount.bubble) return;
    if (mount.historical && mount.historical.dataset.questionStatus !== 'pending') return;
    const preview = createQuestionHistoryElement({
      type: 'question_history', questionBatchId: request.requestId, mode: 'blocking',
      status: 'answered', questions: request.questions,
    });
    // 只读过渡节点不含草稿或答案。标记区别于真正的 answered，保证快照能原位替换。
    preview.dataset.questionStatus = 'answered-preview';
    if (mount.historical) mount.historical.replaceWith(preview);
    else mount.bubble.insertBefore(preview, card.holder);
  }

  /** DOM 重绘时找回同一权威助手气泡；错误示范：拿最后一个气泡当作待答目标。 */
  function refreshMounts(): void {
    for (const card of inlineCards.values()) {
      const mount = deps.resolveInlineMount?.(card.request);
      if (card.shadowed?.element !== mount?.historical) {
        restoreHistorical(card);
        if (mount?.historical) {
          card.shadowed = { element: mount.historical, wasHidden: mount.historical.hidden };
          mount.historical.hidden = true;
        }
      }
      if (!mount) {
        if (card.holder.parentNode) card.holder.remove();
        reportInlineMount(card.request, false);
        continue;
      }
      const anchor = mount.historical?.parentNode === mount.bubble ? mount.historical : null;
      if (anchor) {
        if (card.holder.nextSibling !== anchor) mount.bubble.insertBefore(card.holder, anchor);
      } else if (card.holder.parentNode !== mount.bubble) {
        // 卡片属于消息正文，底栏必须始终排在所有分段之后。
        mount.bubble.insertBefore(card.holder, mount.bubble.querySelector('.msg-meta-bar'));
      }
      reportInlineMount(card.request, true);
    }
  }

  function render() {
    const requests = sessionId ? states.get(sessionId) || [] : [];
    const nextSignature = JSON.stringify([sessionId, requests, connected, confirmed, Array.from(operations), Array.from(errors)]);
    if (signature === nextSignature) return refreshMounts();
    signature = nextSignature;
    const previousInlineRequests = [...inlineCards.values()].map(card => card.request);
    for (const card of inlineCards.values()) {
      restoreHistorical(card);
      card.holder.remove();
    }
    inlineCards.clear();
    deps.root.replaceChildren();
    const visible = requests.filter(isLiveBlockingRequest);
    for (const request of visible) {
      const draft = drafts.get(request.requestId) || Object.create(null) as UserInputDraft;
      drafts.set(request.requestId, draft);
      const holder = request.assistantMessageId && deps.resolveInlineMount
        ? element('div', 'user-input-inline') : undefined;
      if (holder) {
        holder.dataset.liveQuestionBatchId = request.requestId;
        inlineCards.set(request.requestId, { request, holder });
      }
      const isCurrentMount = () => !holder || (inlineCards.get(request.requestId)?.holder === holder
        && holder.parentNode !== null && holder.parentNode === deps.resolveInlineMount?.(request)?.bubble);
      const target = holder ?? deps.root;
      target.append(createUserInputCard(request, draft, {
        connected, confirmed, operation: operations.get(request.requestId),
        expanded: expanded.get(request.requestId), setExpanded: value => expanded.set(request.requestId, value),
        onRenderError(error) {
          // 错误示范：记录 Error.message 可能把解析器附带的提问原文写入诊断。
          const name = error instanceof TypeError ? 'TypeError' : error instanceof Error ? 'Error' : 'UnknownError';
          const frames = error instanceof Error ? error.stack?.split('\n').filter(line => /^\s+at /.test(line)).slice(0, 8) : undefined;
          deps.diagnose?.('user-input:markdown-failed', { requestId: request.requestId, name, frames });
        },
        close() { if (isCurrentMount()) perform(request, 'stop'); },
        submit(answers) { if (isCurrentMount()) perform(request, 'answer', answers); },
      }));
      const error = errors.get(request.requestId);
      if (error && holder) holder.append(element('p', 'user-input-error', error));
    }
    for (const request of visible) {
      const error = errors.get(request.requestId);
      if (error && !inlineCards.has(request.requestId)) deps.root.append(element('p', 'user-input-error', error));
    }
    for (const request of previousInlineRequests) {
      if (inlineCards.has(request.requestId)) continue;
      reportInlineMount(request, false);
      inlineMountStates.delete(request.requestId);
    }
    refreshMounts();
    deps.root.hidden = visible.length === inlineCards.size;
    // 记录实际 DOM 更新后的状态；错误示范：输出整张 request 会泄露问题和秘密选项。
    deps.diagnose?.('user-input:render', { sessionId, connected, confirmed, hidden: deps.root.hidden,
      unmountedInlineRequestIds: [...inlineCards.values()].filter(card => !card.holder.parentNode)
        .map(card => card.request.requestId),
      requestIds: visible.map(request => request.requestId) });
  }

  /** 先占用再发送；错误示范：仅禁用新按钮，旧 DOM 闭包仍可重复作答或停止。 */
  function perform(request: UserInputRequest, operation: 'answer' | 'stop', answers?: UserInputAnswers) {
    const current = states.get(request.sessionId)?.find(value => value.requestId === request.requestId);
    if (!connected || !confirmed || sessionId !== request.sessionId || !current || current.status !== 'pending'
      || !isLiveBlockingRequest(current) || current.threadId !== request.threadId || current.turnId !== request.turnId
      || current.itemId !== request.itemId || operations.has(request.requestId)) return;
    operations.set(request.requestId, operation); errors.delete(request.requestId);
    const identity = { sessionId: request.sessionId, requestId: request.requestId };
    const sent = deps.send(operation === 'answer' ? { type: 'answer_user_input', ...identity, answers }
      : { type: 'stop_user_input', ...identity, threadId: request.threadId, turnId: request.turnId });
    if (!sent) {
      operations.delete(request.requestId); recheck.delete(request.requestId);
      errors.set(request.requestId, operation === 'answer' ? '连接不可用，答案尚未发送。' : '连接不可用，停止请求尚未发送。');
    }
    render();
  }

  function refresh() {
    if (sessionId && connected) deps.send({ type: 'get_user_input', sessionId });
  }
  return {
    refreshMounts,
    /** 切会话先清除可提交状态，再等独立权威回包；不信任页面旧缓存。 */
    activate(id: string | null) {
      if (sessionId === id) return;
      sessionId = id; confirmed = false; errors.clear(); render(); refresh();
    },
    connection(ready: boolean) {
      if (connected === ready) return;
      connected = ready; confirmed = false;
      if (!ready) for (const requestId of operations.keys()) recheck.add(requestId);
      render(); if (ready) refresh();
    },
    receive(id: string, requests: UserInputRequest[]) {
      deps.diagnose?.('user-input:received', { sessionId: id, currentSessionId: sessionId, connected,
        requests: requests.map(({ requestId, status }) => ({ requestId, status })) });
      const retainedIds = new Set(requests.map(request => request.requestId));
      const retire = (requestId: string, reason: string) => {
        if (!retired.has(requestId)) deps.diagnose?.('user-input:retired', { sessionId: id, requestId, reason });
        retired.add(requestId); drafts.delete(requestId); operations.delete(requestId);
        recheck.delete(requestId); expanded.delete(requestId); errors.delete(requestId);
      };
      for (const previous of states.get(id) || []) if (!retainedIds.has(previous.requestId)) retire(previous.requestId, 'authoritative-omission');
      for (const request of requests) if (!isLiveBlockingRequest(request)) {
        if (id === sessionId && request.status === 'answered' && !retired.has(request.requestId)) showConfirmedQuestion(request);
        retire(request.requestId, request.status);
      }
      const live = requests.filter(request => isLiveBlockingRequest(request) && !retired.has(request.requestId));
      states.set(id, live);
      // 只淘汰空会话；缓存容量不能证明待答问题失效，也不能据此删除未确认草稿。
      if (states.size > 32) {
        const oldest = Array.from(states.keys()).find(key => key !== sessionId && key !== id && !states.get(key)?.length);
        if (oldest) states.delete(oldest);
      }
      if (connected) for (const request of live) {
        // 只消费重连/失败后的首次权威核对；普通旧 pending 不能解除本地占用。
        if (recheck.delete(request.requestId) && request.status === 'pending') operations.delete(request.requestId);
      }
      if (id === sessionId) { confirmed = connected; render(); }
    },
    result(id: string, requestId: string, accepted: boolean, message?: string) {
      // 回执只能影响仍有效的同一问题，旧问题不能清掉新问题的错误或发送状态。
      if (!states.get(id)?.some(request => request.requestId === requestId) || retired.has(requestId) || !operations.has(requestId)) return;
      // accepted 只是命令已接收；失败也可能是结果未知，等服务紧跟的权威状态再决定是否允许重试。
      if (!accepted) recheck.add(requestId);
      if (accepted) errors.delete(requestId); else errors.set(requestId, message || '提交失败，请重试。');
      if (id === sessionId) render();
    },
    reset() { states.clear(); drafts.clear(); operations.clear(); recheck.clear(); expanded.clear(); retired.clear(); errors.clear(); connected = false; confirmed = false; signature = ''; render(); },
  };
}
