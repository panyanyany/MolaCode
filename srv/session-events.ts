import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export interface SessionEvent {
  eventId: string;
  sessionId: string;
  sessionSeq: number;
  type: string;
  timestamp: string;
  payload: Record<string, unknown>;
  commandId?: string;
}

interface SessionEventInput {
  type: string;
  payload: Record<string, unknown>;
  commandId?: string;
}

interface SessionEventSession {
  id: string;
  eventSequence?: number;
}

interface SessionEventStoreOptions {
  sessionsDir: string;
  maxEventLogBytes?: number;
}

/** 表示事件日志不可安全回放，调用方必须走快照校正而不能跳过它。 */
export class SessionEventLogError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'SessionEventLogError';
    if (options?.cause !== undefined) (this as Error & { cause?: unknown }).cause = options.cause;
  }
}

/** checkpoint 已覆盖旧游标属于预期校正，保留日志损坏的独立错误路径。 */
export class SessionReplayCursorExpired extends SessionEventLogError {
  constructor(sessionId: string, readonly afterSequence: number, readonly checkpointSequence: number) {
    super(`session_event_replay_gap:${sessionId}:${afterSequence}:${checkpointSequence}`);
    this.name = 'SessionReplayCursorExpired';
  }
}

function sanitizeSessionId(sessionId: unknown): string {
  const value = String(sessionId || '');
  return /^[a-zA-Z0-9-]+$/.test(value) ? value : '';
}

function normalizeSequence(value: unknown): number {
  return Number.isInteger(value) && Number(value) >= 0 ? Number(value) : 0;
}

/** 校验事件输入，保证失败不会在内存或磁盘上推进会话序号。 */
function validateEventInput(input: SessionEventInput): void {
  if (!String(input?.type || '').trim()) throw new SessionEventLogError('invalid_session_event_type');
  if (!input?.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) {
    throw new SessionEventLogError('invalid_session_event_payload');
  }
}

/** 校验已持久化事件的身份和连续序号，拒绝静默跳过损坏或缺口。 */
function validatePersistedEvent(event: unknown, sessionId: string, expectedSequence: number): asserts event is SessionEvent {
  const candidate = event as Partial<SessionEvent> | null;
  if (!candidate || typeof candidate !== 'object'
    || candidate.sessionId !== sessionId
    || typeof candidate.eventId !== 'string' || !candidate.eventId
    || candidate.sessionSeq !== expectedSequence
    || typeof candidate.type !== 'string' || !candidate.type
    || typeof candidate.timestamp !== 'string' || !candidate.timestamp
    || !candidate.payload || typeof candidate.payload !== 'object' || Array.isArray(candidate.payload)) {
    throw new SessionEventLogError('corrupt_session_event_log');
  }
}

