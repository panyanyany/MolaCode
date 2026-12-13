import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createCodexAppServerManager } from '../../srv/codex-app-server';
import { setupProcessRunner } from '../../srv/process-runner';
import { createSessionSqliteStore } from '../../srv/session-sqlite-store';
import { createSkillMenu } from '../../srv/skill-menu-handler';
import { FakeProcess } from './codex-app-server-fixture';

/** 真实网页发送入口、技能目录和 SQLite，仅将原生进程替换为可控的协议端点。 */
function fixture(t: TestContext, withSkillMenu = true) {
  const root = mkdtempSync(join(tmpdir(), 'skill-message-'));
  const attachmentsDir = join(root, 'attachments');
  mkdirSync(attachmentsDir);
  writeFileSync(join(attachmentsDir, 'image.png'), 'fixture');
  writeFileSync(join(attachmentsDir, 'image.json'), JSON.stringify({
    id: 'image', filename: 'image.png', path: 'attachments/image.png', mime: 'image/png',
  }));
  const sessionStore = createSessionSqliteStore({ sessionsDir: root });
  const sessionId = 'test-session';
  sessionStore.saveSession({ id: sessionId, agent: 'codex', cwd: root, codexThreadId: 'thread-1', messages: [] });
  const sent: any[] = [];
  const wsSend = (_ws: any, reply: any) => sent.push(reply);
  const viewer: any = { readyState: 1, sessionEventAcks: new Map(), isAuthenticated: true, send() {} };
  const turns: any[] = [];
  let complete: () => void;
  let releaseList: () => void;
  const gate = new Promise<void>(resolve => { releaseList = resolve; });
  const list = { hold: false, release: () => releaseList() };
  const flags = { reject: false, available: true, enabled: true, crash: false };
  const codexAppServer = createCodexAppServerManager({
    spawnProcess() {
      const proc = new FakeProcess();
      // 压缩重放必须先等旧进程退出，替身也要模拟 close 回执。
      proc.kill = () => { queueMicrotask(() => proc.emit('close', 0)); };
      const reply = proc.respond.bind(proc);
      proc.respond = message => {
        if (message.method === 'skills/list') {
          const skills = [{ name: 'review', path: '/trusted/SKILL.md', scope: 'repo', enabled: flags.enabled }];
          const respond = () => proc.emitLine({ id: message.id, result: { data: [{ cwd: root, skills }] } });
          return list.hold ? void gate.then(respond) : respond();
        }
        if (message.method === 'turn/start') {
          turns.push(message.params.input);
          complete = () => proc.emitLine({ method: 'turn/completed', params: {
            turn: { id: 'turn-' + proc.turnCount, status: 'completed' },
          } });
        }
        reply(message);
      };
      return proc;
    },
  });
  const skillMenu = createSkillMenu({ sessionsDir: root, sessionStore, codexAppServer, wsSend, now: () => 1000 });
  const wsSessionMap = new Map([[viewer, sessionId]]);
  const activeProcesses = new Map();
  const runner = setupProcessRunner({
    rootDir: root, sessionsDir: root, attachmentsDir, maxMessageAttachments: 4, initialHistoryCount: 12,
    activeProcesses, wsSessionMap, skillMenu: withSkillMenu ? skillMenu : undefined,
    codexAppServer: { ...codexAppServer, isAvailable: () => flags.available },
    loadSession: (id: string) => sessionStore.loadSession(id), saveSession: session => sessionStore.saveSession(session),
    sendSessionList() {}, getAuthenticatedClients: () => [], getProjects: () => [],
    getSessionAgent: session => session.agent, sessionModelLabel: () => '', buildSessionRuntimeMeta: () => ({}),
    buildSessionModelMeta: () => ({}), resolveSessionDisplayModel: () => '',
    getRuntimeSessionId: session => session.codexThreadId,
    clearRuntimeSessionId(session) { session.codexThreadId = null; },
    runtime: {
      processRuntimeEvent() {},
      buildCodexSpawnSpec() {
        if (flags.crash) throw new Error('/private/credentials');
        return flags.reject ? { error: '启动失败' } : { cwd: root, resume: true };
      },
    },
    plog() {}, wsSend, sendNotification() {}, shouldSendTaskCompletionNotification: () => false,
    sessionEventStore: { appendAndCommit: (_session, event, commit) => {
      const stored = { ...event, sessionSeq: 1 }; commit(stored); return stored;
    } },
  });
  t.after(() => {
    codexAppServer.closeAll();
    skillMenu.close();
    sessionStore.close();
    rmSync(root, { recursive: true, force: true });
  });
  async function query() {
    await skillMenu.handle(viewer, { sessionId, agent: 'codex', requestId: 'read' });
    return sent.at(-1);
  }
  function send(changes = {}) {
    return runner.handleMessage(viewer, { sessionId, text: '$review', clientMessageId: 'm', ...changes });
  }
  return { query, send, sent, turns, root, flags, activeProcesses, sessionStore, sessionId, runner, wsSessionMap, viewer, list,
    async finish() { await flush(); complete(); await flush(); },
  };
}

