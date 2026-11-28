import assert from 'node:assert/strict';
import test from 'node:test';

import { createQuestionHistorySegment } from '../../src/shared/question-history';
import { buildCodexTurnAssistantMessages } from '../../srv/codex-turn-projection';
import { createCodexUserInput } from '../../srv/codex-user-input';
import { createProcessFinalizer } from '../../srv/process-finalizer';
import type { RuntimeEntryLike, SessionLike, ViewerLike } from '../../srv/process-runner-types';
import { createSessionUserInput } from '../../srv/session-user-input';

const topic = { id: 'choice', header: '继续', question: '覆盖还是另存？', options: [{ label: '另存', description: '' }] };
const secret = { id: 'secret', header: '密码', question: '密码是什么？', isSecret: true };
const submitted = { choice: { answers: ['另存'] }, secret: { answers: ['PRIVATE-ANSWER'] } };

function fixture() {
  const viewer: ViewerLike = { sessionEventAcks: new Map() };
  const entry: RuntimeEntryLike = {
    sessionId: 'sample', agent: 'codex', codexTurnId: 'turn', assistantMessageId: 'assistant-real',
    ws: viewer, segments: [], toolCalls: [], fullText: '',
  };
  let stored: SessionLike = { id: entry.sessionId, messages: [] };
  const loadSession = () => structuredClone(stored);
  const saveSession = (session: SessionLike) => { stored = structuredClone(session); };
  const activeProcesses = new Map([[entry.sessionId, entry]]);
  const frames: Record<string, any>[] = [];
  const snapshots: unknown[] = [];
  const writes: unknown[] = [];
  const wsSend = (_viewer: ViewerLike, message: Record<string, any>) => { frames.push(message); };
  let failedWrite = false;
  const native = createCodexUserInput({
    sessionId: entry.sessionId,
    write: message => { if (failedWrite) throw new Error('write failed'); writes.push(message); },
    changed: requests => service.changed(entry.sessionId, requests, entry),
    onPublishError: assert.fail,
  });
  const service = createSessionUserInput({
    manager: {
      getUserInputRequests: () => native.snapshot(),
      answerUserInput: (_session, requestId, answers) => native.answer(requestId, 'thread', 'turn', answers),
      stopUserInput: async (_session, requestId, threadId, turnId) => {
        native.claimStop(requestId, threadId, turnId);
        return { accepted: true };
      },
    },
    getRuntimeEntry: id => activeProcesses.get(id),
    onQuestionHistoryChanged: (_session, changedEntry) => snapshots.push(structuredClone(changedEntry.segments)),
    loadSession, saveSession, wsSend, viewers: () => [viewer],
    wsSessionMap: new Map([[viewer, entry.sessionId]]),
    onInternalError: () => {},
  });
  const finalizer = createProcessFinalizer({
    activeProcesses, loadSession, saveSession, wsSend, buildCodexTurnAssistantMessages,
    pendingSlashCommands: new Map(), pendingCompactRetries: new Map(), maxAutoCompactRetries: 0,
    getSessionAgent: () => 'codex', getRuntimeSessionId: () => null, getAuthenticatedClients: () => [],
    sendSessionList() {}, broadcastSessionSnapshot() {},
    broadcastPrebuiltSessionList: () => ({ uniqueClientCount: 0 }),
    clearCodexRuntimeForCarryover: () => null, collectLiveSessionViewers: () => [],
    cleanupRunDir() {}, compactAutoResumeMessage: () => '', compactAutoStartMessage: () => '',
    compactDoneMessage: () => '', drainOutputFile() {}, formatRuntimeError: (_agent, raw) => raw,
    getPrimaryViewer: () => null, hasLiveViewers: () => false, handleMessage() {},
    isCodexCompactFailure: () => false, isCodexCompactionLostPrompt: () => false, isContextLimitError: () => false,
    processRuntimeEvent() {}, removeCodexActivityMarker() {}, removeCodexCheckpoint() {}, stopOutputPolling() {},
  });
  const createQuestion = () => {
    native.receive(10, { threadId: 'thread', turnId: 'turn', itemId: 'item', questions: [topic, secret] }, 'thread', 'turn');
    return native.snapshot()[0].requestId;
  };
  const answer = (requestId: string) => service.handleAnswerUserInput(viewer, { sessionId: entry.sessionId, requestId, answers: submitted });
  const stop = (requestId: string) => service.handleStopUserInput(viewer, {
    type: 'stop_user_input', sessionId: entry.sessionId, requestId, threadId: 'thread', turnId: 'turn',
  });
  return { loadSession, viewer, frames, entry, snapshots, writes, service, native, createQuestion, answer, stop,
    failWrite: () => { failedWrite = true; }, finish: (signal: string | null = null) => finalizer.finalizeProcess(entry, 0, signal) };
}

