import assert from 'node:assert/strict';
import test from 'node:test';

import { decideSessionSnapshotApplication, shouldTrackSessionSnapshotSequence } from '../../src/session/snapshot-sequence';

test('preload 预览不推进有序事件同步基线', () => {
  // 预加载只是短窗口；若推进基线，随后同序号权威快照会被误判为过期。
  assert.equal(shouldTrackSessionSnapshotSequence({ preloadOnly: true, eventSequence: 7 }), false);
});

test('普通快照仍参与有序事件同步基线', () => {
  assert.equal(shouldTrackSessionSnapshotSequence({ eventSequence: 7 }), true);
  assert.equal(shouldTrackSessionSnapshotSequence({ orderedEvent: true, eventSequence: 7 }), false);
});


test('快照应用决策保留序号、版本与窗口替换边界', () => {
  const cached = { snapshot: { updated: '2026-09-08', messages: [{}, {}] } };
  const base = { cached, knownSequence: 7, isActiveSessionLoadResponse: false };
  const cases = [
    { title: '旧序号不能被权威标记绕过', message: { eventSequence: 7 }, snapshot: { authoritative: true }, replace: false, stale: true },
    { title: '预览不推进序号也不缩短窗口', message: { eventSequence: 8, preloadOnly: true }, snapshot: { updated: '2026-09-09', messages: [{}] }, replace: false, stale: false },
    { title: '同版本短窗口保留缓存', message: { eventSequence: 8 }, snapshot: { updated: '2026-09-08', messages: [{}] }, replace: false, stale: false },
    { title: '较旧版本保留缓存', message: { eventSequence: 8 }, snapshot: { updated: '2026-09-07', messages: [{}, {}, {}] }, replace: false, stale: false },
    { title: '同版本完整窗口允许替换', message: { eventSequence: 8 }, snapshot: { updated: '2026-09-08', messages: [{}, {}] }, replace: true, stale: false },
    { title: '显式替换保留既有优先级', message: { eventSequence: 8, preloadOnly: true }, snapshot: { replaceMessages: true }, replace: true, stale: false },
    { title: '有序事件不重复校验序号', message: { eventSequence: 7, orderedEvent: true }, snapshot: { authoritative: true }, replace: true, stale: false },
  ];
  for (const entry of cases) {
    const result = decideSessionSnapshotApplication({ ...base, message: entry.message, snapshot: entry.snapshot });
    assert.equal(result.shouldReplaceMessages, entry.replace, entry.title);
    assert.equal(result.isStaleSnapshot, entry.stale, entry.title);
  }
  assert.equal(decideSessionSnapshotApplication({ ...base, message: {}, snapshot: { updated: '2026-09-07' }, isActiveSessionLoadResponse: true }).shouldReplaceMessages, true);
  assert.equal(decideSessionSnapshotApplication({
    ...base,
    cached: { snapshot: { updated: '2026-09-08', historyPending: true, messages: [{}, {}, {}] } },
    message: {},
    snapshot: { updated: '2026-09-08', historyPending: true, messages: [{}] },
    isActiveSessionLoadResponse: true,
  }).shouldReplaceMessages, false, '活动同步的 pending 短窗口不能缩短已加载历史');
});

test('无序活动刷新收到完全相同窗口时跳过替换', () => {
  const messages = [{ role: 'user', content: 'hello' }];
  const result = decideSessionSnapshotApplication({
    cached: { snapshot: { updated: '2026-09-08', messages } },
    knownSequence: 0,
    isActiveSessionLoadResponse: false,
    message: {},
    snapshot: { updated: '2026-09-08', messages: [{ ...messages[0] }] },
  });
  assert.equal(result.shouldReplaceMessages, false);
});

test('重复的权威窗口也跳过替换，避免再次触发整棵消息树渲染', () => {
  const messages = [{ role: 'assistant', content: 'same' }];
  const result = decideSessionSnapshotApplication({
    cached: { snapshot: { updated: '2026-09-08', messages } },
    knownSequence: 0,
    isActiveSessionLoadResponse: false,
    message: {},
    snapshot: { updated: '2026-09-08', messages: [{ ...messages[0] }], authoritative: true },
  });
  assert.equal(result.shouldReplaceMessages, false);
});

// 现场：回合内 delta 不增加 sessionSeq，HTTP 快照已经更新却被等号判为 stale。
test('newer active authoritative snapshot refreshes content at the same event sequence', () => {
  const result = decideSessionSnapshotApplication({
    message: { eventSequence: 7 }, knownSequence: 7, isActiveSessionLoadResponse: true,
    cached: { snapshot: { updated: '2026-10-14T13:34:32.527Z', messages: [{ content: '旧内容' }] } },
    snapshot: { authoritative: true, updated: '2026-10-14T13:37:18.867Z', messages: [{ content: '最新内容' }] },
  });
  assert.equal(result.isStaleSnapshot, false);
  assert.equal(result.shouldReplaceMessages, true);
});

