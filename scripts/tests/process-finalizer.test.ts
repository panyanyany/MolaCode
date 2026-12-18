import assert from 'node:assert/strict';
import test from 'node:test';

import { projectAgyRuntimeEvent } from '../../srv/agy-runtime';
import { toolStateLabel, toolStateClass, toolGroupSummaryText } from '../../src/ui/chat/tool-model';
import { createProcessFinalizer } from '../../srv/process-finalizer';

function createBase(entryExtras: Record<string, any> = {}, depOverrides: Record<string, any> = {}) {
  const viewer: any = { readyState: 1 };
  const entry: any = {
    sessionId: 'session-1',
    agent: 'codex',
    codexAppServer: true,
    codexCheckpointId: 'checkpoint-1',
    ws: viewer,
    fullText: '最终回复',
    segments: [{ type: 'text', text: '最终回复' }],
    toolCalls: [],
    firstResponseAt: '2026-09-14T00:00:01.000Z',
    lastAppendedAt: '2026-09-14T00:00:02.000Z',
    startedAtMs: Date.now(),
    viewers: new Set([viewer]),
    ...entryExtras,
  };
  const activeProcesses = new Map([['session-1', entry]]);
  const pendingSlashCommands = new Map();
  const pendingCompactRetries = new Map();
  const session: any = { id: 'session-1', projectId: 'project-1', messages: [{ role: 'user', content: '请求' }] };
  const calls = {
    cleaned: 0,
    saved: 0,
    snapshots: 0,
    stopped: 0,
    checkpointsRemoved: 0,
    drainLines: [] as string[],
    lists: 0,
  };
  const deps: any = {
    activeProcesses,
    pendingSlashCommands,
    pendingCompactRetries,
    maxAutoCompactRetries: 2,
    loadSession: () => session,
    saveSession: () => { calls.saved += 1; },
    wsSend: (target: any, message: any) => { target.sent?.push(message); },
    sendSessionList: () => { calls.lists += 1; },
    getSessionListSnapshot: () => [],
    getSessionAgent: () => 'codex',
    getRuntimeSessionId: () => 'runtime-1',
    getAuthenticatedClients: () => [viewer],
    getProjects: () => [],
    sendNotification: undefined,
    shouldSendTaskCompletionNotification: () => false,
    plog: () => {},
    broadcastSessionSnapshot: () => { calls.snapshots += 1; },
    broadcastPrebuiltSessionList: () => ({ uniqueClientCount: 1 }),
    buildCodexTurnAssistantMessages: () => [{ role: 'assistant', content: entry.fullText, segments: entry.segments }],
    cleanupRunDir: () => { calls.cleaned += 1; },
    clearCodexRuntimeForCarryover: () => 'runtime-1',
    collectLiveSessionViewers: () => [viewer],
    compactAutoResumeMessage: () => 'auto resume',
    compactAutoStartMessage: () => 'auto start',
    compactDoneMessage: () => 'compact done',
    drainOutputFile: (_entry: any, onLine?: (line: string) => void) => {
      if (onLine && calls.drainLines.length > 0) onLine(calls.drainLines.shift());
    },
    formatRuntimeError: (_agent: string, raw: string) => raw || 'runtime error',
    getPrimaryViewer: () => viewer,
    hasLiveViewers: () => false,
    handleMessage: () => {},
    isCodexCompactFailure: () => false,
    isCodexCompactionLostPrompt: () => false,
    isContextLimitError: () => false,
    processRuntimeEvent: () => {},
    removeCodexActivityMarker: () => {},
    removeCodexCheckpoint: () => { calls.checkpointsRemoved += 1; },
    stopOutputPolling: () => { calls.stopped += 1; },
  };
  entry.assistantMessageId = 'assistant-message-1';
  const finalizer = createProcessFinalizer({ ...deps, ...depOverrides });
  return { calls, deps, entry, finalizer, pendingCompactRetries, session, viewer };
}

test('finalizer ignores entries that already finished', () => {
  const { calls, entry, finalizer } = createBase({ finalized: true });
  finalizer.finalizeProcess(entry, 0, null);
  assert.equal(calls.saved, 0);
  assert.equal(calls.snapshots, 0);
});

