import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionPreviewQueue } from '../../src/session/session-preview-queue';
import { resetHttpSessionPreviews } from '../../src/session/http-session-previews';
import { requestSessionPreviewsOverHttp } from '../../src/session/http-session-previews';
import { setSessionNetworkForeground } from '../../src/session/session-network-priority';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test('非法、遗漏、越界或重复的预览响应都结束请求，不写入其他会话', async () => {
  for (const previews of [[{ sessionId: 'first', messages: 'bad' }], [],
    [{ sessionId: 'unexpected', messages: [] }], [{ sessionId: 'first', messages: [] }, { sessionId: 'first', messages: [] }]]) {
    const applied: unknown[] = [], skipped: string[] = [];
    await requestSessionPreviewsOverHttp({ ids: ['first'], authToken: 'token',
      fetchJson: async () => new Response(JSON.stringify({ ok: true, previews, missing: [], failures: [] })),
      apply: message => applied.push(message), onSkipped: id => skipped.push(id),
      fallback: () => assert.fail('协议错误不能重复下载') });
    assert.deepEqual(applied, []);
    assert.deepEqual(skipped, ['first']);
  }
});

test('WS 降级无响应超时及断线都释放 pending，同版本可以重试', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const queue = createSessionPreviewQueue();
  let fallbacks = 0;
  const options = { authToken: 'token', apply() {}, fallback() { fallbacks++; }, onSkipped() {},
    fetchJson: async () => { throw new Error('network'); } };
  try {
    queue.enqueue([{ id: 'first', version: 'v1' }], options); await flush();
    assert.equal(queue.needs('first', 'v1'), false);
    t.mock.timers.tick(10001); await flush();
    assert.equal(queue.needs('first', 'v1'), true);
    queue.enqueue([{ id: 'first', version: 'v1' }], options); await flush();
    queue.disconnected();
    assert.equal(queue.needs('first', 'v1'), true);
    queue.enqueue([{ id: 'first', version: 'v1' }], options); await flush();
    assert.equal(fallbacks, 3);
  } finally { resetHttpSessionPreviews(); queue.reset(); t.mock.timers.reset(); }
});

test('预览应用失败保留原堆栈、结束未应用项，不降级重复下载', async () => {
  const skipped: string[] = [], fallbacks: string[] = [], logs: { event: string; payload: Record<string, unknown> }[] = [];
  try {
    await requestSessionPreviewsOverHttp({ ids: ['first', 'second'], authToken: 'token',
      fetchJson: async () => new Response(JSON.stringify({ ok: true,
        previews: ['first', 'second'].map(sessionId => ({ sessionId, messages: [] })), missing: [], failures: [] })),
      apply() { throw new Error('cache-write-bug'); }, onSkipped: id => skipped.push(id),
      fallback: id => { fallbacks.push(id); }, log: (event, payload) => logs.push({ event, payload }) });
    assert.deepEqual(fallbacks, []);
    assert.deepEqual(skipped.sort(), ['first', 'second']);
    assert.match(String(logs.find(row => row.event === 'session-previews:application-error')?.payload.stack), /cache-write-bug/);
  } finally { resetHttpSessionPreviews(); }
});

/** 真实预览 HTTP 入口：当前会话插入时下一小批必须等待，相同版本不得重复下载。 */
test('预览小批串行、等待前台、版本去重，版本改变和失败允许重试', async () => {
  const queue = createSessionPreviewQueue();
  const calls: string[][] = [];
  let fail = false;
  let paused = false, applied = 0, allApplied: () => void;
  const completed = new Promise<void>(resolve => { allApplied = resolve; });
  const options = { authToken: 'token', apply() {
    if (!paused) { paused = true; setSessionNetworkForeground('navigation'); }
    if (++applied === 17) allApplied();
  },
    onSkipped() {}, fallback() { assert.fail('协议失败不能批量 WS 兜底'); },
    fetchJson: async input => {
      const ids = new URL(String(input), 'http://localhost').searchParams.get('ids')!.split(','); calls.push(ids);
      return new Response(JSON.stringify({ ok: true, previews: fail ? [] : ids.map(sessionId => ({ sessionId, messages: [] })), missing: fail ? ids : [], failures: [] }));
    } };
  const rows = Array.from({ length: 17 }, (_, i) => ({ id: `s-${i}`, version: 'v1' }));
  try {
    setSessionNetworkForeground(null);
    queue.enqueue(rows, options); queue.enqueue(rows, options);
    setSessionNetworkForeground('initial'); await flush();
    assert.equal(calls.length, 0);
    setSessionNetworkForeground(null); await flush();
    assert.deepEqual(calls.map(ids => ids.length), [8]);
    setSessionNetworkForeground(null); await completed; await flush();
    assert.deepEqual(calls.map(ids => ids.length), [8, 8, 1]);
    queue.enqueue(rows, options); await flush(); assert.equal(calls.length, 3);
    queue.enqueue([{ id: 's-1', version: 'v2' }], options); await flush(); assert.deepEqual(calls[3], ['s-1']);
    fail = true;
    queue.enqueue([{ id: 'retry', version: 'v1' }], options); await flush();
    queue.enqueue([{ id: 'retry', version: 'v1' }], options); await flush(); assert.equal(calls.length, 6);
    queue.forget('s-1'); assert.equal(queue.needs('s-1', 'v2'), true, '缓存淘汰后允许重新获取');
  } finally { resetHttpSessionPreviews(); queue.reset(); setSessionNetworkForeground(null); }
});

