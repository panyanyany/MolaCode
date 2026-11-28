import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionTrafficReplay } from '../replay/session-traffic-transport';
import { runSessionTrafficReplay } from '../replay/session-traffic-driver';
import type { TrafficSample } from '../../src/shared/traffic-recording';

/** 独立字面样本，实际动作产生新请求身份，响应仍经 Fetch/WS 消费。 */
function sample(): TrafficSample {
  return { version: 1, sourceId: 'test-page', startedAt: 100, initialState: { sessionId: 's' }, incomplete: [], events: [
    { seq: 0, at: 0, kind: 'action', data: { type: 'openSession' } },
    { seq: 1, at: 1, kind: 'http-request', requestId: 'http-1', data: { url: '/snapshot?loadRequestId=old', method: 'GET', headers: {} } },
    { seq: 2, at: 3, kind: 'http-headers', requestId: 'http-1', data: { status: 200, headers: { 'content-type': 'application/json' } } },
    { seq: 3, at: 4, kind: 'http-chunk', requestId: 'http-1', data: { text: '{"messageId":"server-id"}' } },
    { seq: 4, at: 5, kind: 'http-end', requestId: 'http-1', data: {} },
    { seq: 5, at: 6, kind: 'ws-send', data: { type: 'load', loadRequestId: 'old', sessionId: 's', text: '原文' } },
    { seq: 6, at: 7, kind: 'ws-receive', data: { type: 'loaded', loadRequestId: 'old', sessionId: 's', messageId: 'server-id', seq: 4 } },
    { seq: 7, at: 8, kind: 'checkpoint', data: { label: 'finish' } },
  ] };
}

test('混合 HTTP/WS 请求按统一顺序匹配，保留正文及服务器身份并绑定新请求 ID', async () => {
  const received: unknown[] = [], times: number[] = [];
  const replay = createSessionTrafficReplay(sample(), { onWsMessage: (frame) => { received.push(frame); } });
  let text = '', initial: unknown;
  await runSessionTrafficReplay(replay, { restoreInitialState: (state) => { initial = state; },
    onCheckpoint: () => {},
    waitUntil: async (at) => { times.push(at); }, onAction: async () => {
      const response = await replay.fetch('/snapshot?loadRequestId=new');
      text = await response.text();
      replay.send({ type: 'load', loadRequestId: 'new', sessionId: 's', text: '原文' });
    } });
  assert.equal(text, '{"messageId":"server-id"}');
  assert.deepEqual(initial, { sessionId: 's' });
  assert.deepEqual(received, [{ type: 'loaded', loadRequestId: 'new', sessionId: 's', messageId: 'server-id', seq: 4 }]);
  assert.deepEqual(times, [0, 1, 3, 4, 5, 6, 7, 8]);
  assert.throws(() => replay.send({ type: 'extra' }), /event end/);
});

test('错误正文、服务器身份、混合请求顺序及缺失请求均在事件位置失败', async () => {
  const wrong = createSessionTrafficReplay(sample());
  assert.throws(() => wrong.send({ type: 'load' }), /event 1/);
  await assert.rejects(createSessionTrafficReplay(sample()).fetch('/snapshot?wrong=1'), /event 1/);
  assert.throws(() => wrong.assertComplete(), /event 1/);
  const replay = createSessionTrafficReplay(sample());
  const response = replay.fetch('/snapshot?loadRequestId=new');
  assert.throws(() => replay.send({ type: 'load', loadRequestId: 'new', sessionId: 'changed', text: '原文' }), /event 5/);
  assert.throws(() => replay.send({ type: 'load', loadRequestId: 'new', sessionId: 's', text: 'changed' }), /event 5/);
  replay.deliver(replay.sample.events[2]);
  replay.deliver(replay.sample.events[3]);
  replay.deliver(replay.sample.events[4]);
  assert.equal(await (await response).text(), '{"messageId":"server-id"}');
});

