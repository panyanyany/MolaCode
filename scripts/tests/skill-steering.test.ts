import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { FakeProcess } from './codex-app-server-fixture';
import { createCodexAppServerManager } from '../../srv/codex-app-server';
import { createRuntimeControls } from '../../srv/process-runtime-controls';
import { createSessionSqliteStore } from '../../srv/session-sqlite-store';
import { createSkillMenu } from '../../srv/skill-menu-handler';

const project = { name: 'review', scope: 'repo', enabled: true, path: '/project/skills/review/SKILL.md' };
const message = { sessionId: 's', clientMessageId: 'c', text: '$review' };

/** 原生目录和投递结果可控，真实会话与统计使用隔离的临时 SQLite。 */
function fixture(t: TestContext, available = true) {
  const sessionsDir = mkdtempSync(join(tmpdir(), 'skill-steering-'));
  const sessionStore = createSessionSqliteStore({ sessionsDir });
  sessionStore.saveSession({ id: 's', agent: 'codex', cwd: '/project', messages: [] });
  const entry = { sessionId: 's', agent: 'codex', codexAppServer: true,
    codexTurnState: { snapshot: { activeTurnId: 't1' } } };
  const activeProcesses = new Map([['s', entry]]);
  const viewer = { readyState: 1, isAuthenticated: true, replies: [] as any[], sessionEventAcks: new Map() };
  const wsSessionMap = new Map([[viewer, 's']]);
  const viewers = new Set<typeof viewer>();
  const wsSend = (ws: any, reply: any) => ws.replies.push(reply);
  const deliveries: any[][] = [];
  const debug: any[] = [];
  const native = {
    skills: [project],
    async listSkills(cwd: string) { return { data: [{ cwd, skills: native.skills }] }; },
    async steer(...args: any[]) { deliveries.push(args); return { turnId: 't1' }; },
  };
  const skillMenu = createSkillMenu({
    sessionsDir, sessionStore, wsSend, codexAppServer: native, now: () => Date.UTC(2026, 11, 13),
  });
  const fault = { operation: '' };
  const { handleSteer, handleAbort } = createRuntimeControls({
    activeProcesses, wsSessionMap, skillMenu: available ? skillMenu : undefined, codexAppServer: native, wsSend,
    getSessionAgent: session => session.agent,
    loadSession(id) {
      if (fault.operation === 'load') throw new Error('read /private/store');
      return sessionStore.loadSession(id);
    },
    saveSession(session) {
      if (fault.operation === 'save') throw new Error('write /private/store');
      sessionStore.saveSession(session);
    },
    addViewer(_entry, viewer) { viewers.add(viewer); },
    logCodexSteeringDebug(_entry, event, payload) { debug.push({ event, payload }); },
    logCodexSteeringDebugForSocket() {},
    broadcastSessionSnapshot() {}, broadcastSessionListForSession() {},
  } as any);
  async function menu() {
    const other = { ...viewer, replies: [] as any[] };
    await skillMenu.handle(other, { sessionId: 's', agent: 'codex', requestId: 'list' });
    return other.replies[0].items;
  }
  t.after(() => {
    skillMenu.close();
    sessionStore.close();
    rmSync(sessionsDir, { recursive: true, force: true });
  });
  return { abort: () => handleAbort(viewer, message), send: (changes = {}) => handleSteer(viewer, { ...message, ...changes }),
    menu, native, entry, activeProcesses, fault, debug, viewers, wsSessionMap, viewer, replies: viewer.replies, deliveries,
    messages: () => sessionStore.loadSession('s')!.messages };
}

test('手打同名技能时要求选择来源，回执包含原草稿身份，不写历史也不投递', async t => {
  const f = fixture(t);
  f.native.skills.push({ ...project, scope: 'user', path: '/private/skills/review/SKILL.md' });
  await f.send();
  assert.deepEqual(f.replies[0], {
    type: 'steer_result', ...message, accepted: false, disposition: 'rejected', message: '存在同名技能，请在技能菜单中选择来源。',
  });
  assert.deepEqual(f.deliveries, []);
  assert.deepEqual(f.messages(), []);
});

