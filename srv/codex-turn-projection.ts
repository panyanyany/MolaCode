import { projectTurnModel } from './turn-model';
// Codex turn projection：按 turn boundary 把合并运行态拆成可持久化的 assistant 消息。

import type { RuntimeEntryLike } from './process-runner-types';
import { turnStartedAtIso } from './turn-timing';

type AssistantProjection = Record<string, any>;

export function buildCodexTurnAssistantMessages(entry: RuntimeEntryLike, now: string | number): AssistantProjection[] {
  const segments = Array.isArray(entry.segments) ? entry.segments : [];
  const starts = Array.from(new Set(
    (Array.isArray(entry.codexTurnSegmentStarts) ? entry.codexTurnSegmentStarts : [0])
      .map((value: unknown) => Number(value))
      .filter((value: number) => Number.isInteger(value) && value >= 0 && value <= segments.length),
  )).sort((left: number, right: number) => left - right);
  if (starts[0] !== 0) starts.unshift(0);
  const boundaries = starts.concat(segments.length);
  const messages: AssistantProjection[] = [];
  for (let index = 0; index < boundaries.length - 1; index += 1) {
    const turnSegments = segments.slice(boundaries[index], boundaries[index + 1]);
    const turnToolIds = new Set(turnSegments
      .filter((segment: any) => segment?.type === 'tool_call' && segment.id)
      .map((segment: any) => segment.id));
    const toolCalls = (Array.isArray(entry.toolCalls) ? entry.toolCalls : [])
      .filter((toolCall: any) => turnToolIds.has(toolCall?.id));
    const content = turnSegments
      .filter((segment: any) => segment?.type === 'text' && segment.phase !== 'process')
      .map((segment: any) => String(segment.text || ''))
      .join('');
    if (!content.trim() && toolCalls.length === 0 && turnSegments.length === 0) continue;
    messages.push({
      role: 'assistant',
      content,
      toolCalls,
      segments: turnSegments,
      ...projectTurnModel(entry),
      timestamp: entry.firstResponseAt || entry.lastAppendedAt || now,
      firstResponseAt: entry.firstResponseAt || null,
      lastAppendedAt: entry.lastAppendedAt || entry.firstResponseAt || null,
      turnStartedAt: turnStartedAtIso(entry),
    });
  }
  return messages.length > 0 ? messages : [{
    role: 'assistant',
    content: entry.fullText || '',
    toolCalls: entry.toolCalls,
    segments,
    ...projectTurnModel(entry),
    timestamp: entry.firstResponseAt || entry.lastAppendedAt || now,
    firstResponseAt: entry.firstResponseAt || null,
    lastAppendedAt: entry.lastAppendedAt || entry.firstResponseAt || null,
    turnStartedAt: turnStartedAtIso(entry),
  }];
}
