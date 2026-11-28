const TURN_ENDED_CODES = new Set([
  'TURN_NOT_FOUND',
  'TURN_ALREADY_COMPLETED',
]);
const TURN_STALE_CODES = new Set(['STALE_TURN', 'TURN_NOT_ACTIVE']);

// 将 Codex 错误归类，只有明确表示 turn 已结束或过期时才允许自动续接。
export function classifyCodexTurnError(error) {
  const code = String(error?.code || error?.data?.code || '').trim().toUpperCase();
  const message = String(error?.message || error || '').trim().toLowerCase();
  if (TURN_STALE_CODES.has(code)) return 'turn-stale';
  if (TURN_ENDED_CODES.has(code)) return 'turn-ended';
  if (/\bturn\b[^\n]*(ended|complete|completed|expired|stale|not active|not found)/i.test(message)) {
    return /stale|expired|not active/i.test(message) ? 'turn-stale' : 'turn-ended';
  }
  if (code.includes('TIMEOUT') || /timed out|timeout|disconnected|connection/i.test(message)) return 'transport';
  if (code.includes('PERMISSION') || /permission|approval|forbidden|unauthorized/i.test(message)) return 'permission';
  if (code.includes('INVALID') || /invalid|malformed|missing parameter/i.test(message)) return 'invalid-request';
  if (code.includes('INTERNAL') || /internal|server error/i.test(message)) return 'internal';
  return 'unknown';
}

// 本地没有活动 turn 时构造与 Codex terminal error 相同语义的错误。
export function buildTurnEndedError(message = '当前 Codex turn 已结束') {
  return Object.assign(new Error(message), { code: 'TURN_NOT_ACTIVE' });
}

// 判断错误是否明确允许从旧 turn 续接到新 turn。
export function isTurnEndedError(error) {
  const kind = classifyCodexTurnError(error);
  return kind === 'turn-ended' || kind === 'turn-stale';
}