test('missing session closes the entry without saving history', () => {
  const { calls, deps, entry, finalizer } = createBase({}, { loadSession: () => null });

  finalizer.finalizeProcess(entry, 0, null);

  assert.equal(activeProcessesHas(deps, 'session-1'), false);
  assert.equal(calls.saved, 0);
  assert.equal(calls.cleaned, 1);
  assert.equal(calls.lists, 1);
});

test('successful codex turn is split, persisted, and broadcast', () => {
  const { calls, deps, entry, finalizer, session, viewer } = createBase();
  viewer.sent = [];

  finalizer.finalizeProcess(entry, 0, null);

  assert.equal(activeProcessesHas(deps, 'session-1'), false);
  assert.equal(calls.stopped, 1);
  assert.equal(calls.checkpointsRemoved, 1);
  assert.equal(calls.saved, 1);
  assert.equal(calls.snapshots, 1);
  assert.equal(session.messages.at(-1).content, '最终回复');
  assert.equal(session.messages.at(-1).messageId, 'assistant-message-1');
  assert.ok(viewer.sent.some((message: any) => (
    message.type === 'assistant_completed'
    && message.messageId === 'assistant-message-1'
  )));
  assert.equal(session.hasUnread, true);
  assert.equal(viewer.sent.filter((message: any) => message.type === 'done').length, 1);
});

test('runtime failure appends one retryable system message', () => {
  const { calls, entry, finalizer, session, pendingCompactRetries } = createBase({
    lastError: 'remote compaction failed',
  }, { isCodexCompactFailure: () => true });
  session.messages[0].messageId = 'source-message';
  pendingCompactRetries.set('session-1', { sourceMessageId: 'source-message', autoRetryCount: 0 });

  finalizer.finalizeProcess(entry, 1, null, 'remote compaction failed');

  const systemMessages = session.messages.filter((message: any) => message.role === 'system');
  assert.equal(systemMessages.length, 1);
  assert.match(systemMessages[0].messageId, /^[0-9a-f-]{36}$/);
  assert.equal(systemMessages[0].retryAction.type, 'codex_compact_retry');
  assert.equal(systemMessages[0].retryAction.sourceMessageId, 'source-message');
  assert.equal(calls.saved, 1);
});

test('正常退出但没有输出时补一条可见提示，而不是静默收尾', () => {
  const { entry, finalizer, session, viewer } = createBase({
    agent: 'opencode',
    fullText: '',
    segments: [],
    toolCalls: [],
    opencodeStepError: '模型请求失败，本轮没有产生任何输出（常见原因：额度或速率限制、鉴权失效、模型不可用）。',
  });
  (viewer as any).sent = [];

  finalizer.finalizeProcess(entry, 0, null);

  const systemMessages = session.messages.filter((message: any) => message.role === 'system');
  assert.equal(systemMessages.length, 1);
  assert.match(systemMessages[0].content, /模型请求失败/);
  assert.ok((viewer as any).sent.some((message: any) => message.type === 'system_message' && /模型请求失败/.test(message.message)));
});

test('context limit schedules automatic compact once', () => {
  const base = createBase({
    lastError: 'context window exceeds maximum length',
    fullText: 'context window exceeds maximum length',
  });
  const { calls, entry, finalizer, pendingCompactRetries, viewer } = base;
  viewer.sent = [];
  const handledMessages: any[] = [];
  const finalizerWithReplay = createProcessFinalizer({
    ...(base as any).deps,
    pendingCompactRetries,
    shouldSendTaskCompletionNotification: () => false,
    isContextLimitError: () => true,
    handleMessage: (_viewer: any, message: any) => handledMessages.push(message),
  });

  pendingCompactRetries.set('session-1', {
    text: entry.fullText,
    mode: 'yolo',
    reason: 'normal',
    autoRetryCount: 0,
  });

  finalizerWithReplay.finalizeProcess(entry, 1, null, 'context window exceeds maximum length');

  const retry = pendingCompactRetries.get('session-1');
  assert.equal(retry?.reason, 'auto');
  assert.equal(retry?.autoRetryCount, 1);
  assert.ok(viewer.sent.some((message: any) => message.type === 'system_message' && message.message === 'auto start'));
  assert.deepEqual(handledMessages.map((message: any) => message.text), ['/compact']);
});

function activeProcessesHas(deps: any, sessionId: string) {
  return deps.activeProcesses.has(sessionId);
}

