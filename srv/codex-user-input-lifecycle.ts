import type { UserInputRequest } from '../src/shared/user-input';
import { collectFailedUserInputDetails, type FailedUserInputDetails } from './codex-user-input-failure';

export type InputCompletion = 'success' | 'failed' | 'resolved';
export type InputFailureSource = 'rpc-resolved' | 'tool-completed' | 'turn-completed';
export type InputFailureContext = { source: InputFailureSource; reason: 'wait-ended' | 'answer-failed'; details: FailedUserInputDetails };

/** 明确失败优先于成功标记；只有真正完成且 success=true 才证明动态答案已消费。 */
export function classifyInputCompletion(item: { status?: unknown; success?: unknown }): InputCompletion {
  if (item.success === false || item.status === 'failed' || item.status === 'cancelled') return 'failed';
  return item.status === 'completed' && item.success === true ? 'success' : 'resolved';
}

/** 一次故障停止整轮：逐请求校验容量，不能把所有问题压成八条或带入答案。 */
export function collectInputFailure(current: UserInputRequest[], triggering: UserInputRequest[], turnId: string,
  source: InputFailureSource): InputFailureContext | undefined {
  if (current.some(request => request.turnId === turnId && request.status === 'stopping')) return;
  const affected = new Map(triggering.filter(request => request.turnId === turnId).map(request => [request.requestId, request]));
  for (const request of current) {
    if (request.turnId === turnId && (request.status === 'pending' || request.status === 'submitting') && !affected.has(request.requestId)) {
      affected.set(request.requestId, request);
    }
  }
  const batches = [...affected.values()].flatMap(request => collectFailedUserInputDetails(request.questions).batches);
  const reason = triggering.some(request => request.status === 'submitting' || request.status === 'answered') ? 'answer-failed' : 'wait-ended';
  return { source, reason, details: { reason, batches } };
}
