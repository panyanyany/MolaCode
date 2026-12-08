const crypto = require('node:crypto');

const DEFAULT_DEDUPE_WINDOW_MS = 5000;
const DEFAULT_MAX_RAW_EVENT_LENGTH = 2000;
const MAX_MESSAGE_LENGTH = 1200;
const MAX_SNAPSHOT_TOOL_CALLS = 8;
const REDACTED = '[REDACTED]';
const SENSITIVE_KEY_PATTERN = /(?:api[_-]?key|token|authorization|password|passwd|secret|credential|cookie|openai_api_key|anthropic_api_key)/i;

function truncateString(value, maxLength = DEFAULT_MAX_RAW_EVENT_LENGTH) {
  const text = String(value || '');
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}…[truncated ${text.length - maxLength} chars]`;
}

function sanitizeValue(value, options = {}, depth = 0) {
  const maxRawEventLength = options.maxRawEventLength || DEFAULT_MAX_RAW_EVENT_LENGTH;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return truncateString(value, maxRawEventLength);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (typeof value !== 'object') return truncateString(String(value), maxRawEventLength);
  if (depth >= 6) return '[MaxDepth]';
  if (Array.isArray(value)) {
    return value.slice(0, 30).map((item) => sanitizeValue(item, options, depth + 1));
  }
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      output[key] = REDACTED;
      continue;
    }
    output[key] = sanitizeValue(item, options, depth + 1);
  }
  return output;
}

function shouldCaptureCodexRuntimeError(event) {
  if (!event || event.type !== 'error') return false;
  const message = String(event.message || '');
  return /^Reconnecting\.\.\./.test(message)
    || /flagged for possible cybersecurity risk/i.test(message)
    || /stream disconnected before completion/i.test(message);
}

function hashText(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 12);
}

function normalizeMessage(message) {
  return String(message || '').replace(/\s+/g, ' ').trim();
}

function pruneRuntimeAuditRecent(entry, nowMs, dedupeWindowMs) {
  if (!Array.isArray(entry.runtimeAuditRecent)) entry.runtimeAuditRecent = [];
  entry.runtimeAuditRecent = entry.runtimeAuditRecent.filter((item) => item && nowMs - item.at <= dedupeWindowMs);
  return entry.runtimeAuditRecent;
}

function isDuplicate(entry, key, nowMs, dedupeWindowMs) {
  const recent = pruneRuntimeAuditRecent(entry, nowMs, dedupeWindowMs);
  if (recent.some((item) => item.key === key)) return true;
  recent.push({ key, at: nowMs });
  return false;
}

function activeToolCallsSnapshot(entry, options) {
  const calls = Array.isArray(entry?.toolCalls) ? entry.toolCalls : [];
  return calls
    .filter((tool) => tool && tool.done === false)
    .slice(0, MAX_SNAPSHOT_TOOL_CALLS)
    .map((tool) => sanitizeValue({
      id: tool.id || null,
      name: tool.name || null,
      kind: tool.kind || null,
      input: tool.input !== undefined ? tool.input : null,
      meta: tool.meta ? { subtitle: tool.meta.subtitle || null, status: tool.meta.status || null } : null,
    }, options));
}

function activeToolCallsDedupeKey(snapshot) {
  if (!Array.isArray(snapshot) || snapshot.length === 0) return 'none';
  return snapshot
    .map((tool) => `${tool?.id || ''}:${tool?.name || ''}:${tool?.kind || ''}`)
    .join('|');
}

function buildAuditResult(input, capturedAt) {
  const result = {
    persisted: true,
    capturedAt,
    note: 'Captured from Codex stream error event',
    message: input.message || '',
    inputAvailability: input.inputAvailability || 'unknown',
    rawEventSanitized: input.rawEventSanitized || null,
  };
  if (input.activeToolCallsSnapshot) result.activeToolCallsSnapshot = input.activeToolCallsSnapshot;
  return result;
}

function touchEntryAssistantTimes(entry, capturedAt) {
  if (!entry.firstResponseAt) entry.firstResponseAt = capturedAt;
  entry.lastAppendedAt = capturedAt;
}

function appendEntryToolSegment(entry, tool) {
  if (!Array.isArray(entry.segments)) entry.segments = [];
  entry.segments.push({
    type: 'tool_call',
    id: tool.id,
    name: tool.name || 'Tool',
    input: tool.input !== undefined ? tool.input : null,
    result: tool.result !== undefined ? tool.result : undefined,
    kind: tool.kind || null,
    meta: tool.meta || null,
    done: !!tool.done,
  });
}

function safeWsSend(wsSend, ws, payload) {
  if (typeof wsSend !== 'function') return;
  try {
    wsSend(ws || null, payload);
  } catch {}
}

function maybeAppendCodexRuntimeAuditTool(entry, event, sessionId, deps = {}) {
  try {
    if (!entry || !shouldCaptureCodexRuntimeError(event)) return { appended: false, reason: 'not_capture_target' };

    const dedupeWindowMs = deps.dedupeWindowMs || DEFAULT_DEDUPE_WINDOW_MS;
    const maxRawEventLength = deps.maxRawEventLength || DEFAULT_MAX_RAW_EVENT_LENGTH;
    const nowValue = typeof deps.now === 'function' ? deps.now() : new Date();
    const nowMs = nowValue instanceof Date ? nowValue.getTime() : new Date(nowValue).getTime();
    const capturedAt = new Date(nowMs).toISOString();
    const message = truncateString(event.message || '', MAX_MESSAGE_LENGTH);
    if (!Array.isArray(entry.toolCalls)) entry.toolCalls = [];
    const snapshot = activeToolCallsSnapshot(entry, { maxRawEventLength });
    const key = `codex:error:${hashText(`${normalizeMessage(event.message || '')}:${activeToolCallsDedupeKey(snapshot)}`)}`;

    if (isDuplicate(entry, key, nowMs, dedupeWindowMs)) {
      return { appended: false, deduped: true, reason: 'duplicate_runtime_audit_event' };
    }

    const input = {
      source: 'codex-cli',
      eventType: 'error',
      message,
      rawEventSanitized: sanitizeValue(event, { maxRawEventLength }),
      inputAvailability: snapshot.length > 0 ? 'active_tool_calls_snapshot' : 'not_emitted_by_runtime',
    };
    if (snapshot.length > 0) input.activeToolCallsSnapshot = snapshot;

    const result = buildAuditResult(input, capturedAt);
    const toolUseId = `runtime-error-${nowMs}-${hashText(`${sessionId || ''}:${message}:${activeToolCallsDedupeKey(snapshot)}`)}`;
    const tool = {
      id: toolUseId,
      name: 'RuntimeError',
      kind: 'runtime_error',
      input,
      result,
      meta: {
        title: 'Runtime Audit Event',
        subtitle: truncateString(message, 160),
        status: 'error',
        audit: true,
        synthetic: true,
      },
      done: true,
    };

    entry.toolCalls.push(tool);
    appendEntryToolSegment(entry, tool);
    touchEntryAssistantTimes(entry, capturedAt);

    // 优先走统一 sendRuntimeMessage，确保审计工具事件也带上 assistant 身份与单调 streamSeq。
    const emitRuntime = (payload) => (
      typeof entry.sendRuntimeMessage === 'function'
        ? entry.sendRuntimeMessage(payload)
        : safeWsSend(deps.wsSend, entry.ws, payload)
    );
    emitRuntime({
      type: 'tool_start',
      sessionId,
      name: tool.name,
      toolUseId: tool.id,
      input: tool.input,
      kind: tool.kind,
      meta: tool.meta,
    });
    emitRuntime({
      type: 'tool_end',
      sessionId,
      toolUseId: tool.id,
      result: tool.result,
      kind: tool.kind,
      meta: tool.meta,
    });

    return { appended: true, toolUseId };
  } catch (error) {
    return { appended: false, reason: error?.message || String(error) };
  }
}

module.exports = {
  maybeAppendCodexRuntimeAuditTool,
  sanitizeValue,
  shouldCaptureCodexRuntimeError,
};
