import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { setupWsDispatch } from '../../srv/ws-dispatch';
import { createSessionBroadcast } from '../../srv/session-broadcast';
import golden from '../fixtures/session-broadcast-golden.json';

// golden fixture 由拆分前的 process-runner 行为生成，禁止按理想行为随手改断言。
const fixture = golden as any;

type Viewer = {
  readyState: number;
  sessionEventAcks: Map<string, number>;
  sent: Array<{ kind: 'ordered' | 'legacy' | 'correction'; message: any }>;
};

function createViewer(sessionId: string, acknowledged = false): Viewer {
  return {
    readyState: 1,
    sessionEventAcks: new Map(acknowledged ? [[sessionId, 7]] : []),
    sent: [],
  };
}

function createHarness(viewers: Viewer[], appendError?: Error, options: { initialHistoryCount?: number; liveViewers?: boolean } = {}) {
  const session: any = {
    id: 'session-1',
    title: '测试会话',
    permissionMode: 'yolo',
    model: 'model-a',
    agent: 'codex',
    cwd: '/tmp/project',
    projectId: 'project-1',
    totalCost: 1,
    totalUsage: { inputTokens: 2 },
    updated: '2026-09-14T00:00:00.000Z',
    eventSequence: 7,
    messages: [
      { role: 'user', content: '旧消息' },
      {
        role: 'assistant',
        content: '旧 checkpoint',
        meta: { streamingCheckpointId: 'checkpoint-1' },
      },
    ],
  };
  const entry: any = {
    codexCheckpointId: 'checkpoint-1',
    fullText: '运行中回复',
    toolCalls: [],
    segments: [],
    model: 'model-a',
    displayModel: 'Model A',
    firstResponseAt: '2026-09-14T00:00:01.000Z',
    lastAppendedAt: '2026-09-14T00:00:02.000Z',
    viewers: new Set(viewers),
  };
  const activeProcesses = new Map([['session-1', entry]]);
  const logs: any[] = [];
  const deps = {
    activeProcesses,
    initialHistoryCount: options.initialHistoryCount ?? 12,
    addViewer: () => {},
    buildSessionModelMeta: () => ({ model: 'model-a', displayModel: 'Model A' }),
    buildSessionRuntimeMeta: () => ({ runtimeCount: 1 }),
    getAuthenticatedClients: () => options.liveViewers ? viewers : [] as Viewer[],
    getSessionAgent: () => 'codex',
    logCodexSteeringDebug: () => {},
    plog: (_level: string, event: string, payload: any) => logs.push({ event, payload }),
    resolveSessionDisplayModel: () => 'Model A',
    saveSession: () => {},
    sendSessionList: () => {},
    sessionEventStore: {
      appendAndCommit: (_session: any, event: any, onCommit: (committed: { sessionSeq: number }) => void) => {
        if (appendError) throw appendError;
        const committed = { sessionSeq: 8 };
        onCommit(committed);
        return { ...event, eventId: 'event-8', sessionSeq: committed.sessionSeq };
      },
    },
    sessionModelLabel: () => 'model-a',
    wsSend: (viewer: Viewer, message: any) => {
      const kind = message.type === 'session_event'
        ? 'ordered'
        : message.type === 'session_info'
          ? 'legacy'
          : 'correction';
      viewer.sent.push({ kind, message });
    },
    wsSessionMap: new Map(),
  };
  return { broadcast: createSessionBroadcast(deps as any), deps, entry, logs, session };
}

function summarizeViewer(viewer: Viewer) {
  return {
    ordered: viewer.sent.filter((item) => item.kind === 'ordered').length,
    legacy: viewer.sent.filter((item) => item.kind === 'legacy').length,
    correction: viewer.sent.filter((item) => item.kind === 'correction').length,
    lastLegacy: viewer.sent.filter((item) => item.kind === 'legacy').at(-1)?.message,
  };
}

