import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessage } from '../../src/ui/chat/types';

/** 创建最小 DOM 环境，模拟真实 #streaming-msg 占位、内容切换与会话归属校验。 */
function createDomHarness(initialSessionId: string) {
  let bubbleHtml = '<div class="msg-segment msg-segment-pending"><div class="typing-indicator"></div></div>';
  let renderedSegments: any[] = [];
  const dataset: Record<string, string> = { sessionId: initialSessionId };

  const bubbleEl = {
    get innerHTML() { return bubbleHtml; },
    set innerHTML(value: string) {
      bubbleHtml = value;
      if (!value) renderedSegments = [];
    },
    querySelector(selector: string) {
      if (selector.includes('.tool-call') && renderedSegments.some(s => s?.type === 'tool_call')) return {};
      if (selector.includes('[data-question-batch-id]') && renderedSegments.some(s => s?.type === 'question_history')) return {};
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector.includes('.msg-segment:not(.msg-segment-pending)')) {
        return renderedSegments
          .filter(s => s?.type === 'text')
          .map(s => ({
            dataset: { rawText: s.text || '' },
            textContent: s.text || '',
            querySelector: () => null,
          }));
      }
      return [];
    },
  };

  const streamingEl = {
    id: 'streaming-msg',
    dataset,
    querySelector: (selector: string) => selector === '.msg-bubble' ? bubbleEl : null,
  };

  return {
    streamingEl,
    bubbleEl,
    setRenderedSegments(segments: any[]) {
      renderedSegments = segments;
      bubbleHtml = segments.length > 0 ? '<div class="msg-segment msg-segment-text">rendered</div>' : '';
    },
    resetToLoadingPlaceholder(sessionId = initialSessionId) {
      dataset.sessionId = sessionId;
      renderedSegments = [];
      bubbleHtml = '<div class="msg-segment msg-segment-pending"><div class="typing-indicator"></div></div>';
    },
  };
}

