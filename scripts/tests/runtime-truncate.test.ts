import assert from 'node:assert/strict';
import test from 'node:test';

import { truncateObj } from '../../lib/runtime-truncate.js';

test('超限对象只保留长度和预览，不把完整原文写入运行态', () => {
  const hugeText = 'x'.repeat(100_000);
  const truncated: any = truncateObj({ text: hugeText }, 500);

  assert.equal(truncated.__truncated, true);
  assert.equal(truncated.originalLength, 100_011);
  assert.equal(truncated.preview.length, 500);
  assert.equal(JSON.stringify(truncated).includes(hugeText), false);
});

test('预算内对象保持可解析值，循环引用不会中断截断', () => {
  const source: any = { id: 'item-1', nested: { ok: true } };
  assert.deepEqual(truncateObj(source, 500), source);

  const circular: any = { id: 'item-2' };
  circular.self = circular;
  assert.equal(JSON.parse(JSON.stringify(truncateObj(circular, 500))).self, '[Circular]');
});

test('超长字符串保持字符串形态并被截断', () => {
  assert.equal(truncateObj('x'.repeat(501), 500), 'x'.repeat(500));
});

test('截断预算非法时显式报错，不能静默退化成透传', () => {
  for (const maxChars of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => truncateObj({ value: 'x' }, maxChars), RangeError);
  }
});
