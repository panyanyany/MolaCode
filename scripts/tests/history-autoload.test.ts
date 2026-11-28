import assert from 'node:assert/strict';
import test from 'node:test';

import {
  shouldAutoloadHistory,
} from '../../src/ui/history-autoload';

test('history autoload continues when initial render does not overflow the viewport', () => {
  assert.equal(shouldAutoloadHistory({
    historyPending: true,
    currentHistoryLoading: false,
    scrollTop: 0,
    scrollHeight: 640,
    clientHeight: 800,
  }), true);
});

test('history autoload stays idle when the user is still several pixels from the top', () => {
  assert.equal(shouldAutoloadHistory({
    historyPending: true,
    currentHistoryLoading: false,
    scrollTop: 40,
    scrollHeight: 1600,
    clientHeight: 800,
  }), false);
});

test('history autoload stays idle away from the top once the list is scrollable', () => {
  assert.equal(shouldAutoloadHistory({
    historyPending: true,
    currentHistoryLoading: false,
    scrollTop: 160,
    scrollHeight: 1600,
    clientHeight: 800,
  }), false);
});

test('history autoload stays idle while a fetch is already in flight', () => {
  assert.equal(shouldAutoloadHistory({
    historyPending: true,
    currentHistoryLoading: true,
    scrollTop: 0,
    scrollHeight: 640,
    clientHeight: 800,
  }), false);
});
