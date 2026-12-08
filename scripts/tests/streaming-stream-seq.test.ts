import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createSessionSnapshotBuilder } from '../../srv/session-snapshot-builder';
import { createSessionBroadcast } from '../../srv/session-broadcast';
import { projectAgyRuntimeEvent } from '../../srv/agy-runtime';
import { projectBlockingQuestionHistory } from '../../srv/session-question-history';
import { emitRuntimeActivity as emitTsRuntimeActivity } from '../../srv/runtime-activity';
import { setupOpenCodeRuntime } from '../../srv/opencode-runtime';
import { buildResumeGeneratingPayload } from '../../srv/running-assistant-projection';
import { setupSessions } from '../../srv/sessions';

const require = createRequire(import.meta.url);
const { maybeAppendCodexRuntimeAuditTool } = require('../../lib/runtime-audit-tools');
const { emitRuntimeActivity: emitJsRuntimeActivity } = require('../../lib/runtime-activity');
const { createAgentRuntime } = require('../../lib/agent-runtime');

/** 构造带真实 bumpStreamSeq 与 sendRuntimeMessage 语义的 entry，供各 runtime 单元测试复用。 */
function createTestStreamingEntry(sent: Array<Record<string, any>>) {
  const entry: Record<string, any> = {
    sessionId: 'sess-seq-1',
    runtimeId: 'rt-seq-1',
    agent: 'agy',
    assistantMessageId: 'msg-seq-1',
    assistantItemId: 'rt-seq-1:assistant',
    codexTurnId: 'turn-seq-1',
    codexTurnCount: 0,
    codexTurnSegmentStarts: [0],
    startedAtMs: Date.now(),
    streamSeq: 0,
    fullText: '',
    toolCalls: [],
    segments: [],
    ws: { readyState: 1 },
  };
  entry.bumpStreamSeq = () => {
    entry.streamSeq = (Number.isFinite(entry.streamSeq) ? entry.streamSeq : 0) + 1;
    return entry.streamSeq;
  };
  const seqTypes = new Set(['text_delta', 'tool_start', 'tool_end', 'runtime_activity']);
  entry.sendRuntimeMessage = (message: Record<string, any>) => {
    const nextStreamSeq = seqTypes.has(message?.type) ? entry.bumpStreamSeq() : undefined;
    const enriched = {
      ...message,
      messageId: entry.assistantMessageId,
      assistantItemId: entry.assistantItemId,
      turnId: entry.codexTurnId,
      runtimeId: entry.runtimeId,
      ...(nextStreamSeq !== undefined ? { streamSeq: nextStreamSeq } : {}),
    };
    sent.push(enriched);
    return enriched;
  };
  return entry;
}

test('agy-runtime 文本增量、工具启停与中间结果更新单调推进 streamSeq，终态不再双重跳号（F-10）', () => {
  const sent: Array<Record<string, any>> = [];
  const entry = createTestStreamingEntry(sent);

  projectAgyRuntimeEvent(entry as any, {
    type: 'agy_update',
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '第一段' },
    },
  }, entry.sessionId);
  projectAgyRuntimeEvent(entry as any, {
    type: 'agy_update',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-1',
      title: 'ReadFile',
      kind: 'read',
      rawInput: { path: 'a.ts' },
    },
  }, entry.sessionId);
  // 未完成时的中间 rawOutput 更新没有发 tool_end，单独推进一次 streamSeq（-> 3）。
  projectAgyRuntimeEvent(entry as any, {
    type: 'agy_update',
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-1',
      rawOutput: 'partial output',
      status: 'in_progress',
    },
  }, entry.sessionId);
  assert.equal(entry.streamSeq, 3);
  // 终态 completed 带 rawOutput 时仅由紧随的 tool_end 推进一次（-> 4），不再双跳号。
  projectAgyRuntimeEvent(entry as any, {
    type: 'agy_update',
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-1',
      rawOutput: 'final output',
      status: 'completed',
    },
  }, entry.sessionId);

  assert.equal(sent.length, 3);
  assert.deepEqual(
    sent.map(frame => [frame.type, frame.runtimeId, frame.streamSeq]),
    [
      ['text_delta', 'rt-seq-1', 1],
      ['tool_start', 'rt-seq-1', 2],
      ['tool_end', 'rt-seq-1', 4],
    ],
  );
  assert.equal(entry.streamSeq, 4);
});