async function flush() { await new Promise(resolve => setImmediate(resolve)); }

test('在目录返回前停止，待校验消息和排队消息都不能启动、落库或计次，停止后可以重新发送', async t => {
  const { send, viewer, sessionId, sessionStore, runner, turns, sent, query, list } = fixture(t);
  list.hold = true;
  const first = send();
  const second = send({ clientMessageId: 'queued' });
  await flush();
  runner.handleAbort(viewer, { sessionId });
  assert.equal(sent.at(-1).type, 'done');
  list.release();
  assert.equal((await first).accepted, false);
  assert.equal((await second).accepted, false);
  await flush();
  assert.deepEqual(turns, []);
  assert.equal(sessionStore.getSessionMeta(sessionId).messageCount, 0);
  assert.equal((await query()).items[0].score ?? 0, 0);
  assert.equal((await send({ clientMessageId: 'retry' })).accepted, true);
  assert.equal((await query()).items[0].score, 1);
});

test('选中技能与图片随文字进入同一回合，忽略来自浏览器的原生路径', async t => {
  const { query, send, turns, root } = fixture(t);
  const { id } = (await query()).items[0];
  const result = await send({
    skillBindings: [{ id, start: 0, end: 7 }], skills: [{ name: 'hack', path: '/other' }],
    attachments: [{ id: 'image', path: '/other' }],
  });
  assert.equal(result.accepted, true);
  await flush();
  assert.deepEqual(turns, [[
    { type: 'text', text: '$review', textElements: [] },
    { type: 'localImage', path: join(root, 'attachments/image.png') },
    { type: 'skill', name: 'review', path: '/trusted/SKILL.md' },
  ]]);
});

test('手打重复引用在先落库再拒绝时不计次，重试成功和重复确认合计一次', async t => {
  const { query, send, flags, turns, sessionStore, sessionId, finish } = fixture(t);
  flags.reject = true;
  const request = { text: '$review $review' };
  const failure = await send(request);
  assert.equal(failure.accepted, false);
  assert.equal(failure.persisted, true);
  assert.equal(sessionStore.getSessionMeta(sessionId).messageCount, 1);
  assert.equal((await query()).items[0].score ?? 0, 0);
  flags.reject = false;
  assert.equal((await send(request)).accepted, true);
  assert.equal((await query()).items[0].score, 1);
  await finish();
  assert.equal(turns[0].filter(input => input.type === 'skill').length, 1);
  await send(request);
  assert.equal((await query()).items[0].score, 1);
});

