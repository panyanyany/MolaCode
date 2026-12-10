/**
 * SQLite 会话存储的 Schema、编解码、摘要哈希与遗留 JSON 校验/归档辅助模块。
 * 与 SessionSqliteStore 主查询类拆离，控制单文件行数并集中维护字段提取、校验与安全清洗规则。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export const VALID_SESSION_ID_RE = /^[a-zA-Z0-9-]+$/;
export const VALID_ATTACHMENT_ID_RE = /^[a-zA-Z0-9-]+$/;

export type JsonRecord = Record<string, any>;

export interface SessionSqliteStoreOptions {
  sessionsDir: string;
  dbFilename?: string;
  /** 只读模式（供 CLI 工具跨进程查询，不执行建表、写事务或旧 JSON 归档）。 */
  readOnly?: boolean;
  plog?: (level: string, event: string, payload?: JsonRecord) => void;
}

export interface SessionMetaRecord extends JsonRecord {
  id: string;
  messageCount: number;
}

export interface TailWindowResult {
  sessionMeta: SessionMetaRecord;
  messages: JsonRecord[];
  totalCount: number;
}

export interface HistoryChunkResult {
  sessionMeta: SessionMetaRecord;
  messages: JsonRecord[];
  start: number;
  end: number;
  totalCount: number;
  anchorResolved: boolean;
}

export interface SessionRuntimeRef {
  id: string;
  projectId: string | null;
  eventSequence: number;
  codexThreadId: string | null;
  claudeSessionId: string | null;
  runtimeContexts: JsonRecord | null;
}

export interface LegacyScanOptions {
  /** 严格模式：遇到任意未迁移的损坏遗留 JSON 立即抛错，供 /clear 共享引用检查中止清理。 */
  strict?: boolean;
}

export interface ExtractedMessageFields {
  messageId: string | null;
  clientMessageId: string | null;
  timestamp: string | null;
  role: string;
  checkpointId: string | null;
  payloadJson: string;
  payloadBytes: number;
  payloadHash: string;
}

export const SESSION_SQLITE_SCHEMA_SQL = `
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '新会话',
    updated TEXT NOT NULL DEFAULT '',
    has_unread INTEGER NOT NULL DEFAULT 0,
    agent TEXT NOT NULL DEFAULT 'claude',
    project_id TEXT,
    cwd TEXT,
    codex_thread_id TEXT,
    claude_session_id TEXT,
    event_sequence INTEGER NOT NULL DEFAULT 0,
    message_count INTEGER NOT NULL DEFAULT 0,
    payload_bytes INTEGER NOT NULL DEFAULT 0,
    meta_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS session_messages (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    message_id TEXT,
    client_message_id TEXT,
    timestamp TEXT,
    role TEXT NOT NULL,
    checkpoint_id TEXT,
    payload_bytes INTEGER NOT NULL DEFAULT 0,
    payload_hash TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL,
    PRIMARY KEY (session_id, seq)
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);
  CREATE INDEX IF NOT EXISTS idx_messages_session_mid ON session_messages(session_id, message_id);
  CREATE INDEX IF NOT EXISTS idx_messages_session_cid ON session_messages(session_id, client_message_id);
  CREATE INDEX IF NOT EXISTS idx_messages_session_ts ON session_messages(session_id, timestamp);
  CREATE INDEX IF NOT EXISTS idx_messages_session_cp ON session_messages(session_id, checkpoint_id);
`;

/** 兼容早期库自动补齐 payload_bytes 轻量列，避免全表扫描 payload_json 溢出页。 */
export function ensureSessionSqliteSchemaColumns(db: DatabaseSync): void {
  const sessionCols = new Set(
    (db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name?: string }>).map((row) => String(row.name || '')),
  );
  if (!sessionCols.has('payload_bytes')) {
    db.exec('ALTER TABLE sessions ADD COLUMN payload_bytes INTEGER NOT NULL DEFAULT 0');
  }
  const msgCols = new Set(
    (db.prepare('PRAGMA table_info(session_messages)').all() as Array<{ name?: string }>).map((row) => String(row.name || '')),
  );
  if (!msgCols.has('payload_bytes')) {
    db.exec('ALTER TABLE session_messages ADD COLUMN payload_bytes INTEGER NOT NULL DEFAULT 0');
  }
}

export function isValidSessionId(value: unknown): value is string {
  return typeof value === 'string' && VALID_SESSION_ID_RE.test(value);
}