test('agent-runtime 工具更新单推、完成不双跳号（F-10），且二轮 codex_turn_boundary 携带 turnSegmentStart（F-05）', () => {
  const sent: Array<Record<string, any>> = [];
  const fallbackSent: Array<Record<string, any>> = [];
  const entry = createTestStreamingEntry(sent);
  entry.agent = 'codex';
  const runtime = createAgentRuntime({
    wsSend: (_ws: unknown, payload: Record<string, any>) => fallbackSent.push(payload),
    sanitizeToolInput: (input: unknown) => input,
    loadSession: () => null,
    saveSession() {},
  });

  // Turn 1：started + tool started + tool updated + tool completed
  runtime.processCodexEvent(entry, { type: 'turn.started', turn_id: 't1' }, entry.sessionId);
  runtime.processCodexEvent(entry, {
    type: 'item.started',
    item: { id: 'cmd-1', type: 'command_execution', command: 'ls' },
  }, entry.sessionId);
  assert.equal(entry.streamSeq, 1);
  // 重复 item.started（非终态）原地补全已有工具字段，单独推进一次（-> 2）。
  runtime.processCodexEvent(entry, {
    type: 'item.started',
    item: { id: 'cmd-1', type: 'command_execution', command: 'ls -la' },
  }, entry.sessionId);
  assert.equal(entry.streamSeq, 2);
  // item.completed 紧随 tool_end，只由 tool_end 推进一次（-> 3），不双跳号。
  runtime.processCodexEvent(entry, {
    type: 'item.completed',
    item: { id: 'cmd-1', type: 'command_execution', command: 'ls -la', aggregated_output: 'ok', exit_code: 0 },
  }, entry.sessionId);
  assert.equal(entry.streamSeq, 3);

  // Turn 2：触发 codex_turn_boundary，经由 sendRuntimeMessage 携带 runtimeId 与 turnSegmentStart=1。
  runtime.processCodexEvent(entry, { type: 'turn.started', turn_id: 't2' }, entry.sessionId);
  const boundary = sent.find(frame => frame.type === 'codex_turn_boundary');
  assert.ok(boundary);
  assert.equal(boundary.runtimeId, 'rt-seq-1');
  assert.equal(boundary.turnSegmentStart, 1);
  assert.equal(fallbackSent.length, 0);
});