// 回归：早期「checkpoint 推广到所有 agent」的实验在非 codex 会话留下孤儿 checkpoint，
// 回放成重复 assistant 气泡。非 codex 会话收尾时必须清除，让受影响的会话自愈。
test('非 codex 会话收尾会清除孤儿 streaming checkpoint，不产生重复气泡', () => {
  const h = createBase({ agent: 'opencode', codexCheckpointId: null, codexAppServer: false });
  h.session.messages.push({
    role: 'assistant',
    status: 'streaming',
    content: '半截回复',
    meta: { streamingCheckpointId: 'orphan-cp' },
  });

  h.finalizer.finalizeProcess(h.entry, 0, null, '');

  const remaining = h.session.messages.filter((message: any) => message?.meta?.streamingCheckpointId);
  assert.equal(remaining.length, 0, '非 codex 会话不得残留 streaming checkpoint');
});

test('codex 会话仍走既有 removeCodexCheckpoint 清理路径', () => {
  const h = createBase();
  h.finalizer.finalizeProcess(h.entry, 0, null, '');
  assert.ok(h.calls.checkpointsRemoved >= 1, 'codex 收敛仍调用 removeCodexCheckpoint');
});

test('Antigravity 提前结束保留已收到的输出，补读已有终态，历史不冒充工具仍运行', () => {
  const logs: unknown[][] = [];
  const { calls, entry, finalizer, session } = createBase({
    agent: 'agy', codexAppServer: false, agyStopReason: 'end_turn', agyNativeClose: 'closed',
  }, {
    getSessionAgent: () => 'agy',
    processRuntimeEvent: projectAgyRuntimeEvent,
    plog: (...args: unknown[]) => logs.push(args),
  });
  const update = (fields: Record<string, unknown>) => ({ type: 'agy_update', update: fields });
  for (const id of ['pending', 'finished']) {
    projectAgyRuntimeEvent(entry, update({ sessionUpdate: 'tool_call', toolCallId: id, status: 'in_progress',
      rawOutput: { output: '已有输出' } }), session.id);
  }
  calls.drainLines.push(JSON.stringify(update({ sessionUpdate: 'tool_call_update', toolCallId: 'finished',
    status: 'completed', rawOutput: { exit_code: 0 } })));

  finalizer.finalizeProcess(entry, 0, null);

  // 重新读取持久化 JSON 后，渲染规则仍能区分完成和未确认。
  const message = JSON.parse(JSON.stringify(session.messages.at(-1)));
  const [pending, finished] = message.toolCalls;
  assert.equal(pending.done, true);
  assert.equal(pending.result, '{"output":"已有输出"}');
  assert.equal(pending.meta.exitCode, undefined);
  assert.equal(toolStateLabel(pending, pending.done), '结果未确认');
  assert.equal(toolStateClass(pending, pending.done), 'unconfirmed');
  assert.equal(toolGroupSummaryText(message.toolCalls), '2 个工具调用 · 1 个结果未确认');
  assert.equal(message.segments.find((tool: any) => tool.id === 'pending').meta.status, 'result_unconfirmed');
  assert.equal(finished.result, '{"exit_code":0}');
  assert.equal(finished.meta?.status, undefined);
  assert.deepEqual(logs.find((item) => item[1] === 'agy_turn_settled'), ['WARN', 'agy_turn_settled', {
    sessionId: session.id, messageId: entry.assistantMessageId, stopReason: 'end_turn',
    unconfirmedToolCount: 1, nativeClose: 'closed', exitCode: 0, signal: null,
  }]);
});

