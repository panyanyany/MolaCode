import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrontendTrafficHarness } from '../replay/session-traffic-frontend';

test('失败快照之后的 done 不标回流式状态，也不在系统提示后补建空白气泡', async () => {
  const app = await createFrontendTrafficHarness();
  const sessionId = 'failed-turn';
  try {
    app.setPeer(() => {});
    app.sessionState.currentSessionId = sessionId;
    const snapshot = { type: 'session_info', sessionId, agent: 'codex', authoritative: true, complete: true,
      messages: [{ role: 'user', content: '1' },
        { role: 'assistant', messageId: 'answer', content: '只读问题记录', status: 'completed' }] };
    app.inbound({ ...snapshot, eventSequence: 1, isRunning: false });
    // 先收到终态快照，再收到兼容的 done。完成的助手消息仍保留原状态。
    app.sessionState.currentSessionId = 'another-session';
    app.inbound({ type: 'done', sessionId });
    assert.equal(app.sessionState.sessionCache.get(sessionId)?.snapshot.messages.at(-1)?.status, 'completed');

    app.sessionState.currentSessionId = sessionId;
    app.inbound({ ...snapshot, eventSequence: 2, isRunning: false, messages: [...snapshot.messages,
      { role: 'system', content: '此提问无法进入阻塞等待，原任务已停止。' }] });
    app.sessionState.currentSessionId = 'another-session';
    app.inbound({ type: 'done', sessionId });
    const cached = app.sessionState.sessionCache.get(sessionId)?.snapshot;
    assert.equal(cached?.isRunning, false);
    assert.deepEqual(cached?.messages.map(message => message.role), ['user', 'assistant', 'system']);
    assert.equal(cached?.messages[1].content, '只读问题记录');
  } finally { await app.dispose(); }
});

test('真实流式收尾只移除本轮无内容的占位', async () => {
  const app = await createFrontendTrafficHarness();
  try {
    const { finishGenerating } = await import('../../src/ui/chat/streaming');
    for (const [fresh, childClass, shouldRemove] of [
      [true, 'msg-segment-pending', true],
      [true, 'msg-segment-text', false],
      [false, 'msg-segment-pending', false],
    ] as const) {
      let removed = false;
      const node = Object.assign(document.createElement('div'), {
        remove: () => { removed = true; app.nodes.delete('streaming-msg'); },
        removeAttribute: () => { app.nodes.delete('streaming-msg'); },
      });
      const bubble = document.createElement('div');
      const child = document.createElement('div');
      Object.defineProperty(child.classList, 'contains', { value: (name: string) => name === childClass });
      bubble.appendChild(child);
      Object.defineProperty(node, 'querySelector', { value: () => bubble });
      if (fresh) node.dataset.freshStreamingPlaceholder = 'true';
      app.nodes.set('streaming-msg', node as unknown as NonNullable<ReturnType<typeof app.nodes.get>>);
      finishGenerating(undefined, 'done');
      assert.equal(removed, shouldRemove);
    }
  } finally { await app.dispose(); }
});

