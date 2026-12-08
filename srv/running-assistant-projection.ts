import { projectTurnModel } from './turn-model';
import { turnStartedAtIso } from './turn-timing';
import type { RuntimeEntryLike } from './process-runner-types';

type RunningAssistantOverrides = Record<string, any>;

/** 读取运行条目的单调流式游标，确保 HTTP/WS 读侧口径完全一致。 */
export function normalizeEntryStreamSeq(entry: RuntimeEntryLike | Record<string, any> | null | undefined): number {
  const value = entry?.streamSeq;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

/** 投影运行态助手的共享身份与单调游标字段。 */
export function projectRunningAssistantIdentity(entry: RuntimeEntryLike | Record<string, any> | null | undefined) {
  return {
    messageId: entry?.assistantMessageId || null,
    assistantItemId: entry?.assistantItemId || null,
    turnId: entry?.codexTurnId || null,
    runtimeId: entry?.runtimeId || null,
    streamSeq: normalizeEntryStreamSeq(entry),
  };
}

/** 构建 HTTP 快照与 WS 会话广播共用的运行中 assistant 消息对象。 */
export function buildRunningAssistantMessage(
  entry: RuntimeEntryLike | Record<string, any> | null | undefined,
  overrides?: RunningAssistantOverrides,
) {
  const source = overrides || entry;
  const content = source?.fullText || '';
  const toolCalls = Array.isArray(source?.toolCalls) ? source.toolCalls : [];
  const segments = Array.isArray(source?.segments) ? source.segments : [];
  const firstResponseAt = source?.firstResponseAt || null;
  const lastAppendedAt = source?.lastAppendedAt || null;

  return {
    // HTTP 与 WS 必须携带同一运行态身份与单调游标，不能让权威加载退化为按文本猜测气泡。
    ...projectRunningAssistantIdentity(entry),
    role: 'assistant',
    content,
    toolCalls,
    segments,
    ...projectTurnModel(entry),
    // 运行态身份字段必须与 session-broadcast 的运行投影保持一致，避免不同传输通道状态漂移。
    status: 'streaming',
    timestamp: firstResponseAt || lastAppendedAt || null,
    firstResponseAt,
    lastAppendedAt,
    turnStartedAt: turnStartedAtIso(entry),
  };
}

/** 构建 WS `resume_generating` 恢复载荷，与快照共享同一身份、游标与时间口径。 */
export function buildResumeGeneratingPayload(
  sessionId: string,
  entry: RuntimeEntryLike | Record<string, any>,
) {
  return {
    type: 'resume_generating',
    sessionId,
    ...projectRunningAssistantIdentity(entry),
    text: entry.fullText || '',
    toolCalls: Array.isArray(entry.toolCalls) ? entry.toolCalls : [],
    segments: Array.isArray(entry.segments) ? entry.segments : [],
    status: 'streaming',
    timestamp: entry.firstResponseAt || entry.lastAppendedAt || null,
    firstResponseAt: entry.firstResponseAt || null,
    lastAppendedAt: entry.lastAppendedAt || null,
    turnStartedAt: turnStartedAtIso(entry),
  };
}
