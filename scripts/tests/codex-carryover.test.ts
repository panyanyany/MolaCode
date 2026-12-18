import assert from 'node:assert/strict';
import test from 'node:test';

import golden from '../fixtures/codex-carryover-golden.json';
import { buildCodexInterruptedMessage } from '../../srv/codex-interruption';
import {
  CarryoverAttachmentResolutionError,
  buildThreadCarryoverNotice,
  buildThreadCarryoverPayload,
  stripToolDataForRetry,
} from '../../srv/codex-carryover';
import { TRUNCATE_EDIT_CARRYOVER_REASON } from '../../srv/session-truncate-edit';

const fixture = golden as any;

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
    [],
    { resolveMessageAttachments: (items: any[]) => items.map(item => ({ ...item, path: `/trusted/${item.id}`, storageState: 'available' })) },
  );
  const expected = fixture.threadCarryover;

  assert.deepEqual(payload.messages.map((message: any) => message.role), ['user', 'assistant', 'user']);
  assert.deepEqual(payload.messages.map((message: any) => message.content.split('\n')[0]), expected.historyTexts);
  assert.equal(payload.prompt.match(/先说明背景/g)?.length, 1);
  assert.ok(payload.prompt.includes('[本次用户新输入]\n补充约束\n本次还附带图片: a.png, b.png'));
  assert.equal(payload.summaryDetailed, expected.summaryDetailed);
  assert.equal(payload.recentCount, expected.recentCount);
  assert.equal(payload.historyCount, expected.historyCount);
  assert.equal(payload.stats.attachmentCount, 0, 'stats only count attachments in selected history, not current attachments');
});

test('carryover has no implicit fallback for empty history', () => {
  assert.equal(buildThreadCarryoverPayload({ id: 'session-1' }, 'x', [], [], null), null);
  assert.equal(buildThreadCarryoverNotice(null), '没有可恢复的历史，本次仅发送当前输入。');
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
  assert.equal(stripToolDataForRetry({ role: 'assistant', content: '断点', meta: { streamingCheckpointId: 'cp-1' } }), null);
  assert.equal(stripToolDataForRetry({ role: 'assistant', content: '失败', status: 'failed' }), null);
});

test('carryover 用 Unicode 安全预算保留完整可见历史、按角色摘录并硬限制 token', () => {
  const history = [
    { role: 'user', content: '重要决定：采用本地缓存。' },
    { role: 'assistant', content: '方案：保留最后一次成功状态并提供恢复入口。' },
    { role: 'user', content: '继续' },
  ];
  const complete: any = buildThreadCarryoverPayload(null, '按方案继续', [], history, null);
  assert.equal(complete.messages.length, 3);
  assert.ok(complete.messages.some((message: any) => message.content.includes('重要决定')));
  const constrained: any = buildThreadCarryoverPayload(null, '好', [], [
    { role: 'user', content: '很早的要求'.repeat(80) },
    { role: 'assistant', content: '很早的工具细节'.repeat(80), toolCalls: [{ id: 'private-tool' }] },
    { role: 'user', content: '最近确认'.repeat(80) },
    { role: 'assistant', content: '最终方案'.repeat(80) },
  ], null, [], { maxHistoryTokens: 650 });
  assert.ok(constrained.stats.estimatedTokens <= 650);
  assert.equal(constrained.stats.summarizedCount > 0, true);
  assert.doesNotMatch(constrained.prompt, /private-tool|工具细节/);
});

test('历史附件必须匹配 resolver id，未解析附件报失效且不泄露伪造路径', () => {
  const payload: any = buildThreadCarryoverPayload(null, '继续', [], [{ role: 'user', content: '查看附件', attachments: [
    { id: 'good-1', filename: '计划.txt', path: '/untrusted/secret' }, { id: 'missing-2', filename: '过期.png' },
  ] }], null, [], { resolveMessageAttachments: () => [{ id: 'good-1', filename: '计划.txt', path: '/trusted/plan.txt', storageState: 'available' }] });
  assert.match(payload.messages[0].content, /可按需读取 \/trusted\/plan.txt/);
  assert.match(payload.messages[0].content, /历史附件已失效/);
  assert.doesNotMatch(payload.prompt, /untrusted\/secret/);
  assert.equal(payload.stats.attachmentCount, 1);
  assert.equal(payload.stats.expiredAttachmentCount, 1);
});

test('无历史附件 resolver 时不信任记录里的名称或路径', () => {
  const payload: any = buildThreadCarryoverPayload(null, '', [], [{ role: 'user', content: '文件', attachments: [{ id: 'a1', filename: 'secret.txt', path: '/secret/path' }] }], null);
  assert.doesNotMatch(payload.prompt, /secret\.txt|secret\/path/);
  assert.equal(payload.stats.attachmentCount, 0);
  assert.equal(payload.stats.expiredAttachmentCount, 1);
});

test('历史附件 resolver 抛错保留原因链，不伪装成附件过期', () => {
  const cause = new Error('private resolver failure at /secret/path');
  assert.throws(() => buildThreadCarryoverPayload(null, '继续', [], [
    { role: 'user', content: '文件', attachments: [{ id: 'a1', filename: '资料.txt' }] },
  ], null, [], { resolveMessageAttachments: () => { throw cause; } }), error => {
    assert.ok(error instanceof CarryoverAttachmentResolutionError);
    assert.equal(error.cause, cause);
    assert.match(error.stack || '', /CarryoverAttachmentResolutionError/);
    return true;
  });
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