/** 恢复必须穿过真实分发、manager 和缓存，不能只验证运行状态布尔值。 */
test('本端仍在生成时，权威恢复补回缺失用户气泡并隔离两轮 assistant', async () => {
  const app = await createFrontendTrafficHarness();
  const sessionId = 'streaming-recovery';
  const previous = [
    { role: 'user', clientMessageId: 'previous-user', content: '上一轮问题' },
    { role: 'assistant', messageId: 'previous-assistant', timestamp: '2026-11-12T16:26:14Z', content: '上一轮回复', status: 'completed' },
  ];
  try {
    app.sessionState.currentSessionId = sessionId;
    app.setPeer(() => {});
    app.inbound({ type: 'session_info', sessionId, agent: 'codex', authoritative: true,
      eventSequence: 1, isRunning: false, complete: true, messages: previous });
    // 现场旧页面仍保留 isGenerating=true，恢复包却已经包含下一轮用户消息。
    app.composeState.isGenerating = true;
    app.sessionState.currentSessionRunning = true;
    app.inbound({ type: 'session_info', sessionId, agent: 'codex', authoritative: true,
      eventSequence: 2, isRunning: true, complete: true, messages: [...previous,
        { role: 'user', messageId: 'server-question', clientMessageId: 'missing-question', content: '有足够证据修复了吗' },
        { role: 'assistant', messageId: 'current-assistant', timestamp: '2026-11-12T16:28:04Z', content: '开始诊断。', status: 'streaming',
          segments: [{ type: 'text', text: '开始诊断。', phase: 'final' }] },
      ] });
    assert.ok(app.rendered.some(message => message.clientMessageId === 'missing-question'));
    assert.ok(app.sessionState.sessionCache.get(sessionId)!.snapshot.messages.some(message => message.clientMessageId === 'missing-question'));
    app.inbound({ type: 'text_delta', sessionId, text: '后续正文。' });
    const messages = app.sessionState.sessionCache.get(sessionId)!.snapshot.messages;
    assert.equal(messages.find(message => message.messageId === 'previous-assistant')!.content, '上一轮回复');
    assert.equal(messages.find(message => message.messageId === 'current-assistant')!.content, '开始诊断。后续正文。');
    assert.deepEqual(app.errors, []);
  } finally { await app.dispose(); }
});

test('同内容渐进树不因未到达批次重复重绘，新恢复内容不受遗留未完成标记阻挡', async () => {
  const app = await createFrontendTrafficHarness();
  const sessionId = 'streaming-progressive-recovery';
  const snapshot = { type: 'session_info', sessionId, agent: 'codex', authoritative: true, isRunning: true, complete: true,
    messages: [{ role: 'user', clientMessageId: 'old-user', content: '较早的用户消息' },
      { role: 'assistant', messageId: 'old-assistant', content: '上一轮正文', status: 'completed' }],
  };
  try {
    app.sessionState.currentSessionId = sessionId;
    app.setPeer(() => {});
    app.inbound({ ...snapshot, eventSequence: 1 });
    app.composeState.isGenerating = true;
    app.nodes.get('messages')!.dataset.renderComplete = 'false';
    app.nodes.get('messages')!.children.shift();
    app.rendered.shift();
    app.inbound({ ...snapshot, eventSequence: 2 });
    assert.equal(app.rendered.length, 1, '同内容未结束的渐进树不应重启');
    app.inbound({ ...snapshot, eventSequence: 3, messages: [...snapshot.messages,
      { role: 'user', clientMessageId: 'new-user', content: '新的用户消息' },
    ] });
    assert.deepEqual(app.rendered.filter(message => message.role === 'user').map(message => message.clientMessageId), ['old-user', 'new-user']);
  } finally { await app.dispose(); }
});

test('缓存已有用户消息但 DOM 缺失时仍修复；消息齐全时保留较新的流式正文', async () => {
  const app = await createFrontendTrafficHarness();
  const sessionId = 'streaming-dom-recovery';
  const snapshot = {
    type: 'session_info', sessionId, agent: 'codex', authoritative: true, isRunning: true, complete: true,
    messages: [
      { role: 'user', clientMessageId: 'question', content: '有足够证据修复了吗' },
      { role: 'assistant', messageId: 'answer', timestamp: '2026-11-12T16:28:04Z', status: 'streaming', content: '原文。',
        segments: [{ type: 'text', text: '原文。', phase: 'final' }] },
    ],
  };
  try {
    app.sessionState.currentSessionId = sessionId;
    app.setPeer(() => {});
    app.inbound({ ...snapshot, eventSequence: 1 });
    app.composeState.isGenerating = true;
    app.sessionState.currentSessionRunning = true;
    // 单独制造 DOM 缺口，服务端和正式缓存均保留用户消息。
    app.nodes.get('messages')!.children = app.nodes.get('messages')!.children
      .filter(node => node.getAttribute('data-message-identity') !== 'question');
    app.rendered.splice(0, 1);
    app.inbound({ ...snapshot, eventSequence: 2 });
    assert.deepEqual(app.rendered.map(message => message.content), ['有足够证据修复了吗', '原文。']);
    // 重绘后尚未收到下一条 delta，isGenerating=false 时也要修复同指纹 DOM 缺口。
    app.nodes.get('messages')!.children.shift();
    app.rendered.shift();
    app.inbound({ ...snapshot, eventSequence: 3 });
    assert.equal(app.rendered[0].clientMessageId, 'question');
    app.inbound({ type: 'text_delta', sessionId, text: '新的正文。', phase: 'final' });
    const before = app.sessionState.sessionCache.get(sessionId)!.snapshot.messages.at(-1)!.content;
    assert.equal(before, '原文。新的正文。');
    // 同一轮较早生成的快照不能覆盖后来到达的 delta。
    app.inbound({ ...snapshot, eventSequence: 4 });
    assert.equal(app.sessionState.sessionCache.get(sessionId)!.snapshot.messages.at(-1)!.content, before);
    assert.equal(app.rendered.at(-1)!.content, before);
    assert.equal(app.composeState.isGenerating, true);
  } finally { await app.dispose(); }
});

