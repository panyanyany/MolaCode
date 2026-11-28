import { connectionState, composeState, sessionState } from '../../src/state';
import { renderAssistantSegments } from '../../src/ui/chat/assistant-segments';
import { appendToolCall, updateToolCall } from '../../src/ui/chat/tool-calls';
import { setupMessageHandlers, handleServerMessage } from '../../src/ws/handlers';

/** 复用真实消息分发与工具渲染；仅替换与图片无关的输入区和网络连接副作用。 */
function prepareStream(sessionId: string): void {
  Object.assign(sessionState, { currentSessionId: sessionId, currentAgent: 'codex' });
  connectionState.authToken = 'fixture-token';
  composeState.isGenerating = true;
  composeState.pendingText = '';
  composeState.activeToolCalls.clear();
  const bubble = document.querySelector('.msg-bubble')!;
  bubble.replaceChildren();
  setupMessageHandlers({ sessionState, composeState, appendToolCall, updateToolCall,
    updateStreamingAssistantMeta() {}, markStreamingProcessTextSegments() {}, flushRender() {},
    renderStreamingSegments: segments => renderAssistantSegments(bubble, { segments }),
    setCurrentSessionRunningState: running => { sessionState.currentSessionRunning = running; },
    renderComposerRunState() {}, sendBtn: { hidden: false }, abortBtn: { hidden: false },
  } as Parameters<typeof setupMessageHandlers>[0]);
}

/** 使用真实历史及流式入口；测试页面不连接生产 WebSocket 或发起 Agent 请求。 */
export function history(sessionId: string, toolId: string): void {
  Object.assign(sessionState, { currentSessionId: sessionId, currentAgent: 'codex' });
  connectionState.authToken = 'fixture-token';
  composeState.activeToolCalls.clear();
  const bubble = document.querySelector('.msg-bubble');
  renderAssistantSegments(bubble, { segments: [
    ...Array.from({ length: 3 }, (_, index) => ({ type: 'tool_call' as const, id: `shell-${index}`, name: 'Shell', kind: 'command_execution', done: true })),
    { type: 'tool_call', id: toolId, name: 'imageGeneration', kind: 'imageGeneration', done: true,
      result: '{"__truncated":true,"preview":"lost image bytes"}', meta: { status: 'completed' } },
  ] });
}

export function stream(sessionId: string, toolId: string): void {
  prepareStream(sessionId);
  const add = (id: string, kind: string) => {
    handleServerMessage({ type: 'tool_start', sessionId, toolUseId: id, kind, name: kind, input: {} });
  };
  for (let index = 0; index < 3; index++) add(`before-${index}`, 'command_execution');
  add(toolId, 'imageGeneration');
  handleServerMessage({ type: 'tool_end', sessionId, toolUseId: toolId, result: '{}', meta: { status: 'completed' } });
  for (let index = 0; index < 3; index++) add(`after-${index}`, 'command_execution');
}

/** 两种恢复载荷都经过真实入口，再接收完成事件，覆盖恢复后更新卡片的身份传递。 */
export function resume(sessionId: string, toolId: string, source: 'segments' | 'toolCalls'): void {
  prepareStream(sessionId);
  const tool = { id: toolId, name: 'imageGeneration', kind: 'imageGeneration', input: {}, done: false };
  handleServerMessage({ type: 'resume_generating', sessionId, runtimeId: 'fixture-runtime',
    [source]: [source === 'segments' ? { type: 'tool_call', ...tool } : tool] });
  handleServerMessage({ type: 'tool_end', sessionId, toolUseId: toolId, result: '{}', meta: { status: 'completed' } });
}

export function clear(): void { document.querySelector('.msg-bubble')!.replaceChildren(); }