test('拒绝不计，选定来源重试成功才计次，同一消息重复接受不再累加', async t => {
  const f = fixture(t);
  f.native.skills.push({ ...project, scope: 'user', path: '/private/skills/review/SKILL.md' });
  const items = await f.menu();
  const id = items.find(item => item.scope === 'project').id;
  const selection = { skillBindings: [{ id, start: 0, end: 7 }], skills: [{ path: '/forged' }] };
  let fail!: () => void;
  const steer = f.native.steer;
  f.native.steer = () => new Promise((_resolve, reject) => { fail = () => reject(new Error('原生追加拒绝')); });
  const first = f.send(selection);
  await new Promise(resolve => setImmediate(resolve));
  // 严格先受理再落盘：原生通道未确认前不得污染历史。
  assert.equal(f.messages().length, 0);
  assert.equal(f.replies.length, 0);
  assert.equal((await f.menu())[0].score ?? 0, 0);
  fail();
  await first;
  assert.equal(f.replies[0].accepted, false);
  assert.equal(f.messages().length, 0);
  assert.equal((await f.menu())[0].score ?? 0, 0);
  f.native.steer = steer;
  await f.send(selection);
  assert.equal(f.replies.at(-1).accepted, true);
  assert.equal(f.deliveries[0][3]?.[0]?.path, project.path);
  await f.send(selection);
  assert.equal(f.messages().length, 1);
  assert.deepEqual((await f.menu()).map(item => [item.scope, item.score ?? 0]), [['project', 1], ['system', 0]]);
});

test('核验技能期间原进程或回合被替换，旧追加不会投递到新回合', async t => {
  const f = fixture(t);
  const one = f.send();
  f.entry.codexTurnState.snapshot.activeTurnId = 't2';
  await one;
  const two = f.send({ clientMessageId: 'c2' });
  f.activeProcesses.set('s', { ...f.entry });
  await two;
  assert.deepEqual(f.replies.map(reply => [reply.clientMessageId, reply.accepted]), [['c', false], ['c2', false]]);
  assert.match(f.replies[0].message, /回合/);
  assert.deepEqual(f.deliveries, []);
  assert.deepEqual(f.messages(), []);
  assert.equal((await f.menu())[0].score ?? 0, 0);
});

test('同一回合后到的普通追加不能越过技能核验；空闲时普通斜杠文本同步投递', async t => {
  const f = fixture(t);
  const first = f.send();
  const next = f.send({ text: '下一条', clientMessageId: 'c2' });
  await Promise.all([first, next]);
  assert.deepEqual(f.messages().map(m => m.content), ['$review', '下一条']);
  assert.deepEqual(f.deliveries.map(args => args[1]), ['$review', '下一条']);
  const last = f.send({ text: '/clear', clientMessageId: 'c3' });
  assert.deepEqual(f.deliveries.at(-1), ['s', '/clear', 'c3']);
  await last;
  assert.equal((await f.menu())[0].score, 1);
});

test('追加通道未接入技能服务时不能把绑定静默降级为文本', async t => {
  const f = fixture(t, false);
  const id = (await f.menu())[0].id;
  await f.send({ skillBindings: [{ id, start: 0, end: 7 }] });
  assert.equal(f.replies[0].accepted, false);
  assert.match(f.replies[0].message, /技能/);
  assert.deepEqual(f.messages(), []);
  assert.deepEqual(f.deliveries, []);
});

