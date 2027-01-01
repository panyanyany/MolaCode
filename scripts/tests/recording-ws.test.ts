import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecordingStorage } from '../../src/diagnostics/recording-storage';
import { createSessionRecorder, installSessionRecorder } from '../../src/diagnostics/session-recorder';
import { createSessionTrafficReplay } from '../replay/session-traffic-transport';

test('真实connection入口录制双向会话、重连及发送失败，排除旧socket与非会话帧', async t => {
  const keys = ['document', 'window', 'location', 'localStorage', 'navigator', 'WebSocket', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'];
  const descriptors = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const timers = new Map<number, { fn: () => void; delay: number }>(); let timerId = 0;
  const schedule = (fn: () => void, delay: number) => { timers.set(++timerId, { fn, delay }); return timerId; };
  const classes = new Set<string>();
  const classList = { add: (value: string) => classes.add(value), remove: (value: string) => classes.delete(value), contains: (value: string) => classes.has(value) };
  const element = () => ({ classList, style: {}, appendChild() {}, addEventListener() {}, remove() {}, setAttribute() {} });
  class Socket {
    static OPEN = 1; static CONNECTING = 0; static CLOSED = 3;
    readyState = 0; bufferedAmount = 0; sent: string[] = []; fail = false;
    onopen?: () => void; onmessage?: (event: { data: string }) => void; onclose?: () => void; onerror?: () => void;
    constructor(public url: string) {}
    send(text: string) { if (this.fail) throw new Error('fixture send failure'); this.sent.push(text); }
    close() { this.readyState = 3; this.onclose?.(); }
  }
  const globals = { document: { readyState: 'loading', visibilityState: 'visible', body: element(), addEventListener() {},
    getElementById: () => null, createElement: () => element() }, window: { addEventListener() {} },
    location: { protocol: 'http:', host: 'localhost' }, localStorage: { getItem: (key: string) => key.startsWith('webcoding-debug') ? '0' : null, setItem() {}, removeItem() {} },
    navigator: { onLine: true }, WebSocket: Socket, setTimeout: schedule, setInterval: schedule,
    clearTimeout: (id: number) => timers.delete(id), clearInterval: (id: number) => timers.delete(id) };
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  const storage = createRecordingStorage({ name: `ws-recording-${crypto.randomUUID()}`, now: () => 2000 });
  const recorder = createSessionRecorder({ storage, sourceId: 'tab', now: () => 1000, getInitialState: () => ({ sessions: [] }) });
  try {
    await recorder.setOwnerToken('fixture-token'); installSessionRecorder(recorder);
    const { connect, send, forceReconnect, setupConnectionHandlers } = await import('../../src/ws/connection');
    const { connectionState } = await import('../../src/state');
    const handled: unknown[] = []; let disconnected = 0;
    setupConnectionHandlers({ handleMessage: msg => handled.push(msg), clearSessionLoading() {}, appendError() {}, getPendingAuthPassword: () => null,
      onDisconnected: () => { disconnected++; } });
    connect(); const first = connectionState.ws as unknown as Socket; first.readyState = 1; first.onopen?.();
    send({ type: 'load_session', sessionId: 's' });
    first.onmessage?.({ data: JSON.stringify({ type: 'text_delta', sessionId: 's', text: '回复原文' }) });
    const events = (await recorder.exportSample()).events;
    assert.ok(events.some(event => event.kind === 'ws-send' && (event.data as { type: string }).type === 'load_session'));
    assert.ok(events.some(event => event.kind === 'ws-receive' && (event.data as { text: string }).text === '回复原文'));
    assert.equal(handled.length, 1);
    // 错误示范：只测底层 isRecordableTrafficFrame 会漏掉真实收发入口的第二层白名单。
    send({ type: 'get_user_input', sessionId: 's' });
    first.onmessage?.({ data: JSON.stringify({ type: 'user_input_state', sessionId: 's', requests: [] }) });
    first.onmessage?.({ data: JSON.stringify({ type: 'user_input_result', sessionId: 's', requestId: 'q', accepted: true }) });
    send({ type: 'answer_user_input', sessionId: 's', requestId: 'q', answers: { password: { answers: ['PRIVATE_ANSWER'] } } });
    const questionEvents = (await recorder.exportSample()).events.filter(event =>
      ['get_user_input', 'user_input_state', 'user_input_result', 'answer_user_input'].includes((event.data as { type?: string }).type || ''));
    assert.deepEqual(questionEvents.map(event => (event.data as { type: string }).type), ['get_user_input', 'user_input_state', 'user_input_result']);
    assert.ok(!JSON.stringify(await recorder.exportSample()).includes('PRIVATE_ANSWER'));
    const received: unknown[] = [];
    const replay = createSessionTrafficReplay({ version: 1, sourceId: 'question-test', startedAt: 0,
      initialState: { sessionId: 's' }, incomplete: [], events: questionEvents.map((event, seq) => ({ ...event, seq })) },
    { onWsMessage: frame => received.push(frame) });
    replay.send({ type: 'get_user_input', sessionId: 's' });
    for (const event of replay.sample.events) replay.deliver(event);
    replay.assertComplete();
    assert.deepEqual(received, [{ type: 'user_input_state', sessionId: 's', requests: [] },
      { type: 'user_input_result', sessionId: 's', requestId: 'q', accepted: true }]);
    for (const type of ['auth', 'change_password', 'get_projects', 'diagnostic_result', 'browse_directory']) send({ type, token: 'secret' });
    for (const type of ['auth_result', 'password_changed', 'projects_config', 'diagnostic_call', 'directory_listing']) {
      first.onmessage?.({ data: JSON.stringify({ type, token: 'secret' }) });
    }
    send({ type: 'message', sessionId: 's', text: '用户原文', authToken: 'secret' });
    first.onmessage?.({ data: JSON.stringify({ type: 'session_event', event: { sessionId: 's', seq: 1, eventId: 'e' } }) });
    first.fail = true; assert.throws(() => send({ type: 'steer', sessionId: 's', text: 'not sent' }), /fixture send failure/); first.fail = false;
    first.readyState = 3; send({ type: 'load_session', sessionId: 'offline' }); send({ type: 'diagnostic_result', token: 'secret' }); first.readyState = 1;
    const heartbeat = [...timers.values()].find(timer => timer.delay === 3000)!.fn;
    heartbeat(); first.onmessage?.({ data: JSON.stringify({ type: 'pong', ts: 1 }) });
    forceReconnect('fixture');
    const countBeforeStale = (await recorder.exportSample()).events.length;
    const handledBeforeStale = handled.length;
    first.onopen?.(); first.onmessage?.({ data: JSON.stringify({ type: 'text_delta', text: 'stale' }) }); first.onerror?.(); first.onclose?.();
    assert.equal((await recorder.exportSample()).events.length, countBeforeStale);
    assert.equal(handled.length, handledBeforeStale);
    const second = connectionState.ws as unknown as Socket; second.readyState = 1; second.onopen?.(); second.onerror?.(); second.close();
    timers.get(connectionState.reconnectTimer as unknown as number)!.fn();
    const third = connectionState.ws as unknown as Socket; assert.notEqual(third, second);
    third.readyState = 1; third.onopen?.(); heartbeat(); heartbeat(); heartbeat();
    assert.notEqual(connectionState.ws as unknown, third);
    assert.equal(disconnected, 3);
    const recording = await recorder.exportSample();
    const frames = recording.events.filter(event => event.kind.startsWith('ws-'));
    assert.ok(!JSON.stringify(recording).includes('secret'));
    assert.ok(!JSON.stringify(recording).includes('diagnostic_'));
    assert.ok(!frames.some(event => ['auth', 'auth_result', 'get_projects', 'projects_config', 'browse_directory', 'directory_listing'].includes((event.data as { type: string }).type)));
    assert.ok(frames.some(event => (event.data as { type: string }).type === 'ping'));
    assert.ok(frames.some(event => (event.data as { type: string }).type === 'pong'));
    assert.ok(frames.some(event => event.sessionId === 's' && (event.data as { type: string }).type === 'session_event'));
    assert.equal(recording.events.filter(event => (event.data as { state?: string }).state === 'send-failed').length, 2);
    assert.ok(recording.events.some(event => (event.data as { state?: string }).state === 'error'));
    assert.ok(recording.events.some(event => String((event.data as { reason?: string }).reason).startsWith('forced-reconnect:probe:')));

    await t.test('录制队列写盘受阻时心跳和终态仍可处理，腾出空间后恢复录制', async () => {
      const socket = connectionState.ws as unknown as Socket;
      socket.readyState = Socket.OPEN;
      socket.onopen?.();
      let releaseWrite!: () => void;
      const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
      const blockedStorage = { ...storage, put: async (...args: Parameters<typeof storage.put>) => {
        await writeGate;
        return storage.put(...args);
      } };
      let clock = 1000, checkpointReads = 0;
      const maxQueueBytes = 512;
      const pressured = createSessionRecorder({ storage: blockedStorage, sourceId: 'pressured', maxQueueBytes,
        now: () => clock, checkpointIntervalMs: 1000,
        getInitialState: () => { checkpointReads++; return { sessions: [] }; } });
      try {
        await pressured.setOwnerToken('backpressure'); installSessionRecorder(pressured);
        // 精确填满队列，连最小检查点也无法入队。写盘在夹具释放前保持在途。
        pressured.record('http-request', { url: '/snapshot' }, { requestId: 'pending' });
        pressured.record('cache-request', {}, { requestId: 'disk' });
        send({ type: 'ping', ts: clock });
        const emptyEvent = { seq: 4, at: 0, kind: 'action', data: { text: '' } };
        const padding = maxQueueBytes - JSON.stringify(emptyEvent).length - pressured.getStatus().queuedBytes;
        pressured.record('action', { text: 'x'.repeat(padding) });
        assert.equal(pressured.getStatus().queuedBytes, maxQueueBytes);
        const flushing = pressured.flush();
        clock += 3000;
        const receivedAt = handled.length;
        let statusUpdates = 0;
        pressured.subscribe(() => { statusUpdates++; });
        pressured.record('http-end', {}, { requestId: 'pending' });
        pressured.record('cache-result', {}, { requestId: 'disk' });
        socket.onmessage?.({ data: JSON.stringify({ type: 'pong', ts: 1000 }) });
        for (let index = 0; index < 3; index++) {
          const ts = clock++;
          send({ type: 'ping', ts });
          assert.deepEqual(JSON.parse(socket.sent.at(-1)!), { type: 'ping', ts });
          socket.onmessage?.({ data: JSON.stringify({ type: 'pong', ts }) });
        }
        const done = { type: 'done', sessionId: 's' };
        socket.onmessage?.({ data: JSON.stringify(done) });
        assert.deepEqual(handled.slice(receivedAt).map(frame => (frame as { type: string }).type), ['pong', 'pong', 'pong', 'pong', 'done']);
        assert.equal(checkpointReads, 1, '队列满时不能读取或序列化新检查点');
        assert.equal(pressured.getStatus().error, 'queue-overflow');
        assert.equal(statusUpdates, 1, '同一次队列积压只通知一次');

        releaseWrite(); await flushing;
        assert.equal(pressured.getStatus().queuedBytes, 0);
        assert.ok((await pressured.exportSample()).incomplete.includes('queue-overflow'));
        clock++;
        send({ type: 'message', sessionId: 's', text: '下一轮' });
        socket.onmessage?.({ data: JSON.stringify(done) });
        const recovered = await pressured.exportSample();
        assert.equal(checkpointReads, 2);
        assert.equal(recovered.startedAt, clock);
        assert.deepEqual(recovered.incomplete, []);
        assert.deepEqual(recovered.events.map(event => (event.data as { type: string }).type), ['message', 'done']);
      } finally {
        releaseWrite(); installSessionRecorder(recorder); await pressured.dispose();
      }
    });
  } finally {
    installSessionRecorder(null); await recorder.dispose(); await storage.close();
    for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  }
});

test('追加状态只读查询纳入出站诊断白名单', async () => {
  const { isSessionWsFrame } = await import('../../src/diagnostics/recording-ws');
  const packet = { type: 'steer_status', sessionId: 's', clientMessageId: 'id' };
  assert.equal(isSessionWsFrame('send', packet), true);
  assert.equal(isSessionWsFrame('receive', packet), false);
});