test('服务端拒绝过期绑定时回传原消息身份，不落库、不补建会话、不发起回合', async t => {
  const { query, send, sent, flags, turns, sessionStore, sessionId } = fixture(t);
  const { id } = (await query()).items[0];
  flags.enabled = false;
  for (const current of [sessionId, 'gone']) {
    const result = await send({ sessionId: current, skillBindings: [{ id, start: 0, end: 7 }] });
    assert.equal(result.accepted, false);
    const reply = sent.at(-1);
    assert.equal(reply.type, 'error');
    assert.equal(reply.code, 'skill_rejected');
    assert.equal(reply.sessionId, current);
    assert.equal(reply.clientMessageId, 'm');
    assert.match(reply.message, /失效|会话/);
  }
  assert.equal(sessionStore.getSessionMeta(sessionId).messageCount, 0);
  assert.equal(sessionStore.getSessionMeta('gone'), null);
  assert.deepEqual(turns, []);
});

test('无法携带原生技能时拒绝并返回草稿身份，禁止降级到纯文本执行', async t => {
  const { send, flags, sent, query } = fixture(t);
  flags.available = false;
  const result = await send();
  assert.equal(result.accepted, false);
  assert.equal(sent.at(-1).code, 'skill_rejected');
  assert.match(sent.at(-1).message, /技能/);
  assert.equal((await query()).items[0].score ?? 0, 0);
});

test('同会话后到的普通消息不能抢在技能校验之前启动，另一条请求明确被拒', async t => {
  const { send, turns, query } = fixture(t);
  const first = send();
  const second = send({ text: '后到', clientMessageId: 'm2' });
  assert.equal((await first).accepted, true);
  assert.equal((await second).accepted, false);
  await flush();
  assert.equal(turns[0][0].text, '$review');
  assert.equal((await query()).items[0].score, 1);
});

test('提交后切换会话，旧会话仍可受理，迟到的技能校验不会把设备切回旧会话', async t => {
  const { send, wsSessionMap, viewer, sessionStore, sessionId } = fixture(t);
  const pending = send();
  wsSessionMap.set(viewer, 'next');
  const result = await pending;
  assert.equal(result.accepted, true);
  assert.equal(sessionStore.getSessionMeta(sessionId).messageCount, 1);
  assert.equal(wsSessionMap.get(viewer), 'next');
});

test('技能校验后的发送异常仍给出可关联的安全回执，不计次', async t => {
  const { send, sent, flags, query } = fixture(t);
  flags.crash = true;
  const result = await send();
  assert.equal(result.accepted, false);
  assert.equal(sent.at(-1).code, 'skill_rejected');
  assert.doesNotMatch(sent.at(-1).message, /private/);
  assert.equal((await query()).items[0].score ?? 0, 0);
});

test('旧客户端的手打斜杠保持普通文本，内部续接仍同步受理且不重计历史引用', async t => {
  const { send, query, finish, turns, runner, sessionId } = fixture(t);
  const ordinary = send({ text: '/clear', skills: [{ path: '/untrusted', name: 'review' }] });
  assert.equal(ordinary.accepted, true);
  await finish();
  assert.deepEqual(turns[0], [{ type: 'text', text: '/clear', textElements: [] }]);
  const internal = runner.submitMessage({ sessionId, text: '$review', clientMessageId: 'internal' });
  assert.equal(internal.accepted, true);
  await flush();
  assert.deepEqual(turns[1], [{ type: 'text', text: '$review', textElements: [] }]);
  assert.equal((await query()).items[0].score ?? 0, 0);
});

test('统计写入故障不影响回合受理，保留原生输入且只提交一次', async t => {
  const { root, send, query, turns } = fixture(t);
  mkdirSync(join(root, 'skill-usage.sqlite'));
  assert.equal((await send()).accepted, true);
  await flush();
  assert.equal(turns.length, 1);
  assert.equal(turns[0].at(-1).type, 'skill');
  assert.match((await query()).warning, /排序/);
});