test('终态后迟到的同身份文本在快照前后都不能恢复生成，下一轮仍可输出', async () => {
  const app = await createFrontendTrafficHarness();
  const sessionId = 'late-delta';
  try {
    app.setPeer(() => {});
    app.sessionState.currentSessionId = sessionId;
    const snapshot = { type: 'session_info', sessionId, agent: 'codex', authoritative: true, isRunning: false, complete: true,
      messages: [{ role: 'assistant', messageId: 'finished-answer', content: '已完成', status: 'completed' }] };
    app.inbound({ ...snapshot, eventSequence: 1 });
    app.inbound({ type: 'assistant_completed', sessionId, messageId: 'wire-answer' });
    const late = { type: 'text_delta', sessionId, messageId: 'wire-answer', text: '迟到片段' };
    app.inbound(late);
    assert.equal(app.composeState.isGenerating, false);
    app.inbound({ ...snapshot, eventSequence: 2 });
    app.inbound(late);
    app.inbound({ ...late, messageId: 'finished-answer' });
    assert.equal(app.composeState.isGenerating, false);
    assert.equal(app.sessionState.sessionCache.get(sessionId)?.snapshot.messages.at(-1)?.content, '已完成');
    app.inbound({ ...snapshot, eventSequence: 3, isRunning: true, messages: [...snapshot.messages, { role: 'user', content: '下一轮', clientMessageId: 'next' }] });
    app.inbound({ ...late, messageId: 'next-answer', text: '新的回复' });
    app.inbound({ ...late, messageId: 'finished-answer' });
    app.inbound({ type: 'tool_start', sessionId, messageId: 'finished-answer', toolUseId: 'old', name: '旧工具' });
    app.inbound({ type: 'tool_end', sessionId, messageId: 'finished-answer', toolUseId: 'old', result: '迟到' });
    app.inbound({ type: 'runtime_activity', sessionId, messageId: 'finished-answer', activityId: 'old', status: 'running' });
    assert.equal(app.composeState.isGenerating, true);
    assert.equal(app.sessionState.sessionCache.get(sessionId)?.snapshot.messages.at(-1)?.content, '新的回复');
    assert.equal(app.composeState.activeToolCalls.size, 0);
    assert.deepEqual(app.sessionState.sessionCache.get(sessionId)?.snapshot.messages.at(-1)?.segments?.map(segment => segment.type), ['text']);
  } finally { await app.dispose(); }
});

test('流式重绘保留当前气泡的已答预览', async () => {
  const app = await createFrontendTrafficHarness();
  try {
    const { renderStreamingSegments } = await import('../../src/ui/chat/streaming');
    const bubble = document.createElement('div');
    const preview = document.createElement('div');
    preview.dataset.questionStatus = 'answered-preview';
    preview.dataset.questionBatchId = 'batch';
    bubble.appendChild(preview);
    Object.defineProperty(bubble, 'querySelectorAll', { value: () => [preview] });
    Object.defineProperty(bubble, 'innerHTML', { set: () => {
      (bubble.children as unknown as HTMLElement[]).length = 0;
    } });
    Object.defineProperty(document, 'querySelector', { value: () => bubble });
    renderStreamingSegments([]);
    assert.deepEqual(Array.from(bubble.children), [preview]);
  } finally { await app.dispose(); }
});

