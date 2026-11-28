// 合成旧大工具轨迹 + 近期短消息：验证真实 App 的首屏预算、加载期间分页互斥和后续完整恢复。
async (page) => {
  const control = page, lease = await control.request.post('http://127.0.0.1:8127/fixture/scenario');
  if (!lease.ok()) throw new Error('首屏预算场景创建失败');
  const { scenarioId } = await lease.json();
  let context;
  try {
    context = await control.context().browser().newContext(); page = await context.newPage();
    const assert = (value, message) => { if (!value) throw new Error(message); };
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto('http://127.0.0.1:8127/?session=traffic-session');
    await page.waitForFunction(() => { const s = SessionTrafficSmoke.inspect(); return s.targetId && !s.loading && !s.initialPending; });
    await control.request.post('http://127.0.0.1:8127/fixture/tool-mode?latest=1');
    const responsePromise = page.waitForResponse(r => r.url().includes('/api/sessions/traffic-other/snapshot'));
    await page.evaluate(() => SessionTrafficSmoke.navigate('traffic-other'));
    const response = await responsePromise, payload = await response.json();
    const waitReady = () => page.waitForFunction(() => { const s = SessionTrafficSmoke.inspect();
      return s.sessionId === 'traffic-other' && !s.loading && s.messages?.at(-1)?.content === '近期完整合成消息 5'; });
    await waitReady();
    assert(payload.snapshot.messages.length === 6 && payload.snapshot.historyTotal === 20, '首屏窗口或总数错误');
    assert((await response.body()).byteLength < 50_000, '旧大轨迹仍挤占首屏');
    assert(await page.locator('.tool-group').count() === 0, '首屏提前绘制旧工具组');
    await page.evaluate(() => SessionTrafficSmoke.navigate('traffic-session'));
    await page.waitForFunction(() => SessionTrafficSmoke.inspect().sessionId === 'traffic-session' && !SessionTrafficSmoke.inspect().loading);
    await control.request.post('http://127.0.0.1:8127/fixture/tool-mode?latest=1&snapshotDelay=2000');
    await page.evaluate(() => SessionTrafficSmoke.navigate('traffic-other'));
    await page.waitForFunction(() => SessionTrafficSmoke.inspect().sessionId === 'traffic-other' && SessionTrafficSmoke.inspect().loading);
    // 模拟顶部观察器已确认的用户滚动事件；生产生命周期负责决定是否允许发送分页。
    const topVisible = () => page.evaluate(() => {
      document.getElementById('messages').scrollTop = 0;
      document.dispatchEvent(new CustomEvent('webcoding-history-top-visible', { detail: { source: 'synthetic-user-scroll' } }));
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await topVisible();
    const before = await (await control.request.get('http://127.0.0.1:8127/fixture/tool-state')).json();
    assert(before.historyRequests.length === 0, '权威首屏未完成时已并发请求旧历史');
    await waitReady();
    await topVisible();
    await page.waitForFunction(() => SessionTrafficSmoke.inspect().messages?.length === 20);
    const state = await (await control.request.get('http://127.0.0.1:8127/fixture/tool-state')).json();
    assert(state.historyRequests.length === 1, '加载完成后的历史请求没有正确恢复');
    assert(state.historyRequests[0].loadedCount === 6 && state.historyRequests[0].loadedAnchor === 'synthetic-latest-0', '分页边界错误');
    const messages = await page.evaluate(() => SessionTrafficSmoke.inspect().messages);
    assert(messages[13].toolCalls.length === 6741 && messages[19].content === '近期完整合成消息 5', '补历史丢失工具或最新消息');
    assert(new Set(messages.map(m => m.clientMessageId || m.messageId)).size === 20, '补历史产生重复消息');
    assert(errors.length === 0, `浏览器未捕获异常：${errors}`);
    return { firstScreenBytes: (await response.body()).byteLength, firstScreenMessages: 6,
      blockedHistoryDuringSnapshot: true, restoredMessages: 20, preservedTools: 6741 };
  } finally {
    try { await context?.close(); } finally {
      if (!(await control.request.post(`http://127.0.0.1:8127/fixture/scenario?finish=${scenarioId}`)).ok()) throw new Error('首屏预算场景清理失败');
    }
  }
}