/** 装配统一的最小前端运行时桩，测试真实 handlers -> streaming-recovery-applier -> streaming-reconciler 链路。 */
async function withHandlerHarness(sessionId: string, run: (ctx: {
  dom: ReturnType<typeof createDomHarness>;
  sessionState: any;
  composeState: any;
  handleServerMessage: (msg: any) => any;
  captureMessageHandlerCheckpoint: () => any;
  restoreMessageHandlerCheckpoint: (cp: any) => void;
  streamingRenderScheduler: any;
  renderCalls: any[][];
  counts: {
    scheduledRenders: number;
    flushRenders: number;
    toolStarts: number;
    toolEnds: number;
    startGeneratings: number;
    nextStreamingTurns: number;
  };
}) => Promise<void>) {
  const descriptors = new Map(['document', 'window', 'location', 'localStorage', 'CustomEvent']
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const dom = createDomHarness(sessionId);
  let cleanup = () => {};

  try {
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'http:', host: 'localhost' } });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        readyState: 'loading',
        addEventListener() {},
        dispatchEvent() {},
        querySelectorAll: () => [],
        getElementById: (id: string) => id === 'streaming-msg' ? dom.streamingEl : null,
        querySelector: (selector: string) => selector === '#streaming-msg .msg-bubble' ? dom.bubbleEl : null,
      },
    });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener() {} } });
    Object.defineProperty(globalThis, 'CustomEvent', {
      configurable: true,
      value: class {
        detail: unknown;
        constructor(public type: string, init?: { detail?: unknown }) {
          this.detail = init?.detail;
        }
      },
    });

    const { sessionState, composeState } = await import('../../src/state');
    const {
      setupMessageHandlers,
      handleServerMessage,
      captureMessageHandlerCheckpoint,
      restoreMessageHandlerCheckpoint,
    } = await import('../../src/ws/handlers');
    const { streamingRenderScheduler } = await import('../../src/ui/chat/streaming-render-scheduler');

    const initialCheckpoint = captureMessageHandlerCheckpoint();
    cleanup = () => {
      streamingRenderScheduler.cancel();
      restoreMessageHandlerCheckpoint(initialCheckpoint);
      composeState.activeToolCalls.clear();
      sessionState.sessionCache.clear();
    };

    Object.assign(sessionState, {
      currentSessionId: sessionId,
      currentAgent: 'agy',
      currentSessionRunning: true,
      activeSessionLoad: null,
    });
    Object.assign(composeState, { isGenerating: true, pendingText: '' });
    composeState.activeToolCalls.clear();
    sessionState.sessionCache.clear();
    sessionState.sessionCache.set(sessionId, {
      snapshot: {
        sessionId,
        agent: 'agy',
        isRunning: true,
        updated: '2026-12-08T11:35:00.000Z',
        messages: [
          { role: 'user', content: '上一轮问题', timestamp: '2026-12-08T11:30:00.000Z' },
          { role: 'assistant', content: '', status: 'streaming', segments: [] },
        ],
      },
      version: '2026-12-08T11:35:00.000Z',
      contentAuthority: 'authoritative',
      weight: 100,
      lastUsed: Date.now(),
    } as any);

    const renderCalls: any[][] = [];
    const counts = {
      scheduledRenders: 0,
      flushRenders: 0,
      toolStarts: 0,
      toolEnds: 0,
      startGeneratings: 0,
      nextStreamingTurns: 0,
    };

    setupMessageHandlers({
      sessionState,
      composeState,
      sendBtn: { hidden: true },
      abortBtn: { hidden: false },
      setCurrentSessionRunningState(running: boolean) {
        sessionState.currentSessionRunning = running;
      },
      applySessionSnapshot() {},
      isBlockingSessionLoad: () => false,
      finalizeLoadedSession() {},
      finishSessionSwitch() {},
      clearSessionLoading() {},
      appendError() {},
      openSession() {},
      renderWorkspaceInsights() {},
      renderGitPanel() {},
      updateGitPanelBadge() {},
      updateStreamingAssistantMeta() {},
      markStreamingProcessTextSegments() {},
      appendToolCall() { counts.toolStarts += 1; },
      updateToolCall() { counts.toolEnds += 1; },
      flushRender() { counts.flushRenders += 1; },
      scheduleRender() { counts.scheduledRenders += 1; },
      recordStreamingDeltaMetrics() {},
      renderComposerRunState() {},
      renderStreamingSegments(segments: any[]) {
        renderCalls.push(segments);
        dom.setRenderedSegments(segments);
      },
      startGenerating() {
        counts.startGeneratings += 1;
        composeState.isGenerating = true;
        dom.streamingEl.dataset.sessionId = sessionState.currentSessionId || sessionId;
      },
      startNextStreamingTurn() {
        counts.nextStreamingTurns += 1;
        dom.resetToLoadingPlaceholder(sessionState.currentSessionId || sessionId);
      },
      finishGenerating() {
        composeState.isGenerating = false;
      },
    } as any);

    await run({
      dom,
      sessionState,
      composeState,
      handleServerMessage,
      captureMessageHandlerCheckpoint,
      restoreMessageHandlerCheckpoint,
      streamingRenderScheduler,
      renderCalls,
      counts,
    });
  } finally {
    cleanup();
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

test('复现 fb5257fe 事故：旧回合未收 done 时，新回合断线重连后 HTTP 快照原地补齐、重复 resume 幂等跳过、过期全类型增量拦截、新增量正常续接', async () => {
  const sessionId = 'fb5257fe-repro-session';
  await withHandlerHarness(sessionId, async ({
    dom, composeState, handleServerMessage, captureMessageHandlerCheckpoint,
    restoreMessageHandlerCheckpoint, streamingRenderScheduler, renderCalls, counts,
  }) => {
    let staleTimerFired = false;

    // 步骤 1：旧回合（rt-old）收到过 resume_generating，但随后切后台没收到 ws:done。
    handleServerMessage({
      type: 'resume_generating',
      sessionId,
      runtimeId: 'rt-old',
      streamSeq: 10,
      messageId: 'msg-old',
      segments: [{ type: 'text', text: '旧回合内容' }],
    });
    assert.equal(renderCalls.length, 1);

    // 步骤 2：开启新回合后前端展示空加载占位，同时人为塞入一个待触发的旧渲染定时器与脏 pendingText。
    dom.resetToLoadingPlaceholder(sessionId);
    composeState.pendingText = 'stale-unflushed';
    streamingRenderScheduler.schedule(50, () => {
      staleTimerFired = true;
    });

    // 步骤 3：前台恢复触发 HTTP 权威快照（preserveStreaming === true），携带新回合运行态进展。
    const newTurnSegments = [
      { type: 'text', text: '新回合已生成 1948 字正文' },
      { type: 'tool_call', id: 'tool-28', name: 'ReadFile', input: { path: 'a.ts' }, result: 'ok', done: true },
    ];
    handleServerMessage({
      type: 'session_info',
      sessionId,
      authoritative: true,
      isRunning: true,
      updated: '2026-12-08T11:44:27.000Z',
      eventSequence: 42,
      historyTotal: 2,
      historyBuffered: 2,
      historyPending: false,
      messages: [
        { role: 'user', content: '新问题', timestamp: '2026-12-08T11:35:34.000Z' },
        {
          role: 'assistant',
          status: 'streaming',
          messageId: 'msg-new',
          runtimeId: 'rt-new',
          streamSeq: 31,
          content: '新回合已生成 1948 字正文',
          segments: newTurnSegments,
          toolCalls: [{ id: 'tool-28', name: 'ReadFile', input: { path: 'a.ts' }, result: 'ok', done: true }],
        },
      ],
    });

    assert.equal(renderCalls.length, 2);
    assert.equal(renderCalls[1].length, 2);
    assert.equal(composeState.pendingText, '');
    assert.equal(composeState.activeToolCalls.get('tool-28')?.id, 'tool-28');
    assert.equal(dom.streamingEl.dataset.assistantMessageId, 'msg-new');

    await new Promise(resolve => setTimeout(resolve, 70));
    assert.equal(staleTimerFired, false);

    // 步骤 4：同版本 resume_generating (rt-new, 31) -> 幂等忽略。
    handleServerMessage({
      type: 'resume_generating',
      sessionId,
      runtimeId: 'rt-new',
      streamSeq: 31,
      messageId: 'msg-new',
      segments: newTurnSegments,
    });
    assert.equal(renderCalls.length, 2);

    // 步骤 5：迟到的旧 text_delta / tool_start / tool_end / runtime_activity 全部被拦截。
    handleServerMessage({ type: 'text_delta', sessionId, runtimeId: 'rt-new', streamSeq: 30, messageId: 'msg-new', text: '旧文字' });
    handleServerMessage({ type: 'tool_start', sessionId, runtimeId: 'rt-new', streamSeq: 30, toolUseId: 'tool-old', name: 'Bash', input: {} });
    handleServerMessage({ type: 'tool_end', sessionId, runtimeId: 'rt-new', streamSeq: 31, toolUseId: 'tool-28', result: 'stale' });
    handleServerMessage({ type: 'runtime_activity', sessionId, runtimeId: 'rt-new', streamSeq: 31, activityId: 'act-old', title: 'stale', status: 'running' });
    assert.equal(composeState.pendingText, '');
    assert.equal(counts.scheduledRenders, 0);
    assert.equal(counts.toolStarts, 0);
    assert.equal(counts.toolEnds, 0);
    assert.equal(renderCalls.length, 2);

    // 步骤 6：新增量帧 (rt-new, 32) -> 正常放行。
    handleServerMessage({ type: 'text_delta', sessionId, runtimeId: 'rt-new', streamSeq: 32, messageId: 'msg-new', text: '继续输出的新文字' });
    assert.equal(composeState.pendingText, '继续输出的新文字');
    assert.equal(counts.scheduledRenders, 1);

    // 步骤 7：更高版本 resume_generating (rt-new, 35) -> 单调前推原地刷新。
    handleServerMessage({
      type: 'resume_generating',
      sessionId,
      runtimeId: 'rt-new',
      streamSeq: 35,
      messageId: 'msg-new',
      segments: [{ type: 'text', text: '最新到 35 的完整文本' }],
    });
    assert.equal(renderCalls.length, 3);
    assert.equal(composeState.pendingText, '');

    // 步骤 8：检查点序列化含 streamingCursors，且兼容恢复旧录制。
    const cp = captureMessageHandlerCheckpoint();
    assert.deepEqual(cp.streamingCursors, [[sessionId, { runtimeId: 'rt-new', streamSeq: 35 }]]);
    restoreMessageHandlerCheckpoint({
      ...cp,
      streamingCursors: undefined,
      resumedSessionIds: [sessionId],
      resumedRuntimeIds: [[sessionId, 'rt-old']],
    });
    assert.deepEqual(captureMessageHandlerCheckpoint().streamingCursors, []);
  });
});

test('首字前空 resume_generating 保留加载占位动画，不清空 bubble 也不调用空 flushRender（F-02）', async () => {
  const sessionId = 'empty-resume-session';
  await withHandlerHarness(sessionId, async ({ dom, handleServerMessage, renderCalls, counts }) => {
    const beforeHtml = dom.bubbleEl.innerHTML;
    assert.ok(beforeHtml.includes('msg-segment-pending'));

    handleServerMessage({
      type: 'resume_generating',
      sessionId,
      runtimeId: 'rt-empty',
      streamSeq: 0,
      messageId: 'msg-empty',
      text: '',
      segments: [],
      toolCalls: [],
    });

    assert.equal(dom.bubbleEl.innerHTML, beforeHtml);
    assert.equal(counts.flushRenders, 0);
    assert.equal(renderCalls.length, 0);
    assert.equal(dom.streamingEl.dataset.assistantMessageId, 'msg-empty');
  });
});

test('并行 focus_session + 在途 HTTP 快照竞态：跳号 delta 先到不阻挡较早完整快照补齐前缀（F-01）', async () => {
  const sessionId = 'race-prefix-session';
  await withHandlerHarness(sessionId, async ({ dom, composeState, handleServerMessage, renderCalls }) => {
    // 1) 重连瞬间 WS 先推来跳号增量 (rt-race, streamSeq=32)。
    handleServerMessage({
      type: 'text_delta',
      sessionId,
      runtimeId: 'rt-race',
      streamSeq: 32,
      messageId: 'msg-race',
      text: '尾巴字',
    });
    dom.setRenderedSegments([{ type: 'text', text: '尾巴字' }]);

    // 2) 在途 HTTP 快照 (rt-race, streamSeq=31) 抵达，必须命中 missing_prefix 补齐 1..31 前缀！
    handleServerMessage({
      type: 'session_info',
      sessionId,
      authoritative: true,
      isRunning: true,
      updated: '2026-12-08T12:00:00.000Z',
      eventSequence: 10,
      historyTotal: 2,
      historyBuffered: 2,
      historyPending: false,
      messages: [
        { role: 'user', content: '问题', timestamp: '2026-12-08T11:59:00.000Z' },
        {
          role: 'assistant',
          status: 'streaming',
          messageId: 'msg-race',
          runtimeId: 'rt-race',
          streamSeq: 31,
          content: '完整 1..31 前缀',
          segments: [{ type: 'text', text: '完整 1..31 前缀' }],
        },
      ],
    });
    assert.equal(renderCalls.length, 1);
    assert.equal(renderCalls[0][0].text, '完整 1..31 前缀');
    assert.equal(composeState.pendingText, '');

    // 3) 重复 31 被忽略，后续 33 正常续接。
    handleServerMessage({
      type: 'resume_generating',
      sessionId,
      runtimeId: 'rt-race',
      streamSeq: 31,
      messageId: 'msg-race',
      segments: [{ type: 'text', text: '完整 1..31 前缀' }],
    });
    assert.equal(renderCalls.length, 1);
    handleServerMessage({
      type: 'text_delta',
      sessionId,
      runtimeId: 'rt-race',
      streamSeq: 33,
      messageId: 'msg-race',
      text: '新增量',
    });
    assert.equal(composeState.pendingText, '新增量');
  });
});

test('Codex 多子回合 codex_turn_boundary 后对账仅渲染 Turn 2 切片，不重复写回 Turn 1（F-05）', async () => {
  const sessionId = 'codex-multi-turn-session';
  await withHandlerHarness(sessionId, async ({ handleServerMessage, renderCalls, counts, sessionState }) => {
    handleServerMessage({
      type: 'resume_generating',
      sessionId,
      runtimeId: 'rt-codex',
      streamSeq: 2,
      messageId: 'msg-codex',
      segments: [
        { type: 'text', text: 'Turn 1 文本' },
        { type: 'tool_call', id: 't1-tool', name: 'ReadFile', input: {}, result: 'ok', done: true },
      ],
    });
    assert.equal(renderCalls.length, 1);

    // 服务端触发子回合边界（Turn 2 从第 2 个分段开始）
    handleServerMessage({
      type: 'codex_turn_boundary',
      sessionId,
      runtimeId: 'rt-codex',
      turnSegmentStart: 2,
    });
    assert.equal(counts.nextStreamingTurns, 1);
    const cached = sessionState.sessionCache.get(sessionId).snapshot.messages;
    assert.equal(cached.at(-2).status, 'completed');
    assert.equal(cached.at(-2).messageId, undefined);
    assert.equal(cached.at(-1).messageId, 'msg-codex');
    const { rememberTerminalMessages } = await import('../../src/ws/handlers');
    rememberTerminalMessages(sessionId, cached);
    handleServerMessage({ type: 'text_delta', sessionId, runtimeId: 'rt-codex',
      streamSeq: 3, messageId: 'msg-codex', text: 'Turn 2' });
    assert.match(sessionState.sessionCache.get(sessionId).snapshot.messages.at(-1).content, /Turn 2/);

    // 随后同 runtimeId 快照携整份 3 个分段抵达 -> 仅把第 3 段（Turn 2）写入 Turn 2 气泡！
    handleServerMessage({
      type: 'session_info',
      sessionId,
      authoritative: true,
      isRunning: true,
      updated: '2026-12-08T12:01:00.000Z',
      eventSequence: 20,
      historyTotal: 2,
      historyBuffered: 2,
      historyPending: false,
      messages: [
        { role: 'user', content: '多轮任务', timestamp: '2026-12-08T12:00:00.000Z' },
        {
          role: 'assistant',
          status: 'streaming',
          messageId: 'msg-codex',
          runtimeId: 'rt-codex',
          streamSeq: 5,
          content: 'Turn 1 文本Turn 2 新内容',
          segments: [
            { type: 'text', text: 'Turn 1 文本' },
            { type: 'tool_call', id: 't1-tool', name: 'ReadFile', input: {}, result: 'ok', done: true },
            { type: 'text', text: 'Turn 2 新内容' },
          ],
        },
      ],
    });
    assert.equal(renderCalls.length, 2);
    assert.deepEqual(renderCalls[1], [{ type: 'text', text: 'Turn 2 新内容' }]);
  });
});

test('跨会话 #streaming-msg 归属校验与非当前会话终态/清空游标清理（F-06）', async () => {
  const sessionId = 'active-session';
  await withHandlerHarness(sessionId, async ({
    dom, handleServerMessage, captureMessageHandlerCheckpoint, counts, renderCalls,
  }) => {
    // 1) 遗留的 #streaming-msg 属于另一会话，且内含内容 -> 对当前会话必须判定为未挂载，重新 startGenerating 并渲染！
    dom.streamingEl.dataset.sessionId = 'stale-other-session';
    dom.setRenderedSegments([{ type: 'text', text: '其他会话残留内容' }]);
    handleServerMessage({
      type: 'resume_generating',
      sessionId,
      runtimeId: 'rt-active',
      streamSeq: 4,
      messageId: 'msg-active',
      segments: [{ type: 'text', text: '当前会话恢复正文' }],
    });
    assert.equal(counts.startGeneratings, 1);
    assert.equal(renderCalls.length, 1);
    assert.equal(dom.streamingEl.dataset.sessionId, sessionId);

    // 2) 非当前会话收到 session_cleared / 后台非运行快照 -> 清理对应会话游标而不影响当前会话。
    handleServerMessage({
      type: 'session_info',
      sessionId: 'bg-session',
      authoritative: true,
      isRunning: false,
      updated: '2026-12-08T12:02:00.000Z',
      eventSequence: 3,
      historyTotal: 1,
      historyBuffered: 1,
      historyPending: false,
      messages: [{ role: 'assistant', status: 'completed', content: '后台完成' }],
    });
    handleServerMessage({ type: 'session_cleared', sessionId });
    assert.deepEqual(captureMessageHandlerCheckpoint().streamingCursors, []);
  });
});

test('重连恢复补回助手消息与运行条目身份，使多子回合终态首段复用活气泡行键', async () => {
  const sessionId = 'recovered-assistant-identity-session';
  await withHandlerHarness(sessionId, async ({ dom, sessionState, handleServerMessage }) => {
    const runtimeId = 'rt-recovered';
    const messageId = 'msg-before-reconnect';
    const assistantItemId = `${runtimeId}:assistant`;

    // 假定 assistant_started 已在断线期间丢失，resume_generating 是恢复身份的唯一来源。
    handleServerMessage({
      type: 'resume_generating',
      sessionId,
      runtimeId,
      streamSeq: 12,
      messageId,
      assistantItemId,
      segments: [{ type: 'text', text: '第一子回合正文' }],
    });

    assert.equal(dom.streamingEl.dataset.assistantMessageId, messageId);
    assert.equal(dom.streamingEl.dataset.assistantItemId, assistantItemId);
    const cached = sessionState.sessionCache.get(sessionId)?.snapshot.messages.at(-1);
    assert.equal(cached?.messageId, messageId);
    assert.equal(cached?.assistantItemId, assistantItemId);

    // 用恢复后的活气泡作为虚拟实时行，模拟服务端终态将同一运行条目拆成多个助手消息。
    const { VirtualLiveRows } = await import('../../src/ui/chat/virtual-live-rows');
    const rows = new VirtualLiveRows();
    const earlierLiveEl = { dataset: { assistantItemId } } as unknown as HTMLElement;
    const earlierLiveKey = rows.insert(earlierLiveEl);
    const resumedLiveKey = rows.insert(dom.streamingEl as unknown as HTMLElement);
    const previous = [
      { role: 'user', clientMessageId: 'client-request', content: '请求', timestamp: '2026-12-18T10:00:00.000Z' },
      { role: 'assistant', messageId: 'msg-earlier-turn', assistantItemId, content: '前一子回合正文', status: 'streaming' },
      { role: 'assistant', messageId, assistantItemId, content: '第一子回合正文', status: 'streaming' },
    ] as ChatMessage[];
    const incoming = [
      previous[0],
      { role: 'assistant', messageId: 'terminal-part-1', assistantItemId: `${assistantItemId}:0`, content: '第一子回合正文', status: 'completed' },
      { role: 'assistant', messageId: 'terminal-part-2', assistantItemId: `${assistantItemId}:1`, content: '第二子回合正文', status: 'completed' },
    ] as ChatMessage[];

    const keys = rows.reconcile(previous, ['request-row', earlierLiveKey, resumedLiveKey], incoming);
    assert.equal(keys[1], earlierLiveKey, '终态前段必须复用原活气泡行键');
    assert.equal(keys[2], resumedLiveKey, '终态末段必须复用重连恢复后的活气泡行键');
  });
});