test('ordered snapshot matches the golden projection captured before extraction', () => {
  const { broadcast, session } = createHarness([]);
  const snapshot: any = broadcast.buildOrderedSessionSnapshot(session, {
    isRunning: true,
    fullText: '运行中回复',
    firstResponseAt: '2026-09-14T00:00:01.000Z',
    lastAppendedAt: '2026-09-14T00:00:02.000Z',
  });
  const expected = fixture.projection;

  assert.deepEqual(snapshot.messages.map((message: any) => ({
    role: message.role,
    content: message.content,
  })), expected.messages);
  assert.equal(snapshot.historyTotal, expected.historyTotal);
  assert.equal(snapshot.historyBuffered, expected.historyBuffered);
  assert.equal(snapshot.isRunning, expected.isRunning);
  assert.equal(snapshot.runtimeCount, 1);
});

test('invalid tailCount fails loudly instead of silently sending full history', () => {
  const { broadcast, session } = createHarness([]);

  assert.throws(
    () => broadcast.buildOrderedSessionSnapshot(session, {}, { tailCount: -1 }),
    (error: unknown) => error instanceof RangeError && /non-negative integer/.test(String(error)),
  );
  assert.throws(
    () => broadcast.buildOrderedSessionSnapshot(session, {}, { tailCount: 1.5 }),
    (error: unknown) => error instanceof RangeError && /non-negative integer/.test(String(error)),
  );
});

test('acknowledged viewers skip legacy fallback while unacknowledged viewers keep it', () => {
  const acknowledged = createViewer('session-1', true);
  const unacknowledged = createViewer('session-1', false);
  const { broadcast, entry, session } = createHarness([acknowledged, unacknowledged]);

  broadcast.broadcastSessionSnapshot(session, entry);
  const acknowledgedSummary = summarizeViewer(acknowledged);
  const unacknowledgedSummary = summarizeViewer(unacknowledged);

  assert.equal(acknowledgedSummary.ordered, fixture.fallback.orderedMessageCountForAcknowledgedViewer);
  assert.equal(acknowledgedSummary.legacy, fixture.fallback.legacyMessageCountForAcknowledgedViewer);
  assert.equal(unacknowledgedSummary.ordered, fixture.fallback.orderedMessageCountForUnacknowledgedViewer);
  assert.equal(unacknowledgedSummary.legacy, fixture.fallback.legacyMessageCountForUnacknowledgedViewer);
  assert.equal((unacknowledgedSummary.lastLegacy as any).historyBuffered, fixture.fallback.unacknowledgedHistoryBuffered);
});

test('完成广播带终态身份，只有同连接收到覆盖终态序号的 ACK 才记录', () => {
  const viewer = createViewer('session-1', true);
  const other = createViewer('session-1', true);
  const { broadcast, session, entry, logs, deps } = createHarness([viewer]);
  broadcast.broadcastSessionSnapshot(session, entry, { isRunning: false }, { turnTerminal: true });
  const begin = logs.find(item => item.event === 'session_terminal_event_send_attempt');
  assert.equal(begin?.payload.sessionSeq, 8);
  assert.equal(begin?.payload.eventId, 'event-8');
  assert.equal(summarizeViewer(viewer).ordered, 1);
  assert.equal(viewer.sent[0].message.event.payload.turnTerminal, true);
  const dispatch = setupWsDispatch({ plog: deps.plog });
  const acknowledge = (socket: Viewer, lastAppliedSeq: number) => dispatch(socket, {
    type: 'session_event_ack', sessionId: session.id, lastAppliedSeq,
  });
  acknowledge(viewer, 7);
  acknowledge(other, 8);
  assert.equal(logs.some(item => item.event === 'session_terminal_event_ack'), false);
  acknowledge(viewer, 9);
  acknowledge(viewer, 9);
  const confirmations = logs.filter(item => item.event === 'session_terminal_event_ack');
  assert.equal(confirmations.length, 1);
  assert.equal(confirmations[0].payload.eventId, 'event-8');
  assert.equal(confirmations[0].payload.lastAppliedSeq, 9);
});

test('event append failure emits correction and preserves the legacy compatibility path', () => {
  const viewer = createViewer('session-1', false);
  const { broadcast, entry, logs, session } = createHarness([viewer], new Error('event store closed'));

  broadcast.broadcastSessionSnapshot(session, entry);
  const summary = summarizeViewer(viewer);

  assert.equal(summary.correction, fixture.failure.correctionCount);
  assert.equal(summary.ordered, fixture.failure.orderedMessageCount);
  assert.equal(summary.legacy, fixture.failure.legacyMessageCount);
  assert.equal(logs.at(-2)?.event, 'session_event_publish_failed');
  assert.equal(logs.at(-1)?.event, '[session-flow] session_snapshot_broadcast');
});

