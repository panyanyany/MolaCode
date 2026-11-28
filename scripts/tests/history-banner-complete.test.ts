// === shouldShowCompleteHistoryBanner 单元测试 ===

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldShowCompleteHistoryBanner } from '../../src/ui/history-autoload';

test('shouldShowCompleteHistoryBanner: historyPending=true 时返回 false', () => {
  const result = shouldShowCompleteHistoryBanner({
    reason: 'session_history_chunk',
    previousStatus: 'loading',
    historyPending: true,
  });
  assert.equal(result, false);
});

test('shouldShowCompleteHistoryBanner: reason 不是 session_history_chunk 时返回 false', () => {
  const result = shouldShowCompleteHistoryBanner({
    reason: 'session_load',
    previousStatus: 'loading',
    historyPending: false,
  });
  assert.equal(result, false);
});

test('shouldShowCompleteHistoryBanner: previousStatus 是 hidden 时返回 false', () => {
  const result = shouldShowCompleteHistoryBanner({
    reason: 'session_history_chunk',
    previousStatus: 'hidden',
    historyPending: false,
  });
  assert.equal(result, false);
});

test('shouldShowCompleteHistoryBanner: previousStatus 是 complete 时返回 false', () => {
  const result = shouldShowCompleteHistoryBanner({
    reason: 'session_history_chunk',
    previousStatus: 'complete',
    historyPending: false,
  });
  assert.equal(result, false);
});

test('shouldShowCompleteHistoryBanner: previousStatus 是 error 时返回 false', () => {
  const result = shouldShowCompleteHistoryBanner({
    reason: 'session_history_chunk',
    previousStatus: 'error',
    historyPending: false,
  });
  assert.equal(result, false);
});

test('shouldShowCompleteHistoryBanner: previousStatus=loading + reason=session_history_chunk + historyPending=false 时返回 true', () => {
  const result = shouldShowCompleteHistoryBanner({
    reason: 'session_history_chunk',
    previousStatus: 'loading',
    historyPending: false,
  });
  assert.equal(result, true);
});

test('shouldShowCompleteHistoryBanner: previousStatus=progress + reason=session_history_chunk + historyPending=false 时返回 true', () => {
  const result = shouldShowCompleteHistoryBanner({
    reason: 'session_history_chunk',
    previousStatus: 'progress',
    historyPending: false,
  });
  assert.equal(result, true);
});
