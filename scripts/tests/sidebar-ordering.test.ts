import assert from 'node:assert/strict';
import test from 'node:test';
import { compareProjectGroups, compareProjectSessions, getLatestSessionTimestamp, getSessionUpdatedTimestamp, normalizeSidebarSortMode } from '../../src/ui/sidebar-ordering';

/** 用显式时间和优先级验证新旧模式边界，避免实际时钟影响排序断言。 */
function group(name: string, priority: number, latest: number, sessions = 1) {
  return { project: { name, sortPriority: priority }, latestTimestamp: latest, groupSessions: Array(sessions).fill({}) };
}

test('默认项目排序保留手动优先级、有会话优先、名称规则', () => {
  const groups = [group('B', 0, 900), group('empty', 0, 0, 0), group('A', 0, 100), group('manual', 1, 0, 0)];
  assert.deepEqual(groups.sort((a, b) => compareProjectGroups(a, b, 'default')).map(g => g.project.name), ['manual', 'A', 'B', 'empty']);
});

test('更新时间覆盖手动优先级，同时间沿用旧排序规则', () => {
  const groups = [group('manual', 999, 100), group('fresh', 0, 200), group('tie', 2, 200), group('empty', 0, 0, 0)];
  assert.deepEqual(groups.sort((a, b) => compareProjectGroups(a, b, 'updated')).map(g => g.project.name), ['tie', 'fresh', 'manual', 'empty']);
});

test('组内会话默认顺序不变，更新时间模式倒序，同时间顺序稳定', () => {
  const sessions = [{ id: 'a', updated: 10 }, { id: 'b', updated: 30 }, { id: 'c', updated: 30 }];
  const order = new Map([['a', 1], ['b', 2], ['c', 3]]);
  for (const [mode, expected] of [['default', ['a', 'b', 'c']], ['updated', ['b', 'c', 'a']]] as const) {
    assert.deepEqual([...sessions].sort((a, b) => compareProjectSessions(a, b, mode, order, new Map())).map(s => s.id), expected);
  }
});

test('项目取所属会话最大时间，兼容非法时间、空项目及缓存', () => {
  assert.equal(getSessionUpdatedTimestamp({ updated: 'invalid' }), 0);
  assert.equal(getLatestSessionTimestamp([]), 0);
  assert.equal(getLatestSessionTimestamp([{ id: 'a', updated: 10 }, { id: 'b', updated: 20 }]), 20);
  assert.equal(getLatestSessionTimestamp([{ id: 'a', updated: 'invalid' }], new Map([['a', 99]])), 99);
  assert.equal(normalizeSidebarSortMode(null), 'default');
  assert.equal(normalizeSidebarSortMode('other'), 'default');
  assert.equal(normalizeSidebarSortMode('updated'), 'updated');
});
