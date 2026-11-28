import assert from 'node:assert/strict';
import test from 'node:test';

import golden from '../fixtures/codex-carryover-golden.json';
import { buildCodexInterruptedMessage } from '../../srv/codex-interruption';
import {
  buildManualRetryPrompt,
  buildThreadCarryoverNotice,
  buildThreadCarryoverPayload,
  stripToolDataForRetry,
} from '../../srv/codex-carryover';
import { TRUNCATE_EDIT_CARRYOVER_REASON } from '../../srv/session-truncate-edit';

const fixture = golden as any;

function createSession() {
  return {
    messages: [
      { role: 'system', content: '任务失败：remote compact' },
      buildCodexInterruptedMessage('2026-08-29T00:01:00.000Z'),
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '已了解' },
          { type: 'tool_call', id: 'tool-1' },
        ],
      },
      { role: 'user', content: '继续修复' },
    ],
  };
}

test('manual retry prompt uses sanitized history and excludes failure/tool data', () => {
  const prompt = buildManualRetryPrompt(createSession());
  const expected = fixture.manualRetry;

  assert.equal(prompt.includes('任务失败：remote compact'), false);
  assert.doesNotMatch(prompt, /原任务已中断/);
  assert.equal(prompt.includes('"type":"tool_call"'), false);
  expected.historyLabels.forEach((label: string) => assert.ok(prompt.includes(label)));
  const section = prompt.split('[最后一条用户请求]\n')[1];
  assert.equal(section, expected.lastUserRequest);
});

test('thread carryover summarizes recent text and attachment names only', () => {
  const history = [
    { role: 'user', content: '先说明背景' },
    { role: 'assistant', content: '已了解' },
    { role: 'user', content: '继续修复' },
  ];
  const payload: any = buildThreadCarryoverPayload(
    { id: 'session-1' },
    '补充约束',
    [{ filename: 'a.png' }, { filename: 'b.png' }],
    history,
    { reason: 'channel_changed' },
  );
  const expected = fixture.threadCarryover;

  assert.deepEqual(payload && payload.prompt.match(/^\d+\. (?:user|assistant): .+$/gm), expected.structuredSummary);
  assert.deepEqual(payload.prompt.match(/^(?:User|Assistant): .+$/gm), expected.recentMessages);
  assert.ok(payload.prompt.includes('[本次用户新输入]\n补充约束\n本次还附带图片: a.png, b.png'));
  assert.equal(payload.summaryDetailed, expected.summaryDetailed);
  assert.equal(payload.recentCount, expected.recentCount);
  assert.equal(payload.historyCount, expected.historyCount);
});

test('carryover has no implicit fallback for empty history', () => {
  assert.equal(buildThreadCarryoverPayload({ id: 'session-1' }, 'x', [], [], null), null);
  assert.equal(buildThreadCarryoverNotice(null), '已新开线程；历史较少，本次仅发送当前输入。');
});

test('thread carryover preserves each reset reason', () => {
  const cases: Array<[string, string]> = [
    ['default', fixture.reasons.default],
    ['legacy_runtime', fixture.reasons.legacy_runtime],
    ['channel_changed', fixture.reasons.channel_changed],
    ['manual_rebuild', fixture.reasons.manual_rebuild],
    [TRUNCATE_EDIT_CARRYOVER_REASON, fixture.reasons.truncate_edit],
  ];

  for (const [reason, expected] of cases) {
    const payload: any = buildThreadCarryoverPayload({ id: 's1' }, 'x', [], [
      { role: 'user', content: 'x' },
    ], { reason });
    assert.ok(payload.prompt.includes(expected));
  }
});

test('strip retry data keeps attachments but drops tool segments', () => {
  const stripped: any = stripToolDataForRetry({
    role: 'assistant',
    content: [
      { type: 'text', text: '结论' },
      { type: 'tool_call', id: 'tool-1' },
    ],
    attachments: [{ filename: 'a.png' }],
    timestamp: '2026-09-14T00:00:00.000Z',
  });

  assert.equal(stripped.content, '结论');
  assert.equal(stripped.attachments.length, 1);
  assert.equal(stripped.timestamp, '2026-09-14T00:00:00.000Z');
  assert.equal(fixture.manualRetry.excludesToolCallSegment, true);
});

test('自动续接先排除新旧中断提示和 checkpoint，再截取历史窗口', () => {
  const newestNotice = { ...buildCodexInterruptedMessage('2026-08-29T00:01:00.000Z', 'msg-2'), content: '新版提示' };
  const previousNotice = { role: 'system', content: '旧版提示', retryAction: { type: 'codex_interrupted_retry' } };
  const checkpoint = { role: 'assistant', content: '半截回复', meta: { streamingCheckpointId: 'cp' } };
  const history = [{ role: 'user', content: '原始用户请求' }, { role: 'assistant', content: '已完成回复' },
    newestNotice, previousNotice, checkpoint, newestNotice, previousNotice, checkpoint];
  const payload = buildThreadCarryoverPayload(null, '继续', [], history, { reason: 'manual_rebuild' });
  assert.ok(payload?.prompt);
  assert.doesNotMatch(payload.prompt, /新版提示|旧版提示|半截回复/);
  assert.match(payload.prompt, /User: 原始用户请求/);
  assert.match(payload.prompt, /Assistant: 已完成回复/);
  assert.match(payload.prompt, /\[本次用户新输入\]\n继续$/);
});
