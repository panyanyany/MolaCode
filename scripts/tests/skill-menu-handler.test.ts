import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createSessionSqliteStore } from '../../srv/session-sqlite-store';
import { createSkillMenu } from '../../srv/skill-menu-handler';
import { setupWsDispatch } from '../../srv/ws-dispatch';

/** 两个项目共用系统技能，目录响应和时间可控，统计与会话使用真实的临时数据库。 */
function fixture(t: TestContext) {
  const sessionsDir = mkdtempSync(join(tmpdir(), 'menu-handler-'));
  const sessionStore = createSessionSqliteStore({ sessionsDir });
  for (const id of ['a', 'b', 'empty', 'broken', 'relay', 'partial', 'invalid', 'old']) {
    sessionStore.saveSession({ id, projectId: id, agent: id === 'relay' ? id : 'codex', cwd: '/private/' + id, messages: [] });
  }
  const clock = { value: Date.UTC(2026, 11, 13) };
  const wsSend = (ws: any, reply: any) => ws.replies.push(reply);
  const updates: any[] = [];
  const skillMenu = createSkillMenu({
    broadcastUsage: update => updates.push(update),
    sessionsDir, sessionStore, wsSend, now: () => clock.value,
    codexAppServer: { async listSkills(cwd: string) {
      if (cwd === '/private/broken') throw new Error('密钥 /private');
      if (cwd === '/private/old') throw Object.assign(new Error('method not found'), { code: -32601 });
      const errors = ['/private/partial', '/private/invalid'].includes(cwd) ? [{ message: '/private/secret' }] : [];
      return { data: [{ cwd, errors, skills: ['/private/empty', '/private/invalid'].includes(cwd) ? [] : [
        { name: 'system', scope: 'user', enabled: true, path: '/private/home', content: 'secret' },
        { name: 'local', scope: 'repo', enabled: true, path: cwd + '/SKILL.md' },
        ...(cwd === '/private/history' ? [{ name: 'review', scope: 'repo', enabled: true, path: cwd + '/review/SKILL.md' }] : []),
      ] }] };
    } },
  });
  t.after(() => {
    skillMenu.close();
    sessionStore.close();
    rmSync(sessionsDir, { recursive: true, force: true });
  });
  const dispatch = setupWsDispatch({ skillMenu, wsSend });
  async function query(changes = {}, isAuthenticated = true) {
    const ws = { isAuthenticated, replies: [] as any[] };
    dispatch(ws, { type: 'get_session_skills', requestId: 'r', sessionId: 'a', agent: 'codex', ...changes });
    await new Promise(resolve => setImmediate(resolve));
    return ws.replies[0];
  }
  return { skillMenu, query, clock, sessionsDir, sessionStore, updates };
}

test('登录设备按会话获取公开目录，回执可关联，项目切换只共享系统项', async t => {
  const { query, clock } = fixture(t);
  const a = await query();
  const b = await query({ sessionId: 'b' });
  const { items, ...reply } = a;
  assert.deepEqual(reply, { type: 'session_skills', requestId: 'r', sessionId: 'a', agent: 'codex', scoredAt: clock.value, warning: undefined });
  assert.deepEqual(items.map(item => item.scope), ['project', 'system']);
  assert.notEqual(items[0].id, b.items[0].id);
  assert.equal(items[1].id, b.items[1].id);
  assert.doesNotMatch(JSON.stringify(a), /private|secret/);
});

test('未认证不返回目录，伪造 Agent、缺少请求身份、非法路径及任意目录均拒绝', async t => {
  const { query } = fixture(t);
  assert.equal(await query({}, false), undefined);
  for (const changes of [{ agent: 'agy' }, { requestId: {} }, { sessionId: '../a' }, { cwd: '/other' }]) {
    const reply = await query(changes);
    assert.ok(reply.error);
    assert.deepEqual(reply.items, []);
  }
});