test('完成诊断记录视口第一条可见消息，而非按距底部猜测阅读位置', async () => {
  const app = await createFrontendTrafficHarness();
  try {
    const { readCompletionViewport } = await import('../../src/ui/chat/completion-scroll-debug');
    let reads = 0;
    const children = Array.from({ length: 280 }, (_, index) => ({
      dataset: { messageIdentity: `m-${index}` },
      getBoundingClientRect: () => { reads++; return { top: index * 40 - 4005, bottom: index * 40 - 3965 }; },
    }));
    const root = { children, clientTop: 0, clientHeight: 400, scrollTop: 4005, scrollHeight: 11200,
      getBoundingClientRect: () => ({ top: 0 }) } as unknown as HTMLElement;
    const viewport = readCompletionViewport(root);
    assert.equal(viewport?.anchorId, 'm-100');
    assert.equal(viewport?.anchorOffset, -5);
    assert.equal(viewport?.nearBottom, false);
    assert.ok(reads <= 11, '诊断不能逐条读取长会话的布局');
  } finally { await app.dispose(); }
});

test('完成摘要关联终态、重复同步与分批位移，并忽略其他会话', async t => {
  const app = await createFrontendTrafficHarness();
  const debug = await import('../../src/ui/session-debug');
  const previousSettings = debug.getDebugSettings();
  const originalTimeout = globalThis.setTimeout;
  let emit: (() => void) | undefined;
  const log = t.mock.method(console, 'info', () => {});
  const timeout = t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay: number) => {
    if (delay === 5000) {
      emit = callback;
      return originalTimeout(() => {}, 100_000);
    }
    return originalTimeout(callback, delay);
  });
  try {
    const { beginCompletionScrollTrace, recordCompletionScrollStage, recordCompletionBatchWrite } = await import('../../src/ui/chat/completion-scroll-debug');
    debug.applyDebugSettings({ ...previousSettings, scroll: true, sessionReply: true });
    beginCompletionScrollTrace('s', 'event-42', 42);
    recordCompletionScrollStage('s', 'sync-request', { loadRequestId: 'first' });
    recordCompletionScrollStage('s', 'sync-request', { loadRequestId: 'second', replaces: 'first' });
    recordCompletionScrollStage('other', 'unrelated');
    recordCompletionBatchWrite('s', 1, 100, 430, 440, {
      batchIndex: 1, followBottom: true, intentSource: null, distanceBefore: 480, distanceAfter: 0,
    });
    recordCompletionBatchWrite('s', 1, 440, 440, 440, {
      batchIndex: 2, followBottom: false, intentSource: 'wheel_up', distanceBefore: 300, distanceAfter: 300,
    });
    for (let index = 0; index < 40; index++) recordCompletionScrollStage('s', 'sample');
    assert.ok(emit);
    emit();
    const summaries = log.mock.calls.map(call => String(call.arguments[0])).filter(line => line.includes('completion-scroll:summary '));
    assert.equal(summaries.length, 1);
    const summary = JSON.parse(summaries[0].split('completion-scroll:summary ')[1]);
    assert.equal(summary.eventId, 'event-42');
    assert.equal(summary.sessionSeq, 42);
    assert.equal(summary.largestBatchWrite, 10);
    assert.equal(summary.largestBatchShift, 340);
    assert.equal(summary.firstBatchAwayFromBottom.batchIndex, 1);
    assert.equal(summary.firstBatchAwayFromBottom.followBottom, true);
    assert.equal(summary.firstBatchAwayFromBottom.distanceBefore, 480);
    assert.equal(summary.firstBatchAwayFromBottom.distanceAfter, 0);
    assert.equal(summary.firstBatchAwayFromBottom.intentSource, null);
    assert.equal(summary.stages.length, 32);
    assert.equal(summary.stages[2].detail.replaces, 'first');
    assert.equal(summary.stages.some((stage: { phase: string }) => stage.phase === 'unrelated'), false);
  } finally {
    emit?.();
    timeout.mock.restore();
    log.mock.restore();
    debug.applyDebugSettings(previousSettings);
    await app.dispose();
  }
});

