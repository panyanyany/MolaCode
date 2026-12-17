/**
 * SQLite 会话存储的只读查询集合：尾窗、分页切块、单条消息直查、runtime 引用、附件引用与 O(1) 字节估算。
 * 从 SessionSqliteStore 主控类中拆出，使读写与迁移职责清晰分离且单文件保持在 500 行以内。
 */

import type { DatabaseSync } from 'node:sqlite';
import {
  parseMetaRow,
  sanitizeAttachmentId,
  type HistoryChunkResult,
  type JsonRecord,
  type SessionMetaRecord,
  type SessionRuntimeRef,
  type TailWindowResult,
} from './session-sqlite-codec';

export function querySessionTailWindow(db: DatabaseSync, id: string, recentCount: number): TailWindowResult | null {
  const metaRow = db.prepare('SELECT meta_json, message_count FROM sessions WHERE id = ?').get(id) as
    | { meta_json: string; message_count: number }
    | undefined;
  const sessionMeta = parseMetaRow(metaRow);
  if (!sessionMeta) return null;
  const totalCount = Number(metaRow?.message_count ?? 0);
  if (!Number.isFinite(recentCount)) {
    const rows = db.prepare(
      'SELECT payload_json FROM session_messages WHERE session_id = ? ORDER BY seq ASC',
    ).all(id) as Array<{ payload_json: string }>;
    return { sessionMeta, messages: rows.map((row) => JSON.parse(row.payload_json)), totalCount };
  }
  const limit = Math.max(0, Math.floor(recentCount));
  if (limit === 0) return { sessionMeta, messages: [], totalCount };
  const rows = db.prepare(
    'SELECT payload_json FROM session_messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?',
  ).all(id, limit) as Array<{ payload_json: string }>;
  rows.reverse();
  return { sessionMeta, messages: rows.map((row) => JSON.parse(row.payload_json)), totalCount };
}

/** 按与 resolveMessageIdentity 严格等价的双索引条件定位分页锚点（仅无 clientMessageId 时匹配 timestamp）。 */
export function querySessionHistoryChunk(
  db: DatabaseSync,
  id: string,
  options: { loadedAnchor?: string | null; loadedCount?: number; before?: number; chunkSize: number },
): HistoryChunkResult | null {
  const metaRow = db.prepare('SELECT meta_json, message_count FROM sessions WHERE id = ?').get(id) as
    | { meta_json: string; message_count: number }
    | undefined;
  const sessionMeta = parseMetaRow(metaRow);
  if (!sessionMeta) return null;
  const totalCount = Number(metaRow?.message_count ?? 0);
  if (options.before !== undefined && (!Number.isSafeInteger(options.before) || options.before < 0 || options.before > totalCount)) return null;
  const chunkSize = Math.max(1, Math.floor(options.chunkSize || 24));
  const anchor = typeof options.loadedAnchor === 'string' ? options.loadedAnchor.trim() : '';

  // before 是导出分页明确的排他序号边界；不再额外查询同一份会话元数据。
  let end = options.before ?? totalCount;
  let anchorResolved = false;
  if (options.before === undefined && anchor) {
    const byClientId = db.prepare(
      'SELECT seq FROM session_messages WHERE session_id = ? AND client_message_id = ? ORDER BY seq DESC LIMIT 1',
    ).get(id, anchor) as { seq: number } | undefined;
    const byTimestamp = db.prepare(
      `SELECT seq FROM session_messages
       WHERE session_id = ? AND timestamp = ? AND (client_message_id IS NULL OR client_message_id = '')
       ORDER BY seq DESC LIMIT 1`,
    ).get(id, anchor) as { seq: number } | undefined;
    const candidates = [byClientId?.seq, byTimestamp?.seq].filter((value): value is number => Number.isInteger(value));
    if (candidates.length > 0) {
      end = Math.max(...candidates);
      anchorResolved = true;
    }
  }
  if (options.before === undefined && !anchorResolved) {
    const safeLoaded = Math.max(0, Math.min(totalCount, Math.floor(options.loadedCount || 0)));
    end = Math.max(0, totalCount - safeLoaded);
  }
  const start = Math.max(0, end - chunkSize);
  const rows = start < end
    ? (db.prepare(
      'SELECT payload_json FROM session_messages WHERE session_id = ? AND seq >= ? AND seq < ? ORDER BY seq ASC',
    ).all(id, start, end) as Array<{ payload_json: string }>)
    : [];
  return {
    sessionMeta,
    messages: rows.map((row) => JSON.parse(row.payload_json)),
    start,
    end,
    totalCount,
    anchorResolved,
  };
}

