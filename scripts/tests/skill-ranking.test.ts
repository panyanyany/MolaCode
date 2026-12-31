import assert from 'node:assert/strict';
import test from 'node:test';
import { applySkillUsage, rankSkillMatches, rankSkills, skillMatchPositions, skillWeight } from '../../src/shared/skill-ranking';

const now = Date.UTC(2026, 11, 13);
const day = 86_400_000;

test('使用权重每七天减半，三十天及更久或未来的记录不贡献次数', () => {
  assert.equal(skillWeight(now, now), 1);
  assert.equal(skillWeight(now - 7 * day, now), 0.5);
  assert.equal(skillWeight(now - 14 * day, now), 0.25);
  assert.ok(skillWeight(now - 30 * day + 1, now) > 0);
  assert.equal(skillWeight(now - 30 * day, now), 0);
  assert.equal(skillWeight(now + 1, now), 0);
});

/** 用公开的菜单字段构造项目或系统技能。 */
function item(name: string, score = 0, scope: 'project' | 'system' = 'system') {
  return { name, score, scope, description: '', source: scope, id: scope + '-' + name, reference: '$' + name };
}

const old = item('review', 100 * skillWeight(now - 60 * day, now));
const once = item('check', skillWeight(now, now));
const frequent = { ...item('test', 5 * skillWeight(now - day, now), 'project'), description: 'Review changes' };

test('空关键词优先展示近期常用技能，保留长期闲置和未用项，不改变源目录', () => {
  const never = item('write');
  const input = Object.freeze([old, once, never, frequent]);
  assert.deepEqual(rankSkills(input, '   '), [frequent, once, old, never]);
  assert.deepEqual(rankSkills([]), []);
});

test('同分先看最近使用时间，再按名称和稳定来源标识排列同名项', () => {
  const latest = { ...item('z', 1), lastUsed: now };
  const earlier = { ...item('a', 1), lastUsed: now - 7 * day };
  const system = item('same');
  const project = item('same', 0, 'project');
  const other = item('unique');
  assert.deepEqual(rankSkills([other, earlier, system, project, latest]), [latest, earlier, project, system, other]);
});

test('搜索忽略大小写和两端空白，按全名、前缀、名称包含、描述包含分档，档内按近期频率排', () => {
  const prefix = { ...item('review-docs'), description: 'Review' };
  const hotPrefix = item('review-tests', 1);
  const contains = item('pre-review', 2);
  const input = [frequent, once, prefix, contains, hotPrefix, old];
  assert.deepEqual(rankSkills(input, '  ReView  '), [old, hotPrefix, prefix, contains, frequent]);
  assert.deepEqual(rankSkills(input, 'missing'), []);
});

test('来源筛选与搜索可同时使用，保留不同来源的同名技能', () => {
  const project = item('review', 2, 'project');
  const input = [old, project, frequent, once];
  assert.deepEqual(rankSkills(input, 'review', 'project'), [project, frequent]);
  assert.deepEqual(rankSkills(input, 'review', 'system'), [old]);
  assert.deepEqual(rankSkills(input, '', 'all'), [frequent, project, once, old]);
});

test('Unicode 小写展开时排序与高亮共用原文 UTF-16 位置', () => {
  const turkish = item('😀İx');
  const ranked = rankSkillMatches([turkish], 'ix', 'all', true);
  assert.deepEqual(rankSkills([turkish], 'ix', 'all', true), [turkish]);
  assert.deepEqual(ranked[0].namePositions, [2, 3]);
  assert.deepEqual(skillMatchPositions(turkish.name, 'ix'), [2, 3]);
  assert.deepEqual(skillMatchPositions('İ', 'i'), [0]);
});

test('仅收到个别技能的增量时，其他热度同步衰减，重复或过时更新不能改变顺序', () => {
  const before = { items: [item('old', 3), item('new')], scoredAt: now - 7 * day };
  const update = { scoredAt: now, scores: { 'system-new': { score: 2, lastUsed: now } } };
  const next = applySkillUsage(before, update);
  assert.deepEqual(next.items.map(i => i.score), [1.5, 2]);
  assert.equal(rankSkills(next.items)[0].name, 'new');
  assert.deepEqual(applySkillUsage(next, update), next);
  assert.equal(applySkillUsage(next, { ...update, scoredAt: now - 1 }), next);
  assert.equal(before.items[0].score, 3);
});
