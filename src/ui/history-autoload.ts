import type { HistoryBannerStatus } from './history-banner';
import { HISTORY_AUTOLOAD_TOP_THRESHOLD_PX } from './chat/history-top-visible';

export { HISTORY_AUTOLOAD_TOP_THRESHOLD_PX } from './chat/history-top-visible';

export type HistoryBannerSyncReason = string;
export type HistoryBannerPreviousStatus = HistoryBannerStatus;
type ShouldAutoloadHistoryOptions = {
  historyPending: boolean;
  currentHistoryLoading: boolean;
  snapshotLoading?: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
};

export function shouldAutoloadHistory(options: ShouldAutoloadHistoryOptions): boolean {
  if (!options.historyPending || options.currentHistoryLoading || options.snapshotLoading) return false;
  if (!Number.isFinite(options.scrollHeight) || !Number.isFinite(options.clientHeight)) return false;
  const isScrollable = options.scrollHeight > (options.clientHeight + 1);
  if (!isScrollable) return true;
  return options.scrollTop <= HISTORY_AUTOLOAD_TOP_THRESHOLD_PX;
}

// complete 提示只在真实历史分页刚结束时出现；进入短会话或缓存会话不应误报“已加载全部历史”。
export function shouldShowCompleteHistoryBanner(options: {
  reason: HistoryBannerSyncReason;
  previousStatus: HistoryBannerPreviousStatus;
  historyPending: boolean;
}): boolean {
  if (options.historyPending) return false;
  if (options.reason !== 'session_history_chunk') return false;
  return options.previousStatus === 'loading' || options.previousStatus === 'progress';
}