export function querySessionMessageById(
  db: DatabaseSync,
  id: string,
  messageId: string,
): { sessionMeta: SessionMetaRecord; message: JsonRecord } | null {
  const metaRow = db.prepare('SELECT meta_json, message_count FROM sessions WHERE id = ?').get(id) as
    | { meta_json: string; message_count: number }
    | undefined;
  const sessionMeta = parseMetaRow(metaRow);
  if (!sessionMeta) return null;
  const msgRow = db.prepare(
    'SELECT payload_json FROM session_messages WHERE session_id = ? AND message_id = ? ORDER BY seq DESC LIMIT 1',
  ).get(id, messageId) as { payload_json: string } | undefined;
  if (!msgRow) return null;
  return { sessionMeta, message: JSON.parse(msgRow.payload_json) };
}

export function querySessionRuntimeRefs(db: DatabaseSync): SessionRuntimeRef[] {
  const rows = db.prepare(
    'SELECT id, project_id, event_sequence, codex_thread_id, claude_session_id, meta_json FROM sessions',
  ).all() as Array<{
    id: string;
    project_id: string | null;
    event_sequence: number;
    codex_thread_id: string | null;
    claude_session_id: string | null;
    meta_json: string;
  }>;
  return rows.map((row) => {
    let runtimeContexts: JsonRecord | null = null;
    try {
      const meta = JSON.parse(row.meta_json) as JsonRecord;
      if (meta?.runtimeContexts && typeof meta.runtimeContexts === 'object') {
        runtimeContexts = meta.runtimeContexts;
      }
    } catch {}
    return {
      id: row.id,
      projectId: row.project_id ?? null,
      eventSequence: Number(row.event_sequence ?? 0),
      codexThreadId: row.codex_thread_id ?? null,
      claudeSessionId: row.claude_session_id ?? null,
      runtimeContexts,
    };
  });
}

export function queryAttachmentIdsInOtherSessions(db: DatabaseSync, excludeSessionId: string): Set<string> {
  const ids = new Set<string>();
  const rows = db.prepare(
    `SELECT payload_json FROM session_messages WHERE session_id != ? AND instr(payload_json, '"attachments"') > 0`,
  ).all(excludeSessionId) as Array<{ payload_json: string }>;
  for (const row of rows) {
    try {
      const msg = JSON.parse(row.payload_json) as JsonRecord;
      if (!Array.isArray(msg?.attachments)) continue;
      for (const att of msg.attachments) {
        const attId = typeof att?.id === 'string' ? att.id.trim() : '';
        if (attId) ids.add(attId);
      }
    } catch {}
  }
  return ids;
}

export function querySanitizedAttachmentIdsInSession(db: DatabaseSync, id: string): string[] {
  const rows = db.prepare(
    `SELECT payload_json FROM session_messages WHERE session_id = ? AND instr(payload_json, '"attachments"') > 0`,
  ).all(id) as Array<{ payload_json: string }>;
  const ids = new Set<string>();
  for (const row of rows) {
    try {
      const msg = JSON.parse(row.payload_json) as JsonRecord;
      if (!Array.isArray(msg?.attachments)) continue;
      for (const att of msg.attachments) {
        const safeId = sanitizeAttachmentId(att?.id);
        if (safeId) ids.add(safeId);
      }
    } catch {}
  }
  return Array.from(ids);
}

/** O(1) 读取会话字节估算（优先直读 sessions.payload_bytes；旧行首次回退计算并在可写模式回填）。 */
export function querySessionPayloadBytes(db: DatabaseSync, id: string, readOnly: boolean): number {
  const row = db.prepare(
    'SELECT payload_bytes, message_count, length(meta_json) AS meta_len FROM sessions WHERE id = ?',
  ).get(id) as { payload_bytes?: number; message_count?: number; meta_len?: number } | undefined;
  if (!row) return 0;
  if (Number(row.payload_bytes ?? 0) > 0) return Number(row.payload_bytes);
  if (Number(row.message_count ?? 0) === 0) return Number(row.meta_len ?? 0);
  const sumRow = db.prepare(
    'SELECT COALESCE(SUM(CASE WHEN payload_bytes > 0 THEN payload_bytes ELSE length(payload_json) END), 0) AS msg_bytes FROM session_messages WHERE session_id = ?',
  ).get(id) as { msg_bytes?: number } | undefined;
  const total = Number(row.meta_len ?? 0) + Number(sumRow?.msg_bytes ?? 0);
  if (!readOnly && total > 0) {
    try { db.prepare('UPDATE sessions SET payload_bytes = ? WHERE id = ?').run(total, id); } catch {}
  }
  return total;
}
