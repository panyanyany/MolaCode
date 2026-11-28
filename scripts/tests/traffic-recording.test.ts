import assert from 'node:assert/strict';
import test from 'node:test';
import { isRecordableTrafficFrame, sanitizeTrafficData, validateTrafficSample } from '../../src/shared/traffic-recording';
import { validateDiagnosticParams, validateDiagnosticTarget } from '../../src/shared/client-diagnostics-protocol';

const sample = () => ({ version: 1, sourceId: 'phone-tab', startedAt: 1000,
  initialState: { sessions: [], currentSessionId: null }, incomplete: [], events: [
    { seq: 1, at: 0, kind: 'ws-send', sessionId: 's', data: { type: 'load_session', sessionId: 's' } },
    { seq: 2, at: 20, kind: 'ws-receive', data: { type: 'output', text: '工具原文与回复' } },
  ] });

test('原文样本保留来源、初态和相对顺序，专用凭据必须在校验前移除', () => {
  const raw = { ...sample(), initialState: { token: 'secret', headers: { Authorization: 'Bearer secret', Cookie: 'secret' },
    nested: { password: 'secret', text: '工具原文与回复' } } };
  assert.throws(() => validateTrafficSample(raw), /credential|unsanitized/i);
  const clean = sanitizeTrafficData(raw);
  assert.deepEqual(clean.incomplete, []);
  const restored = validateTrafficSample(JSON.parse(JSON.stringify(clean.value)));
  assert.equal(restored.sourceId, 'phone-tab');
  assert.equal(restored.events[1].at, 20);
  assert.equal((restored.events[1].data as { text: string }).text, '工具原文与回复');
  assert.ok(!JSON.stringify(restored).includes('secret'));
});

test('二进制与 data URL 明确标记缺失，不完整样本不能声称回放通过', () => {
  const clean = sanitizeTrafficData({ image: 'data:image/png;base64,abcd', buffer: new Uint8Array([1, 2]) });
  assert.ok(clean.incomplete.includes('binary-excluded'));
  assert.ok(!JSON.stringify(clean.value).includes('abcd'));
  const partial = { ...sample(), incomplete: clean.incomplete };
  assert.throws(() => validateTrafficSample(partial), /incomplete/);
  assert.equal(validateTrafficSample(partial, { requireComplete: false }).incomplete.length, 1);
});

test('二进制 JSON 信封保留元数据，删除 base64 正文并标记缺口', () => {
  const clean = sanitizeTrafficData({ content: [{ type: 'image', mimeType: 'image/png', data: 'binary-encoded' }],
    source: { type: 'base64', data: 'binary-encoded', media_type: 'image/png' } });
  assert.ok(clean.incomplete.includes('binary-excluded'));
  assert.ok(!JSON.stringify(clean.value).includes('binary-encoded'));
  assert.ok(JSON.stringify(clean.value).includes('image/png'));
});

test('未知版本、缺初态、乱序、空事件与坏数据拒绝完整回放', () => {
  assert.throws(() => validateTrafficSample({ ...sample(), version: 2 }));
  assert.throws(() => validateTrafficSample({ ...sample(), initialState: undefined }));
  assert.throws(() => validateTrafficSample({ ...sample(), events: [] }));
  assert.throws(() => validateTrafficSample({ ...sample(), events: sample().events.reverse() }));
  assert.throws(() => validateTrafficSample({ ...sample(), events: [{ ...sample().events[0], kind: '' }] }));
  assert.throws(() => validateTrafficSample({ ...sample(), events: [{ ...sample().events[0], at: NaN }] }));
});

test('头部键值对和 URL 专用凭据清理，不擅自改写普通正文', () => {
  const clean = sanitizeTrafficData({ headers: [['aUtHoRiZaTiOn', 'secret'], ['x-trace', 'id']],
    url: 'https://name:secret@example.test/a?access_token=secret&id=3',
    text: '正文中 token=保留原文', refresh_token: 'secret', apiKey: 'secret' });
  assert.deepEqual((clean.value as { headers: unknown }).headers, [['x-trace', 'id']]);
  assert.equal((clean.value as { url: string }).url, 'https://example.test/a?id=3');
  assert.ok(!JSON.stringify(clean).includes('secret'));
  assert.ok(JSON.stringify(clean).includes('正文中 token=保留原文'));
});

test('可选对象字段 undefined 按 JSON 省略，不制造录制缺口', () => {
  const clean = sanitizeTrafficData({ type: 'load_session', sessionId: 's', requestId: undefined });
  assert.deepEqual(clean, { value: { type: 'load_session', sessionId: 's' }, incomplete: [] });
});

test('认证与诊断控制不录制，普通会话消息可以录制', () => {
  for (const type of ['auth', 'auth_result', 'change_password', 'diagnostic_call', 'client_action_result']) {
    assert.equal(isRecordableTrafficFrame({ type }), false);
  }
  assert.equal(isRecordableTrafficFrame({ type: 'session_event', text: '原文' }), true);
});

test('诊断只接受预注册动作及有界参数、目标元数据', () => {
  assert.deepEqual(validateDiagnosticParams('recording.export', { sessionId: 's', from: 0, to: 100 }), { sessionId: 's', from: 0, to: 100 });
  assert.throws(() => validateDiagnosticParams('eval', {}));
  assert.throws(() => validateDiagnosticParams('recording.getStatus', { source: 'code' }));
  assert.throws(() => validateDiagnosticParams('recording.export', { from: 20, to: 10 }));
  assert.throws(() => validateDiagnosticParams('recording.listSegments', { limit: 10001 }));
  assert.deepEqual(validateDiagnosticTarget({ pageId: 'tab', label: '手机' }), { pageId: 'tab', label: '手机' });
  assert.throws(() => validateDiagnosticTarget({ pageId: 'tab', token: 'secret' }));
});

test('未知事件种类在共享样本边界拒绝，不能保存为可回放样本', () => {
  assert.throws(() => validateTrafficSample({ ...sample(), events: [{ ...sample().events[0], kind: 'future-event' }] }, { requireComplete: false }));
});