test('304 无正文、跨块 JSON 客户端身份替换、部分正文错误及取消按真实流反馈', async () => {
  const trace = sample();
  trace.events = [
    { seq: 0, at: 0, kind: 'http-request', requestId: 'one', data: { url: '/one', method: 'GET', headers: {} } },
    { seq: 1, at: 1, kind: 'http-headers', requestId: 'one', data: { status: 304, headers: { etag: 'v1' } } },
    { seq: 2, at: 2, kind: 'http-end', requestId: 'one', data: {} },
  ];
  const cached = createSessionTrafficReplay(trace), request = cached.fetch('/one');
  for (const event of cached.sample.events) cached.deliver(event);
  assert.equal((await request).status, 304);
  cached.assertComplete();

  const partial = sample();
  partial.events = partial.events.slice(0, 5);
  partial.events[3].data = { text: '{"loadRequestId":"o' };
  partial.events.splice(4, 0, { seq: 4, at: 4, kind: 'http-chunk', requestId: 'http-1', data: { text: 'ld","text":"old; \\\"loadRequestId\\\":\\\"old\\\""}' } });
  partial.events[5].seq = 5;
  const mapped = createSessionTrafficReplay(partial);
  const mappedRequest = mapped.fetch('/snapshot?loadRequestId=new-value');
  for (const event of mapped.sample.events) mapped.deliver(event);
  assert.equal(await (await mappedRequest).text(), '{"loadRequestId":"new-value","text":"old; \\\"loadRequestId\\\":\\\"old\\\""}');
  mapped.assertComplete();

  const broken = sample();
  broken.events = broken.events.slice(1, 5);
  broken.events[3] = { seq: 4, at: 5, kind: 'http-error', requestId: 'http-1', data: { name: 'TypeError', message: 'broken' } };
  const errored = createSessionTrafficReplay(broken), stream = errored.fetch('/snapshot?loadRequestId=new');
  errored.deliver(errored.sample.events[0]); errored.deliver(errored.sample.events[1]);
  const body = (await stream).text();
  errored.deliver(errored.sample.events[2]); errored.deliver(errored.sample.events[3]);
  await assert.rejects(body, /broken/); errored.assertComplete();

  const cancelled = structuredClone(broken); cancelled.events[3].data = { name: 'AbortError', message: 'cancel' };
  const replay = createSessionTrafficReplay(cancelled), controller = new AbortController();
  const pending = replay.fetch('/snapshot?loadRequestId=new', { signal: controller.signal });
  replay.deliver(replay.sample.events[0]); replay.deliver(replay.sample.events[1]);
  const consuming = (await pending).text();
  replay.deliver(replay.sample.events[2]);
  controller.abort();
  replay.deliver(replay.sample.events[3]); await assert.rejects(consuming, /aborted/);
  replay.assertComplete();
  const discarded = createSessionTrafficReplay(cancelled), unused = discarded.fetch('/snapshot?loadRequestId=new');
  discarded.deliver(discarded.sample.events[0]); discarded.deliver(discarded.sample.events[1]);
  discarded.deliver(discarded.sample.events[2]);
  await (await unused).body!.cancel();
  discarded.deliver(discarded.sample.events[3]); discarded.assertComplete();
});

test('未知版本、缺口、未知事件和响应缺请求的样本明确失败', () => {
  assert.throws(() => createSessionTrafficReplay({ ...sample(), version: 2 }));
  assert.throws(() => createSessionTrafficReplay({ ...sample(), incomplete: ['evicted'] }), /incomplete/);
  const unknown = sample(); unknown.events[0].kind = 'unsupported';
  assert.throws(() => createSessionTrafficReplay(unknown), /event 0/);
  const replay = createSessionTrafficReplay(sample());
  assert.throws(() => replay.deliver(replay.sample.events[2]), /event 2/);
});

test('连接生命周期经过宿主回调，动作悬挂有界失败，重复投递不能通过', async () => {
  const trace = sample(); trace.events = [
    { seq: 0, at: 0, kind: 'connection', data: { state: 'open', connectionId: 'first' } },
    { seq: 1, at: 2, kind: 'connection', data: { state: 'close', connectionId: 'first' } },
  ];
  const states: unknown[] = [];
  const replay = createSessionTrafficReplay(trace, { onConnection: (state) => { states.push(state); } });
  await runSessionTrafficReplay(replay, { restoreInitialState: () => {}, onAction: () => {}, waitUntil: async () => {} });
  assert.deepEqual(states, [{ state: 'open', connectionId: 'first' }, { state: 'close', connectionId: 'first' }]);
  assert.throws(() => replay.deliver(replay.sample.events[0]), /duplicate/);
  assert.throws(() => replay.assertComplete(), /duplicate/);
  trace.events = [{ seq: 0, at: 0, kind: 'action', data: { type: 'openSession' } }];
  await assert.rejects(runSessionTrafficReplay(createSessionTrafficReplay(trace), { restoreInitialState: () => {},
    onAction: () => new Promise(() => {}), waitUntil: async () => {}, actionTimeoutMs: 5 }), /did not settle/);
});

test('本地缓存读取也经过统一出站顺序，正文只在录到的结果时刻交付', async () => {
  const trace = sample(); trace.events = [
    { seq: 0, at: 0, kind: 'cache-request', requestId: 'disk', data: { sessionId: 's' } },
    { seq: 1, at: 9, kind: 'cache-result', requestId: 'disk', data: { entry: null } },
  ];
  const replay = createSessionTrafficReplay(trace), reading = replay.readCache('s');
  let settled = false; void reading.then(() => { settled = true; });
  replay.deliver(replay.sample.events[0]); await Promise.resolve(); assert.equal(settled, false);
  replay.deliver(replay.sample.events[1]); assert.equal(await reading, undefined); replay.assertComplete();
  const incomplete = createSessionTrafficReplay({ ...trace, events: trace.events.slice(0, 1) });
  void incomplete.readCache('s'); incomplete.deliver(incomplete.sample.events[0]);
  assert.throws(() => incomplete.assertComplete(), /unfinished cache/);
});

