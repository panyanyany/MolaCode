// 通过真实消息分发重放两个连续题组，使用合成题面、工具和回答。
async page => {
  const origin = 'http://127.0.0.1:8127';
  const lease = await page.request.post(origin + '/fixture/scenario');
  if (!lease.ok()) throw new Error('问答顺序夹具创建失败');
  const { scenarioId } = await lease.json();
  try {
    await page.goto(origin + '/?session=traffic-session');
    await page.waitForFunction(() => {
      const state = window.SessionTrafficSmoke?.inspect();
      return state?.targetId && !state.loading && state.loadedSessionId === state.sessionId;
    });
    await page.evaluate(async () => {
      const smoke = window.SessionTrafficSmoke;
      const sessionId = smoke.inspect().sessionId, messageId = 'two-questions';
      const timestamp = new Date().toISOString();
      const user = { role: 'user', content: '开始', clientMessageId: 'order-user', timestamp };
      const tools = Array.from({ length: 5 }, (_, i) => ({ type: 'tool_call', id: 'read-' + i, name: 'Read', done: true }));
      const prefix = [{ type: 'text', text: '先检查。' }, ...tools];
      const questions = [{ id: 'q', header: '选择', question: '继续吗？', options: [{ label: '1. 继续', description: '' }] }];
      const history = (id, status) => ({ type: 'question_history', questionBatchId: id, mode: 'blocking', status, questions,
        ...(status === 'answered' ? { answers: { q: { values: ['1. 继续'] } } } : {}) });
      let sequence = 2000;
      const frame = payload => smoke.recoveryFrame({ sessionId, ...payload });
      function snapshot(segments) {
        frame({ type: 'session_info', authoritative: true, replaceMessages: true, agent: 'codex', isRunning: true,
          eventSequence: ++sequence, updated: new Date().toISOString(), historyTotal: 2, historyBuffered: 2, historyPending: false,
          messages: [user, { role: 'assistant', messageId, status: 'streaming', segments,
            content: segments.filter(s => s.type === 'text').map(s => s.text).join(''), timestamp }] });
      }
      const request = (requestId, status) => ({ requestId, status, sessionId, assistantMessageId: messageId, threadId: 'thread',
        turnId: 'turn', itemId: requestId, replyMode: 'native', isBlocking: true, createdAt: timestamp, questions });
      snapshot(prefix);
      frame({ type: 'resume_generating', messageId, runtimeId: 'fixture-runtime', segments: prefix });
      snapshot([...prefix, history('first', 'pending')]);
      frame({ type: 'user_input_state', requests: [request('first', 'pending')] });
      const after = { type: 'tool_call', id: 'after-first', name: 'Read', done: true };
      frame({ type: 'tool_start', messageId, toolUseId: after.id, name: after.name });
      frame({ type: 'user_input_state', requests: [request('first', 'answered')] });
      const answered = [...prefix, history('first', 'answered'), after];
      snapshot(answered);
      for (const text of ['现在', '继续', '处理。']) {
        frame({ type: 'text_delta', messageId, text });
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      frame({ type: 'tool_start', messageId, toolUseId: 'before-second', name: 'Read' });
      const reply = document.querySelector('#streaming-msg .msg-bubble');
      const firstRecord = reply.querySelector('[data-question-batch-id="first"]');
      const followingTool = firstRecord?.nextElementSibling;
      if (followingTool?.id !== 'tool-after-first' || followingTool.nextElementSibling?.dataset.rawText !== '现在继续处理。') {
        throw new Error('第二次快照到达前，实时回答或续写顺序错误');
      }
      frame({ type: 'user_input_state', requests: [request('first', 'answered'), request('second', 'pending')] });
      snapshot([...answered, { type: 'text', text: '现在继续处理。' },
        { type: 'tool_call', id: 'before-second', name: 'Read' }, history('second', 'pending')]);
    });
    const bubble = page.locator('#streaming-msg .msg-bubble');
    await bubble.locator('[data-live-question-batch-id="second"] input[type=radio]').waitFor();
    const order = await bubble.evaluate(node => Array.from(node.children).filter(el => !el.hidden).map(el =>
      el.dataset.questionBatchId || el.dataset.liveQuestionBatchId || el.dataset.rawText
      || (el.classList.contains('tool-group') && el.querySelector('summary')?.textContent.trim())
      || el.id || el.className));
    const expected = ['先检查。', '5 个工具调用', 'first', 'tool-after-first', '现在继续处理。', 'tool-before-second', 'second'];
    if (expected.some((value, i) => !String(order[i]).includes(value))) throw new Error('问答和工具顺序异常 ' + JSON.stringify(order));
    return { firstGroupTools: 5, continuedTextSegments: 1, secondQuestionVisible: true };
  } finally {
    await page.request.post(origin + '/fixture/scenario?finish=' + scenarioId);
  }
}