test('认证重置终止正在等待优先级的预览，旧队列不得应用到新身份', async () => {
  const queue = createSessionPreviewQueue();
  let calls = 0;
  const options = { authToken: 'old-token', apply() { assert.fail('旧身份不能应用'); }, fallback() {},
    fetchJson: async () => { calls++; return new Response('{}'); } };
  try {
    setSessionNetworkForeground('loading'); queue.enqueue([{ id: 'old', version: 'v1' }], options); await flush();
    resetHttpSessionPreviews(); queue.reset(); setSessionNetworkForeground(null); await flush();
    assert.equal(calls, 0); assert.deepEqual(queue.capture(), []);
  } finally { resetHttpSessionPreviews(); queue.reset(); setSessionNetworkForeground(null); }
});

test('预览检查点声明 HTTP/排队缺口，WS 剩余期限恢复后仍可结束', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const queue = createSessionPreviewQueue();
  try {
    setSessionNetworkForeground('navigation');
    queue.enqueue([{ id: 'first', version: 'v1' }], { authToken: 'token', apply() {}, fallback() {},
      fetchJson: async () => { throw new Error('network'); } });
    assert.equal(queue.checkpoint().previewHttpPending, true);
    setSessionNetworkForeground(null); await flush();
    t.mock.timers.tick(1234);
    const checkpoint = queue.checkpoint();
    assert.equal(checkpoint.previewHttpPending, false);
    assert.equal(checkpoint.previewFallbacks[0].remainingMs, 8766);
    queue.restore(queue.capture(), checkpoint.preloadingSessionIds, checkpoint.activePreloadBatch, checkpoint.previewFallbacks);
    t.mock.timers.tick(8766); await flush();
    assert.equal(queue.needs('first', 'v1'), true);
  } finally { queue.reset(); setSessionNetworkForeground(null); t.mock.timers.reset(); }
});

/** 错误示范：旧 HTTP 只按 sessionId 结算，会把清空后创建的新任务提前标成成功。 */
test('HTTP 旧任务不能写入或结算同会话替代任务', async () => {
  const pending: Parameters<typeof requestSessionPreviewsOverHttp>[0][] = [];
  const finish: (() => void)[] = [];
  const queue = createSessionPreviewQueue(options => new Promise(resolve => { pending.push(options); finish.push(resolve); }));
  const applied: unknown[] = [];
  const options = { authToken: 'token', apply: message => applied.push(message), fallback() {} };
  try {
    queue.enqueue([{ id: 'first', version: 'v1' }], options);
    queue.invalidate('first');
    queue.enqueue([{ id: 'first', version: 'v2' }], options);
    pending[0].apply({ type: 'session_info', sessionId: 'first' }); finish[0](); await flush();
    assert.equal(applied.length, 0);
    assert.deepEqual(queue.capture(), []);
    assert.deepEqual(queue.checkpoint().preloadingSessionIds, ['first']);
    pending[1].apply({ type: 'session_info', sessionId: 'first' }); finish[1](); await flush();
    assert.equal(applied.length, 1);
    assert.deepEqual(queue.capture(), [['first', 'v2']]);
  } finally { queue.reset(); }
});

test('WS 检查点恢复保留请求身份和最新期望版本，完成后自动补取', async () => {
  const queue = createSessionPreviewQueue();
  const applied: unknown[] = [];
  let requestId = '', calls = 0;
  const options = { authToken: 'token', apply: message => applied.push(message),
    fallback(_id: string, id: string) { requestId = id; },
    fetchJson: async () => {
      if (++calls === 1) throw new Error('synthetic offline');
      return new Response(JSON.stringify({ ok: true, previews: [{ sessionId: 'first', messages: [] }], missing: [], failures: [] }));
    } };
  try {
    queue.enqueue([{ id: 'first', version: 'v1' }], options); await flush();
    queue.enqueue([{ id: 'first', version: 'v2' }], options);
    const saved = queue.checkpoint();
    queue.restore(queue.capture(), saved.preloadingSessionIds, saved.activePreloadBatch, saved.previewFallbacks, options);
    queue.receive({ type: 'session_info', sessionId: 'first', loadRequestId: 'wrong' }, () => assert.fail('错误身份'));
    queue.receive({ type: 'session_info', sessionId: 'first', loadRequestId: requestId }, () => applied.push('restored'));
    await flush();
    assert.equal(calls, 2);
    assert.deepEqual(queue.capture(), [['first', 'v2']]);
    assert.equal(applied.length, 2);
  } finally { queue.reset(); }
});
