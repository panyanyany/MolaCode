// 真实 App 和快照入口，检验切换拒绝、历史复用与应用后挂载。
async (control) => {
  const lease = await control.request.post('http://127.0.0.1:8127/fixture/scenario');
  if (!lease.ok()) throw new Error('问答挂载夹具创建失败');
  const { scenarioId } = await lease.json();
  const context = await control.context().browser().newContext();
  try {
    const page = await context.newPage();
    const sent = [];
    page.on('websocket', ws => ws.on('framesent', frame => {
      if (typeof frame.payload !== 'string') return;
      const message = JSON.parse(frame.payload);
      if (message.type === 'answer_user_input') sent.push(message);
    }));
    await page.goto('http://127.0.0.1:8127/?session=traffic-session');
    await page.waitForFunction(() => {
      const state = window.SessionTrafficSmoke?.inspect();
      return state?.targetId && !state.loading && state.loadedSessionId === state.sessionId;
    });
    const { terminal, ...result } = await page.evaluate(() => {
      const smoke = window.SessionTrafficSmoke;
      const sessionId = smoke.inspect().sessionId;
      const messageId = 'current-assistant';
      const requestId = 'fixture-blocking-request';
      const timestamp = new Date().toISOString();
      const questions = [{ id: 'q', header: '确认', question: '继续吗？', options: [{ label: '继续', description: '' }] }];
      const questionSegment = { type: 'question_history', questionBatchId: requestId, mode: 'blocking', status: 'pending', questions };
      const user = { role: 'user', content: '准备', clientMessageId: 'user-mount-test', timestamp };
      let eventSequence = 1000;
      function snapshot(isRunning, messages) {
        return { type: 'session_info', sessionId, authoritative: true, replaceMessages: true, isRunning,
          eventSequence: ++eventSequence, agent: 'codex', updated: new Date().toISOString(), messages, historyBuffered: messages.length,
          historyTotal: messages.length, historyPending: false };
      }
      const runningMessage = { role: 'assistant', status: 'streaming',
        content: '', messageId, segments: [questionSegment] };
      const running = () => snapshot(true, [user, runningMessage]);
      const historical = suffix => snapshot(false, [user, {
        role: 'assistant', content: `旧回复 ${suffix}`, timestamp, status: 'completed',
      }]);
      const stream = () => document.getElementById('streaming-msg');
      smoke.recoveryFrame(snapshot(false, [user]));
      smoke.startStaleStreaming();
      smoke.startFreshStreaming();
      const fresh = stream();
      // 从仅有用户消息的缓存接收文本，生成尚无 ID 的助手记录。
      smoke.recoveryFrame({ type: 'text_delta', sessionId, text: '后文' });
      const rejected = smoke.questionSnapshotDuringSwitch(running());
      const rejectedUnchanged = rejected?.outcome === 'rejected' && !stream()?.dataset.assistantMessageId;

      smoke.recoveryFrame(running());
      const freshRepaired = stream() === fresh && stream()?.dataset.assistantMessageId === messageId;

      smoke.recoveryFrame({ type: 'tool_start', sessionId, messageId, toolUseId: 'next-tool', name: 'Read' });
      const cachedSegments = smoke.inspect().messages.at(-1).segments;
      const recoveredOrder = cachedSegments[0]?.questionBatchId === requestId
        && cachedSegments[1]?.text === '后文' && cachedSegments[2]?.id === 'next-tool'
        && !!stream()?.querySelector('[data-question-batch-id] ~ #tool-next-tool');

      // 已完成的旧回复不可接管，即使末条没有 ID，也只能另开一行。
      smoke.recoveryFrame(historical('已完成'));
      const completed = document.querySelector('#messages .msg.assistant');
      smoke.startStaleStreaming();
      const completedPreserved = completed?.isConnected && completed.textContent.includes('旧回复 已完成')
        && stream() !== completed && stream()?.dataset.freshStreamingPlaceholder === 'true';

      // 只有同会话仍在运行的旧记录可以原位续写。它不是本端新建占位，禁止补绑别的回复 ID。
      smoke.recoveryFrame(historical('清理占位'));
      smoke.recoveryFrame(snapshot(true, [user, {
        role: 'assistant', content: '旧回复 续写', timestamp, status: 'streaming',
      }]));
      const legacy = document.querySelector('#messages .msg.assistant');
      smoke.startStaleStreaming();
      const adopted = stream();
      const adoptedLegacy = adopted === legacy && adopted?.textContent.includes('旧回复 续写')
        && !adopted.dataset.freshStreamingPlaceholder;
      smoke.recoveryFrame(running());
      const legacyUnchanged = stream() === adopted && !adopted?.dataset.assistantMessageId;

      smoke.recoveryFrame(historical('应用前'));
      smoke.recoveryFrame({ type: 'user_input_state', sessionId, requests: [{
        sessionId, requestId, assistantMessageId: messageId, threadId: 'fixture-thread', turnId: 'fixture-turn',
        itemId: 'fixture-item', replyMode: 'native', isBlocking: true, status: 'pending', createdAt: timestamp, questions,
      }] });
      const wasAbsent = !stream();
      let appliedPlaceholder = false;
      document.addEventListener('webcoding-session-snapshot-applied', () => {
        appliedPlaceholder = stream()?.dataset.assistantMessageId === messageId;
      }, { once: true });
      smoke.recoveryFrame(running());
      const mountedAfterApply = wasAbsent && appliedPlaceholder
        && !!stream()?.querySelector('[data-live-question-batch-id]');
      const ended = snapshot(false, [user, { ...runningMessage, status: 'completed',
        segments: [{ ...questionSegment, status: 'stopped' }] }]);
      return { rejectedUnchanged, freshRepaired, recoveredOrder, completedPreserved, adoptedLegacy, legacyUnchanged, mountedAfterApply, terminal: ended };
    });
    for (const [key, passed] of Object.entries(result)) {
      if (!passed) throw new Error(`快照问答挂载验证失败：${key} ${JSON.stringify(result)}`);
    }
    const card = page.locator('#streaming-msg .user-input-card');
    await card.getByRole('radio', { name: '继续' }).check();
    await card.getByRole('button', { name: '提交回答' }).click();
    await card.getByText('答案已发送，等待 Agent 确认').waitFor();
    if (sent.length !== 1 || sent[0].requestId !== 'fixture-blocking-request'
      || sent[0].answers.q.answers[0] !== '继续') throw new Error('回答没有通过正式 WebSocket 发出');
    await page.evaluate(frame => {
      window.SessionTrafficSmoke.recoveryFrame({ type: 'user_input_state', sessionId: frame.sessionId, requests: [] });
      window.SessionTrafficSmoke.recoveryFrame(frame);
    }, terminal);
    await page.locator('[data-question-status="stopped"]').getByText('继续吗？').waitFor();
    if (await card.count()) throw new Error('终态仍残留活卡片');
    return { ...result, explicitAnswerSent: true, stoppedHistoryVisible: true };
  } finally {
    await context.close();
    const finished = await control.request.post(`http://127.0.0.1:8127/fixture/scenario?finish=${scenarioId}`);
    if (!finished.ok()) throw new Error('问答挂载夹具清理失败');
  }
}
