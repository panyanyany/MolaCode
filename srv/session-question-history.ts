import { createQuestionHistorySegment, questionHistorySegmentSchema, type QuestionHistorySegment } from '../src/shared/question-history';
import { isUserInputActive, type UserInputRequest } from '../src/shared/user-input';
import type { RuntimeEntryLike } from './process-runner-types';

type RuntimeQuestions = { candidates: Map<string, QuestionHistorySegment>; turnIds: Map<string, string> };

// 暂存已脱敏的提交候选，只在原 RPC 确认后公开；历史仍只有助手消息分段一份。
const runtimeQuestions = new WeakMap<RuntimeEntryLike, RuntimeQuestions>();

function trackedQuestions(entry: RuntimeEntryLike): RuntimeQuestions {
  const tracked = runtimeQuestions.get(entry);
  if (tracked) return tracked;
  const questions: RuntimeQuestions = { candidates: new Map(), turnIds: new Map() };
  runtimeQuestions.set(entry, questions);
  return questions;
}

function belongsToTurn(request: UserInputRequest, entry: RuntimeEntryLike): boolean {
  return request.replyMode === 'native' && request.isBlocking && request.sessionId === entry.sessionId
    && request.turnId === entry.codexTurnId;
}

/** 生效的助手身份来自原运行条目，不能用最近一次 UI 渲染推断。 */
export function attachQuestionAssistantIdentity(request: UserInputRequest, entry?: RuntimeEntryLike): UserInputRequest {
  if (!entry || !belongsToTurn(request, entry) || !isUserInputActive(request)
    || typeof entry.assistantMessageId !== 'string' || !entry.assistantMessageId) return request;
  return { ...request, assistantMessageId: entry.assistantMessageId };
}

/** 先暂存脱敏候选，写失败可回滚，其他设备的重复提交不能覆盖它。 */
export function stageQuestionAnswer(
  entry: RuntimeEntryLike, request: UserInputRequest, answers: unknown,
): (() => void) | undefined {
  if (!belongsToTurn(request, entry) || request.status !== 'pending') return;
  const candidate = createQuestionHistorySegment({
    questionBatchId: request.requestId, mode: 'blocking', status: 'answered', questions: request.questions, answers,
  });
  const { candidates } = trackedQuestions(entry);
  candidates.set(request.requestId, candidate);
  return () => {
    if (candidates.get(request.requestId) === candidate) candidates.delete(request.requestId);
  };
}

/** 将当前任务的问题插在助手的现有段落中，原位置随流式回复保留。 */
export function projectBlockingQuestionHistory(entry: RuntimeEntryLike, requests: UserInputRequest[]): boolean {
  let changed = false;
  const tracked = trackedQuestions(entry);
  const segments: any[] = entry.segments ?? (entry.segments = []);
  for (const request of requests) {
    if (!belongsToTurn(request, entry)) continue;
    const id = request.requestId;
    const index = segments.findIndex(segment => segment?.type === 'question_history' && segment.questionBatchId === id);
    const existing: QuestionHistorySegment | undefined = index >= 0 ? segments[index] : undefined;
    const answer = request.status === 'answered'
      ? tracked.candidates.get(id) ?? (existing?.status === 'answered' ? existing : undefined)
      : undefined;
    if (!isUserInputActive(request)) tracked.candidates.delete(id);
    const status = answer ? 'answered' : isUserInputActive(request) ? 'pending' : 'unanswered';
    if (existing?.status === status) continue;
    const segment = answer ?? createQuestionHistorySegment({
      questionBatchId: id, mode: 'blocking', status, questions: request.questions,
    });
    tracked.turnIds.set(id, request.turnId);
    if (index >= 0) segments[index] = segment;
    else segments.push(segment);
    changed = true;
  }
  // 阻塞问答段落插入或状态变更时推进 streamSeq，保证快照对账立刻同步最新问答卡片。
  if (changed) entry.bumpStreamSeq?.();
  return changed;
}

/** 退出后只有已确认中断的当前回合标为 stopped；早先回合和失败仍保留真实状态。 */
export function settleBlockingQuestionHistory(entry: RuntimeEntryLike, stopped: boolean): boolean {
  const tracked = runtimeQuestions.get(entry);
  runtimeQuestions.delete(entry);
  let found = false;
  for (const [index, segment] of (entry.segments ?? []).entries()) {
    if (segment?.type !== 'question_history' || segment.mode !== 'blocking') continue;
    found = true;
    if (segment.status === 'answered') continue;
    const interrupted = stopped && tracked?.turnIds.get(segment.questionBatchId) === entry.codexTurnId;
    entry.segments[index] = { ...segment, status: interrupted ? 'stopped' : 'unanswered' };
  }
  return found;
}

export function collectClosingQuestionHistory(entry: RuntimeEntryLike): QuestionHistorySegment[] {
  if (!Array.isArray(entry.closingQuestionHistory)) return [];
  const seen = new Set<string>();
  const result: QuestionHistorySegment[] = [];
  for (const segment of entry.closingQuestionHistory) {
    const parsed = questionHistorySegmentSchema.safeParse(segment);
    if (!parsed.success || parsed.data.mode !== 'closing' || seen.has(parsed.data.questionBatchId)) continue;
    seen.add(parsed.data.questionBatchId);
    result.push(parsed.data);
  }
  return result;
}
