// 生产 App、真实气泡 DOM 与实际流式绘制；只在隔离 8127 站点注入协议事实。
async (page) => {
  // 每个入口自动建立独立上下文和夹具状态；失败也释放租约，不能污染下一组固定预期。
  const control = page, lease = await control.request.post('http://127.0.0.1:8127/fixture/scenario');
  if (!lease.ok()) throw new Error('气泡恢复夹具创建失败');
  const { scenarioId } = await lease.json();
  let context;
  try {
  context = await control.context().browser().newContext();
  page = await context.newPage();
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto('http://127.0.0.1:8127/?session=traffic-session');
  await page.waitForFunction(() => { const state = window.SessionTrafficSmoke?.inspect();
    return state?.targetId && !state.loading && !state.initialPending && state.loadedSessionId === state.sessionId; });
  await page.evaluate(() => SessionTrafficSmoke.open('traffic-session'));
  await page.waitForFunction(() => !SessionTrafficSmoke.inspect().loading && SessionTrafficSmoke.inspect().sessionId === 'traffic-session');
  const snapshot = {
    type: 'session_info', sessionId: 'traffic-session', agent: 'codex', authoritative: true,
    isRunning: true, complete: true, historyPending: false, updated: '2026-11-12T16:28:04Z',
    messages: [
      { role: 'user', clientMessageId: 'old-question', content: '上一轮问题' },
      { role: 'assistant', messageId: 'old-answer', timestamp: '2026-11-12T16:26:14Z', content: '上一轮回复', status: 'completed' },
      { role: 'user', clientMessageId: 'missing-question', content: '有足够证据修复了吗' },
      { role: 'assistant', messageId: 'current-answer', timestamp: '2026-11-12T16:28:04Z', content: '开始诊断。', status: 'streaming',
        segments: [{ type: 'text', text: '开始诊断。', phase: 'final' }] },
    ],
  };
  await page.evaluate(snapshot => {
    SessionTrafficSmoke.recoveryFrame({ ...snapshot, eventSequence: 100, isRunning: false, messages: snapshot.messages.slice(0, 2) });
    SessionTrafficSmoke.startStaleStreaming();
    SessionTrafficSmoke.recoveryFrame({ ...snapshot, eventSequence: 101 });
    SessionTrafficSmoke.recoveryFrame({ type: 'text_delta', sessionId: snapshot.sessionId, text: '后续正文。', phase: 'final' });
  }, snapshot);
  await page.waitForFunction(() => document.querySelector('[data-message-identity="missing-question"]')
    && document.getElementById('messages').textContent.includes('开始诊断。后续正文。'));
  assert(await page.locator('#messages .msg.user').count() === 2, '恢复遗漏或重复用户气泡');
  assert(await page.locator('#messages .msg.assistant').count() === 2, '恢复合并了两轮回复');
  assert(await page.locator('#messages').getAttribute('data-render-complete') === 'true', '单批渲染未标记完成');
  // 缓存已有但 DOM 丢失时也应自愈；恢复事实包含服务端当前完整正文。
  snapshot.messages[3].content = '开始诊断。后续正文。';
  snapshot.messages[3].segments[0].text = snapshot.messages[3].content;
  await page.evaluate(snapshot => {
    document.querySelector('[data-message-identity="missing-question"]').remove();
    SessionTrafficSmoke.recoveryFrame({ ...snapshot, eventSequence: 102 });
    // 正文/指纹完全相同的恢复包仍须修复真实 DOM 缺口，不能被等价跳过挡住。
    document.querySelector('[data-message-identity="missing-question"]').remove();
    SessionTrafficSmoke.recoveryFrame({ ...snapshot, eventSequence: 103 });
    SessionTrafficSmoke.recoveryFrame({ type: 'text_delta', sessionId: snapshot.sessionId, text: '最新片段。', phase: 'final' });
    // 同一运行中气泡、用户身份齐全时，延迟的较短快照不能覆盖 delta。
    SessionTrafficSmoke.recoveryFrame({ ...snapshot, eventSequence: 104 });
  }, snapshot);
  await page.waitForFunction(() => document.querySelector('[data-message-identity="missing-question"]')
    && document.getElementById('messages').textContent.includes('开始诊断。后续正文。最新片段。'));
  const state = await page.evaluate(() => SessionTrafficSmoke.inspect());
  assert(state.messages.filter(message => message.clientMessageId === 'missing-question').length === 1, '缓存未补齐或重复');
  assert(state.messages.find(message => message.messageId === 'old-answer').content === '上一轮回复', '旧回复被覆盖');
  assert(state.messages.find(message => message.messageId === 'current-answer').content === '开始诊断。后续正文。最新片段。', '流式正文回退');
  assert(pageErrors.length === 0, `未捕获异常：${pageErrors.join(',')}`);
  return { missingBubbleRecovered: true, cacheDomGapRecovered: true, distinctAssistantBubbles: true, streamingPrefixPreserved: true };
  } finally {
    try { await context?.close(); }
    finally {
      const finished = await control.request.post(`http://127.0.0.1:8127/fixture/scenario?finish=${scenarioId}`);
      if (!finished.ok()) throw new Error('气泡恢复夹具清理失败');
    }
  }
}
