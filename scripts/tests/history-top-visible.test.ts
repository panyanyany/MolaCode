import assert from 'node:assert/strict';
import test from 'node:test';

import { decideHistoryTopVisibleDispatch } from '../../src/ui/chat/history-top-visible';

test('程序化滚动到顶部不会触发历史分页', () => {
  assert.deepEqual(decideHistoryTopVisibleDispatch({
    scrollTop: 0,
    userIntentGeneration: 0,
    consumedIntentGeneration: 0,
    userIntentExpiresAt: 0,
    now: 100,
  }), {
    dispatch: false,
    reason: 'no_unconsumed_user_intent',
  });
});

test('新的用户上滚意图到达真正顶部时只触发一次', () => {
  assert.deepEqual(decideHistoryTopVisibleDispatch({
    scrollTop: 0,
    userIntentGeneration: 4,
    consumedIntentGeneration: 3,
    userIntentExpiresAt: 500,
    now: 100,
  }), {
    dispatch: true,
    reason: 'user_scroll',
  });
  assert.deepEqual(decideHistoryTopVisibleDispatch({
    scrollTop: 0,
    userIntentGeneration: 4,
    consumedIntentGeneration: 4,
    userIntentExpiresAt: 500,
    now: 100,
  }), {
    dispatch: false,
    reason: 'no_unconsumed_user_intent',
  });
});

test('用户只上翻几条消息时不会触发历史分页', () => {
  assert.deepEqual(decideHistoryTopVisibleDispatch({
    scrollTop: 46,
    userIntentGeneration: 4,
    consumedIntentGeneration: 3,
    userIntentExpiresAt: 500,
    now: 100,
  }), {
    dispatch: false,
    reason: 'below_threshold',
  });
});

test('用户输入未到顶部时不触发历史分页', () => {
  assert.deepEqual(decideHistoryTopVisibleDispatch({
    scrollTop: 81,
    userIntentGeneration: 1,
    consumedIntentGeneration: 0,
    userIntentExpiresAt: 500,
    now: 100,
  }), {
    dispatch: false,
    reason: 'below_threshold',
  });
});

test('过期的用户输入不会在稍后的程序化滚动中触发历史分页', () => {
  assert.deepEqual(decideHistoryTopVisibleDispatch({
    scrollTop: 0,
    userIntentGeneration: 2,
    consumedIntentGeneration: 1,
    userIntentExpiresAt: 100,
    now: 101,
  }), {
    dispatch: false,
    reason: 'no_unconsumed_user_intent',
  });
});
