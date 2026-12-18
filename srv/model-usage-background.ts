import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { ModelUsageUpdate, QuotaResult, UsageAgent, UsageResult, UsageScope } from '../src/shared/model-usage';
import type { SessionRuntimeRef } from './session-sqlite-store';
import { readQuota } from './model-usage-quota';
import { selectIndexedUsage, usageIndexSchema, type UsageIndex, type UsageRoots } from './model-usage-index';
import { selectUsageRoots, type createUsageScanner } from './model-usage-service';

const emptyUsage = (): UsageResult => ({ rows: [], missing: 0, checkedAt: 0, errors: [] });
const emptyQuota = (agent: UsageAgent): QuotaResult => ({ agent, windows: [], checkedAt: 0 });
const rootsSchema = z.object({ codex: z.array(z.string()), agy: z.array(z.string()) });
const refSchema = z.object({ id: z.string(), projectId: z.string().nullable(), roots: rootsSchema });
const snapshotSchema = z.object({
  fallbackAt: z.object({ codex: z.number().optional(), agy: z.number().optional() }).optional(),
  version: z.literal(1), refs: z.array(refSchema).max(100_000), index: usageIndexSchema,
});
type CachedRef = { id: string; projectId: string | null; roots: UsageRoots };
type FallbackTimes = Partial<Record<UsageAgent, number>>;
const agents = ['codex', 'agy'] as const;
const usageInterval = 5 * 60_000;

/** 采集完成时一次性准备全部范围。项目内会话共享结果，HTTP 只按键取值。 */
function buildViews(refs: CachedRef[], index: UsageIndex, fallbackAt: FallbackTimes) {
  const sessions = new Map<string, UsageResult>();
  const projects = new Map<string, UsageResult>();
  const groups = new Map<string, UsageRoots>();
  const projectIds = new Map<string, string>();
  const project = (roots: UsageRoots) => {
    const result = selectIndexedUsage(index, roots);
    for (const agent of agents) {
      if (!roots[agent].length || !fallbackAt[agent]) continue;
      result.checkedAt = Math.min(result.checkedAt, fallbackAt[agent]);
      result.stale = true;
    }
    return result;
  };
  const all: UsageRoots = { codex: [], agy: [] };
  for (const ref of refs) {
    sessions.set(ref.id, project(ref.roots));
    for (const agent of agents) all[agent].push(...ref.roots[agent]);
    if (!ref.projectId) continue;
    projectIds.set(ref.id, ref.projectId);
    const roots = groups.get(ref.projectId) ?? { codex: [], agy: [] };
    for (const agent of agents) roots[agent].push(...ref.roots[agent]);
    groups.set(ref.projectId, roots);
  }
  for (const [id, roots] of groups) projects.set(id, project(roots));
  return { all: project(all), sessions, projectIds, projects };
}

interface Options {
  configDir?: string;
  listRefs: () => SessionRuntimeRef[];
  scanner: ReturnType<typeof createUsageScanner>;
  readQuota?: (agent: UsageAgent, signal?: AbortSignal) => Promise<QuotaResult>;
  now?: () => number;
  reportFailure?: (stage: string, error: unknown) => void;
  notifyUpdate?: (update: ModelUsageUpdate) => void;
}

