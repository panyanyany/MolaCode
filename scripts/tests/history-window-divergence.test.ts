import assert from 'node:assert/strict';
import test from 'node:test';

import {
  detectHistoryWindowGap,
  filterUnrenderedHistoryMessages,
} from '../../src/session/history-window-policy';

test('分页基准超过已渲染窗口时给出缺口条数', () => {
  // 回归：预览窗口只有 3 条，历史进度元数据已经是权威首窗的 12 条，上翻分页就会在中间留下 9 条空洞。
  assert.equal(detectHistoryWindowGap({ declaredBuffered: 12, renderedMessageCount: 3 }), 9);
  assert.equal(detectHistoryWindowGap({ declaredBuffered: 13, renderedMessageCount: 3 }), 10);
});

test('基准与已渲染窗口一致或更小时不判定缺口', () => {
  assert.equal(detectHistoryWindowGap({ declaredBuffered: 27, renderedMessageCount: 27 }), null);
  // 本地流式占位气泡会让实际条数多一条，属于正常状态。
  assert.equal(detectHistoryWindowGap({ declaredBuffered: 117, renderedMessageCount: 118 }), null);
  assert.equal(detectHistoryWindowGap({ declaredBuffered: 0, renderedMessageCount: 0 }), null);
});

test('缺少或非法计数时不判定缺口', () => {
  assert.equal(detectHistoryWindowGap({ declaredBuffered: null, renderedMessageCount: 3 }), null);
  assert.equal(detectHistoryWindowGap({ declaredBuffered: 12, renderedMessageCount: undefined }), null);
  assert.equal(detectHistoryWindowGap({ declaredBuffered: -1, renderedMessageCount: 3 }), null);
});

test('窗口缺口只在异常时输出一行渲染性能诊断', async () => {
  const { applyDebugSettings } = await import('../../src/ui/session-debug');
  applyDebugSettings({ sessionReply: true, renderPerformance: true });
  const lines: string[] = [];
  const originalInfo = console.info;
  console.info = (...args: unknown[]) => {
    lines.push(args.map((value) => String(value)).join(' '));
  };
  try {
    const { reportHistoryWindowDivergence } = await import('../../src/session/history-window-diagnostics');
    reportHistoryWindowDivergence({
      stage: 'request_history',
      sessionId: 'session-current',
      declaredBuffered: 12,
      renderedMessageCount: 3,
      historyTotal: 121,
      historyPending: true,
      reason: 'top_visible',
      requestSeq: 7,
      renderComplete: true,
    });
    // 一致时不输出，避免把正常的分页动作也写进日志。
    reportHistoryWindowDivergence({
      stage: 'apply_session_snapshot',
      sessionId: 'session-current',
      declaredBuffered: 12,
      renderedMessageCount: 12,
      renderComplete: true,
    });
    // 分批消息树还没补齐时，消息区条数只是首批，不能当成缺口。
    reportHistoryWindowDivergence({
      stage: 'apply_session_snapshot',
      sessionId: 'session-current',
      declaredBuffered: 113,
      renderedMessageCount: 5,
      renderComplete: false,
    });
  } finally {
    console.info = originalInfo;
    applyDebugSettings({});
  }

  const mismatchLines = lines.filter((line) => line.includes('history-window:mismatch'));
  assert.equal(mismatchLines.length, 1);
  assert.match(mismatchLines[0], /"gapCount":9/);
  assert.match(mismatchLines[0], /"stage":"request_history"/);
  assert.match(mismatchLines[0], /"renderedMessageCount":3/);
});

test('重叠的历史块按身份去重，缺口部分保留', () => {
  const rendered = ['m5', 'm6', 'm7'];
  const incoming = [
    { clientMessageId: 'm3' },
    { clientMessageId: 'm4' },
    { clientMessageId: 'm5' },
    { clientMessageId: 'm6' },
  ];
  const filtered = filterUnrenderedHistoryMessages(incoming, rendered);
  assert.deepEqual(filtered.messages.map((message) => message.clientMessageId), ['m3', 'm4']);
  assert.equal(filtered.skippedCount, 2);
});

test('历史块完全重复时不插入任何消息', () => {
  const rendered = ['m5', 'm6'];
  const filtered = filterUnrenderedHistoryMessages(
    [{ clientMessageId: 'm5' }, { clientMessageId: 'm6' }],
    rendered,
  );
  assert.equal(filtered.messages.length, 0);
  assert.equal(filtered.skippedCount, 2);
});

test('没有 clientMessageId 时按 timestamp 去重', () => {
  const timestamp = '2026-09-12T00:41:47.293Z';
  const filtered = filterUnrenderedHistoryMessages([{ timestamp }], [timestamp]);
  assert.equal(filtered.messages.length, 0);
  assert.equal(filtered.skippedCount, 1);
});

test('分页锚点取消息区最旧一条消息的稳定身份', async () => {
  const messagesDiv = {
    querySelectorAll(selector: string) {
      assert.equal(selector, '.msg[data-message-identity]');
      return [
        { getAttribute: () => 'oldest-identity' },
        { getAttribute: () => 'newest-identity' },
        // 本地流式占位气泡没有身份，必须被过滤掉，否则锚点会落到错误的消息上。
        { getAttribute: () => '' },
      ];
    },
  };
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      getElementById(id: string) {
        return id === 'messages' ? messagesDiv : null;
      },
    },
  });

  const { getOldestRenderedMessageIdentity, listRenderedMessageIdentities } = await import('../../src/ui/chat/dom');
  assert.deepEqual(listRenderedMessageIdentities(), ['oldest-identity', 'newest-identity']);
  assert.equal(getOldestRenderedMessageIdentity(), 'oldest-identity');
});