/** 以固定大小读取 NDJSON，避免大快照日志一次性进入单个超大字符串。 */
function forEachEventLine(filePath: string, callback: (line: string, lineNumber: number) => void): void {
  const fd = fs.openSync(filePath, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let lineNumber = 0;
  try {
    let bytesRead = 0;
    do {
      bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      pending += decoder.write(buffer.subarray(0, bytesRead));
      let newlineIndex = pending.indexOf('\n');
      while (newlineIndex >= 0) {
        const line = pending.slice(0, newlineIndex);
        pending = pending.slice(newlineIndex + 1);
        lineNumber += 1;
        callback(line, lineNumber);
        newlineIndex = pending.indexOf('\n');
      }
    } while (bytesRead > 0);
    pending += decoder.end();
    if (pending) {
      lineNumber += 1;
      callback(pending, lineNumber);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** 创建文件旁 NDJSON 会话事件存储；日志是可回放事实，元数据仅记录最后确认序号。 */
export function createSessionEventStore(options: SessionEventStoreOptions) {
  const sessionsDir = String(options?.sessionsDir || '');
  const maxEventLogBytes = Number(options?.maxEventLogBytes || 8 * 1024 * 1024);
  const lastSequenceCache = new Map<string, { sequence: number; size: number; mtimeMs: number }>();
  if (!sessionsDir) throw new SessionEventLogError('missing_sessions_dir');

  function eventLogPath(sessionId: string): string {
    const safeSessionId = sanitizeSessionId(sessionId);
    if (!safeSessionId) throw new SessionEventLogError('invalid_session_id');
    return path.join(sessionsDir, `${safeSessionId}.events.ndjson`);
  }

  /** 读取和恢复时完整校验日志，拒绝把损坏文件当作可回放事实。 */
  function getLastSequence(sessionId: string, options: { useCache?: boolean } = {}): number {
    const safeSessionId = sanitizeSessionId(sessionId);
    if (!safeSessionId) throw new SessionEventLogError('invalid_session_id');
    const filePath = eventLogPath(safeSessionId);
    const cached = lastSequenceCache.get(safeSessionId);
    if (options.useCache && cached && fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      if (stat.size === cached.size && stat.mtimeMs === cached.mtimeMs) return cached.sequence;
    }
    if (!fs.existsSync(filePath)) {
      lastSequenceCache.set(safeSessionId, { sequence: 0, size: 0, mtimeMs: 0 });
      return 0;
    }
    try {
      let firstSequence = null;
      let lastSequence = 0;
      forEachEventLine(filePath, (line, lineNumber) => {
        if (!line) throw new SessionEventLogError(`corrupt_session_event_log:${filePath}`);
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch (cause) {
          throw new SessionEventLogError(`corrupt_session_event_log:${filePath}:${lineNumber}`, { cause });
        }
        const sequence = Number((parsed as SessionEvent)?.sessionSeq);
        if (firstSequence === null) firstSequence = sequence;
        validatePersistedEvent(parsed, safeSessionId, firstSequence + lineNumber - 1);
        lastSequence = sequence;
      });
      const stat = fs.statSync(filePath);
      lastSequenceCache.set(safeSessionId, { sequence: lastSequence, size: stat.size, mtimeMs: stat.mtimeMs });
      return lastSequence;
    } catch (cause) {
      if (cause instanceof SessionEventLogError) throw cause;
      throw new SessionEventLogError(`session_event_log_read_failed:${filePath}`, { cause });
    }
  }

  function read(sessionId: string, afterSequence = 0): SessionEvent[] {
    const safeSessionId = sanitizeSessionId(sessionId);
    if (!safeSessionId) throw new SessionEventLogError('invalid_session_id');
    if (!Number.isInteger(afterSequence) || afterSequence < 0) {
      throw new SessionEventLogError('invalid_after_sequence');
    }
    const lastSequence = getLastSequence(safeSessionId);
    if (lastSequence === 0 || afterSequence >= lastSequence) return [];
    const filePath = eventLogPath(safeSessionId);
    const events: SessionEvent[] = [];
    let firstSequence = null;
    let firstEventType = '';
    try {
      forEachEventLine(filePath, (line, lineNumber) => {
        let event: unknown;
        try {
          event = JSON.parse(line);
          const sequence = Number((event as SessionEvent)?.sessionSeq);
          if (firstSequence === null) firstSequence = sequence;
          if (firstEventType === '') firstEventType = String((event as SessionEvent)?.type || '');
          validatePersistedEvent(event, safeSessionId, firstSequence + lineNumber - 1);
        } catch (cause) {
          throw new SessionEventLogError(`corrupt_session_event_log:${filePath}:${lineNumber}`, { cause });
        }
        if ((event as SessionEvent).sessionSeq > afterSequence) events.push(event as SessionEvent);
      });
      if (firstEventType === 'session_checkpoint' && firstSequence !== null && afterSequence < firstSequence) {
        throw new SessionReplayCursorExpired(safeSessionId, afterSequence, firstSequence);
      }
      if (events.length > 0 && firstSequence !== null && afterSequence < firstSequence - 1) {
        throw new SessionEventLogError(`session_event_replay_gap:${safeSessionId}:${afterSequence}:${firstSequence}`);
      }
      return events;
    } catch (cause) {
      if (cause instanceof SessionEventLogError) throw cause;
      throw new SessionEventLogError(`session_event_log_read_failed:${filePath}`, { cause });
    }

  }

  /** 补齐旧会话的事件元数据，保持原有 JSON 会话文件向后兼容。 */
  function ensureMetadata(session: SessionEventSession): number {
    if (!session || !sanitizeSessionId(session.id)) throw new SessionEventLogError('invalid_session_id');
    const lastSequence = getLastSequence(session.id, { useCache: true });
    if (normalizeSequence(session.eventSequence) > lastSequence) {
      throw new SessionEventLogError('session_event_metadata_ahead_of_log');
    }
    session.eventSequence = lastSequence;
    return lastSequence;
  }

  /** 将完整快照日志替换为同序号检查点，保留实时序号并让旧客户端走校正。 */
  function compact(session: SessionEventSession): boolean {
    const safeSessionId = sanitizeSessionId(session?.id);
    const sequence = normalizeSequence(session?.eventSequence);
    if (!safeSessionId || sequence <= 0) return false;
    const filePath = eventLogPath(safeSessionId);
    const tempPath = `${filePath}.tmp`;
    const checkpoint: SessionEvent = {
      eventId: crypto.randomUUID(),
      sessionId: safeSessionId,
      sessionSeq: sequence,
      type: 'session_checkpoint',
      timestamp: new Date().toISOString(),
      payload: { compacted: true },
    };
    fs.writeFileSync(tempPath, `${JSON.stringify(checkpoint)}\n`, 'utf8');
    fs.renameSync(tempPath, filePath);
    const stat = fs.statSync(filePath);
    lastSequenceCache.set(safeSessionId, { sequence, size: stat.size, mtimeMs: stat.mtimeMs });
    return true;
  }

  function appendEvent(session: SessionEventSession, input: SessionEventInput): {
    event: SessionEvent;
    previousSize: number;
    previousSequence: number;
    hadExistingFile: boolean;
  } {
    validateEventInput(input);
    const safeSessionId = sanitizeSessionId(session?.id);
    if (!safeSessionId) throw new SessionEventLogError('invalid_session_id');
    const existingPath = eventLogPath(safeSessionId);
    const hadExistingFile = fs.existsSync(existingPath);
    const previousSize = hadExistingFile ? fs.statSync(existingPath).size : 0;
    const previousSequence = ensureMetadata(session);
    const event: SessionEvent = {
      eventId: crypto.randomUUID(),
      sessionId: safeSessionId,
      sessionSeq: previousSequence + 1,
      type: String(input.type).trim(),
      timestamp: new Date().toISOString(),
      payload: input.payload,
      ...(input.commandId ? { commandId: String(input.commandId) } : {}),
    };
    try {
      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.appendFileSync(eventLogPath(safeSessionId), `${JSON.stringify(event)}\n`, 'utf8');
    } catch (cause) {
      throw new SessionEventLogError(`session_event_log_append_failed:${safeSessionId}`, { cause });
    }
    const stat = fs.statSync(eventLogPath(safeSessionId));
    lastSequenceCache.set(safeSessionId, { sequence: event.sessionSeq, size: stat.size, mtimeMs: stat.mtimeMs });
    session.eventSequence = event.sessionSeq;
    return { event, previousSize, previousSequence, hadExistingFile };
  }

  /** 先验证并读取完整日志，再追加单一事件；任何错误都不会修改会话元数据。 */
  function append(session: SessionEventSession, input: SessionEventInput): SessionEvent {
    return appendEvent(session, input).event;
  }

  /** 事件和会话快照共享提交边界，保存失败时回滚刚追加的事件。 */
  function appendAndCommit(
    session: SessionEventSession,
    input: SessionEventInput,
    commit: (event: SessionEvent) => void,
  ): SessionEvent {
    const appended = appendEvent(session, input);
    try {
      commit(appended.event);
      return appended.event;
    } catch (cause) {
      const filePath = eventLogPath(appended.event.sessionId);
      try {
        if (appended.hadExistingFile) fs.truncateSync(filePath, appended.previousSize);
        else fs.unlinkSync(filePath);
        lastSequenceCache.delete(appended.event.sessionId);
        session.eventSequence = appended.previousSequence;
      } catch (rollbackCause) {
        (cause as Error & { rollbackCause?: unknown }).rollbackCause = rollbackCause;
      }
      throw new SessionEventLogError(`session_event_commit_failed:${appended.event.sessionId}`, { cause });
    }
  }

  /** 定期压缩超限日志；不存在对应会话元数据时不擅自重置序号。 */
  function cleanup(sessions: SessionEventSession[] = []): number {
    const sequenceById = new Map(sessions.map((session) => [sanitizeSessionId(session?.id), normalizeSequence(session?.eventSequence)]));
    let compactedCount = 0;
    for (const file of fs.readdirSync(sessionsDir)) {
      if (!file.endsWith('.events.ndjson')) continue;
      const sessionId = file.slice(0, -'.events.ndjson'.length);
      const filePath = path.join(sessionsDir, file);
      if (fs.statSync(filePath).size <= maxEventLogBytes) continue;
      const sequence = sequenceById.get(sessionId);
      if (sequence && compact({ id: sessionId, eventSequence: sequence })) compactedCount += 1;
    }
    return compactedCount;
  }

  return { append, appendAndCommit, cleanup, compact, ensureMetadata, eventLogPath, getLastSequence, read };
}
