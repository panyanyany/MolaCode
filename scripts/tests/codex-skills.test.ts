import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodexAppServerManager } from '../../srv/codex-app-server';
import { createCodexSkillAdapter } from '../../srv/codex-skills';
import { createSkillDirectory } from '../../srv/skill-directory';
import { FakeProcess } from './codex-app-server-fixture';

const session = { id: 'codex-skills', agent: 'codex', cwd: '/project', projectId: 'p' };
const project = { name: 'review', scope: 'repo', path: '/project/.agents/skills/review/SKILL.md', enabled: true, description: '项目检查' };
const personal = { ...project, scope: 'user', path: '/private/home/review/SKILL.md' };

/** 模拟 app-server 的协议回包，保留错误目录检测和启用状态。 */
class SkillProcess extends FakeProcess {
  skills: unknown[] = [project, personal];
  respond(message: any) {
    if (message.method !== 'skills/list') return super.respond(message);
    this.emitLine({ id: message.id, result: { data: [
      { cwd: '/elsewhere', skills: [{ ...project, name: 'wrong' }] },
      { cwd: session.cwd, skills: this.skills, errors: [] },
    ] } });
  }
}

function fixture() {
  const proc = new SkillProcess();
  const manager = createCodexAppServerManager({ spawnProcess: () => proc });
  const read = createSkillDirectory({ readMeta: () => session, adapters: { codex: createCodexSkillAdapter(manager) } });
  return { proc, manager, open: () => read(session.id, session.agent) };
}

test('当前项目只展示原生可用项，重名可区分且不泄露路径，打开不启动回合', async t => {
  const { manager, proc, open } = fixture();
  t.after(() => manager.closeAll());
  proc.skills.push(
    { ...personal, enabled: false, name: 'hidden' },
    { ...personal, scope: 'system', name: 'creator' },
    { ...personal, pluginId: 'pages@official', name: 'pages:write' },
  );
  const directory = await open();
  assert.deepEqual(directory.items.map(item => [item.scope, item.source, item.reference]), [
    ['project', '本项目', '$review'], ['system', '个人', '$review'],
    ['system', '内置', '$creator'], ['system', '插件 pages@official', '$pages:write'],
  ]);
  assert.doesNotMatch(JSON.stringify(directory.items), /\/private|\/project/);
  assert.deepEqual(proc.requests.map(r => r.method), ['initialize', 'initialized', 'skills/list']);
  assert.deepEqual(proc.requests.at(-1).params, { cwds: ['/project'], forceReload: true });
});

test('同目录并发读取共享请求，变化通知后重新读取；维护进程空闲退出且不触碰用户线程', async t => {
  const live = new FakeProcess();
  const catalog = new SkillProcess();
  const closed = new Promise<void>(resolve => { catalog.kill = () => { catalog.emit('close', 0); resolve(); }; });
  const manager = createCodexAppServerManager({
    idleTimeoutMs: 15, spawnProcess: (_command: string, _args: string[], opts: any) => opts.env.PROVIDER ? live : catalog,
    processEnv: {},
  });
  t.after(() => manager.closeAll());
  await manager.startTurn(session, { env: { PROVIDER: 'private' }, providerSignature: 'live' }, '任务', 'm');
  const read = createSkillDirectory({ readMeta: () => session, adapters: { codex: createCodexSkillAdapter(manager) } });
  const open = () => read(session.id, 'codex');
  const [a, b] = await Promise.all([open(), open()]);
  assert.deepEqual(a.items, b.items);
  assert.equal(catalog.requests.filter(r => r.method === 'skills/list').length, 1);
  catalog.skills = [personal];
  catalog.emitLine({ method: 'skills/changed', params: {} });
  assert.deepEqual((await open()).items.map(item => item.source), ['个人']);
  const timeout = setTimeout(() => assert.fail('目录进程未退出'), 1000);
  t.after(() => clearTimeout(timeout));
  await closed;
  await manager.steer(session.id, '补充', 'cont');
  assert.equal(live.requests.at(-1).params.expectedTurnId, 'turn-1');
  assert.deepEqual(live.killSignals, []);
});

test('请求尚未返回时收到目录变更，不把失效的同名技能交给用户', async t => {
  const { manager, open, proc } = fixture();
  t.after(() => manager.closeAll());
  const respond = proc.respond.bind(proc);
  proc.respond = message => {
    if (message.method !== 'skills/list') return respond(message);
    proc.respond = respond;
    proc.emitLine({ method: 'skills/changed', params: {} });
    respond(message);
    proc.skills = [project];
  };
  assert.deepEqual((await open()).items.map(item => item.source), ['本项目']);
});

test('用户选中个人同名技能，Codex 原生请求同时保留引用文本、图片和准确目标', async t => {
  const { manager, open } = fixture();
  const live = new FakeProcess();
  const sender = createCodexAppServerManager({ spawnProcess: () => live });
  t.after(() => { manager.closeAll(); sender.closeAll(); });
  const directory = await open();
  const id = directory.items.find(item => item.source === '个人')!.id;
  const text = '$review 请检查这张图';
  const { skills } = directory.resolveReferences(text, [{ id, start: 0, end: 7, path: '/forged' }]);
  await sender.startRequest(session, {}, { text, clientMessageId: 'm', skills, attachments: [{ path: '/uploads/a.png' }] });
  assert.deepEqual(live.requests.at(-1).params.input, [
    { type: 'text', text, textElements: [] },
    { type: 'localImage', path: '/uploads/a.png' },
    { type: 'skill', name: 'review', path: '/private/home/review/SKILL.md' },
  ]);
});

