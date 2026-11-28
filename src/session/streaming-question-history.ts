import { questionHistorySegmentSchema } from '../shared/question-history';
import { sessionState } from '../state';
import type { AssistantSegment, ChatMessage } from '../ui/chat/types';
import { updateCachedSession } from './cache';

/** 以工具身份、活动身份或同阶段同格式的文字定位问答边界。 */
function sameAnchor(local: AssistantSegment, incoming: AssistantSegment): boolean {
  if (local.type === 'tool_call' && incoming.type === 'tool_call') return !!local.id && local.id === incoming.id;
  if (local.type === 'runtime_activity' && incoming.type === 'runtime_activity') return local.activityId === incoming.activityId;
  return local.type === 'text' && incoming.type === 'text' && local.phase === incoming.phase
    && local.format === incoming.format && typeof local.text === 'string' && !!incoming.text && local.text.startsWith(incoming.text);
}

/** 保留流式气泡期间只吸收同一助手的权威问答，保留快照之后的本地增量。 */
export function reconcileStreamingQuestions(sessionId: string, source: ChatMessage | undefined, mountedId?: string) {
  if (typeof source?.messageId !== 'string' || !source.messageId || source.role !== 'assistant' || source.status !== 'streaming'
    || !source.segments?.some(segment => segment?.type === 'question_history')) return;
  const messages = sessionState.sessionCache.get(sessionId)?.snapshot.messages;
  const target = messages?.[messages.length - 1];
  if (target?.role !== 'assistant' || target.status !== 'streaming'
    || (target.messageId || mountedId) !== source.messageId || !Array.isArray(target.segments)) return;

  const local = target.segments.slice();
  let changed = false;
  let cursor = 0;
  let splitOffset = 0;
  for (const segment of source.segments) {
    if (!segment) continue;
    if (segment.type !== 'question_history') {
      splitOffset = 0;
      for (let index = cursor; index < local.length; index++) {
        const anchor = local[index];
        if (!anchor || !sameAnchor(anchor, segment)) continue;
        if (anchor.type === 'text' && segment.type === 'text' && anchor.text.length > segment.text.length) {
          cursor = index;
          splitOffset = segment.text.length;
        } else {
          cursor = index + 1;
        }
        break;
      }
      continue;
    }
    const { data: question } = questionHistorySegmentSchema.safeParse(segment);
    if (!question) continue;
    // 只有遇到有效题面才拆段；晚到的快照可能只包含本地文字的前缀。
    const anchor = local[cursor];
    if (splitOffset && anchor?.type === 'text') {
      local.splice(cursor++, 1, { ...anchor, text: anchor.text.slice(0, splitOffset) },
        { ...anchor, text: anchor.text.slice(splitOffset) });
      changed = true;
      splitOffset = 0;
    }
    const index = local.findIndex(item => item?.type === 'question_history' && item.questionBatchId === question.questionBatchId);
    if (index === -1) {
      local.splice(cursor++, 0, question);
      changed = true;
    } else {
      const previous = local[index];
      if (previous.type === 'question_history' && previous.status !== question.status && question.status !== 'pending') {
        local[index] = question;
        changed = true;
      }
      if (index < cursor - 1) {
        // 修复旧缓存中落到前文之前的同批题面。
        const [record] = local.splice(index, 1);
        local.splice(cursor - 1, 0, record);
        changed = true;
      } else {
        cursor = index + 1;
      }
    }
  }
  // 未改变的快照沿用已验证的正文及 ETag。
  if (!changed) return;
  const updated = updateCachedSession(sessionId, snapshot => {
    snapshot.messages[snapshot.messages.length - 1].segments = local;
  });
  return updated?.messages[updated.messages.length - 1]?.segments;
}