test('session list is sent once per socket across repeated finalize notifications', () => {
  const viewer = createViewer('session-1', true);
  const listMessages: any[] = [];
  const { deps, entry } = createHarness([viewer]);
  const broadcast = createSessionBroadcast({
    ...deps,
    sendSessionList: (_viewer: any, options: any) => listMessages.push(options),
  } as any);
  const sent = new Set<unknown>();

  broadcast.broadcastSessionListForSession('session-1', entry, { forceRefresh: true, sent });
  broadcast.broadcastSessionListForSession('session-1', entry, { forceRefresh: true, sent });

  assert.equal(listMessages.length, fixture.sessionList.sendCountForRepeatedBroadcast);
  assert.equal(listMessages[0].forceRefresh, true);
});

test('running start notifies every authenticated client with the refreshed session list', () => {
  const sessionViewer = createViewer('session-1', false);
  const otherDevice = createViewer('other-session', false);
  const { deps, entry, session } = createHarness([sessionViewer]);
  const listRecipients: unknown[] = [];
  const prebuiltSessions = [{ id: 'session-1', isRunning: true }];
  let snapshotBuildCount = 0;
  const broadcast = createSessionBroadcast({
    ...deps,
    getAuthenticatedClients: () => [sessionViewer, otherDevice],
    getSessionListSnapshot: () => {
      snapshotBuildCount += 1;
      return prebuiltSessions;
    },
    sendSessionList: (viewer: any, options: any) => listRecipients.push({ viewer, options }),
  } as any);

  broadcast.broadcastRunningSessionStart(session, entry, { isRunning: true });

  // 会话 viewer 收到启动快照；不在该会话里的另一台设备仍必须收到权威列表。
  assert.equal(summarizeViewer(sessionViewer).ordered, 1);
  assert.deepEqual(listRecipients.map((item: any) => item.viewer), [sessionViewer, otherDevice]);
  assert.ok(listRecipients.every((item: any) => item.options.sessions === prebuiltSessions));
  assert.equal(snapshotBuildCount, 1);
});

test('running start ordered snapshot carries a tail window instead of full history', () => {
  const viewer = createViewer('session-1');
  const session = createHarness([viewer], undefined, { initialHistoryCount: 1 });
  session.session.messages.unshift(
    ...Array.from({ length: 49 }, (_, index) => ({ role: 'user', content: `history-${index}` })),
  );

  session.broadcast.broadcastRunningSessionStart(session.session, session.entry, { isRunning: true });
  const ordered = viewer.sent.find((item: any) => item.kind === 'ordered').message.event.payload.snapshot;

  // 客户端若已有完整缓存，normalize 阶段会保留长窗口；冷端则在打开会话时走权威分页。
  assert.equal(ordered.messages.length, 1);
  assert.equal(ordered.historyTotal, 51);
  assert.equal(ordered.historyBuffered, 1);
  assert.equal(ordered.historyPending, true);
  assert.equal(ordered.projection, 'turn_start_tail');
});

test('大会话回合终态广播仅下发尾部窗口（turn_terminal_tail），不再向浏览器砸全量历史', () => {
  const viewer = createViewer('session-1');
  const harness = createHarness([viewer], undefined, { initialHistoryCount: 12 });
  harness.deps.activeProcesses.clear();
  harness.session.messages = Array.from({ length: 55 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `turn-msg-${index}`,
    status: 'completed',
  }));

  harness.broadcast.broadcastSessionSnapshot(harness.session, harness.entry, {}, { turnTerminal: true });
  const ordered = viewer.sent.find((item: any) => item.kind === 'ordered').message.event.payload.snapshot;

  assert.equal(ordered.messages.length, 12);
  assert.equal(ordered.messages[0].content, 'turn-msg-43');
  assert.equal(ordered.messages[11].content, 'turn-msg-54');
  assert.equal(ordered.historyTotal, 55);
  assert.equal(ordered.historyBuffered, 12);
  assert.equal(ordered.historyPending, true);
  assert.equal(ordered.projection, 'turn_terminal_tail');
});