/** 后台维护单份全局索引，HTTP 读取只在内存里按会话范围投影。 */
export function createModelUsageBackground(options: Options) {
  const now = options.now ?? Date.now;
  const quotaRead = options.readQuota ?? readQuota;
  const snapshotPath = options.configDir ? path.join(options.configDir, 'model-usage-snapshot-v1.json') : undefined;
  let refs: CachedRef[] = [];
  let index: UsageIndex | undefined;
  let usageStale = false;
  let initialUsageFailed = false;
  let fallbackAt: FallbackTimes = {};
  let views: ReturnType<typeof buildViews> | undefined;
  let usageTimer: NodeJS.Timeout | undefined;
  let quotaTimer: NodeJS.Timeout | undefined;
  let usageRunning = false;
  let closed = false;
  const quotaCache = new Map<UsageAgent, QuotaResult>([
    ['codex', { ...emptyQuota('codex'), pending: true }],
    ['agy', { ...emptyQuota('agy'), pending: true }],
  ]);
  const quotaControllers = new Map<UsageAgent, AbortController>();
  const quotaTasks = new Map<UsageAgent, Promise<void>>();
  let closePromise: Promise<void> | undefined;

  // 提交通知仅表示对应只读快照已变化；广播失败不能影响采集结果。
  function notifyUpdate(update: ModelUsageUpdate) {
    if (closed) return;
    try { options.notifyUpdate?.(update); } catch { /* 广播故障不污染快照状态。 */ }
  }

  // 只恢复会话/项目身份、原生根映射和经过 schema 验证的汇总索引。
  function restore() {
    if (!snapshotPath) return;
    try {
      const stat = fs.statSync(snapshotPath);
      if (stat.size > 64 * 1024 * 1024) return;
      const parsed = snapshotSchema.safeParse(JSON.parse(fs.readFileSync(snapshotPath, 'utf8')));
      if (!parsed.success) return;
      refs = parsed.data.refs as CachedRef[];
      index = parsed.data.index as UsageIndex;
      fallbackAt = parsed.data.fallbackAt ?? {};
      views = buildViews(refs, index, fallbackAt);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') options.reportFailure?.('snapshot-read', error);
      /* 首次启动或损坏缓存从后台重新扫描。 */
    }
  }

  function persist() {
    if (!snapshotPath || !index || closed) return;
    const temp = `${snapshotPath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
      fs.writeFileSync(temp, JSON.stringify({ version: 1, refs, index, fallbackAt }), { mode: 0o600 });
      fs.chmodSync(temp, 0o600);
      fs.renameSync(temp, snapshotPath);
      fs.chmodSync(snapshotPath, 0o600);
    } catch (error) {
      options.reportFailure?.('snapshot-write', error);
      try { fs.rmSync(temp, { force: true }); } catch { /* 落盘失败不影响内存缓存。 */ }
    }
  }

  restore();

  function refreshQuota(agent: UsageAgent): Promise<void> {
    if (closed) return Promise.resolve();
    const active = quotaTasks.get(agent);
    if (active) return active;
    const controller = new AbortController();
    quotaControllers.set(agent, controller);
    const task = (async () => {
      try {
        const result = await quotaRead(agent, controller.signal);
        if (closed) return;
        if (result.error || result.checkedAt <= 0) {
          const previous = quotaCache.get(agent)!;
          quotaCache.set(agent, previous.checkedAt > 0
            ? { ...previous, stale: true }
            : { ...emptyQuota(agent), pending: false, stale: true, error: result.error });
        } else {
          quotaCache.set(agent, { ...result, pending: false, stale: false });
        }
        notifyUpdate({ type: 'model_usage_updated', resource: 'quota', agent });
      } catch {
        if (closed) return;
        const previous = quotaCache.get(agent)!;
        quotaCache.set(agent, previous.checkedAt > 0
          ? { ...previous, stale: true }
          : { ...emptyQuota(agent), pending: false, stale: true });
        notifyUpdate({ type: 'model_usage_updated', resource: 'quota', agent });
      }
    })().finally(() => {
      quotaControllers.delete(agent);
      quotaTasks.delete(agent);
    });
    quotaTasks.set(agent, task);
    return task;
  }

  async function refreshUsage(): Promise<void> {
    if (closed || usageRunning) return;
    usageRunning = true;
    try {
      const latestRefs = options.listRefs();
      const mapped = latestRefs.map(ref => ({
        id: ref.id,
        projectId: ref.projectId,
        roots: selectUsageRoots([ref], ref.id) ?? { codex: [], agy: [] },
      }));
      const roots: UsageRoots = {
        codex: [...new Set(mapped.flatMap(ref => ref.roots.codex))].sort(),
        agy: [...new Set(mapped.flatMap(ref => ref.roots.agy))].sort(),
      };
      const next = await options.scanner.scan(roots);
      if (closed) return;
      for (const diagnostic of next.diagnostics ?? []) {
        options.reportFailure?.(diagnostic.stage, Object.assign(new Error(diagnostic.message), { name: diagnostic.name }));
      }
      const serializableIndex = { ...next };
      delete serializableIndex.diagnostics;
      const nextIndex = usageIndexSchema.parse(serializableIndex) as UsageIndex;
      // 父子索引不可用时，保留本轮读到的根，只从旧索引补回其可关联的后代。
      for (const root of nextIndex.agy.roots) {
        if (!nextIndex.agy.errorsByRoot[root]?.length) continue;
        const previous = index?.agy;
        const currentRoot = nextIndex.agy.nodes[root];
        const previousRoot = previous?.nodes[root];
        if (!previous || !previousRoot || !currentRoot) continue;
        // 双重故障产生的空节点保留错误与缺失标记，仅复用该根上一次的有效读数。
        if (currentRoot.errors.length && !currentRoot.rows.length) currentRoot.rows = previousRoot.rows;
        currentRoot.childIds = [...new Set([...currentRoot.childIds, ...previousRoot.childIds])];
        const queue = [...previousRoot.childIds];
        const seen = new Set<string>();
        while (queue.length) {
          const id = queue.shift()!;
          if (seen.has(id)) continue;
          seen.add(id);
          const oldNode = previous.nodes[id];
          if (!oldNode) continue;
          if (!nextIndex.agy.nodes[id]) nextIndex.agy.nodes[id] = oldNode;
          queue.push(...oldNode.childIds);
        }
      }
      // 某渠道的整个索引不可读时，只为该渠道沿用旧数据和原采集时间。
      const retained: FallbackTimes = {};
      for (const agent of agents) {
        const source = nextIndex[agent];
        if (!index || !source.roots.length || !source.roots.every(id => source.errorsByRoot[id]?.length)) continue;
        // AGY 索引失败但根读取成功属于部分成功；上面已经补入关联旧后代，保留新根读数。
        if (agent === 'agy' && source.roots.every(id => !!source.nodes[id])) continue;
        if (!index[agent].roots.some(id => source.roots.includes(id))) continue;
        nextIndex[agent] = index[agent];
        retained[agent] = fallbackAt[agent] ?? index.checkedAt;
      }
      // 完成全部汇总后同步切换，扫描中及失败时保留旧范围和旧数据。
      const nextViews = buildViews(mapped, nextIndex, retained);
      refs = mapped;
      index = nextIndex;
      fallbackAt = retained;
      views = nextViews;
      usageStale = false;
      persist();
      notifyUpdate({ type: 'model_usage_updated', resource: 'usage' });
    } catch (error) {
      options.reportFailure?.('scan', error);
      // 扫描失败保留上次成功的映射和索引，并将旧结果标记为 stale。
      if (!closed) {
        usageStale = true;
        if (!views) initialUsageFailed = true;
        notifyUpdate({ type: 'model_usage_updated', resource: 'usage' });
      }
    } finally {
      usageRunning = false;
    }
  }

  function getUsage(scope: UsageScope, sessionId: string): UsageResult {
    if (!views) return initialUsageFailed
      ? { checkedAt: 0, errors: ['用量统计暂不可用'], pending: false, rows: [], missing: 0 }
      : { ...emptyUsage(), pending: true };
    const projectId = scope === 'project' && views.projectIds.get(sessionId);
    const selected = scope === 'all' ? views.all
      : projectId ? views.projects.get(projectId) : views.sessions.get(sessionId);
    if (!selected) return { ...emptyUsage(), pending: true };
    return { ...selected, pending: false,
      stale: !!selected.stale || usageStale || now() - selected.checkedAt > usageInterval };
  }

  function start() {
    if (closed || usageTimer || quotaTimer) return;
    // 首次拉取异步启动；额度两个渠道互不等待，任一渠道失败不阻止另一方更新。
    void refreshUsage();
    void refreshQuota('codex');
    void refreshQuota('agy');
    usageTimer = setInterval(() => { void refreshUsage(); }, usageInterval);
    quotaTimer = setInterval(() => {
      void refreshQuota('codex');
      void refreshQuota('agy');
    }, 60_000);
    usageTimer.unref();
    quotaTimer.unref();
  }

  function getQuota(agent: UsageAgent): QuotaResult {
    return quotaCache.get(agent)!;
  }

  function close(): Promise<void> {
    if (closePromise) return closePromise;
    closed = true;
    if (usageTimer) clearInterval(usageTimer);
    if (quotaTimer) clearInterval(quotaTimer);
    usageTimer = undefined;
    quotaTimer = undefined;
    for (const controller of quotaControllers.values()) controller.abort();
    closePromise = (async () => {
      try { options.scanner.close(); }
      finally { await Promise.allSettled([...quotaTasks.values()]); }
    })();
    return closePromise;
  }

  return { start, close, getUsage, getQuota, refreshUsage, refreshQuota };
}
