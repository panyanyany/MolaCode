import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateTokens, planHistory } from '../../srv/session-context-budget';

function entry(role: 'user' | 'assistant', content: string) {
  return { message: { role, content }, attachmentCount: 0, expired: 0 };
}

test('完整放得下时保留全部原文和重复输入，不为摘要强制让位', () => {
  const history = [entry('user', '好'), entry('assistant', '方案'), entry('user', '好')];
  const result = planHistory(history, 28, '可');
  assert.deepEqual(result.includedEntries, history);
  assert.equal(result.estimatedTokens, 28);
  assert.equal(result.summarizedCount + result.omittedCount, 0);
});

test('短确认在各种预算下保留上一条超长方案的首尾，摘录不打乱角色和先后次序', () => {
  const history = [
    entry('user', '早期要求'.repeat(200)), entry('assistant', '早期答复'.repeat(800)),
    entry('user', '导入表格'.repeat(1500)), entry('assistant', '关键决定' + 'a🙂中'.repeat(12000) + '最后一步'),
  ];
  for (const limit of [100, 620, 650, 800, 950, 1220, 2000, 12000]) {
    const result = planHistory(history, limit, '可');
    assert.equal(result.messages.at(-1)?.role, 'assistant');
    assert.match(result.messages.at(-1)!.content, /关键决定.*最后一步/s);
    assert.ok(result.summarizedCount > 0);
    assert.equal(result.messages.length + result.omittedCount, history.length);
    const total = result.messages.reduce((sum, m) => sum + estimateTokens(m.content) + 8, 0);
    assert.equal(total, result.estimatedTokens);
    assert.ok(total <= limit);
    for (const message of result.messages) assert.doesNotMatch(message.content, /[\uD800-\uDFFF]/u);
  }
});

test('较早的附件和结构化问答不会被截成残缺的路径与 JSON', () => {
  const history = [
    { ...entry('user', '说明' + '/private/'.repeat(500)), excerptText: '说明', attachmentCount: 1 },
    { ...entry('assistant', 'JSON'.repeat(500)), excerptText: '' },
    entry('user', '继续'), entry('assistant', '下一步'),
  ];
  const result = planHistory(history, 140, '好');
  assert.doesNotMatch(JSON.stringify(result.messages), /private|JSON/);
  assert.equal(result.includedEntries.reduce((sum, item) => sum + item.attachmentCount, 0), 0);
  assert.deepEqual(result.messages.slice(-2), history.slice(-2).map(h => h.message));
  assert.deepEqual(planHistory(history, 0, '可').messages, []);
});
