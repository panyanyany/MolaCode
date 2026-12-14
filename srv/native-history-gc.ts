import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getNativeHistoryPolicyKind, validateNativeHistoryTargets } from './agent-history';
import type { SessionLike } from './process-runner-types';
import type { NativeHistoryTarget } from './session-history-targets';

const DEFAULT_BASE_RETRY_DELAY_MS = 30_000;
const MAX_RETRY_DELAY_MS = 30 * 60_000;
const DEFAULT_MAX_ATTEMPTS = 10;

export interface PendingNativeDeletion {
  id: string;
  sessionId: string;
  agent: string;
  nativeId: string;
  attempts: number;
  nextRetryAt: number;
  lastError: string | null;
  createdAt: number;
}

export interface NativeHistoryGcDrainResult {
  deleted: number;
  pending: number;
  failed: Array<{ agent: string; id: string; message: string }>;
}

export interface NativeHistoryGcDeps {
  sessionsDir: string;
  deleteNativeHistory(session: SessionLike, targets: NativeHistoryTarget[]): Promise<void>;
  now?: () => number;
  baseRetryDelayMs?: number;
  maxAttempts?: number;
  onError?: (entry: { sessionId: string; agent: string; nativeId: string; attempts: number; abandoned?: boolean }, error: unknown) => void;
}

