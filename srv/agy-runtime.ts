import { setTurnModel } from './turn-model';
import type { RuntimeEntryLike } from './process-runner-types';

/** 从 ACP JSON 值中读取对象，兼容协议的可选字段。 */
export function acpRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

/** 实时和重放共用一次投影，沿用 assistant 身份及会话事件发送器。 */
export function projectAgyRuntimeEvent(entry: RuntimeEntryLike, event: Record<string, unknown>, sessionId: string): void {
  // 只使用该轮开始时 ACP 确认的模型，避免后来的会话设置改写历史。
  if (event.type === 'agy_model' && typeof event.model === 'string' && event.model) {
    setTurnModel(entry, 'confirmed', event.model, typeof event.displayModel === 'string' ? event.displayModel : event.model);
    return;
  }
  if (event.type !== 'agy_update') return;
  const update = acpRecord(event.update);
  const content = acpRecord(update.content);
  if (update.sessionUpdate === 'agent_message_chunk' && content.type === 'text' && typeof content.text === 'string' && content.text) {
    const text = content.text;
    const now = new Date().toISOString();
    entry.firstResponseAt ||= now;
    entry.lastAppendedAt = now;
    entry.fullText = (entry.fullText || '') + text;
    const lastSegment = entry.segments.at(-1);
    if (lastSegment?.type === 'text') lastSegment.text += text;
    else entry.segments.push({ type: 'text', text });
    entry.sendRuntimeMessage?.({ type: 'text_delta', sessionId, text });
    return;
  }

  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return;
  const id = update.toolCallId;
  if (typeof id !== 'string' || !id) return;
  let tool = entry.toolCalls.find((item: { id: string }) => item.id === id);
  if (!tool) {
    const name = typeof update.title === 'string' && update.title ? update.title : 'Antigravity';
    tool = { id, name, input: update.rawInput ?? {}, done: false, kind: update.kind ?? 'other' };
    entry.toolCalls.push(tool);
    entry.segments.push({ type: 'tool_call', ...tool });
    entry.sendRuntimeMessage?.({ type: 'tool_start', sessionId, toolUseId: id, name, input: tool.input, kind: tool.kind });
  }
  if (tool.done) return;
  const rawResult = update.rawOutput ?? update.content;
  const segment = entry.segments.find((item: { type: string; id?: string }) => item.type === 'tool_call' && item.id === id);
  const isTerminalUpdate = update.status === 'completed' || update.status === 'failed';
  if (rawResult != null) {
    tool.result = typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult);
    if (segment) segment.result = tool.result;
    // 仅在不会紧随发送 tool_end 的中间状态更新时单独推进 streamSeq，避免单次完成事件双重跳号。
    if (!isTerminalUpdate) entry.bumpStreamSeq?.();
  }
  if (!isTerminalUpdate) return;
  tool.done = true;
  tool.result ??= '';
  if (segment) Object.assign(segment, { done: true, result: tool.result });
  entry.sendRuntimeMessage?.({ type: 'tool_end', sessionId, toolUseId: id, result: tool.result ?? '', kind: tool.kind });
}

/** 回合已收尾但原生工具没有报告终态，保留已有输出并停止展示运行中。 */
export function settleUnconfirmedAgyTools(entry: RuntimeEntryLike): number {
  const ids = new Set<string>();
  // 错误示范：把 end_turn 当作命令退出，填入成功或虚构退出码。
  for (const tool of entry.toolCalls ?? []) {
    if (tool.done !== false) continue;
    ids.add(tool.id);
    Object.assign(tool, { done: true, meta: { ...tool.meta, status: 'result_unconfirmed' } });
  }
  for (const segment of entry.segments ?? []) {
    if (segment.type === 'tool_call' && ids.has(segment.id)) {
      Object.assign(segment, { done: true, meta: { ...segment.meta, status: 'result_unconfirmed' } });
    }
  }
  return ids.size;
}
