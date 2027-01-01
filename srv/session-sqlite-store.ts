/**
 * 基于 Node 24 原生 node:sqlite 的会话持久化存储层（WAL 模式 + 旧 JSON 自动懒迁移）：
 * - 负责数据库连接、事务边界、遗留 JSON 懒迁移/节流、CRUD 与 Codex 流式 checkpoint 尾序更新；
 * - 编解码/Schema 位于 session-sqlite-codec.ts，只读窗口/分页/引用查询位于 session-sqlite-queries.ts。
 */

import { reconcileStoredSettings, reconcileTurnIndependentMeta } from './session-settings';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  SESSION_SQLITE_SCHEMA_SQL,
  archiveMigratedJsonFile,
  ensureSessionSqliteSchemaColumns,
  extractMessageFields,
  extractSanitizedAttachmentIds,
  isValidSessionId,
  parseLegacySessionJsonFile,
  parseMetaRow,
  splitSessionMeta,
  type HistoryChunkResult,
  type JsonRecord,
  type LegacyScanOptions,
  type SessionMetaRecord,
  type SessionRuntimeRef,
  type SessionSqliteStoreOptions,
  type TailWindowResult,
} from './session-sqlite-codec';
import {
  queryAttachmentIdsInOtherSessions,
  querySanitizedAttachmentIdsInSession,
  querySessionHistoryChunk,
  querySessionMessageById,
  querySessionPayloadBytes,
  querySessionRuntimeRefs,
  querySessionTailWindow,
} from './session-sqlite-queries';

export type {
  HistoryChunkResult, LegacyScanOptions, SessionMetaRecord,
  SessionRuntimeRef, SessionSqliteStoreOptions, TailWindowResult,
} from './session-sqlite-codec';
export { isValidSessionId } from './session-sqlite-codec';

export class SessionSqliteStore {
  readonly dbPath: string;
  readonly readOnly: boolean;
  private readonly sessionsDir: string;
  private readonly plog?: (level: string, event: string, payload?: JsonRecord) => void;
  private db: DatabaseSync | null = null;
  private closed = false;
  /** 记录已失败的损坏遗留 JSON 的 (mtimeMs, size)，避免非严格列表轮询反复扫盘刷 ERROR 日志。 */
  private readonly failedLegacyFiles = new Map<string, { mtimeMs: number; size: number }>();

  constructor(options: SessionSqliteStoreOptions) {
    this.sessionsDir = path.resolve(options.sessionsDir);
    this.readOnly = options.readOnly === true;
    this.plog = options.plog;
    this.dbPath = path.join(this.sessionsDir, options.dbFilename || 'sessions.sqlite');
    if (this.readOnly) {
      if (fs.existsSync(this.dbPath)) {
        this.db = new DatabaseSync(this.dbPath, { open: true, readOnly: true });
        this.db.exec('PRAGMA busy_timeout = 5000;');
      }
      return;
    }
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(SESSION_SQLITE_SCHEMA_SQL);
    ensureSessionSqliteSchemaColumns(this.db);
  }

  private requireWritableDb(): DatabaseSync {
    if (this.readOnly || !this.db) {
      throw new Error('SessionSqliteStore is opened in read-only mode');
    }
    return this.db;
  }

  /** 在单事务内执行回调，出错自动回滚。 */
  private runInTransaction<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.requireWritableDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  private legacyJsonPath(id: string): string {
    return path.join(this.sessionsDir, `${id}.json`);
  }

