/** 单调时钟上的低频超预算采样；每个实例有独立限频。 */
export function createSlowOperationBudget(thresholdMs = 16, cooldownMs = 2000) {
  let lastReportedAt = -Infinity;
  return (startedAt: number, endedAt: number): number | null => {
    const elapsed = endedAt - startedAt;
    if (!Number.isFinite(elapsed) || elapsed < thresholdMs || endedAt - lastReportedAt < cooldownMs) return null;
    lastReportedAt = endedAt;
    return Math.round(elapsed);
  };
}
