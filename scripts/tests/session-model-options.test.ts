import assert from 'node:assert/strict';
import test from 'node:test';
import { createSettingsQuery } from '../../src/session/settings-query';
import { sessionSettings, settingCommand, type SessionSettings } from '../../src/shared/session-settings';
import { emitWsEvent, waitForWsEvent } from '../../src/ws/events';

/** 模拟真实事件总线，允许控制独立请求的先后次序。 */
function fixture() {
  const context = { agent: 'agy', sessionId: 'a' };
  const sent: any[] = [];
  const applied: SessionSettings[] = [];
  const errors: string[] = [];
  const query = createSettingsQuery({
    context: () => ({ ...context }), connected: () => true,
    send: packet => sent.push(packet), apply: value => applied.push(value), fail: message => errors.push(message),
  });
  const value = (name: string, revision: number) => sessionSettings({
    ...context, settingsRevision: revision, model: name, agyOptions: { model: { current: name, choices: [] } },
  });
  return { context, query, value, applied, sent, errors };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('两个面板共用 Query，切回和重连保留展示，取消的请求不覆盖新连接', async t => {
  const { query, context, value, sent, errors } = fixture();
  t.after(query.clear);
  query.hydrate(value('first', 1));
  query.refresh();
  query.refresh();
  assert.equal(sent.length, 1);
  assert.equal(query.response?.options?.model?.current, 'first');
  context.sessionId = 'b';
  query.refresh();
  assert.equal(query.response?.options, undefined);
  emitWsEvent('session_settings', { ...sent[0], error: '迟到' });
  emitWsEvent('session_settings', { ...sent[1], settings: value('second', 2) });
  await flush();
  assert.equal(query.response?.options?.model?.current, 'second');
  context.sessionId = 'a';
  query.refresh();
  query.reconnect();
  assert.equal(sent.length, 4);
  emitWsEvent('session_settings', { ...sent[2], settings: value('cancelled', 9) });
  emitWsEvent('session_settings', { ...sent[3], settings: value('fresh', 3) });
  await flush();
  assert.deepEqual(errors, []);
  assert.equal(query.response?.options?.model?.current, 'fresh');
  query.clear();
  assert.equal(query.response, undefined);
});

test('查询失败保留已确认选项，重试与凭据切换隔离', async t => {
  const { query, value, sent, errors } = fixture();
  t.after(query.clear);
  query.hydrate(value('cached', 1));
  query.refresh();
  emitWsEvent('session_settings', { ...sent[0], error: '查询失败' });
  await flush();
  assert.deepEqual(errors, ['查询失败']);
  assert.equal(query.response?.options?.model?.current, 'cached');
  // 旧正文、同版本正文和有变动的新正文都不能替代成功的独立查询。
  query.hydrate(value('old', 0));
  query.hydrate(value('stale', 1));
  assert.equal(query.response?.options?.model?.current, 'cached');
  query.hydrate(value('changed', 2));
  assert.equal(query.response?.error, '查询失败');
  assert.deepEqual(errors, ['查询失败']);
  query.refresh();
  assert.equal(sent.length, 2);
  query.clear();
  emitWsEvent('session_settings', { ...sent[1], settings: value('late', 10) });
  await flush();
  assert.equal(query.response, undefined);
});

test('多 Agent 共用版本合并，旧 HTTP、查询结果、广播均不能覆盖新设置', async t => {
  const { query, context, value, sent, applied } = fixture();
  t.after(query.clear);
  for (const agent of ['codex', 'claude', 'opencode', 'agy']) {
    context.agent = agent;
    const old = value('old', 2);
    const next = value('changed', 3);
    query.hydrate(old);
    query.refresh();
    query.receive(next);
    assert.equal(query.receive(old), false);
    emitWsEvent('session_settings', { ...sent.at(-1), settings: old });
    await flush();
    assert.deepEqual(applied.at(-1), next);
    assert.deepEqual(query.hydrate(old), next);
  }
});

test('设置适配器区分 ACP、OpenCode 模型前缀及独立 Provider', () => {
  assert.deepEqual(settingCommand('a', 'agy', 'effort', 'high'),
    { type: 'set_agy_session_option', sessionId: 'a', kind: 'effort', value: 'high' });
  assert.deepEqual(settingCommand('a', 'opencode', 'provider', 'local/model'),
    { type: 'set_session_model', sessionId: 'a', agent: 'opencode', model: 'local/model' });
  assert.deepEqual(settingCommand('a', 'claude', 'provider', null),
    { type: 'set_session_provider', sessionId: 'a', agent: 'claude', provider: null });
});

test('同步发送抛错立即移除监听，等待只拒绝一次并保留发送异常', async () => {
  const failure = new Error('连接已断开');
  let matches = 0;
  const signal = new AbortController();
  const waiting = waitForWsEvent('send_failure', {
    signal: signal.signal, timeoutMs: 10, predicate: () => { matches++; return true; },
    send: () => { throw failure; },
  });
  await assert.rejects(waiting, error => error === failure);
  emitWsEvent('send_failure', {});
  signal.abort();
  assert.equal(matches, 0);
});

test('当前会话一次模型推送只提交一次，旧回执不能回退运行时', async t => {
  const context = { agent: 'codex', sessionId: 'model' };
  const calls: unknown[] = [];
  const query = createSettingsQuery({
    context: () => context, connected: () => true,
    send: packet => emitWsEvent('session_settings', { ...packet as object, settings: sessionSettings(context) }),
    apply: (settings, runtime) => calls.push([settings.model, runtime]),
    fail: message => assert.fail(message),
  });
  t.after(query.clear);
  query.refresh();
  await flush();
  const runtime = { activeChannelKey: 'channel', runtimeCount: 1 };
  query.receive(sessionSettings({ ...context, model: 'new', settingsRevision: 2 }), runtime);
  query.receive(sessionSettings(context), { runtimeCount: 0 });
  assert.deepEqual(calls, [['', undefined], ['new', runtime]]);
});
