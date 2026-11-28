import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createClientDiagnosticsBroker, type DiagnosticSocket } from '../../srv/client-diagnostics-broker';

/** 使用不同设备令牌，通过公开接口验证认证及连接归属。 */
function fixture(timeoutMs = 1000) {
  const tokens = new Set(['caller', 'phone', 'desktop']);
  const sent: { socket: DiagnosticSocket; message: Record<string, unknown> }[] = [];
  const broker = createClientDiagnosticsBroker({ hasActiveToken: (token) => tokens.has(token),
    send: (socket, message) => { sent.push({ socket, message }); }, timeoutMs });
  const phone = { wsId: 'phone-id', isAuthenticated: true, authToken: 'phone' };
  const desktop = { wsId: 'desktop-id', isAuthenticated: true, authToken: 'desktop' };
  broker.register(phone, { pageId: 'same-page', sessionId: 'session' });
  return { broker, tokens, sent, phone, desktop };
}

test('不同令牌单目标自动发现，多个目标要求明确选择且不能伪造回复', async () => {
  const { broker, phone, desktop, sent } = fixture();
  try {
    const first = broker.call('caller', { method: 'recording.getStatus', requestId: 'first' });
    assert.equal(sent[0].socket, phone);
    assert.equal(sent[0].message.targetId, phone.wsId);
    broker.register(desktop, { pageId: 'same-page', sessionId: 'session' });
    assert.equal(broker.list({ sessionId: 'session' }).length, 2);
    assert.equal(broker.handleResult(desktop, { requestId: 'first', ok: true, result: 'spoof' }), false);
    broker.handleResult(phone, { requestId: 'first', ok: true, result: { count: 2 } });
    assert.deepEqual(await first, { count: 2 });
    await assert.rejects(broker.call('caller', { method: 'recording.getStatus' }), /ambiguous/);
    await assert.rejects(broker.call('caller', { targetId: phone.wsId, method: 'recording.getStatus', requestId: 'first' }), /duplicate/);
    await assert.rejects(broker.call('caller', { targetId: 'missing', method: 'recording.getStatus' }), /unavailable/);
    await assert.rejects(broker.call('caller', { targetId: phone.wsId, method: 'eval' }), /unsupported/);
    await assert.rejects(broker.call('caller', { targetId: phone.wsId, method: 'recording.getStatus', params: { limit: 9 } }));
    assert.equal(broker.handleResult(phone, { requestId: 'first', ok: true, result: 'late' }), false);
  } finally { broker.dispose(); }
});

test('导出绑定双方身份，只有受控上传能确认样本；WS不能伪造样本标识', async () => {
  const { broker, phone, tokens } = fixture();
  try {
    const pending = broker.call('caller', { method: 'recording.export', requestId: 'export' });
    let resolved = false;
    void pending.then(() => { resolved = true; });
    broker.handleResult(phone, { requestId: 'export', ok: true, result: { artifactId: 'forged' } });
    await Promise.resolve();
    assert.equal(resolved, false);
    assert.throws(() => broker.authorizeUpload('desktop', 'export'), /unauthorized/);
    assert.deepEqual(broker.authorizeUpload('phone', 'export'), { requestId: 'export', targetId: phone.wsId,
      owner: createHash('sha256').update('caller').digest('hex') });
    broker.completeUpload('phone', 'export', { artifactId: 'stored' });
    assert.deepEqual(await pending, { artifactId: 'stored' });
    assert.throws(() => broker.authorizeUpload('phone', 'export'), /unavailable/);
    const expired = broker.call('caller', { method: 'recording.export', requestId: 'expired' });
    const rejected = assert.rejects(expired, /unauthorized/);
    tokens.delete('caller');
    assert.throws(() => broker.authorizeUpload('phone', 'expired'), /unauthorized/);
    await rejected;
    await assert.rejects(broker.call('caller', { method: 'recording.getStatus' }), /unauthorized/);
  } finally { broker.dispose(); }
});

test('断线、取消、超时、身份变更、超大结果均明确收尾', async () => {
  const { broker, phone, sent, tokens } = fixture(15);
  try {
    const controller = new AbortController();
    const cancelled = broker.call('caller', { method: 'recording.getStatus', requestId: 'cancel' }, controller.signal);
    const cancelRejection = assert.rejects(cancelled, /cancelled/);
    controller.abort();
    await cancelRejection;
    assert.equal(sent.at(-1)?.message.type, 'diagnostic_cancel');
    await assert.rejects(broker.call('caller', { method: 'recording.getStatus' }), /timeout/);
    const oversized = broker.call('caller', { method: 'recording.getStatus', requestId: 'large' });
    broker.handleResult(phone, { requestId: 'large', ok: true, result: 'x'.repeat(65_537) });
    await assert.rejects(oversized, /limit/);
    const expired = broker.call('caller', { method: 'recording.getStatus', requestId: 'auth' });
    tokens.delete('phone');
    broker.handleResult(phone, { requestId: 'auth', ok: true, result: {} });
    await assert.rejects(expired, /unauthorized/);
    tokens.add('phone');
    const offline = broker.call('caller', { method: 'recording.getStatus' });
    broker.disconnect(phone);
    await assert.rejects(offline, /disconnected/);
    assert.equal(broker.list().length, 0);
  } finally { broker.dispose(); }
});

test('注册元数据、并发调用和重复请求受限；认证变更后旧请求失效', async () => {
  const tokens = new Set(['caller', 'target']);
  const broker = createClientDiagnosticsBroker({ hasActiveToken: (token) => tokens.has(token),
    send: () => {}, maxInflight: 1 });
  const target = { wsId: 'server-id', isAuthenticated: true, authToken: 'target' };
  try {
    assert.throws(() => broker.register({ ...target, isAuthenticated: false }, { pageId: 'page' }), /unauthorized/);
    assert.throws(() => broker.register(target, { pageId: 'page', token: 'secret' }));
    broker.register(target, { pageId: 'page' });
    const first = broker.call('caller', { method: 'recording.getStatus', requestId: 'single' });
    await assert.rejects(broker.call('caller', { method: 'recording.getStatus', requestId: 'single' }), /duplicate/);
    await assert.rejects(broker.call('caller', { method: 'recording.getStatus', requestId: 'second' }), /limit/);
    target.authToken = 'caller';
    broker.handleResult(target, { requestId: 'single', ok: true, result: {} });
    await assert.rejects(first, /unauthorized/);
    assert.equal(broker.list().length, 0);
    assert.equal(broker.handleResult(target, null), false);
  } finally { broker.dispose(); }
});

test('发送失败及页面动作错误通过调用失败返回，关闭后拒绝新调用', async () => {
  let fail = true;
  const broker = createClientDiagnosticsBroker({ hasActiveToken: () => true,
    send: () => { if (fail) throw new Error('transport'); } });
  const target = { wsId: 'target', isAuthenticated: true, authToken: 'private' };
  broker.register(target, { pageId: 'page' });
  await assert.rejects(broker.call('caller', { method: 'recording.getStatus' }), /send failed/);
  fail = false;
  const failure = broker.call('caller', { method: 'recording.getStatus', requestId: 'failure' });
  broker.handleResult(target, { requestId: 'failure', ok: false, error: 'private' });
  await assert.rejects(failure, (error: Error) => error.message === 'diagnostic target action failed');
  const closing = broker.call('caller', { method: 'recording.getStatus' });
  broker.dispose();
  await assert.rejects(closing, /disposed/);
  await assert.rejects(broker.call('caller', { method: 'recording.getStatus' }), /unauthorized/);
});