test('small sessions keep the legacy full turn-start snapshot', () => {
  const viewer = createViewer('session-1');
  const session = createHarness([viewer], undefined, { initialHistoryCount: 12 });

  session.broadcast.broadcastRunningSessionStart(session.session, session.entry, { isRunning: true });
  const ordered = viewer.sent.find((item: any) => item.kind === 'ordered').message.event.payload.snapshot;

  assert.equal(ordered.projection, null);
  assert.equal(ordered.historyPending, false);
  assert.equal(ordered.historyTotal, ordered.messages.length);
});

test('/clear 无运行条目时广播的权威和兼容快照保留模型、思考强度及 Provider', () => {
  const viewer = createViewer('session-1');
  const { broadcast, session, deps } = createHarness([viewer], undefined, { liveViewers: true });
  deps.activeProcesses.clear(); deps.wsSessionMap.set(viewer, session.id);
  Object.assign(session, { messages: [], reasoningEffort: 'high', codexProviderOverride: 'custom-provider',
    claudeProviderOverride: 'claude-custom', runtimeContexts: {} });
  broadcast.broadcastSessionSnapshot(session, null, { authoritative: true, replaceMessages: true });
  const snapshots = viewer.sent.map(item => item.message.type === 'session_event'
    ? item.message.event.payload.snapshot : item.message).filter(item => item.type === 'session_info');
  assert.equal(snapshots.length, 2);
  for (const snapshot of snapshots) {
    assert.equal(snapshot.model, session.model);
    assert.equal(snapshot.reasoningEffort, session.reasoningEffort);
    assert.equal(snapshot.codexProviderOverride, session.codexProviderOverride);
    assert.equal(snapshot.claudeProviderOverride, session.claudeProviderOverride);
    assert.deepEqual(snapshot.messages, []);
  }
});


test('广播返回权威发布结果，失败仍保留旧有纠正与兼容路径', () => {
  const viewer = createViewer('session-1');
  const failed = createHarness([viewer], new Error('cannot append'));
  assert.equal(failed.broadcast.broadcastSessionSnapshot(failed.session, failed.entry), false);
  assert.ok(viewer.sent.some(item => item.kind === 'correction'));
  assert.ok(viewer.sent.some(item => item.kind === 'legacy'));
  const success = createHarness([]);
  assert.equal(success.broadcast.broadcastSessionSnapshot(success.session, success.entry), true);
});

test('集成：运行启动/完成的有序事件及 legacy 快照也只发送工具摘要，避免再次撑大缓存', () => {
  const viewer = createViewer('session-1');
  const { broadcast, entry, session } = createHarness([viewer]);
  const tools = Array.from({ length: 256 }, (_, index) => ({ id: `synthetic-tool-${index}`, name: 'McpToolCall',
    done: true, input: { query: 'synthetic input'.repeat(30) }, result: 'synthetic output'.repeat(125) }));
  entry.assistantMessageId = 'synthetic-assistant';
  entry.toolCalls = tools; entry.segments = tools.map(tool => ({ type: 'tool_call', ...tool }));
  session.messages = [{ role: 'assistant', messageId: 'synthetic-history', content: '合成历史', toolCalls: tools,
    segments: tools.map(tool => ({ type: 'tool_call', ...tool })) }];
  broadcast.broadcastSessionSnapshot(session, entry);
  const ordered = viewer.sent.find(item => item.kind === 'ordered')!.message.event.payload.snapshot;
  const legacy = viewer.sent.find(item => item.kind === 'legacy')!.message;
  for (const snapshot of [ordered, legacy]) {
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 500_000);
    assert.equal(snapshot.messages[0].content, '合成历史');
    assert.equal(snapshot.messages[0].toolCalls[0].result, undefined);
    assert.equal(snapshot.messages[0].toolCalls[0].detailRef.messageId, 'synthetic-history');
  }
  assert.equal(ordered.toolCalls[0].result, undefined, '顶层运行态也不能夹带整份详情');
  assert.equal(ordered.toolCalls[0].detailRef.messageId, 'synthetic-assistant');
  assert.equal(session.messages[0].toolCalls[0].result, tools[0].result);
});

