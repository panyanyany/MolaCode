import { openSummaryCache, flushSummaryCache } from './model-usage-cache';
import { parentPort, workerData } from 'node:worker_threads';
import { scanAgyUsageIndex } from './model-usage-agy';
import { scanCodexUsageIndex } from './model-usage-codex';
import { emptyUsageAgentIndex, type UsageIndex, type UsageRoots } from './model-usage-index';

export type { UsageRoots } from './model-usage-index';

/** 同步文件和 SQLite 读取留在工作线程；各渠道单独失败，不阻断另一渠道索引更新。 */
export function collectUsage(roots: UsageRoots): UsageIndex {
  const result: UsageIndex = { codex: emptyUsageAgentIndex(), agy: emptyUsageAgentIndex(), errors: [], checkedAt: 0 };
  const diagnostics: NonNullable<UsageIndex['diagnostics']> = [];
  for (const agent of ['codex', 'agy'] as const) {
    result[agent].roots = [...new Set(roots[agent].filter(id => typeof id === 'string' && id))];
    if (!result[agent].roots.length) continue;
    try {
      const scanned = agent === 'codex' ? scanCodexUsageIndex(result[agent].roots) : scanAgyUsageIndex(result[agent].roots);
      diagnostics.push(...(scanned.diagnostics ?? []));
      delete scanned.diagnostics;
      result[agent] = scanned;
    } catch (error) {
      diagnostics.push({
        stage: `scan-${agent}`,
        name: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : String(error),
      });
      const message = (agent === 'codex' ? 'Codex' : 'Antigravity') + ' 本地统计不可用';
      for (const id of result[agent].roots) result[agent].errorsByRoot[id] = [message];
    }
  }
  result.checkedAt = Date.now();
  if (diagnostics.length) result.diagnostics = diagnostics;
  return result;
}

openSummaryCache(workerData?.directory);
parentPort?.on('message', ({ key, roots }) => {
  const result = collectUsage(roots);
  flushSummaryCache();
  parentPort.postMessage({ key, result });
});