test('真实回执确认后才公开非秘密答案，最终气泡复用原 ID 并只持久化一次', () => {
  const app = fixture();
  const requestId = app.createQuestion();
  app.service.handleGetUserInput(app.viewer, { sessionId: app.entry.sessionId });
  assert.equal(app.frames.at(-1)?.requests[0].assistantMessageId, 'assistant-real');
  assert.deepEqual(app.entry.segments.map((seg: any) => [seg.questionBatchId, seg.status]), [[requestId, 'pending']]);
  app.answer(requestId);
  app.answer(requestId);
  assert.equal(app.writes.length, 1);
  assert.equal(app.entry.segments[0].answers, undefined);
  app.native.resolve(10);
  assert.equal(app.entry.segments[0].status, 'answered');
  assert.deepEqual(app.entry.segments[0].answers, { choice: { values: ['另存'] }, secret: { redacted: true } });
  assert.equal(app.snapshots.length, 2);
  app.finish();
  app.finish();
  const [assistant] = app.loadSession().messages!;
  assert.equal(assistant.messageId, 'assistant-real');
  assert.equal(assistant.segments[0].status, 'answered');
  assert.equal(app.loadSession().messages!.length, 1);
  assert.equal(JSON.stringify([app.loadSession(), app.frames, app.snapshots]).includes('PRIVATE-ANSWER'), false);
});

test('停止受理时仍是活卡，真实中断后只保存未答，旧请求不可再次提交', async () => {
  const app = fixture();
  const requestId = app.createQuestion();
  await app.stop(requestId);
  assert.equal(app.frames.at(-1)?.accepted, true);
  assert.equal(app.entry.segments[0].status, 'pending');
  assert.equal(app.loadSession().messages!.length, 0);
  app.native.expire('turn');
  app.finish('SIGTERM');
  app.answer(requestId);
  assert.equal(app.loadSession().messages![0].segments[0].status, 'stopped');
  assert.equal(app.loadSession().messages![0].segments[0].answers, undefined);
  assert.equal(app.frames.filter(frame => frame.type === 'user_input_result').at(-1)?.accepted, false);
});

test('写失败或已提交后回执失败都不显示回答，也不会把题投影到另一个运行实例', () => {
  for (const protocol of ['write', 'reply']) {
    const app = fixture();
    const requestId = app.createQuestion();
    if (protocol === 'write') app.failWrite();
    app.answer(requestId);
    if (protocol === 'reply') {
      app.native.resolve(10);
      app.native.resolve(10, 'failed');
    }
    const snapshotsBefore = app.snapshots.length;
    app.service.changed(app.entry.sessionId, app.native.snapshot(), { ...app.entry });
    assert.equal(app.snapshots.length, snapshotsBefore);
    app.finish();
    assert.equal(app.loadSession().messages![0].segments[0].status, 'unanswered');
    assert.ok(!JSON.stringify(app.loadSession().messages).includes('PRIVATE-ANSWER'));
  }
});

test('收尾题在最后一条助手消息，只有收尾题也能形成正常的助手气泡', () => {
  for (const split of [false, true]) {
    const app = fixture();
    if (split) {
      app.entry.segments = [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }];
      app.entry.codexTurnSegmentStarts = [0, 1];
      app.entry.fullText = '第一段第二段';
    }
    app.entry.closingQuestionHistory = [createQuestionHistorySegment({
      questionBatchId: 'closing-test', mode: 'closing', status: 'unanswered', questions: [topic],
    })];
    app.finish();
    const messages = app.loadSession().messages!;
    assert.equal(messages.length, split ? 2 : 1);
    assert.equal(messages.at(-1)?.segments.at(-1)?.questionBatchId, 'closing-test');
    if (split) assert.equal(messages[0].segments.some((segment: any) => segment.type === 'question_history'), false);
  }
});