test('runtime-activity（TS/JS）优先经由 sendRuntimeMessage 发送并推进 streamSeq；opencode-runtime 补齐 fallbackSend 与循环终止游标（F-03）', () => {
  const sent: Array<Record<string, any>> = [];
  const fallbackSent: Array<Record<string, any>> = [];
  const entry = createTestStreamingEntry(sent);
  entry.agent = 'opencode';

  emitTsRuntimeActivity((_ws: unknown, payload: Record<string, any>) => fallbackSent.push(payload), entry, {
    sessionId: entry.sessionId,
    agent: 'opencode',
    activityId: 'act-1',
    kind: 'status',
    title: '思考中',
    status: 'running',
  });
  emitJsRuntimeActivity((_ws: unknown, payload: Record<string, any>) => fallbackSent.push(payload), entry, {
    sessionId: entry.sessionId,
    agent: 'genericagent',
    activityId: 'act-2',
    kind: 'status',
    title: '执行中',
    status: 'running',
  });

  assert.equal(fallbackSent.length, 0);
  assert.deepEqual(
    sent.map(frame => [frame.type, frame.runtimeId, frame.streamSeq, frame.messageId]),
    [
      ['runtime_activity', 'rt-seq-1', 1, 'msg-seq-1'],
      ['runtime_activity', 'rt-seq-1', 2, 'msg-seq-1'],
    ],
  );

  // OpenCode 无 sendRuntimeMessage 的旧 entry 上执行 tool_use（start + done）不再因缺少 fallbackSend 抛错。
  const legacySent: Array<Record<string, any>> = [];
  const opencode = setupOpenCodeRuntime({
    wsSend: (_ws: unknown, payload: Record<string, any>) => legacySent.push(payload),
    loadSession: () => null,
    saveSession() {},
    sanitizeToolInput: (input: unknown) => input,
  });
  const legacyEntry: Record<string, any> = {
    sessionId: 'oc-legacy',
    agent: 'opencode',
    fullText: '',
    toolCalls: [],
    segments: [],
    ws: { readyState: 1 },
  };
  opencode.processOpenCodeEvent(legacyEntry, {
    type: 'tool_use',
    part: { callID: 'call-1', tool: 'bash', state: { status: 'completed', input: { command: 'echo 1' }, output: '1' } },
  }, 'oc-legacy');
  assert.deepEqual(legacySent.map(frame => frame.type), ['tool_start', 'tool_end']);
});

test('runtime-audit-tools 优先经由 sendRuntimeMessage 发出带 runtimeId 与单调 streamSeq 的审计工具事件', () => {
  const sent: Array<Record<string, any>> = [];
  const fallbackSent: Array<Record<string, any>> = [];
  const entry = createTestStreamingEntry(sent);

  const outcome = maybeAppendCodexRuntimeAuditTool(
    entry,
    { type: 'error', message: 'stream disconnected before completion' },
    entry.sessionId,
    { wsSend: (_ws: unknown, payload: Record<string, any>) => fallbackSent.push(payload) },
  );

  assert.equal(outcome.appended, true);
  assert.equal(fallbackSent.length, 0);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].type, 'tool_start');
  assert.equal(sent[0].runtimeId, 'rt-seq-1');
  assert.equal(sent[0].streamSeq, 1);
  assert.equal(sent[1].type, 'tool_end');
  assert.equal(sent[1].runtimeId, 'rt-seq-1');
  assert.equal(sent[1].streamSeq, 2);
  assert.equal(entry.streamSeq, 2);
});

test('projectBlockingQuestionHistory 仅在问题段落发生变化时推进 streamSeq', () => {
  const sent: Array<Record<string, any>> = [];
  const entry = createTestStreamingEntry(sent);
  const request: any = {
    requestId: 'req-q1',
    sessionId: entry.sessionId,
    turnId: entry.codexTurnId,
    replyMode: 'native',
    isBlocking: true,
    status: 'pending',
    questions: [{ id: 'q1', header: '确认', question: '继续吗？', options: [{ label: '是', description: '继续执行' }] }],
  };

  assert.equal(projectBlockingQuestionHistory(entry as any, [request]), true);
  assert.equal(entry.streamSeq, 1);
  assert.equal(projectBlockingQuestionHistory(entry as any, [request]), false);
  assert.equal(entry.streamSeq, 1);
  assert.equal(projectBlockingQuestionHistory(entry as any, [{ ...request, status: 'cancelled' }]), true);
  assert.equal(entry.streamSeq, 2);
});