test('集成：启动有序及兼容广播共用加载窗口的工具预算，完整快照保持全量语义', async () => {
  const { createSessionSnapshotBuilder } = await import('../../srv/session-snapshot-builder');
  const viewer = createViewer('session-1');
  const { broadcast, deps, entry, session } = createHarness([viewer]);
  entry.assistantMessageId = 'synthetic-running';
  const tools = Array.from({ length: 6741 }, (_, index) => ({ id: `synthetic-tool-${index}`, name: 'Read', done: true,
    input: { path: '/synthetic/file' }, result: 'synthetic result' }));
  session.messages = [...Array.from({ length: 48 }, (_, index) => ({ role: 'user', content: `合成旧问题 ${index}` })),
    { role: 'assistant', messageId: 'synthetic-large', content: '合成旧大回复', toolCalls: tools,
      segments: tools.map(tool => ({ ...tool, type: 'tool_call' })) },
    ...Array.from({ length: 6 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `合成近期消息 ${index}` }))];
  const builder = createSessionSnapshotBuilder({ normalizeSession: value => value, getAgent: () => 'codex',
    activeProcesses: deps.activeProcesses, refreshAttachments: value => value, resolveDisplayModel: () => '' });
  const expected = builder.buildSessionMessagesForClient(session, 12);
  broadcast.broadcastRunningSessionStart(session, entry);
  const ordered = viewer.sent.find(item => item.kind === 'ordered')!.message.event.payload.snapshot;
  const legacy = viewer.sent.find(item => item.kind === 'legacy')!.message;
  for (const snapshot of [ordered, legacy]) {
    assert.deepEqual(snapshot.messages.map((message: any) => message.content), expected.messages.map((message: any) => message.content));
    assert.equal(snapshot.historyBuffered, expected.messages.length);
    assert.equal(snapshot.historyTotal, expected.totalCount);
    assert.equal(snapshot.historyPending, true);
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 50_000, '有限广播不应重新发送旧大工具轨迹');
  }
  assert.equal((broadcast.buildOrderedSessionSnapshot(session).messages.find((message: any) => message.messageId === 'synthetic-large') as any).toolCalls.length, 6741);
  assert.equal(session.messages.find((message: any) => message.messageId === 'synthetic-large').toolCalls[0].result, 'synthetic result');
});

test('运行快照区分下轮的会话设置和本轮确认的模型', () => {
  const viewer = createViewer('session-1');
  const { broadcast, session, entry } = createHarness([viewer]);
  Object.assign(entry, { model: 'turn-model', displayModel: 'Turn Model', modelSource: 'confirmed' });
  broadcast.broadcastSessionSnapshot(session, entry);
  const snapshot = viewer.sent.find(item => item.kind === 'ordered').message.event.payload.snapshot;
  assert.equal(snapshot.model, 'model-a');
  assert.deepEqual(snapshot.turnModel, { model: 'turn-model', displayModel: 'Turn Model', modelSource: 'confirmed' });
});

test('清空反重力会话后，有序与兼容快照都以当前项目目录替换旧选项', () => {
  for (const options of [null, { model: { current: 'fresh', choices: [] } }]) {
    const viewer = createViewer('session-1');
    const { session, deps } = createHarness([viewer], undefined, { liveViewers: true });
    deps.activeProcesses.clear();
    deps.wsSessionMap.set(viewer, session.id);
    Object.assign(session, { agent: 'agy', messages: [], runtimeContexts: {}, settingsRevision: 2 });
    const broadcast = createSessionBroadcast({ ...deps, getSessionAgent: () => 'agy', getAgySessionOptions: () => options });
    broadcast.broadcastSessionSnapshot(session, null, { authoritative: true, replaceMessages: true });
    assert.equal(viewer.sent.length, 2);
    for (const { message } of viewer.sent) {
      const snapshot = message.event?.payload.snapshot ?? message;
      assert.deepEqual(snapshot.agyOptions, options ?? {});
    }
  }
});
