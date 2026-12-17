import { z } from 'zod';
import type { UsageAgent, UsageResult, UsageRow } from '../src/shared/model-usage';

export type UsageRoots = { codex: string[]; agy: string[] };

export interface IndexedUsageNode {
  id: string;
  childIds: string[];
  rows: UsageRow[];
  missing: boolean;
  errors: string[];
}

export interface IndexedAgentUsage {
  roots: string[];
  nodes: Record<string, IndexedUsageNode>;
  errorsByRoot: Record<string, string[]>;
  /** 仅扫描线程内部诊断，投影与持久化前由 worker 移除。 */
  diagnostics?: Array<{ stage: string; name: string; message: string }>;
}

export interface UsageIndex {
  checkedAt: number;
  errors: string[];
  codex: IndexedAgentUsage;
  agy: IndexedAgentUsage;
  /** 仅工作线程到后台的内部诊断，后台消费后不会进入快照或 HTTP。 */
  diagnostics?: Array<{ stage: string; name: string; message: string }>;
}

const usageRowSchema = z.object({
  agent: z.enum(['codex', 'agy']), id: z.string(), name: z.string(), role: z.enum(['main', 'child']),
  model: z.string(), input: z.number().finite(), cached: z.number().finite(), output: z.number().finite(), reasoning: z.number().finite(),
}).strict();
const indexedNodeSchema = z.object({
  id: z.string(), childIds: z.array(z.string()), rows: z.array(usageRowSchema), missing: z.boolean(), errors: z.array(z.string()),
}).strict();
const agentIndexSchema = z.object({
  roots: z.array(z.string()), nodes: z.record(indexedNodeSchema), errorsByRoot: z.record(z.array(z.string())),
}).strict();

/** 用 zod 限定后台缓存内容为可序列化的统计数据，不允许写入原生路径或正文。 */
export const usageIndexSchema = z.object({
  checkedAt: z.number().finite(), errors: z.array(z.string()), codex: agentIndexSchema, agy: agentIndexSchema,
}).strict();

const emptyAgent = (): IndexedAgentUsage => ({ roots: [], nodes: {}, errorsByRoot: {} });

/** 按所选根遍历已索引子树；交叉引用只输出一次，并按当前范围重新判断主代理角色。 */
export function selectIndexedUsage(index: UsageIndex, roots: UsageRoots): UsageResult {
  const result: UsageResult = { rows: [], missing: 0, errors: [...index.errors], checkedAt: index.checkedAt };
  for (const agent of ['codex', 'agy'] as const satisfies UsageAgent[]) {
    const source = index[agent];
    const selectedRoots = [...new Set(roots[agent].filter(id => typeof id === 'string' && id.length > 0))];
    const rootSet = new Set(selectedRoots);
    const seen = new Set<string>();
    const queue = [...selectedRoots];
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const id = queue[cursor];
      if (seen.has(id)) continue;
      seen.add(id);
      const node = source.nodes[id];
      if (!node) {
        result.missing++;
        continue;
      }
      if (node.missing || !node.rows.length) result.missing++;
      result.errors.push(...node.errors);
      for (const row of node.rows) {
        const role = rootSet.has(id) ? 'main' : 'child';
        result.rows.push({ ...row, role, name: row.name || (role === 'main' ? '主代理' : '子代理') });
      }
      queue.push(...node.childIds);
    }
    for (const id of selectedRoots) {
      const rootErrors = source.errorsByRoot[id] ?? [];
      result.errors.push(...rootErrors);
      if (rootErrors.length) result.stale = true;
    }
  }
  result.errors = [...new Set(result.errors)];
  return result;
}

export function emptyUsageAgentIndex(): IndexedAgentUsage { return emptyAgent(); }
