import assert from 'node:assert/strict';
import test from 'node:test';
import { inlineSkillAt, isEnvironmentVariableQuery } from '../../src/shared/skill-references';
import { rankSkills, skillMatchPositions } from '../../src/shared/skill-ranking';

test('光标左侧只接受英文、下划线和连字符，排除代码、金额、变量和不完整边界', () => {
  assert.deepEqual(inlineSkillAt('用 $a-B_ 继续', 7), { start: 2, end: 7, query: 'a-B_' });
  assert.equal(inlineSkillAt('$', 1)?.query, '');
  assert.equal(inlineSkillAt('$AA', 3)?.query, 'AA');
  assert.equal(inlineSkillAt('$AA_BB', 6)?.query, 'AA_BB');
  assert.equal(inlineSkillAt('$PATH', 5)?.query, 'PATH');
  assert.equal(isEnvironmentVariableQuery('PATH'), true);
  assert.equal(isEnvironmentVariableQuery('AA_BB'), false);
  for (const s of ['$1', '$a2', '$aa中', '$aa ', '$aa.', '$aa/', 'foo$bar', '`$foo', '$$']) {
    assert.equal(inlineSkillAt(s, s.length), null, s);
  }
});

test('内联技能按连续优先、名称优先、描述兜底排列，不能复用同一字符', () => {
  const items = ['desc', 'data', 'zaa', 'aa-b', 'aa', 'a'].map(name => ({
    id: name, name, reference: '$' + name, source: '', scope: 'system' as const,
    description: name === 'desc' ? 'a test A' : '',
  }));
  assert.deepEqual(rankSkills(items, 'aa', 'all', true).map(i => i.name), ['aa', 'aa-b', 'zaa', 'data', 'desc']);
  assert.deepEqual(skillMatchPositions('data', 'Aa'), [1, 3]);
  assert.deepEqual(skillMatchPositions('a-bAA', 'aa'), [3, 4]);
  assert.deepEqual(rankSkills(items, 'aa').map(i => i.name), ['aa', 'aa-b', 'zaa']);
});