test('运行中追加和旧回合结束后自动续接均绑定同一个项目技能', async t => {
  const proc = new FakeProcess();
  const manager = createCodexAppServerManager({ spawnProcess: () => proc });
  t.after(() => manager.closeAll());
  await manager.startTurn(session, {}, '/clear', 'm');
  assert.deepEqual(proc.requests.at(-1).params.input, [{ type: 'text', text: '/clear', textElements: [] }]);
  await manager.steer(session.id, '$review 第一次', 'a', [project]);
  assert.deepEqual(proc.requests.at(-1).params.input, [
    { type: 'text', text: '$review 第一次', text_elements: [] },
    { type: 'skill', name: 'review', path: project.path },
  ]);
  proc.steerError = { code: 'TURN_ALREADY_COMPLETED', message: 'turn completed' };
  const result = await manager.steer(session.id, '$review 第二次', 'b', [project]);
  assert.equal(result.fallback, true);
  assert.deepEqual(proc.requests.at(-1).params.input, [
    { type: 'text', text: '$review 第二次', textElements: [] },
    { type: 'skill', name: 'review', path: project.path },
  ]);
});

test('原生追加不支持技能时明确拒绝，不泄露路径、不改发纯文本', async t => {
  const proc = new FakeProcess();
  const manager = createCodexAppServerManager({ spawnProcess: () => proc });
  t.after(() => manager.closeAll());
  await manager.startTurn(session, {}, '任务', 'm');
  const frames: any[] = [];
  manager.setHandlers({ onSteerEvent: (_state, event, payload) => frames.push({ event, payload }) });
  proc.steerError = { code: 'INVALID_PARAMS', message: 'unsupported input skill /private/home/review/SKILL.md' };
  await assert.rejects(manager.steer(session.id, '$review', 'x', [personal]), (err: Error) => {
    assert.match(err.message, /追加.*技能/);
    assert.doesNotMatch(err.message, /private/);
    return true;
  });
  assert.doesNotMatch(JSON.stringify(frames), /private|SKILL\.md|unsupported input/);
  const failure = frames.find(frame => frame.event === 'rpc-error').payload;
  assert.match(failure.message, /追加.*技能/);
  assert.equal(failure.errorKind, 'invalid-request');
  assert.ok(!failure.stack);
  assert.deepEqual(proc.requests.filter(r => r.method.startsWith('turn/')).map(r => r.method), ['turn/start', 'turn/steer']);
});

test('多个个人目录同时提供同名技能时使用稳定的来源标签，不依赖返回顺序', async t => {
  const { manager, open, proc } = fixture();
  t.after(() => manager.closeAll());
  proc.skills = [personal, { ...personal, path: '/private/other/review/SKILL.md' }];
  const a = await open();
  assert.equal(new Set(a.items.map(item => item.source)).size, 2);
  assert.doesNotMatch(JSON.stringify(a.items), /private/);
  proc.skills.reverse();
  const b = await open();
  for (const item of b.items) assert.equal(item.source, a.items.find(other => item.id === other.id)?.source);
});

test('原生普通发送失败时保留重试提示，错误不包含技能路径', async t => {
  const proc = new FakeProcess();
  const respond = proc.respond.bind(proc);
  proc.respond = message => message.method === 'turn/start'
    ? proc.emitLine({ id: message.id, error: { code: -32602, message: 'missing /private/home/review/SKILL.md' } })
    : respond(message);
  const manager = createCodexAppServerManager({ spawnProcess: () => proc });
  t.after(() => manager.closeAll());
  await assert.rejects(manager.startRequest(session, {}, {
    text: '$review', clientMessageId: 's', attachments: [], skills: [personal],
  }), (error: Error) => {
    assert.match(error.message, /技能.*重试/);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
});

test('旧版 Codex 缺少技能接口时明确说明不支持', async t => {
  const { manager, open, proc } = fixture();
  t.after(() => manager.closeAll());
  const respond = proc.respond.bind(proc);
  proc.respond = message => message.method === 'skills/list'
    ? proc.emitLine({ id: message.id, error: { code: -32601, message: 'method not found' } })
    : respond(message);
  await assert.rejects(open(), { code: 'unsupported' });
});

test('跨目录只保留最近空闲的维护进程，等待中的查询不受淘汰影响', async t => {
  const processes: SkillProcess[] = [];
  const manager = createCodexAppServerManager({ spawnProcess() {
    const proc = new SkillProcess();
    processes.push(proc);
    return proc;
  } });
  t.after(() => manager.closeAll());
  await manager.listSkills('/a');
  const [a] = processes;
  const respond = a.respond.bind(a);
  const waiting = Promise.withResolvers<any>();
  a.respond = message => waiting.resolve(message);
  const again = manager.listSkills('/a');
  const request = await waiting.promise;
  await manager.listSkills('/b');
  await manager.listSkills('/b');
  assert.equal(processes.length, 2);
  assert.deepEqual(a.killSignals, []);
  respond(request);
  await again;
  assert.deepEqual(processes[1].killSignals, ['SIGTERM']);
  assert.deepEqual(a.killSignals, []);
});
