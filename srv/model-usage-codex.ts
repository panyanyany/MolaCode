import { getSummary, setSummary } from './model-usage-cache';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { UsageRow } from '../src/shared/model-usage';
import { emptyUsageAgentIndex, type IndexedAgentUsage } from './model-usage-index';

type Totals = { input: number; cached: number; output: number; reasoning: number };
type CachedRollout = {
  ino: number;
  mtimeMs: number;
  size: number;
  offset: number;
  pending: Buffer;
  skippingOversizedLine: boolean;
  relevantLine: boolean | null;
  model: string;
  previous: Totals;
  byModel: Map<string, Totals>;
};
type ThreadInfo = { id: string; rolloutPath: string; nickname: string; childIds: string[]; available: boolean };

const rolloutCache = new Map<string, CachedRollout>();
const MAX_RELEVANT_LINE_BYTES = 8 * 1024;
const LINE_TYPE_PREFIX_BYTES = 200;
const READ_CHUNK_BYTES = 128 * 1024;
const MAX_CACHED_ROLLOUTS = 2048;

function cacheRollout(filePath: string, cache: CachedRollout): void {
  rolloutCache.delete(filePath);
  rolloutCache.set(filePath, cache);
  while (rolloutCache.size > MAX_CACHED_ROLLOUTS) {
    const oldest = rolloutCache.keys().next().value;
    if (oldest === undefined) break;
    rolloutCache.delete(oldest);
  }
}

function emptyTotals(): Totals {
  return { input: 0, cached: 0, output: 0, reasoning: 0 };
}

