import type { QuotaResult, QuotaWindow } from '../shared/model-usage';

export const QUOTA_STALE_AFTER_MS = 90_000;
export const QUOTA_UNAVAILABLE_AFTER_MS = 300_000;

/** 过期窗口不参与电池选择或面板预警。 */
export function isQuotaWindowEffective(window: QuotaWindow, now = Date.now()): boolean {
  return Number.isFinite(window.remainingPercent) && window.remainingPercent >= 0
    && window.remainingPercent <= 100 && !(window.resetsAt && window.resetsAt <= now);
}

/** 等待、首次失败和有历史读数的过期状态互斥，电池和面板共用。 */
export function quotaStatus(result: QuotaResult | undefined, now = Date.now()) {
  if (!result) return 'pending';
  if (result.pending && !result.checkedAt) return 'pending';
  if (!result.checkedAt) return 'unavailable';
  if (now - result.checkedAt > QUOTA_UNAVAILABLE_AFTER_MS) return 'unavailable';
  if (result.error || result.stale || now - result.checkedAt > QUOTA_STALE_AFTER_MS) return 'stale';
  return 'fresh';
}

/** 电池和面板共用小于 1% 的显示口径。 */
export function formatQuotaPercent(percent: number): string {
  return percent > 0 && percent < 1 ? '<1%' : `${Math.round(percent)}%`;
}
