import test from 'node:test';
import assert from 'node:assert/strict';
import { findSearchMatch, searchHighlightRanges } from '../../src/ui/search-match';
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

test('原文优先，连续拼音首字母、全拼及多音字映射到原文 UTF-16 位置', () => {
  const text = '🚀请提交所有修改并推送';
  for (const query of ['tj', 'TJ', 'tijiao', 'TiJiao']) {
    assert.deepEqual(findSearchMatch(text, query), { start: 3, end: 5, kind: 'pinyin' });
  }
  assert.equal(findSearchMatch(text, 'tjsy')?.end, 7);
  assert.equal(findSearchMatch(text, 'xg')?.start, 7);
  assert.equal(findSearchMatch('重庆', 'cq')?.end, 2);
  assert.equal(findSearchMatch('重庆', 'zq')?.end, 2);
  assert.deepEqual(findSearchMatch('提交 TJ', 'tj'), { start: 3, end: 5, kind: 'literal' });
  assert.deepEqual(findSearchMatch(text, '提交'), { start: 3, end: 5, kind: 'literal' });
  for (const other of ['提取结果', '提 交', '提-交', '提🚀交', '提j', '提取', '']) {
    assert.equal(findSearchMatch(other, 'tj'), null, other);
  }
  assert.equal(findSearchMatch('重庆', 'cqing'), null, '首字母与全拼不能拼接成混合查询');
  assert.equal(findSearchMatch('重阳庆', 'zq'), null, '首字母查询不能跳过中间汉字');
});

test('高亮范围保持原文 UTF-16 偏移，合并重叠命中但保留相邻命中', () => {
  assert.deepEqual(searchHighlightRanges('İTJ', 'tj'), [{ start: 1, end: 3 }]);
  assert.deepEqual(searchHighlightRanges('İ🚀提交', '提交'), [{ start: 3, end: 5 }]);
  const emojiPreview = getQuickMessageSearchResult({ text: 'İ🚀提交', groupId: null }, null, '提交');
  assert.ok(emojiPreview?.match);
  assert.equal(emojiPreview.preview.slice(emojiPreview.match.start, emojiPreview.match.end), '提交');
  assert.deepEqual(searchHighlightRanges('ababa', 'aba'), [{ start: 0, end: 5 }]);
  assert.deepEqual(searchHighlightRanges('abab', 'ab'), [{ start: 0, end: 2 }, { start: 2, end: 4 }]);
  assert.deepEqual(searchHighlightRanges('法案', 'fa'), [{ start: 0, end: 2 }]);
  assert.deepEqual(searchHighlightRanges('法治', 'fa'), [{ start: 0, end: 1 }]);
  assert.deepEqual(searchHighlightRanges('提交提交提交', 'tjtj'), [{ start: 0, end: 6 }]);
});

test('预览截断不改变原文中的希腊字母大小写匹配', () => {
  // 词尾的 Σ 会小写为 ς，原文后接 a 时应为 σ。
  const prefix = 'x'.repeat(49);
  const hit = getQuickMessageSearchResult({ text: prefix + 'Σa', groupId: null }, null, prefix + 'σ');
  assert.deepEqual(hit.ranges, [{ start: 0, end: 50 }]);
  const other = getQuickMessageSearchResult({ text: 'ς' + 'x'.repeat(48) + 'Σa', groupId: null }, null, 'ς');
  assert.deepEqual(other.ranges, [{ start: 0, end: 1 }]);
});

test('长重复前缀仍能找到末尾命中，缺失查询返回空范围', () => {
  const prefix = '重复前缀'.repeat(20_000);
  const text = `${prefix}末尾目标`;
  assert.deepEqual(searchHighlightRanges(text, '目标'), [{ start: prefix.length + 2, end: text.length }]);
  assert.deepEqual(searchHighlightRanges(text, '不存在'), []);
});

test('拼音长候选不会越界延伸，真实末尾追加汉字仍可命中', () => {
  const source = '提'.repeat(500);
  for (const query of ['t'.repeat(100) + 'j', 'ti'.repeat(100) + 'jiao']) {
    assert.equal(findSearchMatch(source, query), null);
    assert.deepEqual(searchHighlightRanges(source + '交', query), [{ start: 400, end: 501 }]);
  }
});

test('快捷消息按完整正文查拼音，预览命中位置与原文一致，保留表情和 HTML 字面量', () => {
  const item = { text: '很长的正文'.repeat(20) + '🚀<b>提交</b>修改', groupId: 'other' };
  for (const query of ['tj', 'tijiao', '提交']) {
    const { preview, match } = getQuickMessageSearchResult(item, 'tools', query);
    assert.ok(preview.startsWith('…'));
    assert.equal(preview.slice(match.start, match.end), '提交');
    assert.ok(preview.includes('🚀<b>提交</b>'));
  }
});