function numberField(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function safeJson(line: Buffer): any {
  try { return JSON.parse(line.toString('utf8')); } catch { return null; }
}

function isUsageLine(prefix: Buffer): boolean {
  const text = prefix.toString('utf8');
  return /"type"\s*:\s*"turn_context"/.test(text)
    || (/(?:^|[,{])\s*"type"\s*:\s*"event_msg"/.test(text)
      && /"type"\s*:\s*"token_count"/.test(text));
}

function consumeLine(cache: CachedRollout, parts: Buffer[], byteLength: number): void {
  if (cache.skippingOversizedLine || byteLength === 0) return;
  const firstPart = parts[0] || Buffer.alloc(0);
  const prefix = firstPart.length >= LINE_TYPE_PREFIX_BYTES
    ? firstPart.subarray(0, LINE_TYPE_PREFIX_BYTES)
    : Buffer.concat(parts, Math.min(byteLength, LINE_TYPE_PREFIX_BYTES));
  const relevant = cache.relevantLine ?? isUsageLine(prefix);
  if (relevant && byteLength <= MAX_RELEVANT_LINE_BYTES) {
    addSnapshot(cache, safeJson(Buffer.concat(parts, byteLength)));
  }
  cache.pending = Buffer.alloc(0);
  cache.relevantLine = null;
}

function addSnapshot(cache: CachedRollout, record: any): void {
  if (record?.type === 'turn_context') {
    const model = record?.payload?.model;
    if (typeof model === 'string' && model.trim()) cache.model = model.trim();
    return;
  }
  if (record?.type !== 'event_msg' || record?.payload?.type !== 'token_count') return;
  const total = record?.payload?.info?.total_token_usage;
  if (!total || typeof total !== 'object') return;

  const next: Totals = {
    input: numberField(total.input_tokens),
    cached: numberField(total.cached_input_tokens),
    output: numberField(total.output_tokens),
    reasoning: numberField(total.reasoning_output_tokens),
  };
  const delta: Totals = emptyTotals();
  for (const key of Object.keys(next) as Array<keyof Totals>) {
    // Codex 上报的是累计快照；相同快照增量为零，计数回退时视为新计数段。
    delta[key] = next[key] >= cache.previous[key]
      ? next[key] - cache.previous[key]
      : next[key];
  }
  cache.previous = next;
  const model = cache.model || 'unknown';
  const bucket = cache.byModel.get(model) || emptyTotals();
  bucket.input += Math.max(0, delta.input - delta.cached);
  bucket.cached += delta.cached;
  bucket.output += delta.output;
  bucket.reasoning += delta.reasoning;
  cache.byModel.set(model, bucket);
}

function scanNewBytes(filePath: string, cache: CachedRollout): void {
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    while (cache.offset < cache.size) {
      const bytesRead = fs.readSync(fd, chunk, 0, Math.min(chunk.length, cache.size - cache.offset), cache.offset);
      if (!bytesRead) break;
      cache.offset += bytesRead;
      const data = chunk.subarray(0, bytesRead);
      let start = 0;
      while (start < data.length) {
        const newline = data.indexOf(0x0a, start);
        const end = newline === -1 ? data.length : newline;
        const segment = data.subarray(start, end);
        if (cache.skippingOversizedLine) {
          if (newline !== -1) {
            cache.skippingOversizedLine = false;
            cache.relevantLine = null;
            cache.pending = Buffer.alloc(0);
          }
        } else {
          const combinedSize = cache.pending.length + segment.length;
          const prefixParts = cache.pending.length ? [cache.pending, segment] : [segment];
          if (cache.relevantLine === null && combinedSize >= LINE_TYPE_PREFIX_BYTES) {
            const head = Buffer.concat(prefixParts, LINE_TYPE_PREFIX_BYTES);
            cache.relevantLine = isUsageLine(head);
          }
          const isRelevant = cache.relevantLine === true;
          const maxBytes = isRelevant ? MAX_RELEVANT_LINE_BYTES : LINE_TYPE_PREFIX_BYTES;
          if (combinedSize > maxBytes && newline === -1) {
            cache.pending = Buffer.alloc(0);
            cache.skippingOversizedLine = true;
          } else if (newline === -1) {
            cache.pending = Buffer.concat(prefixParts, combinedSize);
          } else {
            consumeLine(cache, prefixParts, combinedSize);
          }
        }
        if (newline === -1) break;
        start = newline + 1;
      }
    }
    cache.size = cache.offset;
    cache.mtimeMs = fs.statSync(filePath).mtimeMs;
  } finally {
    fs.closeSync(fd);
  }
}

function rolloutUsage(filePath: string): Map<string, Totals> | null {
  let stat: fs.Stats;
  try { stat = fs.statSync(filePath); } catch { return null; }
  if (!stat.isFile()) return null;
  const version = [stat.ino, stat.size, stat.mtimeMs].join(':');
  const summary = getSummary(filePath, version);
  if (summary) return summary;
  const existing = rolloutCache.get(filePath);
  const reset = !existing
    || existing.ino !== stat.ino
    || stat.size < existing.size
    || (stat.size === existing.size && stat.mtimeMs !== existing.mtimeMs);
  const cache: CachedRollout = reset ? {
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    size: 0,
    offset: 0,
    pending: Buffer.alloc(0),
    skippingOversizedLine: false,
    relevantLine: null,
    model: '',
    previous: emptyTotals(),
    byModel: new Map(),
  } : existing;
  if (stat.size !== cache.size || stat.mtimeMs !== cache.mtimeMs) {
    cache.size = stat.size;
    scanNewBytes(filePath, cache);
  }
  cacheRollout(filePath, cache);
  if (cache.size === stat.size && cache.mtimeMs === stat.mtimeMs && !cache.pending.length) {
    setSummary(filePath, version, cache.byModel);
  }
  return cache.byModel;
}

function isAllowedRollout(candidate: string, sessionsRoot: string): string | null {
  try {
    const realRoot = fs.realpathSync(sessionsRoot);
    const realFile = fs.realpathSync(candidate);
    const relative = path.relative(realRoot, realFile);
    if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) return null;
    if (!/^\d{4}[\\/]\d{2}[\\/]\d{2}[\\/]rollout-[^/\\]+\.jsonl$/.test(relative)) return null;
    return realFile;
  } catch { return null; }
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  // 表结构查询失败必须传播到渠道失败路径，不能伪装成空索引覆盖旧统计。
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(row => row.name));
}

