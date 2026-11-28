export const HISTORY_AUTOLOAD_TOP_THRESHOLD_PX = 8;
export const HISTORY_USER_SCROLL_INTENT_TTL_MS = 1200;

export type HistoryTopVisibleDecision = {
  dispatch: boolean;
  reason: 'user_scroll' | 'below_threshold' | 'no_unconsumed_user_intent';
};

// 只有新的用户滚动意图才能触发一页更早历史，程序化滚动不能冒充用户操作。
export function decideHistoryTopVisibleDispatch(input: {
  scrollTop: number;
  userIntentGeneration: number;
  consumedIntentGeneration: number;
  userIntentExpiresAt: number;
  now: number;
}): HistoryTopVisibleDecision {
  if (input.scrollTop > HISTORY_AUTOLOAD_TOP_THRESHOLD_PX) {
    return { dispatch: false, reason: 'below_threshold' };
  }
  if (
    input.userIntentGeneration <= input.consumedIntentGeneration
    || input.now > input.userIntentExpiresAt
  ) {
    return { dispatch: false, reason: 'no_unconsumed_user_intent' };
  }
  return { dispatch: true, reason: 'user_scroll' };
}
