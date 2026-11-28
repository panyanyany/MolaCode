function compactRaw(value) {
  if (!value || typeof value !== 'object') return value;
  let json;
  try { json = JSON.stringify(value); }
  catch { return { unserializable: true, preview: String(value) }; }
  if (json.length <= 4000) return value;
  return { truncated: true, preview: json.slice(0, 4000) };
}

export function normalizeGatewayEvent(gatewayEvent) {
  if (!gatewayEvent || typeof gatewayEvent !== 'object') return null;
  const type = String(gatewayEvent.type || '');
  if (!type) return null;
  return { type: 'hermes_event', event: gatewayEvent };
}

export function runnerSession(sessionId, info = {}, resumed = false) {
  return { type: 'hermes_session', sessionId: String(sessionId || ''), info: info || {}, resumed: !!resumed };
}

export function runnerComplete(payload = {}) {
  return {
    type: 'hermes_done',
    status: String(payload.status || 'complete'),
    text: String(payload.text || ''),
    usage: payload.usage || null,
    raw: compactRaw(payload),
  };
}

export function runnerError(message, raw = null) {
  return { type: 'hermes_error', message: String(message || 'Hermes runtime failed'), raw: compactRaw(raw) };
}