test('same-time active authoritative refresh is accepted only when body notification version advances', () => {
  const base = {
    message: { eventSequence: 7 }, knownSequence: 7, isActiveSessionLoadResponse: true,
    cached: { snapshot: { updated: '2026-10-14T13:37:18.867Z', notificationVersion: 3, messages: [{ content: '旧提示' }] } },
    snapshot: { authoritative: true, updated: '2026-10-14T13:37:18.867Z', notificationVersion: 4,
      messages: [{ content: '新提示' }] },
  };
  const accepted = decideSessionSnapshotApplication(base);
  assert.equal(accepted.isStaleSnapshot, false);
  assert.equal(accepted.shouldReplaceMessages, true);

  for (const override of [
    { message: { eventSequence: 6 } },
    { snapshot: { ...base.snapshot, notificationVersion: 3 } },
    { snapshot: { ...base.snapshot, updated: '2026-10-14T13:37:18.866Z' } },
    { snapshot: { ...base.snapshot, projection: 'preview' } },
    { isActiveSessionLoadResponse: false },
  ]) {
    const rejected = decideSessionSnapshotApplication({ ...base, ...override });
    assert.equal(rejected.isStaleSnapshot, true);
    assert.equal(rejected.shouldReplaceMessages, false);
  }
});

// 只放宽主动权威加载的同序号新版本；旧序号、旧版本及 preview 不能借机覆盖。
test('same-sequence refresh keeps old sequence, version and preview guards', () => {
  const base = {
    message: { eventSequence: 7 }, knownSequence: 7, isActiveSessionLoadResponse: true,
    cached: { snapshot: { updated: '2026-10-14T13:37:00.000Z', messages: [{ content: '缓存' }] } },
    snapshot: { authoritative: true, updated: '2026-10-14T13:38:00.000Z', messages: [{ content: '新' }] },
  };
  for (const override of [
    { message: { eventSequence: 6 } },
    { snapshot: { ...base.snapshot, updated: '2026-10-14T13:36:00.000Z' } },
    { snapshot: { ...base.snapshot, projection: 'preview' } },
    { isActiveSessionLoadResponse: false },
  ]) {
    const result = decideSessionSnapshotApplication({ ...base, ...override });
    assert.equal(result.isStaleSnapshot, true);
    assert.equal(result.shouldReplaceMessages, false);
  }
});

// 缓存淘汰不能阻止主动权威加载恢复正文；序号防回退仍然生效。
test('同序号主动权威加载在缓存缺失时恢复正文', () => {
  const base = {
    message: { eventSequence: 7 }, knownSequence: 7, isActiveSessionLoadResponse: true,
    snapshot: { authoritative: true, updated: '2026-10-14T13:38:00.000Z', messages: [{ content: '恢复正文' }] },
  };
  assert.equal(decideSessionSnapshotApplication(base).shouldReplaceMessages, true);
  for (const override of [
    { message: { eventSequence: 6 } },
    { snapshot: { ...base.snapshot, projection: 'preview' } },
    { isActiveSessionLoadResponse: false },
  ]) {
    assert.equal(decideSessionSnapshotApplication({ ...base, ...override }).shouldReplaceMessages, false);
  }
});

// 显式替换 preview 是既有优先级；本次同序号放行仍明确排除 lossy。
test('preview 的显式替换兼容规则不扩大同序号放行范围', () => {
  for (const flag of ['authoritative', 'replaceMessages']) {
    const base = {
      knownSequence: 7, isActiveSessionLoadResponse: true,
      snapshot: { projection: 'preview', [flag]: true },
    };
    assert.equal(decideSessionSnapshotApplication({ ...base, message: { eventSequence: 8 } }).shouldReplaceMessages, true);
    assert.equal(decideSessionSnapshotApplication({ ...base, message: { eventSequence: 7 } }).shouldReplaceMessages, false);
  }
});

test('只允许已经验证请求身份的校正刷新同序号同版本正文', () => {
  const base = {
    message: { eventSequence: 9 },
    snapshot: { updated: '2026-09-07', authoritative: true },
    cached: { snapshot: { updated: '2026-09-07' } },
    knownSequence: 9,
    isActiveSessionLoadResponse: true,
  };
  assert.equal(decideSessionSnapshotApplication(base).shouldReplaceMessages, false);
  assert.equal(decideSessionSnapshotApplication({ ...base, isSnapshotRecovery: true }).shouldReplaceMessages, true);
  assert.equal(decideSessionSnapshotApplication({ ...base, isSnapshotRecovery: true,
    snapshot: { ...base.snapshot, updated: '2026-09-06' } }).shouldReplaceMessages, false);
});
