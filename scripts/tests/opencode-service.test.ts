import assert from 'node:assert/strict';
import test from 'node:test';
import http, { type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { OpenCodeService } from '../../srv/opencode-service';

/** 模拟原生 HTTP/SSE，使用真实子进程验证认证、投递串行和退出回收。 */
async function harness(t: any, options: { failInput?: string; unanswered?: boolean; resume?: boolean; lateAck?: boolean; abortFailure?: boolean; cleanupFailure?: boolean } = {}) {
  const streams = new Set<ServerResponse>();
  const inputs: any[] = [];
  const messages: any[] = [];
  const events: any[] = [];
  const permissions: any[] = [];
  let authorized = '';
  let finish!: (result: any) => void;
  const completed = new Promise<any>(resolve => { finish = resolve; });
  const emit = (type: string, properties: any) => {
    for (const stream of streams) stream.write(`data: ${JSON.stringify({ type, properties })}\r\n\r\n`);
  };
  const native = 'ses_native';
  // 可显式注入原生确认，让迟到事件测试不依赖两组定时器的相对速度。
  const ack = (body: any) => {
    const text = body.parts.find((part: any) => part.type === 'text')?.text;
    const info = { id: body.messageID, role: 'user', sessionID: native };
    messages.push({ info, parts: body.parts });
    emit('message.updated', { info });
    emit('session.status', { sessionID: native, status: { type: 'busy' } });
    emit('message.part.updated', { part: { id: `prt_${info.id}`, sessionID: native, messageID: info.id, type: 'text', text, time: { end: Date.now() } } });
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    assert.equal(url.searchParams.get('directory'), process.cwd());
    assert.match(req.headers.authorization || '', /^Basic /);
    if (authorized) assert.equal(req.headers.authorization, authorized);
    authorized = req.headers.authorization!;
    const raw: Buffer[] = [];
    for await (const chunk of req) raw.push(chunk);
    const body = raw.length ? JSON.parse(Buffer.concat(raw).toString()) : undefined;
    if (url.pathname === '/event') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': connected\n\n'); streams.add(res); req.on('close', () => streams.delete(res)); return;
    }
    if (url.pathname === '/session' && req.method === 'POST') { res.end(JSON.stringify({ id: native })); return; }
    if (url.pathname === `/session/${native}`) { res.end(JSON.stringify({ id: native })); return; }
    if (url.pathname === `/session/${native}/message`) { res.end(JSON.stringify(messages.slice(-Number(url.searchParams.get('limit') || messages.length)))); return; }
    if (url.pathname === `/session/${native}/abort`) { if (options.abortFailure) res.writeHead(500); res.end(options.abortFailure ? 'abort failed' : 'true'); return; }
    if (url.pathname.startsWith('/permission/')) { permissions.push(body); res.end('true'); return; }
    if (url.pathname === `/session/${native}/prompt_async`) {
      const text = body.parts.find((part: any) => part.type === 'text')?.text;
      inputs.push(body);
      if (text === options.failInput) { res.writeHead(400); res.end('rejected'); return; }
      res.writeHead(204); res.end();
      // 204 先返回，稍后才落库；后续投递必须等原生 user 确认。
      if (!options.lateAck || !['slow', 'next'].includes(text)) setTimeout(() => ack(body), 10);
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as any;
  const base = `http://127.0.0.1:${address.port}`;
  const children: ReturnType<typeof spawn>[] = [];
  const failures: any[] = [];
  const manager = new OpenCodeService({
    acceptanceTimeoutMs: options.lateAck ? 90 : undefined,
    plog: (_level, _event, data) => failures.push(data),
    spawn: (_command, _args, opts) => {
      const proc = spawn(process.execPath, ['-e', `console.log('opencode server listening on ${base}');process.on('SIGTERM',()=>process.exit(0));process.stdin.resume();process.stdin.once('end',()=>process.exit(${options.cleanupFailure ? 1 : 0}));setInterval(()=>{},1000)`], opts);
      children.push(proc); return proc;
    },
    emit: (_entry, event) => events.push(event),
    finish: (entry, code, signal, error) => { entry.finalized = true; finish({ code, signal, error }); },
  });
  const entry: any = { sessionId: 'web-session' };
  manager.start({ id: entry.sessionId, permissionMode: 'yolo', model: 'stale/session-model' }, {
    command: 'opencode', env: {}, cwd: process.cwd(), opencodeInput: { text: 'initial', attachments: [], runtimeId: options.resume ? native : null, variant: 'high', model: 'provider/model' },
  }, entry, () => {});
  t.after(async () => { await manager.closeAll(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const waitInputs = async (count: number) => {
    for (let i = 0; i < 200 && messages.filter(message => message.info.role === 'user').length < count; i++) await delay(5);
    assert.equal(messages.filter(message => message.info.role === 'user').length, count);
  };
  const reply = () => {
    const user = [...messages].reverse().find(message => message.info.role === 'user');
    const info = { id: 'msg_assistant', sessionID: native, role: 'assistant', parentID: user.info.id, time: { completed: Date.now() } };
    if (!options.unanswered) messages.push({ info, parts: [] });
    emit('message.updated', { info });
    const part = { id: 'prt_text', sessionID: native, messageID: info.id, type: 'text', text: '前缀与追加后的回复', time: { end: Date.now() } };
    emit('message.part.updated', { part }); emit('message.part.updated', { part });
    emit('message.part.updated', { part: { ...part, id: 'prt_tool', type: 'tool', callID: 'tool1', tool: 'bash', state: { status: 'error', error: 'denied' } } });
    emit('session.status', { sessionID: 'ses_other', status: { type: 'idle' } });
    emit('session.status', { sessionID: native, status: { type: 'idle' } });
  };
  return { entry, manager, events, messages, inputs, emit, reply, waitInputs, completed, children, permissions, failures, ack };
}

test('OpenCode 连续追加串行落库、去重、保留输出和原生会话，正常退出回收服务', { timeout: 10000 }, async t => {
  const h = await harness(t, { resume: true });
  // 启动期间即追加，初始输入仍排在第一位。
  const first = h.entry.steerOpenCode('followup1', 'client1');
  const duplicate = h.entry.steerOpenCode('followup1', 'client1');
  assert.equal(first, duplicate);
  await Promise.all([first, h.entry.steerOpenCode('followup2', 'client2')]);
  await h.waitInputs(3);
  assert.deepEqual(h.inputs.map(input => input.parts[0].text), ['initial', 'followup1', 'followup2']);
  assert.deepEqual(h.inputs[0].model, { providerID: 'provider', modelID: 'model' });
  assert.equal(h.inputs[0].variant, 'high');
  h.reply();
  assert.equal((await h.completed).code, 0);
  assert.equal(h.events.filter(event => event.type === 'text').length, 1);
  assert.equal(h.events.find(event => event.type === 'text').part.text, '前缀与追加后的回复');
  assert.equal(h.events.find(event => event.type === 'tool_use').part.state.error, 'denied');
  assert.ok(h.children.every(proc => proc.exitCode !== null || proc.signalCode !== null));
  await assert.rejects(h.entry.steerOpenCode('late', 'late'), /结束/);
});

test('追加拒绝明确返回失败，后续输入继续投递', { timeout: 10000 }, async t => {
  const h = await harness(t, { failInput: 'reject' });
  await h.waitInputs(1);
  await assert.rejects(h.entry.steerOpenCode('reject', 'bad'), /HTTP 400/);
  await h.entry.steerOpenCode('continue', 'good');
  await h.waitInputs(2);
  h.reply();
  assert.equal((await h.completed).code, 0);
});

test('结束竞态中未获回复的用户消息不能静默成功', { timeout: 10000 }, async t => {
  const h = await harness(t, { unanswered: true });
  await h.waitInputs(1);
  h.reply();
  const result = await h.completed;
  assert.equal(result.code, 1);
  assert.match(result.error, /未确认回复/);
});

test('停止原生任务并回收进程，隔离其他会话权限请求', { timeout: 10000 }, async t => {
  const h = await harness(t);
  await h.waitInputs(1);
  h.emit('permission.asked', { sessionID: 'other', id: 'unrelated' });
  h.emit('permission.asked', { sessionID: 'ses_native', id: 'own' });
  for (let i = 0; i < 50 && !h.permissions.length; i++) await delay(5);
  assert.deepEqual(h.permissions, [{ reply: 'once' }]);
  await h.entry.stopOpenCode();
  assert.equal((await h.completed).signal, 'SIGTERM');
  assert.ok(h.children.every(proc => proc.exitCode !== null || proc.signalCode !== null));
});

test('CLI 缺失沿原链路失败一次，不回退重发，也不遗留启动进程', { timeout: 10000 }, async () => {
  const outcomes: any[] = [];
  let done!: () => void;
  const completed = new Promise<void>(resolve => { done = resolve; });
  const manager = new OpenCodeService({ emit() {}, finish: (_entry, code, _signal, error) => { outcomes.push({ code, error }); done(); } });
  const entry: any = { sessionId: 'missing-cli' };
  manager.start({ id: entry.sessionId }, { command: '/missing-opencode-native-command', env: process.env, cwd: process.cwd(), opencodeInput: { text: 'initial' } }, entry, () => assert.fail('启动失败不能确认成功'));
  await completed;
  await manager.closeAll();
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].code, 1);
  assert.match(outcomes[0].error, /ENOENT|not found/);
});

test('启动期间停止会等待进程真实退出，同步关闭可重复调用', { timeout: 10000 }, async t => {
  const h = await harness(t);
  const first = h.entry.stopOpenCode();
  assert.equal(first, h.entry.stopOpenCode());
  await first;
  assert.equal((await h.completed).signal, 'SIGTERM');
  assert.ok(h.children.every(proc => proc.exitCode !== null || proc.signalCode !== null));
});

// 上一条超时后才收到的确认，不能让下一条提前成功。
test('迟到 user 确认不能串到下一条追加', { timeout: 10000 }, async t => {
  const h = await harness(t, { lateAck: true });
  await h.waitInputs(1);
  await assert.rejects(h.entry.steerOpenCode('slow', 'slow-client'), /确认超时/);
  let accepted = false;
  const next = h.entry.steerOpenCode('next', 'next-client').then(() => { accepted = true; });
  for (let index = 0; index < 200 && h.inputs.length < 3; index++) await delay(1);
  assert.equal(h.inputs.length, 3);
  h.ack(h.inputs[1]);
  await delay(10);
  assert.equal(accepted, false, '迟到的 slow 事件不能确认 next');
  h.ack(h.inputs[2]);
  await next;
  assert.ok(h.inputs[0].messageID < h.inputs[1].messageID);
  assert.ok(h.inputs[1].messageID < h.inputs[2].messageID);
  h.reply();
  assert.equal((await h.completed).code, 0);
});

test('abort 异常保留堆栈且继续回收进程，不能报告成功', { timeout: 10000 }, async t => {
  const h = await harness(t, { abortFailure: true });
  await h.waitInputs(1);
  await assert.rejects(h.entry.stopOpenCode(), /HTTP 500/);
  assert.equal((await h.completed).code, 1);
  assert.equal(h.failures[0].stage, 'abort');
  assert.match(h.failures[0].stack, /HTTP 500/);
  assert.ok(h.children.every(proc => proc.exitCode !== null || proc.signalCode !== null));
});

test('服务非预期信号退出不能报告正常完成', { timeout: 10000 }, async t => {
  const h = await harness(t);
  await h.waitInputs(1);
  h.children[0].kill('SIGKILL');
  const result = await h.completed;
  assert.equal(result.code, 1);
  assert.match(result.error, /意外退出/);
});


test('监护回收失败不能向停止请求返回成功', { timeout: 10000 }, async t => {
  const h = await harness(t, { cleanupFailure: true });
  await h.waitInputs(1);
  await assert.rejects(h.entry.stopOpenCode(), /监护回收失败/);
  assert.equal((await h.completed).code, 1);
  assert.equal(h.failures[0].stage, 'dispose');
});