test('未启动进程时停止只取消当前会话待校验发送，再确认停止', () => {
  const pending = new Set(['s', 'other']);
  const replies: any[] = [];
  const controls = createRuntimeControls({
    activeProcesses: new Map(), loadSession: () => ({ id: 's', agent: 'codex' }),
    cancelPendingSkillChecks: (id: string) => pending.delete(id),
    wsSend: (_ws, reply) => replies.push({ reply, pending: [...pending] }),
  } as any);
  controls.handleAbort({ sessionEventAcks: new Map() }, { sessionId: 's' });
  assert.deepEqual(replies, [{ reply: { type: 'done', sessionId: 's' }, pending: ['other'] }]);
});

test('追加核验完成后，旧会话不再订阅已切换或已断开的页面', async t => {
  const f = fixture(t);
  const first = f.send();
  f.wsSessionMap.set(f.viewer, 'other');
  await first;
  assert.ok(!f.viewers.has(f.viewer));
  f.wsSessionMap.set(f.viewer, 's');
  const second = f.send({ clientMessageId: 'two' });
  f.viewer.readyState = 3;
  await second;
  assert.ok(!f.viewers.has(f.viewer));
  f.viewer.readyState = 1;
  await f.send({ clientMessageId: 'three' });
  assert.ok(f.viewers.has(f.viewer));
  assert.equal(f.deliveries.length, 3);
});

test('异步核验后读写异常均返回安全拒绝，保留草稿身份且未计次', async t => {
  const f = fixture(t);
  f.fault.operation = 'load';
  await f.send();
  assert.deepEqual(f.replies.at(-1), { type: 'steer_result', ...message, accepted: false, disposition: 'rejected', message: '追加消息失败，请重试。' });
  assert.deepEqual(f.deliveries, []);
  assert.deepEqual(f.messages(), []);
  assert.equal((await f.menu())[0].score ?? 0, 0);

  f.fault.operation = 'save';
  await f.send();
  const saveNotice = f.replies.find(reply => reply.type === 'system_message');
  const saveReply = f.replies.at(-1);
  assert.equal(saveReply.type, 'steer_result');
  assert.equal(saveReply.accepted, true);
  assert.equal(saveReply.disposition, 'steered');
  assert.match(saveNotice?.message || '', /请勿重复发送/);
  assert.doesNotMatch(saveNotice?.message || '', /private/);
  assert.deepEqual(f.messages(), []);
  assert.equal((await f.menu())[0].score, 1);
});

test('技能拒绝时浏览器回执和全部调试事件均不含原生路径或服务端堆栈', async t => {
  const f = fixture(t);
  const proc = new FakeProcess();
  const manager = createCodexAppServerManager({ spawnProcess: () => proc });
  t.after(() => manager.closeAll());
  manager.setHandlers({ onSteerEvent: (_state, event, payload) => f.debug.push({ event, payload }) });
  await manager.startTurn({ id: 's', cwd: '/project' }, {}, '工作', 'initial');
  proc.steerError = { code: 'INVALID_PARAMS', message: 'unsupported /private/home/review/SKILL.md' };
  f.native.steer = manager.steer;
  await f.send();
  assert.equal(f.replies[0].accepted, false);
  assert.match(f.replies[0].message, /追加.*技能/);
  assert.ok(f.debug.some(frame => frame.event === 'rpc-error'));
  assert.doesNotMatch(JSON.stringify([...f.replies, ...f.debug]), /private|SKILL[.]md|unsupported|"stack":"/);
});

test('停止撤销等待目录的追加和排队内容，迟到结果不写历史、不计次', async t => {
  const f = fixture(t);
  const first = f.send();
  const next = f.send({ text: '排队内容', clientMessageId: 'next' });
  f.abort();
  await Promise.all([first, next]);
  const rejected = f.replies.filter(reply => reply.type === 'steer_result');
  assert.deepEqual(rejected.map(reply => [reply.clientMessageId, reply.accepted]), [['c', false], ['next', false]]);
  assert.deepEqual(f.deliveries, []);
  assert.deepEqual(f.messages(), []);
  assert.equal((await f.menu())[0].score ?? 0, 0);
});