test('HTTP 快照、有序广播与真实 handleLoadSession 下发的 resume_generating 统一投影同一 (runtimeId, streamSeq)', () => {
  const sent: Array<Record<string, any>> = [];
  const entry = createTestStreamingEntry(sent);
  entry.fullText = '已经生成的流式文本';
  entry.segments = [{ type: 'text', text: '已经生成的流式文本' }];
  entry.streamSeq = 17;

  const activeProcesses = new Map<string, any>([[entry.sessionId, entry]]);
  const session: any = {
    id: entry.sessionId,
    agent: 'agy',
    title: '测试会话',
    messages: [{ role: 'user', content: '你好', timestamp: '2026-12-08T11:35:00.000Z' }],
    updated: '2026-12-08T11:35:01.000Z',
  };

  // 1) HTTP 快照构造器
  const snapshotBuilder = createSessionSnapshotBuilder({
    activeProcesses,
    getSessionAgent: () => 'agy',
  });
  const clientWindow = snapshotBuilder.buildSessionMessagesForClient(session, 20);
  const httpRunning: any = clientWindow.messages.at(-1);
  assert.equal(httpRunning.role, 'assistant');
  assert.equal(httpRunning.status, 'streaming');
  assert.equal(httpRunning.runtimeId, 'rt-seq-1');
  assert.equal(httpRunning.streamSeq, 17);

  // 2) WS 会话广播构造器
  const wsPayloads: Array<Record<string, any>> = [];
  const broadcast = createSessionBroadcast({
    activeProcesses,
    initialHistoryCount: 20,
    addViewer() {},
    buildSessionRuntimeMeta: () => ({}),
    getAuthenticatedClients: () => [],
    getSessionAgent: () => 'agy',
    logCodexSteeringDebug() {},
    saveSession() {},
    sendSessionList() {},
    sessionEventStore: { appendAndCommit: () => null },
    sessionModelLabel: () => '',
    wsSend: (_viewer, payload) => wsPayloads.push(payload),
    wsSessionMap: new Map(),
  });
  broadcast.sendSessionSnapshot({ readyState: 1, sessionEventAcks: new Map() }, session, {
    fullText: entry.fullText,
    segments: entry.segments,
    toolCalls: entry.toolCalls,
  });
  const wsSnapshot = wsPayloads.find(msg => msg.type === 'session_info');
  assert.ok(wsSnapshot);
  assert.equal(wsSnapshot.messages.at(-1).runtimeId, 'rt-seq-1');
  assert.equal(wsSnapshot.messages.at(-1).streamSeq, 17);

  // 3) 真实 setupSessions -> handleLoadSession 发出的 resume_generating 与共享投影一致
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-stream-seq-'));
  try {
    fs.writeFileSync(path.join(tmpDir, `${entry.sessionId}.json`), JSON.stringify(session));
    const loadPayloads: Array<Record<string, any>> = [];
    const sessionsApi = setupSessions({
      sessionsDir: tmpDir,
      attachmentsDir: tmpDir,
      rootDir: tmpDir,
      activeProcesses,
      sessionListCache: { invalidate() {}, read: () => null },
      wsSessionMap: new Map(),
      INITIAL_HISTORY_COUNT: 20,
      HISTORY_CHUNK_SIZE: 20,
      DEFAULT_PERMISSION_MODE: 'yolo',
      getSessionAgent: () => 'agy',
      normalizeAgent: (a: string) => a,
      normalizePermissionMode: (m: string) => m || 'yolo',
      sessionModelLabel: () => '',
      buildSessionModelMeta: () => ({ model: '', displayModel: '' }),
      resolveSessionDisplayModel: () => '',
      wsSend: (_ws: unknown, payload: Record<string, any>) => loadPayloads.push(payload),
      sendSessionList() {},
      broadcastSessionList() {},
      deleteSessionRuntimeFiles() {},
      findActiveProcessForSession: (id: string) => activeProcesses.get(id),
      addViewer() {},
      promoteProjectToFront() {},
    });
    const fakeWs = { readyState: 1, sessionEventAcks: new Map() };
    sessionsApi.handleLoadSession(fakeWs, entry.sessionId, {});
    const resumeFrame = loadPayloads.find(msg => msg.type === 'resume_generating');
    assert.ok(resumeFrame);
    assert.deepEqual(resumeFrame, buildResumeGeneratingPayload(entry.sessionId, entry));
    assert.equal(resumeFrame.runtimeId, 'rt-seq-1');
    assert.equal(resumeFrame.streamSeq, 17);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
