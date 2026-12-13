import assert from 'node:assert/strict';
import test from 'node:test';
import type { SkillItem } from '../../src/shared/skill-menu';
import { resolveSkillReferences, shouldCheckSkillReferences } from '../../src/shared/skill-references';

const review: SkillItem = {
  id: 'a', name: 'review', scope: 'system', source: '个人', description: '', reference: '$review',
};
const plugin = { ...review, id: 'b', reference: '$plugin:review' };

test('手打引用只匹配当前目录，保留插件名和 UTF-16 区间', () => {
  const text = '🛠 $review，$plugin:review $unlisted';
  assert.equal(shouldCheckSkillReferences(text, 'codex'), true);
  assert.deepEqual(resolveSkillReferences(text, 'codex', [review, plugin]), [
    { id: 'a', start: 3, end: 10 }, { id: 'b', start: 11, end: 25 },
  ]);
});

test('同名手打需选来源，菜单可精确绑定，过期、伪造和错位的绑定不得退回同名项', () => {
  const items = [review, { ...review, id: 'project', scope: 'project' as const }];
  const binding = { id: 'project', start: 0, end: 7 };
  assert.throws(() => resolveSkillReferences('$review', 'codex', items), {
    code: 'ambiguous', start: 0, end: 7,
  });
  assert.deepEqual(resolveSkillReferences('$review', 'codex', items, [binding]), [binding]);
  assert.throws(() => resolveSkillReferences('$review', 'codex', [review], [binding]), { code: 'stale' });
  for (const raw of [null, {}, [null], [binding, binding], [{ ...binding, id: '/private' }], [{ ...binding, end: 8 }]]) {
    assert.throws(() => resolveSkillReferences('$review', 'codex', items, raw), { code: 'stale' });
  }
  assert.throws(() => resolveSkillReferences('已编辑', 'codex', items, [binding]), { code: 'stale' });
  assert.deepEqual(resolveSkillReferences('已删除', 'codex', items), []);
});

test('变量、路径、网址和代码示例无需查目录，示例外的真实引用仍能解析', () => {
  for (const text of [
    'echo $HOME', '费用 $123', 'https://test/$review', '/home/$review/file', '$review/code',
    '\\$review', '示例：$review', '例如 $review', 'example: $review', '「$review」', '"$review"',
    '`$review`', '代码\n```shell\n$review\n```', '~~~\n$review\n~~~', '$review=1',
  ]) {
    assert.equal(shouldCheckSkillReferences(text, 'codex'), false, text);
    assert.deepEqual(resolveSkillReferences(text, 'codex', [review]), [], text);
  }
  assert.deepEqual(resolveSkillReferences('`$review` $review', 'codex', [review]), [
    { id: 'a', start: 10, end: 17 },
  ]);
});

test('斜杠技能只识别明确首词，手打网站指令与路径保留普通消息语义', () => {
  const items = [{ ...review, reference: '/review' }, { ...review, reference: '/clear' }];
  for (const text of ['/clear', '/clear now', '示例 /review', '/review/foo']) {
    assert.equal(shouldCheckSkillReferences(text, 'claude'), false, text);
    assert.deepEqual(resolveSkillReferences(text, 'claude', items), []);
  }
  assert.deepEqual(resolveSkillReferences(' /review now', 'claude', items), [
    { id: 'a', start: 1, end: 8 },
  ]);
  assert.equal(shouldCheckSkillReferences('/review', 'codex'), false);
});

test('相同引用每处保留绑定，原生路径只取自会话目录，每条消息的同一技能只提交一次', async () => {
  const { createSkillDirectory } = await import('../../srv/skill-directory');
  const read = createSkillDirectory({
    readMeta: id => ({ id, cwd: '/project', agent: 'codex' }),
    adapters: { codex: async () => ({ skills: [{ ...review, path: '/trusted/review' }] }) },
  });
  const directory = await read('a', 'codex');
  const id = directory.items[0].id;
  const result = directory.resolveReferences('$review $review', [
    { id, start: 0, end: 7, path: '/fake/review' },
  ]);
  assert.deepEqual(result.skillBindings, [{ id, start: 0, end: 7 }, { id, start: 8, end: 15 }]);
  assert.deepEqual(result.skillIds, [id]);
  assert.deepEqual(result.skills.map(skill => skill.path), ['/trusted/review']);
});

test('菜单绑定按完整原生名称匹配，禁止短名称抢占或使用越界区间', () => {
  for (const name of ['项目审查', 'foo+bar', 'some name', 'review 第二版', '🧪检查']) {
    const item = { ...review, name, id: 'full', reference: '$' + name };
    const end = item.reference.length;
    const binding = { id: item.id, start: 0, end };
    const items = [review, item];
    assert.deepEqual(resolveSkillReferences(item.reference + ' $review', 'codex', items, [binding]),
      [binding, { id: 'a', start: end + 1, end: end + 8 }]);
    assert.throws(() => resolveSkillReferences(item.reference, 'codex', items, [{ ...binding, end: end + 1 }]), { code: 'stale' });
    assert.throws(() => resolveSkillReferences(item.reference, 'codex', [review], [binding]), { code: 'stale' });
  }
});

test('服务端拒绝示例和代码内强制绑定的技能', () => {
  for (const text of ['例如 $review', '示例：$review', '`$review`', '「$review」']) {
    const start = text.indexOf('$');
    assert.throws(() => resolveSkillReferences(text, 'codex', [review], [{ id: 'a', start, end: start + 7 }]), { code: 'stale' });
  }
});
