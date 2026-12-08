// @ts-nocheck

const ALLOWED_KINDS = new Set([
  'tool',
  'background_task',
  'subagent',
  'reasoning',
  'command',
  'file_change',
  'mcp',
  'status',
]);

const ALLOWED_STATUSES = new Set([
  'queued',
  'running',
  'completed',
  'failed',
]);

function trimText(value: unknown, limit = 280): string {
  const raw = typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, Math.max(0, limit - 3))}...`;
}

export function normalizeKind(value: unknown): string {
  const kind = String(value || '').trim().toLowerCase();
  if (ALLOWED_KINDS.has(kind)) return kind;
  return 'status';
}

export function normalizeStatus(value: unknown): string {
  const status = String(value || '').trim().toLowerCase();
  if (ALLOWED_STATUSES.has(status)) return status;
  return 'running';
}

export function buildRuntimeActivity(payload: any = {}) {
  if (!payload.sessionId || !payload.agent) return null;
  const sourceEventType = trimText(payload.sourceEventType || payload.eventType || 'unknown', 120);
  const activityId = trimText(payload.activityId || payload.id || `${payload.agent}:${sourceEventType}`, 160);
  if (!activityId) return null;
  return {
    type: 'runtime_activity',
    sessionId: String(payload.sessionId),
    agent: String(payload.agent),
    activityId,
    parentActivityId: trimText(payload.parentActivityId || payload.parentId || '', 160) || null,
    kind: normalizeKind(payload.kind),
    title: trimText(payload.title || payload.name || payload.label || '', 200) || '运行活动',
    detail: trimText(payload.detail || payload.message || payload.summary || '', 320) || '',
    status: normalizeStatus(payload.status),
    sourceEventType,
    timestamp: typeof payload.timestamp === 'string' && payload.timestamp ? payload.timestamp : new Date().toISOString(),
    meta: payload.meta && typeof payload.meta === 'object' ? payload.meta : null,
  };
}

export function emitRuntimeActivity(wsSend: any, entry: any, payload: any = {}) {
  if (!entry) return null;
  const hasUnifiedSender = typeof entry.sendRuntimeMessage === 'function';
  if (!hasUnifiedSender && (typeof wsSend !== 'function' || !entry.ws)) return null;
  const message = buildRuntimeActivity({
    sessionId: payload.sessionId || entry.sessionId,
    agent: payload.agent || entry.agent,
    ...payload,
  });
  if (!message) return null;
  // 优先走统一 sendRuntimeMessage，确保全部 Agent 的运行活动帧共享助手身份与单调 streamSeq。
  if (hasUnifiedSender) {
    entry.sendRuntimeMessage(message);
  } else {
    wsSend(entry.ws, message);
  }
  return message;
}

export function summarizeUnknownEvent(event: any = {}) {
  const summary = {
    eventType: trimText(event?.type || 'unknown', 80) || 'unknown',
    partType: trimText(event?.part?.type || '', 80) || null,
    itemType: trimText(event?.item?.type || '', 80) || null,
  };
  for (const key of ['id', 'sessionID', 'session_id', 'thread_id', 'callID', 'status']) {
    const value = trimText(event?.[key], 120);
    if (value) summary[key] = value;
  }
  if (event?.part && typeof event.part === 'object') {
    for (const key of ['id', 'type', 'callID', 'tool', 'status', 'title']) {
      const value = trimText(event.part?.[key], 120);
      if (value) summary[`part.${key}`] = value;
    }
  }
  if (event?.item && typeof event.item === 'object') {
    for (const key of ['id', 'type', 'status', 'title', 'name', 'tool_name', 'command', 'path']) {
      const value = trimText(event.item?.[key], 120);
      if (value) summary[`item.${key}`] = value;
    }
    const readableTitle = trimText(
      event.item?.title
      || event.item?.name
      || event.item?.tool_name
      || event.item?.command
      || event.item?.path
      || event.item?.text
      || '',
      160,
    );
    if (readableTitle) summary.itemReadable = readableTitle;
  }
  return summary;
}

export function sampleUnknownEvent(plog: any, entry: any, payload: any = {}) {
  if (typeof plog !== 'function') return null;
  const event = payload.event || {};
  const summary = summarizeUnknownEvent(event);
  const record = {
    agent: String(payload.agent || entry?.agent || 'unknown'),
    sessionId: String(payload.sessionId || entry?.sessionId || ''),
    // 与浏览器上报的活动 ID 对照，区分主回合和迟到的子代理活动。
    turnId: trimText(event.turn_id, 120) || null,
    activeTurnId: trimText(entry?.codexTurnId, 120) || null,
    summary,
  };
  plog('INFO', 'runtime_activity_unknown', record);
  return record;
}