test('空目录、暂不支持与读取失败各有回执，错误不泄漏本地信息', async t => {
  const { query } = fixture(t);
  const empty = await query({ sessionId: 'empty' });
  assert.deepEqual(empty.items, []);
  assert.equal(empty.error ?? empty.unsupported, undefined);
  const unsupported = await query({ sessionId: 'relay', agent: 'relay' });
  assert.match(unsupported.unsupported, /中转沙箱/);
  assert.equal(unsupported.error, undefined);
  const failure = await query({ sessionId: 'broken' });
  assert.match(failure.error, /重试/);
  assert.doesNotMatch(JSON.stringify(failure), /private|密钥/);
});

test('发送前只解析服务端技能，确认后另一设备看到七天减半的共享得分', async t => {
  const { query, skillMenu, clock } = fixture(t);
  const message = { sessionId: 'a', clientMessageId: 'm', text: '$system $system', skills: [{ path: '/other' }] };
  const prepared = await skillMenu.prepare(message);
  assert.deepEqual(prepared.skills.map(skill => skill.path), ['/private/home']);
  assert.equal((await query()).items[0].name, 'local');
  prepared.recordAccepted();
  prepared.recordAccepted();
  clock.value += 7 * 86_400_000;
  assert.deepEqual((await query()).items, (await query()).items);
  const b = await query({ sessionId: 'b' });
  assert.equal(b.items[0].name, 'system');
  assert.equal(b.items[0].score, 0.5);
  assert.equal(b.items[0].lastUsed, Date.UTC(2026, 11, 13));
});

test('普通文本、命令和不支持通道的手打内容同步直通，绑定必须按实际会话重验', async t => {
  const { skillMenu, query } = fixture(t);
  assert.equal(skillMenu.prepare({ text: '你好', sessionId: 'broken' }), undefined);
  assert.equal(skillMenu.prepare({ text: '$local', command: true, sessionId: 'a' }), undefined);
  assert.equal(skillMenu.prepare({ text: '/clear', sessionId: 'a' }), undefined);
  assert.equal(skillMenu.prepare({ text: '$local', sessionId: 'relay', agent: 'codex' }), undefined);
  assert.equal(skillMenu.prepare({ text: '/foo', sessionId: 'relay', agent: 'relay' }), undefined);
  const id = (await query()).items[0].id;
  const bound = { sessionId: 'a', text: '$local', skillBindings: [{ id, start: 0, end: 6 }] };
  assert.equal((await skillMenu.prepare(bound)).skills[0].path, '/private/a/SKILL.md');
  for (const changes of [{ sessionId: 'b' }, { sessionId: 'relay' }, { sessionId: 'missing' },
    { text: '普通文本' }, { command: true }, { skillBindings: {} }]) {
    await assert.rejects(skillMenu.prepare({ ...bound, ...changes }), /技能|会话/);
  }
  await assert.rejects(skillMenu.prepare({ text: '$local', sessionId: 'broken' }), /技能读取失败/);
});

