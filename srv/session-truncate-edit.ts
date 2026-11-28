// @ts-nocheck

import { markPendingThreadCarryover } from './session-thread-carryover';
export { peekPendingThreadCarryover as peekPendingTruncateEditCarryover, consumePendingThreadCarryover as consumePendingTruncateEditCarryover } from './session-thread-carryover';

export const TRUNCATE_EDIT_CARRYOVER_REASON = 'truncate_edit';

export function normalizeAnchorValue(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function normalizeMessageAnchor(anchor) {
  return {
    clientMessageId: normalizeAnchorValue(anchor?.clientMessageId),
    timestamp: normalizeAnchorValue(anchor?.timestamp),
  };
}

export function hasMessageAnchor(anchor) {
  const normalized = normalizeMessageAnchor(anchor);
  return !!(normalized.clientMessageId || normalized.timestamp);
}

export function messageMatchesAnchor(message, anchor) {
  const normalized = normalizeMessageAnchor(anchor);
  if (normalized.clientMessageId) return normalizeAnchorValue(message?.clientMessageId) === normalized.clientMessageId;
  if (normalized.timestamp) return normalizeAnchorValue(message?.timestamp) === normalized.timestamp;
  return false;
}

export function findUserMessageIndexByAnchor(messages, anchor) {
  if (!hasMessageAnchor(anchor)) return -1;
  const list = Array.isArray(messages) ? messages : [];
  return list.findIndex((message) => message?.role === 'user' && messageMatchesAnchor(message, anchor));
}

export function planTruncateSessionForEdit(messages, anchor) {
  const list = Array.isArray(messages) ? messages : [];
  const normalizedAnchor = normalizeMessageAnchor(anchor);
  if (!hasMessageAnchor(normalizedAnchor)) {
    return { ok: false, error: 'missing_anchor', anchor: normalizedAnchor };
  }
  const index = findUserMessageIndexByAnchor(list, normalizedAnchor);
  if (index < 0) {
    return { ok: false, error: 'anchor_not_found', anchor: normalizedAnchor };
  }
  return {
    ok: true,
    anchor: normalizedAnchor,
    index,
    editText: String(list[index]?.content || ''),
    messages: list.slice(0, index),
    removedCount: list.length - index,
  };
}

export function markPendingTruncateEditCarryover(session, anchor, nowIso = new Date().toISOString()) {
  if (!session || typeof session !== 'object') return null;
  const normalizedAnchor = normalizeMessageAnchor(anchor);
  const marker = markPendingThreadCarryover(session, TRUNCATE_EDIT_CARRYOVER_REASON, { anchor: normalizedAnchor });
  marker.createdAt = nowIso;
  return marker;
}