function parseSessionContext(raw: unknown, sessionId: string): SessionLike {
  try {
    const parsed: unknown = JSON.parse(String(raw || '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { id: sessionId, ...(parsed as Record<string, unknown>) };
    }
  } catch {
    // 损坏上下文回退最小 sessionId，尽力完成删除。
  }
  return { id: sessionId };
}

/** 持久化 Outbox 异步回收队列：把原生记录删除与会话上下文重置解耦，支持失败退避、上限止损与重启恢复。 */
export function createNativeHistoryGc(deps: NativeHistoryGcDeps) {
  const now = deps.now ?? Date.now;
  const baseRetryDelayMs = deps.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
  const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const resolveDbPath = () => (deps.sessionsDir ? join(deps.sessionsDir, 'native-history-gc.sqlite') : '');
  let connection: DatabaseSync | undefined;
  let closed = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let activeDrain: Promise<void> | undefined;

  function open(): DatabaseSync {
    if (connection) return connection;
    const dbPath = resolveDbPath();
    if (!dbPath) throw new Error('缺少 sessionsDir，无法打开原生历史回收队列');
    mkdirSync(deps.sessionsDir, { recursive: true });
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        PRAGMA busy_timeout = 1000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS pending_native_deletions (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          agent TEXT NOT NULL,
          native_id TEXT NOT NULL,
          session_context TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_retry_at INTEGER NOT NULL,
          last_error TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS pending_native_deletions_retry ON pending_native_deletions(next_retry_at);
      `);
      connection = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  function clearRetryTimer() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  }

  function closeConnectionIfIdle() {
    if (!closed || activeDrain || !connection) return;
    connection.close();
    connection = undefined;
  }

  function scheduleBackgroundDrain(options: { force?: boolean; sessionId?: string } = {}) {
    void drain(options).catch(error => {
      if (!closed) {
        deps.onError?.({ sessionId: options.sessionId || '', agent: 'gc', nativeId: '', attempts: 0 }, error);
      }
    });
  }

  function scheduleNextRetry() {
    clearRetryTimer();
    if (closed || !connection) return;
    const row = connection
      .prepare('SELECT MIN(next_retry_at) AS next_at FROM pending_native_deletions WHERE attempts < ?')
      .get(maxAttempts) as { next_at?: number | null } | undefined;
    if (row?.next_at == null) return;
    const delay = Math.max(100, Number(row.next_at) - now());
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      scheduleBackgroundDrain();
    }, delay);
    retryTimer.unref?.();
  }

  /** 将待删除的原生目标原子写入 Outbox；先校验合法性，显式 detach 策略（如 relay）不入队。 */
  function enqueue(session: SessionLike, targets: NativeHistoryTarget[]): number {
    if (closed) throw new Error('原生历史回收队列已关闭');
    validateNativeHistoryTargets(targets);
    const actionable = targets.filter(target => getNativeHistoryPolicyKind(target.agent) === 'delete');
    if (!actionable.length) return 0;
    const db = open();
    const timestamp = now();
    const context = JSON.stringify({
      id: session.id,
      cwd: session.cwd || null,
      projectId: session.projectId || null,
    });
    const insert = db.prepare(`
      INSERT INTO pending_native_deletions (
        id, session_id, agent, native_id, session_context, attempts, next_retry_at, last_error, created_at
      ) VALUES (?, ?, ?, ?, ?, 0, ?, NULL, ?)
      ON CONFLICT(id) DO UPDATE SET
        session_id = excluded.session_id,
        session_context = excluded.session_context,
        attempts = 0,
        next_retry_at = excluded.next_retry_at,
        last_error = NULL
    `);
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const target of actionable) {
        insert.run(`${target.agent}:${target.id}`, String(session.id || ''), target.agent, target.id, context, timestamp, timestamp);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return actionable.length;
  }

  async function runDrain(options: { force?: boolean; sessionId?: string } = {}): Promise<NativeHistoryGcDrainResult> {
    if (closed) return { deleted: 0, pending: 0, failed: [] };
    const dbPath = resolveDbPath();
    if (!connection && (!dbPath || !existsSync(dbPath))) return { deleted: 0, pending: 0, failed: [] };
    const db = open();
    const timestamp = now();
    const rows = options.sessionId
      ? (options.force
        ? db.prepare('SELECT * FROM pending_native_deletions WHERE session_id = ? AND attempts < ? ORDER BY created_at ASC').all(options.sessionId, maxAttempts)
        : db.prepare('SELECT * FROM pending_native_deletions WHERE session_id = ? AND attempts < ? AND next_retry_at <= ? ORDER BY created_at ASC').all(options.sessionId, maxAttempts, timestamp))
      : (options.force
        ? db.prepare('SELECT * FROM pending_native_deletions WHERE attempts < ? ORDER BY created_at ASC').all(maxAttempts)
        : db.prepare('SELECT * FROM pending_native_deletions WHERE attempts < ? AND next_retry_at <= ? ORDER BY created_at ASC').all(maxAttempts, timestamp));

    const removeStmt = db.prepare('DELETE FROM pending_native_deletions WHERE id = ?');
    const failStmt = db.prepare('UPDATE pending_native_deletions SET attempts = ?, next_retry_at = ?, last_error = ? WHERE id = ?');

    let deleted = 0;
    const failed: Array<{ agent: string; id: string; message: string }> = [];

    for (const raw of rows as Array<Record<string, unknown>>) {
      if (closed) break;
      const key = String(raw.id);
      const sessionId = String(raw.session_id);
      const agent = String(raw.agent);
      const nativeId = String(raw.native_id);
      const attempts = Number(raw.attempts || 0);
      const sessionContext = parseSessionContext(raw.session_context, sessionId);
      try {
        await deps.deleteNativeHistory(sessionContext, [{ agent, id: nativeId }]);
        if (closed) break;
        removeStmt.run(key);
        deleted++;
      } catch (error) {
        if (closed) break;
        const message = error instanceof Error ? error.message : String(error);
        const nextAttempts = attempts + 1;
        const abandoned = nextAttempts >= maxAttempts;
        const delay = Math.min(baseRetryDelayMs * (2 ** Math.min(nextAttempts - 1, 10)), MAX_RETRY_DELAY_MS);
        failStmt.run(nextAttempts, now() + delay, message, key);
        failed.push({ agent, id: nativeId, message });
        deps.onError?.({ sessionId, agent, nativeId, attempts: nextAttempts, ...(abandoned ? { abandoned: true } : {}) }, error);
      }
    }

    const countRow = !closed
      ? (options.sessionId
        ? db.prepare('SELECT COUNT(*) AS count FROM pending_native_deletions WHERE session_id = ? AND attempts < ?').get(options.sessionId, maxAttempts)
        : db.prepare('SELECT COUNT(*) AS count FROM pending_native_deletions WHERE attempts < ?').get(maxAttempts)) as { count?: number } | undefined
      : undefined;
    scheduleNextRetry();
    return { deleted, pending: Number(countRow?.count || 0), failed };
  }

  /** 串行执行回收，避免并发 drain 对同一原生记录重复下发删除。 */
  async function drain(options: { force?: boolean; sessionId?: string } = {}): Promise<NativeHistoryGcDrainResult> {
    while (activeDrain) await activeDrain;
    if (closed) return { deleted: 0, pending: 0, failed: [] };
    let resolveDone!: () => void;
    activeDrain = new Promise<void>(resolve => { resolveDone = resolve; });
    try {
      return await runDrain(options);
    } finally {
      activeDrain = undefined;
      resolveDone();
      closeConnectionIfIdle();
    }
  }

  /** 服务启动时检查磁盘上的遗留 Outbox 记录并延迟异步恢复回收。 */
  function recoverPending(delayMs = 1_000): void {
    const dbPath = resolveDbPath();
    if (closed || !dbPath || !existsSync(dbPath)) return;
    clearRetryTimer();
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      scheduleBackgroundDrain();
    }, delayMs);
    retryTimer.unref?.();
  }

  function listPending(): PendingNativeDeletion[] {
    const dbPath = resolveDbPath();
    if (closed || (!connection && (!dbPath || !existsSync(dbPath)))) return [];
    const db = open();
    return (db.prepare('SELECT * FROM pending_native_deletions ORDER BY created_at ASC').all() as Array<Record<string, unknown>>).map(row => ({
      id: String(row.id),
      sessionId: String(row.session_id),
      agent: String(row.agent),
      nativeId: String(row.native_id),
      attempts: Number(row.attempts || 0),
      nextRetryAt: Number(row.next_retry_at || 0),
      lastError: row.last_error == null ? null : String(row.last_error),
      createdAt: Number(row.created_at || 0),
    }));
  }

  function close(): void {
    closed = true;
    clearRetryTimer();
    closeConnectionIfIdle();
  }

  return { enqueue, drain, triggerDrain: scheduleBackgroundDrain, recoverPending, listPending, close };
}

export type NativeHistoryGc = ReturnType<typeof createNativeHistoryGc>;