test('斜杠 Agent 通过本地目录完成准备校验并记录使用得分', async t => {
  const { skillMenu, sessionStore, sessionsDir, updates } = fixture(t);
  const projectDir = join(sessionsDir, 'agy-proj');
  const skillDir = join(projectDir, '.agents', 'skills', 'demo-skill');
  mkdirSync(join(projectDir, '.git'), { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: 示例技能\n---\n', 'utf8');
  sessionStore.saveSession({ id: 'agy-s1', projectId: 'p-agy', agent: 'agy', cwd: projectDir, messages: [] });

  const prepared = await skillMenu.prepare({ sessionId: 'agy-s1', clientMessageId: 'm-agy-1', text: '/demo-skill 请执行' });
  assert.equal(prepared?.agent, 'agy');
  assert.equal(prepared?.skills.length, 1);
  assert.equal(prepared?.skills[0].reference, '/demo-skill');
  prepared?.recordAccepted();
  assert.equal(updates.length, 1);
  assert.equal(Object.keys(updates[0].scores).length, 1);
});

test('统计库不可访问时提示排序降级，技能可选且受理后不抛错', async t => {
  const { skillMenu, query, sessionsDir } = fixture(t);
  mkdirSync(join(sessionsDir, 'skill-usage.sqlite'));
  const reply = await query();
  assert.match(reply.warning, /排序/);
  assert.deepEqual(reply.items.map(item => item.name), ['local', 'system']);
  const prepared = await skillMenu.prepare({ sessionId: 'a', text: '$local', clientMessageId: 'm' });
  assert.equal(prepared.skills[0].name, 'local');
  assert.doesNotThrow(() => prepared.recordAccepted());
});

test('大会话正文中的旧引用不回算，菜单查询和受理计次均不改写历史、设置版本或会话序号', async t => {
  const { skillMenu, query, sessionStore, clock } = fixture(t);
  const sessionId = 'history';
  const messages = Array.from({ length: 2048 }, (_, i) => ({
    role: 'user', clientMessageId: 'old-' + i, timestamp: new Date(clock.value - i).toISOString(),
    content: '$review ' + '历史正文'.repeat(64),
  }));
  sessionStore.saveSession({ id: sessionId, agent: 'codex', projectId: sessionId, cwd: '/private/history',
    model: 'fixture-model', settingsRevision: 12, eventSequence: 4096, messages });
  const before = sessionStore.loadSession(sessionId);
  assert.equal(before.settingsRevision, 12);
  assert.equal(before.messages.length, 2048);
  const score = async () => {
    const { items } = await query({ sessionId });
    const review = items.find(item => item.name === 'review');
    assert.ok(review);
    return review.score ?? 0;
  };
  assert.equal(await score(), 0);
  const prepared = await skillMenu.prepare({ sessionId, clientMessageId: 'fresh', text: '$review' });
  prepared.recordAccepted();
  assert.equal(await score(), 1);
  assert.deepEqual(sessionStore.loadSession(sessionId), before);
});

test('目录部分失败保留可用项目，全失败提示重试，均不回传原生错误细节', async t => {
  const { query } = fixture(t);
  const partial = await query({ sessionId: 'partial' });
  const failed = await query({ sessionId: 'invalid' });
  assert.equal(partial.partial, true);
  assert.equal(partial.items.length, 2);
  assert.match(failed.error, /重试/);
  assert.deepEqual(failed.items, []);
  assert.doesNotMatch(JSON.stringify([partial, failed]), /private|secret/);
});

test('明确不支持技能目录时放行变量文本，仍拒绝已选来源和真实读取故障', async t => {
  const { skillMenu } = fixture(t);
  const msg = { sessionId: 'old', clientMessageId: 'a', text: 'echo $foo' };
  assert.equal(await skillMenu.prepare(msg), undefined);
  await assert.rejects(skillMenu.prepare({ ...msg, skillBindings: [{ id: 'abc', start: 5, end: 9 }] }), /不支持/);
  await assert.rejects(skillMenu.prepare({ ...msg, sessionId: 'broken' }), /读取失败/);
});

test('只在受理后同步变化技能的权威分数，重复受理不重复计分，推送无目录和正文', async t => {
  const { query, skillMenu, clock, updates } = fixture(t);
  const id = (await query()).items[0].id;
  const prepared = await skillMenu.prepare({ sessionId: 'a', text: '$local', clientMessageId: 'm' });
  assert.deepEqual(updates, []);
  prepared.recordAccepted();
  prepared.recordAccepted();
  const expected = { scoredAt: clock.value, scores: { [id]: { score: 1, lastUsed: clock.value } } };
  assert.deepEqual(updates, [expected, expected]);
});

test('从当前目录最早仍计分的记录计算剩余有效期，不回传使用明细', async t => {
  const { skillMenu, clock, query } = fixture(t);
  const record = async (text: string) => {
    const prepared = await skillMenu.prepare({ sessionId: 'a', text, clientMessageId: text });
    prepared.recordAccepted();
  };
  await record('$local');
  clock.value += 30 * 86_400_000 - 1000;
  await record('$system');
  assert.equal((await query()).scoreTtlMs, 1000);
  clock.value += 1000;
  const after = await query();
  assert.equal(after.items.find(item => item.name === 'local').score, undefined);
  assert.equal(after.scoreTtlMs, 30 * 86_400_000 - 1000);
});