test('普通发送未接入技能服务时与追加一样拒绝显式绑定，不能退回纯文本', async t => {
  const { send, sent, turns, sessionStore, sessionId } = fixture(t, false);
  const result = await send({ skillBindings: [{ id: 'obsolete', start: 0, end: 7 }] });
  assert.equal(result.accepted, false);
  assert.equal(sent.at(-1).code, 'skill_rejected');
  assert.equal(sessionStore.getSessionMeta(sessionId).messageCount, 0);
  assert.deepEqual(turns, []);
});

test('重置提交后旧的校验及同批排队消息全部取消，新上下文仍能发送', async t => {
  const { runner, sessionId, sessionStore, turns, list, send, query } = fixture(t);
  list.hold = true;
  const first = send();
  const second = send({ text: '旧上下文的普通消息', clientMessageId: 'old' });
  await flush();
  try {
    await runner.contextReset.run(sessionId, {
      prepare() {}, apply(session) { session.messages = []; },
    });
  } finally { list.release(); }
  assert.equal((await first).accepted, false);
  assert.equal((await second).accepted, false);
  assert.equal(sessionStore.getSessionMeta(sessionId).messageCount, 0);
  assert.deepEqual(turns, []);
  assert.equal((await query()).items[0].score ?? 0, 0);
  assert.equal((await send({ clientMessageId: 'new' })).accepted, true);
});

test('跨页面修改设置后拒绝在途及排队的技能消息，回执可恢复草稿且不计分', async t => {
  const { sessionId, sessionStore, sent, turns, list, send, query } = fixture(t);
  const { id } = (await query()).items[0];
  list.hold = true;
  const pending = ['one', 'two'].map(clientMessageId => send({ clientMessageId, skillBindings: [{ id, start: 0, end: 7 }] }));
  await flush();
  sessionStore.saveSession({ ...sessionStore.loadSession(sessionId), model: 'another-model', reasoningEffort: 'high' });
  list.release();
  for (const result of await Promise.all(pending)) assert.equal(result.accepted, false);
  assert.deepEqual(sent.filter(m => m.code === 'skill_rejected' && /设置/.test(m.message)).map(m => m.clientMessageId), ['one', 'two']);
  assert.equal(sessionStore.getSessionMeta(sessionId).messageCount, 0);
  assert.deepEqual(turns, []);
  assert.equal((await query()).items[0].score ?? 0, 0);
});

test('压缩丢失输入后按原来源重验，重放不重复计次，来源失效不降级', async t => {
  for (const enabled of [true, false]) {
    const { send, turns, activeProcesses, sessionId, finish, flags, sent, query } = fixture(t);
    const { id } = (await query()).items[0];
    await send({ skillBindings: [{ id, start: 0, end: 7 }] });
    await flush();
    const entry = activeProcesses.get(sessionId);
    entry.codexContextCompacted = true;
    entry.fullText = 'How can I help?';
    flags.enabled = enabled;
    await finish();
    await flush();
    assert.equal(turns.length, enabled ? 2 : 1);
    if (enabled) {
      assert.deepEqual(turns[1].find(item => item.type === 'skill'), turns[0].find(item => item.type === 'skill'));
    } else {
      assert.ok(sent.some(packet => packet.type === 'error' && /失效/.test(packet.message)));
    }
    flags.enabled = true;
    assert.equal((await query()).items[0].score, 1);
  }
});

test('上下文超限自动压缩后按原生技能重放，压缩命令自身不带技能', async t => {
  const { send, turns, activeProcesses, sessionId, finish, query } = fixture(t);
  await send();
  await flush();
  activeProcesses.get(sessionId).lastError = 'context window exceeds maximum length';
  await finish();
  assert.equal(turns[1][0].text, '/compact');
  assert.equal(turns[1].length, 1);
  await finish();
  await flush();
  assert.deepEqual(turns[2], turns[0]);
  assert.equal((await query()).items[0].score, 1);
});
