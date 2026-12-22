import test from 'node:test';
import assert from 'node:assert/strict';
import { searchShortcut } from '../../src/ui/search-shortcuts';
import { getQuickMessageSearchResult } from '../../src/ui/quick-messages';

test('只接管当前平台的精确快捷键，放过组合输入、已处理事件和其他修饰键', () => {
  const ctrl = { key: 'k', ctrlKey: true, metaKey: false, cancelable: true } as KeyboardEvent;
  const cmd = { ...ctrl, ctrlKey: false, metaKey: true, key: 'P' };
  assert.equal(searchShortcut(ctrl, false), 'project');
  assert.equal(searchShortcut(cmd, true), 'quick');
  assert.equal(searchShortcut(ctrl, true), null);
  assert.equal(searchShortcut(cmd, false), null);
  for (const change of [{ key: 'a' }, { keyCode: 229 }, { isComposing: true }, { altKey: true },
    { shiftKey: true }, { defaultPrevented: true }, { cancelable: false }, { metaKey: true }]) {
    assert.equal(searchShortcut({ ...ctrl, ...change }, false), null);
  }
});

test('空查询沿用分组，有查询跨组匹配完整正文并展示命中片段', () => {
  const item = { text: '很长的内容'.repeat(20) + 'Build 输出' + ' 尾部原文'.repeat(20), groupId: 'tools' };
  assert.deepEqual(getQuickMessageSearchResult(item, 'tools', ''), { preview: item.text.slice(0, 50) + '…' });
  assert.equal(getQuickMessageSearchResult(item, null, ''), null);
  const englishMatch = getQuickMessageSearchResult(item, null, 'build');
  assert.ok(englishMatch);
  assert.match(englishMatch.preview, /Build 输出/);
  assert.ok(englishMatch.preview.startsWith('…'));
  assert.ok(getQuickMessageSearchResult(item, 'other', '输出'));
  assert.equal(getQuickMessageSearchResult(item, 'tools', 'missing'), null);
  assert.deepEqual(getQuickMessageSearchResult({ text: '测试', groupId: null }, null, ''), { preview: '测试' });
});
