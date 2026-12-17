import assert from 'node:assert/strict';
import test from 'node:test';

import { selectIndexedUsage, usageIndexSchema, type UsageIndex } from '../../srv/model-usage-index';

function row(agent: 'codex' | 'agy', id: string, model: string, name = '') {
  return { agent, id, name, role: 'child' as const, model, input: 10, cached: 2, output: 4, reasoning: 1 };
}

function fixture(): UsageIndex {
  return {
    checkedAt: 123,
    errors: [],
    codex: {
      roots: ['a', 'b'],
      nodes: {
        a: { id: 'a', childIds: ['shared', 'missing-child'], rows: [row('codex', 'a', 'root-a')], missing: false, errors: [] },
        b: { id: 'b', childIds: ['shared'], rows: [row('codex', 'b', 'root-b')], missing: false, errors: [] },
        shared: { id: 'shared', childIds: ['b'], rows: [row('codex', 'shared', 'worker', 'worker')], missing: false, errors: [] },
        'missing-child': { id: 'missing-child', childIds: [], rows: [], missing: true, errors: ['局部缺失'] },
      },
      errorsByRoot: { a: ['根 a 的索引不完整'], b: ['根 b 的索引不完整'] },
    },
    agy: {
      roots: ['g'],
      nodes: { g: { id: 'g', childIds: [], rows: [row('agy', 'g', 'agy-model', '明确名称')], missing: false, errors: [] } },
      errorsByRoot: { g: ['Antigravity 局部错误'] },
    },
  };
}

test('索引子树多根去重、环安全并依当前根集合确定主代理角色', () => {
  const result = selectIndexedUsage(fixture(), { codex: ['a', 'b'], agy: [] });
  assert.equal(result.rows.length, 3);
  assert.deepEqual(result.rows.map(item => [item.id, item.role]).sort(), [
    ['a', 'main'], ['b', 'main'], ['shared', 'child'],
  ].sort());
  assert.equal(result.missing, 1, '缺失子节点只按唯一身份计数');
  assert.deepEqual(result.errors, ['局部缺失', '根 a 的索引不完整', '根 b 的索引不完整']);
});

test('同一节点独立作为根时使用根角色和默认名称，scope 外错误不泄漏', () => {
  const index = fixture();
  index.codex.nodes.shared.rows[0].name = '';
  const result = selectIndexedUsage(index, { codex: ['shared'], agy: [] });
  assert.deepEqual(result.rows.map(item => [item.id, item.name, item.role]), [['shared', '主代理', 'main'], ['b', '子代理', 'child']]);
  assert.equal(result.missing, 0);
  assert.deepEqual(result.errors, []);
});

test('空源返回空统计，索引可 JSON 存盘并由 zod 校验', () => {
  const index = fixture();
  const parsed = usageIndexSchema.safeParse(JSON.parse(JSON.stringify(index)));
  assert.equal(parsed.success, true);
  assert.deepEqual(selectIndexedUsage(index, { codex: [], agy: [] }), { rows: [], missing: 0, errors: [], checkedAt: 123 });
  const unsafe = JSON.parse(JSON.stringify(index));
  unsafe.codex.nodes.a.path = '/private/session.db';
  assert.equal(usageIndexSchema.safeParse(unsafe).success, false);
});