test('终态广播成功时 done 与 background_done 附带已提交 eventSequence，广播失败时省略以保留客户端兜底同步', () => {
  // 1) broadcastSessionSnapshot 成功提交 eventSequence = 17 时，done 和 background_done 必须附带 eventSequence: 17
  const okHarness = createBase({}, {
    broadcastSessionSnapshot: (targetSession: any) => {
      targetSession.eventSequence = 17;
      return true;
    },
    shouldSendTaskCompletionNotification: () => true,
  });
  okHarness.viewer.sent = [];
  okHarness.finalizer.finalizeProcess(okHarness.entry, 0, null);
  const doneOk = okHarness.viewer.sent.find((msg: any) => msg.type === 'done');
  const bgDoneOk = okHarness.viewer.sent.find((msg: any) => msg.type === 'background_done');
  assert.equal(doneOk?.eventSequence, 17, '终态快照广播成功时 done 必须附带 eventSequence');
  assert.equal(bgDoneOk?.eventSequence, 17, '终态快照广播成功时 background_done 必须附带 eventSequence');

  // 2) broadcastSessionSnapshot 返回 false 时，done 和 background_done 必须省略 eventSequence
  const failHarness = createBase({}, {
    broadcastSessionSnapshot: (targetSession: any) => {
      targetSession.eventSequence = 18;
      return false;
    },
    shouldSendTaskCompletionNotification: () => true,
  });
  failHarness.viewer.sent = [];
  failHarness.finalizer.finalizeProcess(failHarness.entry, 0, null);
  const doneFail = failHarness.viewer.sent.find((msg: any) => msg.type === 'done');
  const bgDoneFail = failHarness.viewer.sent.find((msg: any) => msg.type === 'background_done');
  assert.equal('eventSequence' in (doneFail || {}), false, '终态快照广播失败时 done 不得附带 eventSequence');
  assert.equal('eventSequence' in (bgDoneFail || {}), false, '终态快照广播失败时 background_done 不得附带 eventSequence');
});

for (const lost of [true, false]) {
  test(`压缩${lost ? '丢失提示' : '完成'}后按原请求身份重放纯附件，不追加用户消息`, () => {
    const deliveries: any[] = [];
    const h = createBase({}, {
      isCodexCompactionLostPrompt: () => lost,
      handleMessage: (_: unknown, message: unknown, options: unknown) => deliveries.push({ message, options }),
    });
    const history = [{ role: 'assistant', content: '先前方案' }];
    const attachments = [{ id: 'sheet', filename: '示例.xlsx' }];
    h.session.messages = [...history, { role: 'user', messageId: 'source', content: '', attachments },
      { role: 'user', messageId: 'later', content: '后来追加的输入' }];
    h.pendingCompactRetries.set(h.session.id, { sourceMessageId: 'source', text: '', reason: 'auto', autoRetryCount: 2 });
    if (!lost) h.deps.pendingSlashCommands.set(h.session.id, { kind: 'compact' });
    h.finalizer.finalizeProcess(h.entry, 0, null, '');
    assert.equal(deliveries.length, 1);
    assert.deepEqual(deliveries[0].message.attachments, attachments);
    assert.equal(deliveries[0].message.text, '');
    assert.equal(deliveries[0].options.hideInHistory, true);
    assert.equal(deliveries[0].options.replaySourceMessageId, 'source');
    assert.deepEqual(deliveries[0].options.stoppedQuestionHistoryMessages, history);
    assert.deepEqual(deliveries[0].options.carryoverHistoryMessages, lost ? history : undefined);
    assert.equal(h.pendingCompactRetries.get(h.session.id)?.autoRetryCount, 2);
    assert.equal(!!h.pendingCompactRetries.get(h.session.id)?.lostPromptReplayed, lost);
  });
}

test('压缩后原始消息已不存在时不以新消息或缓存文本替代', () => {
  const h = createBase({}, {
    isCodexCompactionLostPrompt: () => true,
    handleMessage: () => assert.fail('不应发起重放'),
  });
  h.pendingCompactRetries.set(h.session.id, { sourceMessageId: 'deleted', text: '过期的原文' });
  h.finalizer.finalizeProcess(h.entry, 0, null, '');
  assert.equal(h.pendingCompactRetries.has(h.session.id), false);
});

test('恢复同一输入后再次压缩丢失提示，停止自动重放并保留待续接状态', () => {
  const reasons: string[] = [];
  const h = createBase({}, {
    isCodexCompactionLostPrompt: () => true,
    clearCodexRuntimeForCarryover: (_: unknown, reason: string) => reasons.push(reason),
    handleMessage: () => assert.fail('不得循环重放'),
  });
  h.session.messages[0].messageId = 'source';
  h.pendingCompactRetries.set(h.session.id, { sourceMessageId: 'source', lostPromptReplayed: true });
  h.finalizer.finalizeProcess(h.entry, 0, null, '');
  assert.deepEqual(reasons, ['context_compacted_lost_prompt_no_retry']);
  assert.equal(h.pendingCompactRetries.has(h.session.id), false);
});
