import type { QuotaResult, QuotaWindow } from '../shared/model-usage';

/** 过期窗口不参与电池选择或面板预警。 */
export function isQuotaWindowEffective(window: QuotaWindow, now = Date.now()): boolean {
  return Number.isFinite(window.remainingPercent) && window.remainingPercent >= 0
    && window.remainingPercent <= 100 && !(window.resetsAt && window.resetsAt <= now);
}

/** 等待、首次失败和有历史读数的过期状态互斥，电池和面板共用。 */
export function quotaStatus(result: QuotaResult | undefined, now = Date.now()) {
  if (!result || result.pending) return 'pending';
  if (!result.checkedAt) return 'unavailable';
  if (result.error || result.stale || now - result.checkedAt > 90_000) return 'stale';
  return 'fresh';
}

/** 电池和面板共用小于 1% 的显示口径。 */
export function formatQuotaPercent(percent: number): string {
  return percent > 0 && percent < 1 ? '<1%' : `${Math.round(percent)}%`;
}

/** 按请求身份和 checkedAt 统一拒绝迟到响应；服务重启的 checkedAt=0 等待态仍可采纳。 */
export function shouldAcceptQuota(current: QuotaResult | undefined, incoming: QuotaResult): boolean {
  if (!current) return true;
  if (incoming.checkedAt === 0 && (incoming.pending || incoming.error)) return true;
  return incoming.checkedAt >= current.checkedAt;
}