test('只有顶层ping时钟身份可再生，pong精确关联，用户时间与探测数仍严格', () => {
  const trace = sample(); trace.events = [
    { seq: 0, at: 0, kind: 'ws-send', data: { type: 'ping', ts: 1200 } },
    { seq: 1, at: 1, kind: 'ws-receive', data: { type: 'pong', ts: 1200 } },
    { seq: 2, at: 2, kind: 'ws-send', data: { type: 'message', text: '原文', ts: 1200, data: { type: 'ping', ts: 1200 } } },
  ];
  const received: unknown[] = [];
  const replay = createSessionTrafficReplay(trace, { onWsMessage: frame => { received.push(frame); } });
  replay.send({ type: 'ping', ts: 9000 });
  replay.deliver(replay.sample.events[0]); replay.deliver(replay.sample.events[1]);
  replay.send({ type: 'message', text: '原文', ts: 1200, data: { type: 'ping', ts: 1200 } });
  replay.deliver(replay.sample.events[2]); replay.assertComplete();
  assert.deepEqual(received, [{ type: 'pong', ts: 9000 }]);
  assert.throws(() => replay.send({ type: 'ping', ts: 12000 }), /event end/);
  const missing = createSessionTrafficReplay(trace);
  assert.throws(() => missing.deliver(missing.sample.events[0]), /event 0: missing outbound/);
  for (const mutated of ['pong', 'user', 'nested', 'alias']) {
    const negative = structuredClone(trace);
    if (mutated === 'pong') (negative.events[1].data as any).ts = 1201;
    if (mutated === 'alias') negative.events[2].data = { type: 'ping', ts: 1500 };
    const invalid = createSessionTrafficReplay(negative, { onWsMessage: () => {} });
    invalid.send({ type: 'ping', ts: 9000 }); invalid.deliver(invalid.sample.events[0]);
    if (mutated === 'pong') assert.throws(() => invalid.deliver(invalid.sample.events[1]), /event 1.*pong/);
    else {
      invalid.deliver(invalid.sample.events[1]);
      assert.throws(() => invalid.send(mutated === 'alias' ? { type: 'ping', ts: 9000 }
        : { type: 'message', text: '原文', ts: mutated === 'user' ? 9000 : 1200,
          data: { type: 'ping', ts: mutated === 'nested' ? 9000 : 1200 } }), /event 2/);
    }
  }
});

test('可见性连接输入交给宿主真实事件入口，非法可见性与未知状态拒绝', () => {
  const trace = sample(); trace.events = [
    { seq: 0, at: 0, kind: 'connection', data: { state: 'visibility', visibilityState: 'visible' } },
    { seq: 1, at: 1, kind: 'connection', data: { state: 'visibility', visibilityState: 'hidden' } },
  ];
  const received: unknown[] = [];
  const replay = createSessionTrafficReplay(trace, { onConnection: data => { received.push(data); } });
  for (const event of replay.sample.events) replay.deliver(event);
  replay.assertComplete(); assert.deepEqual(received, trace.events.map(event => event.data));
  for (const data of [{ state: 'visibility', visibilityState: 'unloaded' }, { state: 'visibility' }, { state: 'unknown' }]) {
    const invalid = createSessionTrafficReplay({ ...trace, events: [{ ...trace.events[0], data }] }, { onConnection: () => assert.fail('非法输入不应交给宿主') });
    assert.throws(() => invalid.deliver(invalid.sample.events[0]), /event 0.*connection|event 0.*visibility/);
  }
});

test('WS与HTTP正文的数组/对象类型必须双向一致，空容器也不能互换', async t => {
  for (const [expected, actual] of [[[], {}], [{}, []]]) {
    const trace = sample(); trace.events = [
      { seq: 0, at: 0, kind: 'ws-send', data: { type: 'message', text: '原文', attachments: expected } },
    ];
    await t.test(`WS ${JSON.stringify(expected)}→${JSON.stringify(actual)}`, () => {
      assert.throws(() => createSessionTrafficReplay(trace).send({ type: 'message', text: '原文', attachments: actual }), /event 0.*array/);
    });
    trace.events = [{ seq: 0, at: 0, kind: 'http-request', requestId: 'post',
      data: { url: '/submit', method: 'POST', headers: { 'content-type': 'application/json' }, body: { attachments: expected } } }];
    await t.test(`HTTP ${JSON.stringify(expected)}→${JSON.stringify(actual)}`, async () => {
      const pending = createSessionTrafficReplay(trace).fetch('/submit', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ attachments: actual }) });
      await assert.rejects(Promise.race([pending, new Promise(resolve => setTimeout(resolve, 20))]), /event 0.*array/);
    });
  }
});