test('保留流式正文时，权威问答仍隔开前后工具并可恢复到同一位置', async () => {
  const app = await createFrontendTrafficHarness();
  const sessionId = 'keep-question-position';
  try {
    app.setPeer(() => {});
    app.sessionState.currentSessionId = sessionId;
    const tool = (id: string) => ({ type: 'tool_call', id, name: '读取', done: true });
    const before = tool('before'), after = tool('after');
    const snapshot = (seq: number, segments: unknown[]) => ({ type: 'session_info', sessionId,
      eventSequence: seq, agent: 'codex', authoritative: true, isRunning: true, historyTotal: 1,
      messages: [{ role: 'assistant', status: 'streaming', messageId: 'answer', content: '', segments }] });
    app.inbound(snapshot(1, [before, after]));
    app.composeState.isGenerating = true;
    app.sessionState.currentSessionRunning = true;
    const question = { type: 'question_history', questionBatchId: 'q1', mode: 'blocking', status: 'pending',
      questions: [{ id: 'q', header: '', question: '继续吗？' }] };
    app.inbound(snapshot(2, [before, question]));
    const segments = () => app.sessionState.sessionCache.get(sessionId)?.snapshot.messages.at(-1)?.segments;
    assert.deepEqual(segments()?.map(item => item.type), ['tool_call', 'question_history', 'tool_call']);
    const answered = { ...question, status: 'answered', answers: { q: { values: ['继续'] } } };
    app.inbound(snapshot(3, [before, answered, after]));
    assert.deepEqual(segments()?.[1], answered);
  } finally { await app.dispose(); }
});

test('迟到题面拆开同阶段文字并保留续写，只有正文变化才让 ETag 失效', async () => {
  const app = await createFrontendTrafficHarness();
  const sessionId = 'question-inside-text';
  try {
    const { setSessionCacheValidator, getSessionCacheValidator } = await import('../../src/session/cache');
    app.setPeer(() => {});
    app.sessionState.currentSessionId = sessionId;
    const text = (value: string) => ({ type: 'text', phase: 'final', text: value });
    const snapshot = (seq: number, segments: unknown[], messageId = 'assistant') => ({ type: 'session_info',
      sessionId, agent: 'codex', eventSequence: seq, authoritative: true, isRunning: true, historyTotal: 1,
      messages: [{ role: 'assistant', messageId, status: 'streaming', segments, content: '前文' }] });
    app.inbound(snapshot(1, [text('前文')]));
    app.composeState.isGenerating = true;
    app.sessionState.currentSessionRunning = true;
    app.inbound({ type: 'text_delta', sessionId, phase: 'final', text: '后文及续写' });
    const question = { type: 'question_history', questionBatchId: 'q', mode: 'blocking', status: 'pending',
      questions: [{ id: 'q', header: '', question: '继续吗？' }] };
    const incoming = [text('前文'), question, text('后文')];
    setSessionCacheValidator(sessionId, '"before"');
    assert.equal(getSessionCacheValidator(sessionId), '"before"');
    app.inbound(snapshot(2, incoming));
    const segments = () => app.sessionState.sessionCache.get(sessionId)?.snapshot.messages.at(-1)?.segments;
    assert.deepEqual(segments(), [text('前文'), question, text('后文及续写')]);
    assert.equal(getSessionCacheValidator(sessionId), null);
    const reference = segments();
    setSessionCacheValidator(sessionId, '"after"');
    app.inbound(snapshot(3, incoming));
    app.inbound(snapshot(4, incoming, 'different'));
    assert.equal(segments(), reference);
    assert.equal(getSessionCacheValidator(sessionId), '"after"');

    // 旧版已经把同批题面放到句首，切回时仍要恢复到权威位置。
    app.composeState.isGenerating = false;
    app.inbound(snapshot(5, [question, text('前文后文及续写')]));
    assert.deepEqual(segments(), [question, text('前文后文及续写')]);
    app.composeState.isGenerating = true;
    app.inbound(snapshot(6, incoming));
    assert.deepEqual(segments(), [text('前文'), question, text('后文及续写')]);
  } finally { await app.dispose(); }
});