  /** 懒迁移指定会话的遗留 JSON：事务内判重防止旧文件覆写新数据，并严格校验 payload.id === id。 */
  ensureSessionMigrated(id: string): boolean {
    if (this.readOnly || !isValidSessionId(id)) return false;
    const legacyPath = this.legacyJsonPath(id);
    if (!fs.existsSync(legacyPath)) {
      this.failedLegacyFiles.delete(id);
      return false;
    }
    try {
      const parsed = parseLegacySessionJsonFile(legacyPath, id);
      const migrated = this.runInTransaction((db) => {
        const exists = db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(id);
        if (exists) return false;
        this.writeSessionFullInTransaction(db, parsed);
        return true;
      });
      archiveMigratedJsonFile(this.sessionsDir, legacyPath, `${id}.json`);
      this.failedLegacyFiles.delete(id);
      return migrated;
    } catch (error: any) {
      if (error?.code === 'ENOENT') {
        this.failedLegacyFiles.delete(id);
        return false;
      }
      try {
        const stat = fs.statSync(legacyPath);
        this.failedLegacyFiles.set(id, { mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {}
      this.plog?.('ERROR', 'session_sqlite_lazy_migrate_failed', {
        sessionId: id,
        path: legacyPath,
        message: error?.message || String(error),
      });
      throw error;
    }
  }

  /** 扫描并迁移 sessionsDir 中遗留的合法 <sessionId>.json；strict=true 时遇任意损坏文件立即抛错。 */
  migratePendingLegacyJsonFiles(options: LegacyScanOptions = {}): number {
    if (this.readOnly) return 0;
    const strict = options.strict === true;
    let entries: string[];
    try {
      entries = fs.readdirSync(this.sessionsDir);
    } catch {
      return 0;
    }
    let migrated = 0;
    for (const file of entries) {
      if (!file.endsWith('.json') || file.startsWith('.')) continue;
      const id = file.slice(0, -5);
      if (!isValidSessionId(id)) continue;
      const legacyPath = this.legacyJsonPath(id);
      if (!strict) {
        const cachedFail = this.failedLegacyFiles.get(id);
        if (cachedFail) {
          try {
            const stat = fs.statSync(legacyPath);
            if (stat.mtimeMs === cachedFail.mtimeMs && stat.size === cachedFail.size) continue;
          } catch {
            this.failedLegacyFiles.delete(id);
            continue;
          }
        }
      }
      try {
        if (this.ensureSessionMigrated(id)) migrated += 1;
      } catch (error) {
        if (strict) {
          throw Object.assign(
            new Error(`读取会话引用失败：${legacyPath}：${error instanceof Error ? error.message : String(error)}`),
            { cause: error },
          );
        }
      }
    }
    return migrated;
  }

  private upsertSessionRowOnly(db: DatabaseSync, metaObj: JsonRecord, messageCount: number, payloadBytes: number): void {
    const id = String(metaObj.id || '');
    if (!id) throw new Error('session.id is required');
    const metaJson = JSON.stringify(metaObj);
    const totalPayloadBytes = Math.max(Buffer.byteLength(metaJson, 'utf8'), Math.round(payloadBytes));
    const sql = `
      INSERT INTO sessions (
        id, title, updated, has_unread, agent, project_id, cwd,
        codex_thread_id, claude_session_id, event_sequence, message_count, payload_bytes, meta_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title, updated = excluded.updated, has_unread = excluded.has_unread,
        agent = excluded.agent, project_id = excluded.project_id, cwd = excluded.cwd,
        codex_thread_id = excluded.codex_thread_id, claude_session_id = excluded.claude_session_id,
        event_sequence = excluded.event_sequence, message_count = excluded.message_count,
        payload_bytes = excluded.payload_bytes, meta_json = excluded.meta_json`;
    db.prepare(sql).run(
      id, String(metaObj.title || '新会话'), String(metaObj.updated || ''),
      metaObj.hasUnread ? 1 : 0, String(metaObj.agent || 'claude'),
      metaObj.projectId ? String(metaObj.projectId) : null, metaObj.cwd ? String(metaObj.cwd) : null,
      metaObj.codexThreadId ? String(metaObj.codexThreadId) : null,
      metaObj.claudeSessionId ? String(metaObj.claudeSessionId) : null,
      Number.isSafeInteger(metaObj.eventSequence) ? Number(metaObj.eventSequence) : 0,
      messageCount, totalPayloadBytes, metaJson,
    );
  }

  private writeSessionFullInTransaction(db: DatabaseSync, session: JsonRecord): void {
    // 版本比较与写入共享同一写锁，避免两个设备或旧回合回写导致版本倒退。
    const row = db.prepare('SELECT meta_json FROM sessions WHERE id = ?').get(session.id) as { meta_json: string } | undefined;
    if (row) {
      const previousMeta = JSON.parse(row.meta_json) as JsonRecord;
      reconcileStoredSettings(previousMeta, session);
      reconcileTurnIndependentMeta(previousMeta, session);
    }
    const { metaObj, messages } = splitSessionMeta(session);
    const id = String(metaObj.id || '');
    if (!id) throw new Error('session.id is required');
    const metaJson = JSON.stringify(metaObj);
    const extractedList = messages.map((msg) => extractMessageFields(msg));
    let totalBytes = Buffer.byteLength(metaJson, 'utf8');
    for (const item of extractedList) totalBytes += item.payloadBytes;

    this.upsertSessionRowOnly(db, metaObj, messages.length, totalBytes);
    const existingRows = db.prepare(
      'SELECT seq, payload_hash, payload_bytes FROM session_messages WHERE session_id = ? ORDER BY seq ASC',
    ).all(id) as Array<{ seq: number; payload_hash: string | number; payload_bytes: number }>;
    const existingBySeq = new Map<number, { hash: string; bytes: number }>();
    for (const row of existingRows) {
      existingBySeq.set(Number(row.seq), { hash: String(row.payload_hash ?? ''), bytes: Number(row.payload_bytes ?? 0) });
    }
    const upsertMsg = db.prepare(`
      INSERT INTO session_messages (
        session_id, seq, message_id, client_message_id, timestamp, role, checkpoint_id, payload_bytes, payload_hash, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, seq) DO UPDATE SET
        message_id = excluded.message_id, client_message_id = excluded.client_message_id,
        timestamp = excluded.timestamp, role = excluded.role, checkpoint_id = excluded.checkpoint_id,
        payload_bytes = excluded.payload_bytes, payload_hash = excluded.payload_hash, payload_json = excluded.payload_json
    `);
    for (let seq = 0; seq < extractedList.length; seq += 1) {
      const extracted = extractedList[seq];
      const existing = existingBySeq.get(seq);
      if (existing && existing.hash === extracted.payloadHash && existing.bytes === extracted.payloadBytes) continue;
      upsertMsg.run(
        id, seq, extracted.messageId, extracted.clientMessageId, extracted.timestamp,
        extracted.role, extracted.checkpointId, extracted.payloadBytes, extracted.payloadHash, extracted.payloadJson,
      );
    }
    if (existingRows.length > messages.length) {
      db.prepare('DELETE FROM session_messages WHERE session_id = ? AND seq >= ?').run(id, messages.length);
    }
  }

  /** 读取完整会话（兼容既有 loadSession 契约；热路径应优先使用 getSessionMeta / getSessionTailWindow）。 */
  loadSession(id: string): JsonRecord | null {
    if (!isValidSessionId(id)) return null;
    if (!this.readOnly) this.ensureSessionMigrated(id);
    if (this.db) {
      const metaRow = this.db.prepare('SELECT meta_json, message_count FROM sessions WHERE id = ?').get(id) as
        | { meta_json: string; message_count: number }
        | undefined;
      if (metaRow) {
        const session = JSON.parse(metaRow.meta_json) as JsonRecord;
        const msgRows = this.db.prepare(
          'SELECT payload_json FROM session_messages WHERE session_id = ? ORDER BY seq ASC',
        ).all(id) as Array<{ payload_json: string }>;
        session.messages = msgRows.map((row) => JSON.parse(row.payload_json));
        return session;
      }
    }
    if (this.readOnly) {
      const legacyPath = this.legacyJsonPath(id);
      if (fs.existsSync(legacyPath)) return parseLegacySessionJsonFile(legacyPath, id);
    }
    return null;
  }

  /** 保存会话（按行 SHA-256+长度增量写入，并清理同名遗留 JSON 避免旧文件覆盖新数据）。 */
  saveSession(session: JsonRecord): void {
    const id = String(session?.id || '');
    if (!isValidSessionId(id)) throw new Error(`Invalid session id: ${id}`);
    this.runInTransaction((db) => this.writeSessionFullInTransaction(db, session));
    const legacyPath = this.legacyJsonPath(id);
    if (fs.existsSync(legacyPath)) {
      archiveMigratedJsonFile(this.sessionsDir, legacyPath, `${id}.json`);
      this.failedLegacyFiles.delete(id);
    }
  }

  /** 仅读取会话元数据（不触碰 session_messages 表；只读模式下兼容读取未迁移遗留 JSON）。 */
  getSessionMeta(id: string): SessionMetaRecord | null {
    if (!isValidSessionId(id)) return null;
    if (!this.readOnly) this.ensureSessionMigrated(id);
    if (this.db) {
      const row = this.db.prepare('SELECT meta_json, message_count FROM sessions WHERE id = ?').get(id) as
        | { meta_json: string; message_count: number }
        | undefined;
      const parsed = parseMetaRow(row);
      if (parsed) return parsed;
    }
    if (this.readOnly) {
      const legacyPath = this.legacyJsonPath(id);
      if (fs.existsSync(legacyPath)) {
        const parsed = parseLegacySessionJsonFile(legacyPath, id);
        const { metaObj, messages } = splitSessionMeta(parsed);
        metaObj.messageCount = messages.length;
        return metaObj as SessionMetaRecord;
      }
    }
    return null;
  }

  /** 仅更新会话元数据（如清未读、重命名、切模式、更新项目绑定），完全不读写 session_messages 表。 */
  updateSessionMeta(id: string, mutate: (meta: SessionMetaRecord) => boolean | void): SessionMetaRecord | null {
    if (!isValidSessionId(id)) return null;
    this.ensureSessionMigrated(id);
    return this.runInTransaction((db) => {
      const row = db.prepare('SELECT meta_json, message_count, payload_bytes FROM sessions WHERE id = ?').get(id) as
        | { meta_json: string; message_count: number; payload_bytes: number }
        | undefined;
      const meta = parseMetaRow(row);
      if (!meta) return null;
      const oldMetaBytes = Buffer.byteLength(row?.meta_json || '', 'utf8');
      if (mutate(meta) === false) return meta;
      reconcileStoredSettings(JSON.parse(row.meta_json), meta);
      const count = Number(row?.message_count ?? meta.messageCount ?? 0);
      const copy: JsonRecord = { ...meta };
      delete copy.messageCount;
      delete copy.messages;
      const newMetaBytes = Buffer.byteLength(JSON.stringify(copy), 'utf8');
      const prevTotal = Number(row?.payload_bytes ?? 0);
      const nextTotal = prevTotal > 0 ? Math.max(newMetaBytes, prevTotal - oldMetaBytes + newMetaBytes) : 0;
      this.upsertSessionRowOnly(db, copy, count, nextTotal);
      meta.messageCount = count;
      return meta;
    });
  }

  /** 按 updated 降序读取全部会话元数据（完全不读消息体），供侧边栏列表使用。 */
  listSessionMetas(): SessionMetaRecord[] {
    this.migratePendingLegacyJsonFiles();
    if (!this.db) return [];
    const rows = this.db.prepare('SELECT meta_json, message_count FROM sessions ORDER BY updated DESC').all() as Array<{
      meta_json: string;
      message_count: number;
    }>;
    return rows.map((row) => parseMetaRow(row)).filter((item): item is SessionMetaRecord => item !== null);
  }

  getSessionTailWindow(id: string, recentCount: number): TailWindowResult | null {
    if (!isValidSessionId(id)) return null;
    this.ensureSessionMigrated(id);
    return this.db ? querySessionTailWindow(this.db, id, recentCount) : null;
  }

  getSessionHistoryChunk(
    id: string,
    options: { loadedAnchor?: string | null; loadedCount?: number; before?: number; chunkSize: number },
  ): HistoryChunkResult | null {
    if (!isValidSessionId(id)) return null;
    this.ensureSessionMigrated(id);
    return this.db ? querySessionHistoryChunk(this.db, id, options) : null;
  }

  /** 断线核实追加消息，只访问 client_message_id 索引，不解析整段聊天历史。 */
  hasUserMessage(id: string, clientMessageId: string): boolean {
    if (!isValidSessionId(id) || !clientMessageId) return false;
    this.ensureSessionMigrated(id);
    return !!this.db?.prepare(
      "SELECT 1 FROM session_messages WHERE session_id = ? AND client_message_id = ? AND role = 'user' LIMIT 1",
    ).get(id, clientMessageId);
  }

  getSessionMessageById(id: string, messageId: string): { sessionMeta: SessionMetaRecord; message: JsonRecord } | null {
    if (!isValidSessionId(id) || !messageId) return null;
    this.ensureSessionMigrated(id);
    return this.db ? querySessionMessageById(this.db, id, messageId) : null;
  }

  /** 单行更新或移至末尾写入 Codex 流式 checkpoint（保持与旧 remove+push 一致的尾序不变量，兼容运行中 steer）。 */
  upsertCheckpointMessage(id: string, checkpointId: string, message: JsonRecord, updatedIso: string): boolean {
    if (!isValidSessionId(id) || !checkpointId) return false;
    this.ensureSessionMigrated(id);
    return this.runInTransaction((db) => {
      const metaRow = db.prepare('SELECT meta_json, message_count, payload_bytes FROM sessions WHERE id = ?').get(id) as
        | { meta_json: string; message_count: number; payload_bytes: number }
        | undefined;
      if (!metaRow) return false;
      const metaObj = JSON.parse(metaRow.meta_json) as JsonRecord;
      const oldMetaBytes = Buffer.byteLength(metaRow.meta_json, 'utf8');
      const existing = db.prepare(
        'SELECT seq, payload_bytes FROM session_messages WHERE session_id = ? AND checkpoint_id = ? ORDER BY seq DESC LIMIT 1',
      ).get(id, checkpointId) as { seq: number; payload_bytes: number } | undefined;
      const extracted = extractMessageFields(message);
      let nextCount = Number(metaRow.message_count ?? 0);
      let prevMsgBytes = 0;

      const insertAtSeq = (targetSeq: number) => {
        db.prepare(`
          INSERT INTO session_messages (
            session_id, seq, message_id, client_message_id, timestamp, role, checkpoint_id, payload_bytes, payload_hash, payload_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id, targetSeq, extracted.messageId, extracted.clientMessageId, extracted.timestamp,
          extracted.role, checkpointId, extracted.payloadBytes, extracted.payloadHash, extracted.payloadJson,
        );
      };

      if (existing && Number.isInteger(existing.seq)) {
        prevMsgBytes = Number(existing.payload_bytes ?? 0);
        if (existing.seq === nextCount - 1) {
          db.prepare(`
            UPDATE session_messages
            SET message_id = ?, client_message_id = ?, timestamp = ?, role = ?, checkpoint_id = ?, payload_bytes = ?, payload_hash = ?, payload_json = ?
            WHERE session_id = ? AND seq = ?
          `).run(
            extracted.messageId, extracted.clientMessageId, extracted.timestamp, extracted.role,
            checkpointId, extracted.payloadBytes, extracted.payloadHash, extracted.payloadJson, id, existing.seq,
          );
        } else {
          // steer 在运行中追加了用户消息时，将旧 checkpoint 移回最末尾，确保回复始终排在追加用户气泡之后。
          db.prepare('DELETE FROM session_messages WHERE session_id = ? AND seq = ?').run(id, existing.seq);
          db.prepare('UPDATE session_messages SET seq = -seq WHERE session_id = ? AND seq > ?').run(id, existing.seq);
          db.prepare('UPDATE session_messages SET seq = (-seq) - 1 WHERE session_id = ? AND seq < 0').run(id);
          insertAtSeq(Math.max(0, nextCount - 1));
        }
      } else {
        insertAtSeq(nextCount);
        nextCount += 1;
      }

      metaObj.updated = updatedIso;
      const newMetaBytes = Buffer.byteLength(JSON.stringify(metaObj), 'utf8');
      const prevTotal = Number(metaRow.payload_bytes ?? 0);
      const nextTotal = prevTotal > 0
        ? Math.max(newMetaBytes, prevTotal - oldMetaBytes + newMetaBytes - prevMsgBytes + extracted.payloadBytes)
        : 0;
      this.upsertSessionRowOnly(db, metaObj, nextCount, nextTotal);
      return true;
    });
  }

  listSessionIdsByProject(projectId: string): string[] {
    if (!projectId) return [];
    this.migratePendingLegacyJsonFiles();
    if (!this.db) return [];
    return (this.db.prepare('SELECT id FROM sessions WHERE project_id = ?').all(projectId) as Array<{ id: string }>)
      .map((row) => row.id);
  }

  listSessionRuntimeRefs(options: LegacyScanOptions = {}): SessionRuntimeRef[] {
    this.migratePendingLegacyJsonFiles(options);
    return this.db ? querySessionRuntimeRefs(this.db) : [];
  }

  findAttachmentIdsInOtherSessions(excludeSessionId: string, options: LegacyScanOptions = {}): Set<string> {
    this.migratePendingLegacyJsonFiles(options);
    return this.db ? queryAttachmentIdsInOtherSessions(this.db, excludeSessionId) : new Set();
  }

  findAttachmentIdsInSession(id: string): string[] {
    if (!isValidSessionId(id)) return [];
    this.ensureSessionMigrated(id);
    return this.db ? querySanitizedAttachmentIdsInSession(this.db, id) : [];
  }

  /** 删除前读取待删会话的元信息与安全附件 ID：未迁移旧 JSON 直接原地解析而不归档到 _migrated-json/。 */
  inspectSessionForDeletion(id: string): { meta: SessionMetaRecord | null; attachmentIds: string[] } {
    if (!isValidSessionId(id)) return { meta: null, attachmentIds: [] };
    if (this.db) {
      const row = this.db.prepare('SELECT meta_json, message_count FROM sessions WHERE id = ?').get(id) as
        | { meta_json: string; message_count: number }
        | undefined;
      const meta = parseMetaRow(row);
      if (meta) return { meta, attachmentIds: querySanitizedAttachmentIdsInSession(this.db, id) };
    }
    const legacyPath = this.legacyJsonPath(id);
    if (!fs.existsSync(legacyPath)) return { meta: null, attachmentIds: [] };
    try {
      const parsed = parseLegacySessionJsonFile(legacyPath, id);
      const { metaObj, messages } = splitSessionMeta(parsed);
      metaObj.messageCount = messages.length;
      return { meta: metaObj as SessionMetaRecord, attachmentIds: extractSanitizedAttachmentIds(messages) };
    } catch {
      return { meta: null, attachmentIds: [] };
    }
  }

  /** 删除会话记录（级联删除 session_messages）并直接清除未归档的同名旧 JSON 文件。 */
  deleteSession(id: string): boolean {
    if (!isValidSessionId(id)) return false;
    const db = this.requireWritableDb();
    this.failedLegacyFiles.delete(id);
    const legacyPath = this.legacyJsonPath(id);
    let removedLegacy = false;
    if (fs.existsSync(legacyPath)) {
      try { fs.unlinkSync(legacyPath); removedLegacy = true; } catch {}
    }
    const res = db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0 || removedLegacy;
  }

  getSessionPayloadBytes(id: string): number {
    if (!isValidSessionId(id) || !this.db) return 0;
    return querySessionPayloadBytes(this.db, id, this.readOnly);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db?.close(); } catch {}
    this.db = null;
  }
}

export function createSessionSqliteStore(options: SessionSqliteStoreOptions): SessionSqliteStore {
  return new SessionSqliteStore(options);
}
