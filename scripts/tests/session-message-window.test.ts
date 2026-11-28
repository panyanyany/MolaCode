import assert from 'node:assert/strict';
import test from 'node:test';

import { buildSessionMessageWindow, resolveHistoryChunkRange } from '../../srv/session-message-window';

function identityMessages(count: number) {
  return Array.from({ length: count }, (_, index) => ({ clientMessageId: `m${index}` }));
}

test('分页命中画面锚点时按最旧一条消息边界切块', () => {
  // 回归：客户端上报 loadedCount=12 但画面只有末尾 3 条（m9/m10/m11）时，
  // 必须按锚点切出与画面相邻的 m7..m9，而不是按 loadedCount 从末尾数出 m7..m9 之外的区间。
  const messages = identityMessages(12);
  const range = resolveHistoryChunkRange({
    messages,
    loadedCount: 12,
    loadedAnchor: 'm9',
    chunkSize: 3,
  });
  assert.deepEqual(range, { start: 6, end: 9, anchorIndex: 9 });
  assert.deepEqual(messages.slice(range.start, range.end).map((message) => message.clientMessageId), [
    'm6',
    'm7',
    'm8',
  ]);
});

test('锚点靠近窗口开头时不越界', () => {
  const range = resolveHistoryChunkRange({
    messages: identityMessages(5),
    loadedCount: 5,
    loadedAnchor: 'm1',
    chunkSize: 24,
  });
  assert.deepEqual(range, { start: 0, end: 1, anchorIndex: 1 });
});

test('锚点缺失或未命中时回退按 loadedCount 推算', () => {
  const messages = identityMessages(12);
  const withoutAnchor = resolveHistoryChunkRange({
    messages,
    loadedCount: 3,
    chunkSize: 4,
  });
  assert.deepEqual(withoutAnchor, { start: 5, end: 9, anchorIndex: null });

  const missingAnchor = resolveHistoryChunkRange({
    messages,
    loadedCount: 3,
    loadedAnchor: 'm-不存在',
    chunkSize: 4,
  });
  assert.deepEqual(missingAnchor, { start: 5, end: 9, anchorIndex: null });
});

test('身份重复时取最后一个匹配，宁可返回重叠', () => {
  const messages = [
    { clientMessageId: 'dup' },
    { clientMessageId: 'm1' },
    { clientMessageId: 'dup' },
  ];
  const range = resolveHistoryChunkRange({
    messages,
    loadedCount: 1,
    loadedAnchor: 'dup',
    chunkSize: 5,
  });
  assert.deepEqual(range, { start: 0, end: 2, anchorIndex: 2 });
});

test('消息窗口只克隆尾部窗口，运行中 assistant 追加时总数同步加一', () => {
  const seen: number[] = [];
  const messages = Array.from({ length: 20 }, (_, index) => ({ content: `m${index}` }));
  const result = buildSessionMessageWindow(
    { messages },
    {
      recentCount: 3,
      runningAssistant: { content: 'streaming' },
      beforeAttach: (windowMessages) => seen.push(windowMessages.length),
    },
  );

  assert.deepEqual(result.messages.map((message: any) => message.content), [
    'm18',
    'm19',
    'streaming',
  ]);
  assert.equal(result.totalCount, 21);
  assert.deepEqual(seen, [3]);
});

test('运行中 assistant 替换最后一条历史时不重复计算总数', () => {
  const timestamp = '2026-09-07T08:00:00.000Z';
  const messages = [
    { content: 'm0' },
    { role: 'assistant', content: 'streaming', timestamp },
  ];
  const result = buildSessionMessageWindow(
    { messages },
    {
      recentCount: 12,
      runningAssistant: { role: 'assistant', content: 'latest', timestamp },
    },
  );

  assert.equal(result.messages.length, 2);
  assert.equal((result.messages.at(-1) as any).content, 'latest');
  assert.equal(result.totalCount, 2);
});

test('未限制窗口时保持旧的全量加载语义', () => {
  const messages = [{ content: 'a' }, { content: 'b' }];
  const result = buildSessionMessageWindow({ messages }, { recentCount: Number.POSITIVE_INFINITY });

  assert.equal(result.messages.length, 2);
  assert.equal(result.totalCount, 2);
  assert.notEqual(result.messages, messages);
});

test('零窗口不刷新附件或返回消息，但保留运行态总数', () => {
  for (const runningAssistant of [undefined, { role: 'assistant', content: 'running' }]) {
    const result = buildSessionMessageWindow({ messages: [{ content: 'stored' }] }, {
      recentCount: 0,
      runningAssistant,
      beforeAttach: () => { throw new Error('零窗口不应刷新附件'); },
    });
    assert.deepEqual(result.messages, []);
    assert.equal(result.totalCount, runningAssistant ? 2 : 1);
  }
});

test('非法窗口参数显式报错，不能兜底成全量读取', () => {
  for (const recentCount of [-1, NaN, Number.NEGATIVE_INFINITY, 1.5]) {
    assert.throws(() => buildSessionMessageWindow({ messages: [] }, { recentCount }), {
      name: 'RangeError',
      message: /recentCount/,
    });
  }
});

test('省略窗口参数仍返回全部消息', () => {
  assert.equal(buildSessionMessageWindow({ messages: [{ content: 'a' }, { content: 'b' }] }).messages.length, 2);
});