function loadThreads(db: DatabaseSync, roots: string[]): ThreadInfo[] {
  const threadColumns = tableColumns(db, 'threads');
  if (!threadColumns.has('id') || !threadColumns.has('rollout_path')) throw new Error('Codex threads schema unavailable');
  const edgesColumns = tableColumns(db, 'thread_spawn_edges');
  const edgeReady = edgesColumns.has('parent_thread_id') && edgesColumns.has('child_thread_id');
  const getThread = db.prepare(`SELECT id, rollout_path${threadColumns.has('agent_nickname') ? ', agent_nickname' : ', NULL AS agent_nickname'}${threadColumns.has('agent_role') ? ', agent_role' : ', NULL AS agent_role'} FROM threads WHERE id = ?`);
  const getChildren = edgeReady
    ? db.prepare('SELECT child_thread_id FROM thread_spawn_edges WHERE parent_thread_id = ?')
    : null;
  const seen = new Set<string>();
  const threadRows = new Map<string, ThreadInfo>();
  const queue: Array<{ id: string; root: boolean }> = roots.map(id => ({ id, root: true }));
  while (queue.length) {
    const current = queue.shift()!;
    if (!current.id || seen.has(current.id)) continue;
    seen.add(current.id);
    const row = getThread.get(current.id) as any;
    // 即使父线程记录缺失也保留占位节点，以便沿原生边继续找可读子代理。
    threadRows.set(current.id, {
      id: row ? String(row.id) : current.id,
      rolloutPath: String(row?.rollout_path || ''),
      nickname: typeof row?.agent_nickname === 'string' ? row.agent_nickname.trim() : '',
      childIds: threadRows.get(current.id)?.childIds ?? [],
      available: !!row,
    });
    if (getChildren) {
      for (const child of getChildren.all(current.id) as Array<{ child_thread_id: string }>) {
        if (typeof child.child_thread_id === 'string') {
          const childId = child.child_thread_id;
          const parent = threadRows.get(current.id);
          if (parent && !parent.childIds.includes(childId)) parent.childIds.push(childId);
          queue.push({ id: childId, root: false });
        }
      }
    }
  }
  return [...threadRows.values()];
}

/** 单次打开 Codex 数据库，读取所有传入根的并集子树并为每个线程只解析一次 rollout。 */
export function scanCodexUsageIndex(roots: string[], home?: string): IndexedAgentUsage {
  const index = emptyUsageAgentIndex();
  index.roots = [...new Set(roots.filter(id => typeof id === 'string' && id))];
  if (!index.roots.length) return index;
  const codexHome = path.resolve(home || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  const dbPath = path.join(codexHome, 'state_5.sqlite');
  const sessionsRoot = path.join(codexHome, 'sessions');
  let db: DatabaseSync;
  try { db = new DatabaseSync(dbPath, { open: true, readOnly: true }); }
  catch (error) {
    for (const id of index.roots) index.errorsByRoot[id] = ['Codex 本地统计不可用'];
    index.diagnostics = [{ stage: 'scan-codex-open', name: error instanceof Error ? error.name : 'UnknownError', message: error instanceof Error ? error.message : String(error) }];
    return index;
  }
  try {
    const threads = loadThreads(db, index.roots);
    for (const thread of threads) {
      const raw = path.isAbsolute(thread.rolloutPath) ? thread.rolloutPath : path.resolve(codexHome, thread.rolloutPath);
      const safePath = isAllowedRollout(raw, sessionsRoot);
      let usage: Map<string, Totals> | null = null;
      let errors: string[] = [];
      try { usage = safePath ? rolloutUsage(safePath) : null; }
      catch {
        if (safePath) rolloutCache.delete(safePath);
        errors = ['Codex rollout 统计不可用'];
      }
      const rows: UsageRow[] = [];
      if (usage) for (const [model, totals] of usage) {
        if (totals.input + totals.cached + totals.output + totals.reasoning <= 0) continue;
        rows.push({ agent: 'codex', id: thread.id, name: thread.nickname, role: 'child', model, ...totals });
      }
      index.nodes[thread.id] = { id: thread.id, childIds: thread.childIds, rows, missing: !thread.available || !usage || rows.length === 0, errors };
    }
    return index;
  } finally { db.close(); }
}
