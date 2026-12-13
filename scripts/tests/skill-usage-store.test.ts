import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createSkillUsageStore } from '../../srv/skill-usage-store';

/** 用隔离目录和服务端时钟模拟同一站点的数据库重开。 */
function fixture(t: TestContext) {
  const sessionsDir = mkdtempSync(join(tmpdir(), 'skill-usage-'));
  const clock = { ms: Date.UTC(2026, 11, 13) };
  const options = { sessionsDir, now: () => clock.ms };
  const store = createSkillUsageStore(options);
  t.after(() => {
    store.close();
    rmSync(sessionsDir, { recursive: true, force: true });
  });
  return { store, options, clock };
}

test('同条消息引用多个技能各计一次，重启后重放仍保留原受理时间', t => {
  const { store, options, clock } = fixture(t);
  const first = clock.ms;
  const accepted = { sessionId: 's1', clientMessageId: 'm1', skillIds: ['review', 'review', 'shape'] };
  store.recordAccepted(accepted);
  store.close();
  const reopened = createSkillUsageStore(options);
  try {
    clock.ms += 1000;
    reopened.recordAccepted(accepted);
    assert.deepEqual(reopened.read(['shape', 'review']), new Map([
      ['review', [first]], ['shape', [first]],
    ]));
  } finally {
    reopened.close();
  }
});

test('多个设备共享系统项，项目项与其他 Agent 不串用，跨会话的相同消息编号各自计次', t => {
  const { store, options, clock } = fixture(t);
  const first = clock.ms;
  const peer = createSkillUsageStore(options);
  try {
    // 用不同 ID 表示已由目录区分的同名技能。
    const message = { sessionId: 's1', clientMessageId: 'm', skillIds: ['global', 'project-a'] };
    store.recordAccepted(message);
    clock.ms += 1000;
    peer.recordAccepted(message);
    peer.recordAccepted({ ...message, sessionId: 's2', skillIds: ['global', 'project-b', 'other-agent'] });
    assert.deepEqual(peer.read(['global', 'project-a', 'global']), new Map([
      ['global', [clock.ms, first]], ['project-a', [first]],
    ]));
    assert.deepEqual(store.read(['project-b']), new Map([['project-b', [clock.ms]]]));
    assert.deepEqual(store.read([]), new Map());
  } finally {
    peer.close();
  }
});

test('恰好满 30 天时清理使用记录，重开和时钟回拨都不会恢复已过期次数', t => {
  const { store, clock } = fixture(t);
  const first = clock.ms;
  const message = { sessionId: 's', clientMessageId: 'm', skillIds: ['review'] };
  store.recordAccepted(message);
  clock.ms++;
  store.recordAccepted({ ...message, clientMessageId: 'another' });
  clock.ms = first + 30 * 86_400_000;
  assert.deepEqual(store.read(['review']).get('review'), [first + 1]);
  store.close();
  clock.ms = first;
  assert.deepEqual(store.read(['review']), new Map(), '已过期记录不复活，未来记录不参与排序');
  clock.ms++;
  assert.deepEqual(store.read(['review']).get('review'), [first + 1]);
});

test('持久化只保存去重摘要、技能标识与时间，原始身份和正文不会落盘', t => {
  const { store, options } = fixture(t);
  const message = { sessionId: 'private-session', clientMessageId: 'private-id', skillIds: ['review'], text: 'private-user-text' };
  store.recordAccepted(message);
  store.close();
  for (const file of readdirSync(options.sessionsDir)) {
    assert.equal(readFileSync(join(options.sessionsDir, file)).includes('private-'), false);
  }
});
