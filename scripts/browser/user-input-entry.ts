import { composeState, connectionState, sessionState } from '../../src/state';
import { setupSessionUserInput } from '../../src/ui/session-user-input';
import { handleServerMessage, setupMessageHandlers, type MessageHandlerDeps } from '../../src/ws/handlers';
import { buildMsgElement } from '../../src/ui/chat/message-renderer';
import { appendStreamingTextSegment, flushRender, renderStreamingSegments } from '../../src/ui/chat/streaming';

// 隔离站复用生产问答装配、消息分发和 WebSocket 发送，不连接真实会话或 Agent。
document.getElementById('app')!.hidden = false;
document.getElementById('login-overlay')!.hidden = true;
sessionState.currentSessionId = 'fixture-session';
connectionState.authToken = 'user-input-fixture';
const ws = new WebSocket(`ws://${location.host}`);
connectionState.ws = ws;
setupSessionUserInput();
ws.onopen = () => ws.send(JSON.stringify({ type: 'fixture_focus', sessionId: sessionState.currentSessionId }));
let currentQuestion: { requestId: string } | undefined;
ws.onmessage = event => {
  const message = JSON.parse(String(event.data));
  if (message.type === 'fixture_inline_bubble' && message.sessionId === sessionState.currentSessionId) {
    const messages = document.getElementById('messages')!;
    const node = buildMsgElement({ role: 'assistant', content: '夹具活气泡', messageId: message.messageId });
    node.id = 'streaming-msg';
    node.dataset.sessionId = message.sessionId;
    node.dataset.freshStreamingPlaceholder = 'true';
    messages.dataset.renderSessionId = message.sessionId;
    messages.replaceChildren(node);
    return;
  }
  if (message.type === 'fixture_inline_snapshot') {
    document.dispatchEvent(new CustomEvent('webcoding-session-snapshot-applied', { detail: message.detail.snapshot }));
    return;
  }
  if (message.type === 'user_input_state') currentQuestion = message.requests.find((request: any) => request.status === 'pending') || currentQuestion;
  handleServerMessage(message);
};
(window as any).userInputFixture = {
  ready: () => ws.readyState === WebSocket.OPEN,
  command(type: string) { ws.send(JSON.stringify({ type, sessionId: sessionState.currentSessionId })); },
  // 只验证存储正文的生产渲染，不把失败记录伪装成仍有效的问答请求。
  async restoreMessages() {
    const evidence = await (await fetch('/evidence')).json();
    const stored = evidence.website.stored.find((session: any) => session.id === sessionState.currentSessionId);
    document.getElementById('messages')!.replaceChildren(...stored.messages.map(buildMsgElement));
  },
  // 即使无会话缓存也走生产实时消息处理，验证此前待刷新的正文先落入独立分段。
  replayLiveFailure(prefix: string, notice: string) {
    const sessionId = sessionState.currentSessionId;
    const message = buildMsgElement({ role: 'assistant', content: '' });
    message.id = 'streaming-msg';
    document.getElementById('messages')!.replaceChildren(message);
    setupMessageHandlers({ sessionState, composeState, appendStreamingTextSegment, recordStreamingDeltaMetrics() {},
      scheduleRender() {} } as unknown as MessageHandlerDeps);
    composeState.isGenerating = true;
    composeState.pendingText = '';
    try {
      handleServerMessage({ type: 'text_delta', sessionId, text: prefix });
      handleServerMessage({ type: 'text_delta', sessionId, text: notice, separateTextSegment: true });
    } finally {
      composeState.isGenerating = false;
      message.removeAttribute('id');
    }
  },
  appendReplyChunks(chunks: string[]) {
    // 每块触发一次正式刷新，复现已答题面下方的流式续写。
    for (const chunk of chunks) {
      composeState.pendingText += chunk;
      flushRender();
    }
  },
  redrawPendingHistory(text: string) {
    // 模拟已答回执先到、分段仍为 pending 的短窗口。
    if (!currentQuestion) throw new Error('缺少当前题组');
    renderStreamingSegments([
      { type: 'question_history', questionBatchId: currentQuestion.requestId, mode: 'blocking', status: 'pending',
        questions: [{ id: 'style', header: '风格', question: '选择风格？' }] },
      { type: 'text', text },
    ]);
  },
  // 只重投服务端真实公开身份，验证另一设备的迟到作答不能越过停止占用。
  replayAnswer() { ws.send(JSON.stringify({ type: 'answer_user_input', sessionId: sessionState.currentSessionId,
    requestId: currentQuestion?.requestId, answers: { style: { answers: ['竞争答案'] } } })); },
  switchSession(sessionId: string) {
    sessionState.currentSessionId = sessionId;
    ws.send(JSON.stringify({ type: 'fixture_focus', sessionId }));
  },
};