/** 仅允许安全附件 ID 白名单字符，防止拼接删除路径时产生目录穿越。 */
export function sanitizeAttachmentId(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  return VALID_ATTACHMENT_ID_RE.test(raw) ? raw : '';
}

/** 使用 128 位 SHA-256 摘要（配合字节长度联合比对），消除 32 位哈希碰撞静默丢更新风险。 */
export function computeMessagePayloadHash(payloadJson: string): string {
  return crypto.createHash('sha256').update(payloadJson).digest('hex').slice(0, 32);
}

export function extractMessageFields(message: JsonRecord | null | undefined): ExtractedMessageFields {
  const payloadJson = JSON.stringify(message ?? {});
  const payloadBytes = Buffer.byteLength(payloadJson, 'utf8');
  const messageId = typeof message?.messageId === 'string' && message.messageId.trim()
    ? message.messageId.trim()
    : null;
  const clientMessageId = typeof message?.clientMessageId === 'string' && message.clientMessageId.trim()
    ? message.clientMessageId.trim()
    : null;
  const timestamp = typeof message?.timestamp === 'string' && message.timestamp.trim()
    ? message.timestamp.trim()
    : null;
  const role = typeof message?.role === 'string' && message.role ? message.role : 'assistant';
  const checkpointId = typeof message?.meta?.streamingCheckpointId === 'string' && message.meta.streamingCheckpointId.trim()
    ? message.meta.streamingCheckpointId.trim()
    : null;
  return {
    messageId,
    clientMessageId,
    timestamp,
    role,
    checkpointId,
    payloadJson,
    payloadBytes,
    payloadHash: computeMessagePayloadHash(payloadJson),
  };
}

export function splitSessionMeta(session: JsonRecord): { metaObj: JsonRecord; messages: JsonRecord[] } {
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const metaObj: JsonRecord = {};
  for (const [key, value] of Object.entries(session)) {
    if (key === 'messages') continue;
    metaObj[key] = value;
  }
  return { metaObj, messages };
}

export function parseMetaRow(row: { meta_json?: string; message_count?: number } | undefined): SessionMetaRecord | null {
  if (!row || typeof row.meta_json !== 'string') return null;
  const parsed = JSON.parse(row.meta_json) as JsonRecord;
  parsed.messageCount = Number(row.message_count ?? 0);
  return parsed as SessionMetaRecord;
}

/** 解析并校验遗留 <sessionId>.json 文件：若文件内含 id，必须与文件名一致，防止错位覆盖其他会话。 */
export function parseLegacySessionJsonFile(legacyPath: string, expectedId: string): JsonRecord {
  const raw = fs.readFileSync(legacyPath, 'utf8');
  const parsed = JSON.parse(raw) as JsonRecord;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`legacy session json is not an object: ${legacyPath}`);
  }
  if (typeof parsed.id === 'string' && parsed.id.trim()) {
    if (parsed.id.trim() !== expectedId) {
      throw new Error(`legacy session id mismatch: file=${expectedId}, payload=${parsed.id}`);
    }
    parsed.id = expectedId;
  } else {
    parsed.id = expectedId;
  }
  return parsed;
}

/** 从消息数组中提取经路径白名单清洗的去重附件 ID。 */
export function extractSanitizedAttachmentIds(messages: readonly JsonRecord[]): string[] {
  const ids = new Set<string>();
  for (const msg of messages) {
    if (!Array.isArray(msg?.attachments)) continue;
    for (const att of msg.attachments) {
      const safeId = sanitizeAttachmentId(att?.id);
      if (safeId) ids.add(safeId);
    }
  }
  return Array.from(ids);
}

/** 将单个遗留 JSON 文件安全归档到 _migrated-json/（绝不静默丢弃原文件，跨盘时回退 copy+unlink）。 */
export function archiveMigratedJsonFile(sessionsDir: string, legacyPath: string, filename: string): void {
  const backupDir = path.join(sessionsDir, '_migrated-json');
  fs.mkdirSync(backupDir, { recursive: true });
  const targetPath = path.join(backupDir, filename);
  try {
    fs.renameSync(legacyPath, targetPath);
  } catch (error: any) {
    if (error?.code === 'ENOENT') return;
    fs.copyFileSync(legacyPath, targetPath);
    try { fs.unlinkSync(legacyPath); } catch {}
  }
}
