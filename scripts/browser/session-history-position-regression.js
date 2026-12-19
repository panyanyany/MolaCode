// 真实 App、虚拟消息列表与 WebSocket 分页：覆盖不足一屏、阅读锚点、用户意图及磁盘缓存复用。
async (page) => {
  const origin = 'http://127.0.0.1:8127';
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  let snapshotRequests = 0, focusResolve;
  const historyProgress = { initial: null, page: null };
  let initialSnapshotResolve;
  const initialSnapshot = new Promise(resolve => { initialSnapshotResolve = resolve; });
  let focusPromise = new Promise(resolve => { focusResolve = resolve; });
  page.on('request', request => { if (/\/api\/sessions\/traffic-other\/snapshot/.test(request.url())) snapshotRequests++; });
  page.on('response', async response => {
    if (!/\/api\/sessions\/traffic-other\/snapshot/.test(response.url())) return;
    try {
      const body = await response.json();
      if (body?.snapshot?.historyTotal === 118) {
        historyProgress.initial = body.snapshot;
        initialSnapshotResolve(body.snapshot);
      }
    } catch { /* 忽略非 JSON 或已消费的响应 */ }
  });
  page.on('websocket', socket => socket.on('framereceived', frame => {
    try {
      const packet = JSON.parse(frame.payload);
      if (packet.sessionId !== 'traffic-other') return;
      if (packet.type === 'session_info' && packet.historyPending) historyProgress.initial = packet;
      if (packet.type === 'session_history_chunk') historyProgress.page = packet;
    } catch { /* 忽略非 JSON 帧 */ }
  }));
  page.on('console', message => {
    const text = message.text(); const marker = 'session-cache:focus-complete ';
    const index = text.indexOf(marker);
    if (index < 0) return;
    try { const detail = JSON.parse(text.slice(index + marker.length)); if (detail.sessionId === 'traffic-other') focusResolve(detail); } catch { /* 非 JSON 调试行忽略 */ }
  });
  const root = page.locator('#messages');
  const state = async () => (await page.request.get(`${origin}/fixture/history-position-state`)).json();
  const waitLoaded = async expected => page.waitForFunction(expected => {
    const state = window.SessionTrafficSmoke?.inspect();
    return state?.loadedSessionId === 'traffic-other' && !state.loading
      && Number(document.getElementById('messages')?.dataset.renderMessageCount) === expected;
  }, expected, { timeout: 15000 });
  const waitRendered = () => page.waitForFunction(() => document.getElementById('messages')?.dataset.renderComplete === 'true');
  const point = async () => root.evaluate(element => {
    const top = element.getBoundingClientRect().top + element.clientTop;
    const row = Array.from(element.querySelectorAll('.messages-virtual-item'))
      .sort((a, b) => Number(a.dataset.index || 0) - Number(b.dataset.index || 0))
      .find(candidate => candidate.getBoundingClientRect().bottom > top);
    const msg = row?.querySelector('.msg');
    return { id: msg?.dataset.messageIdentity || msg?.dataset.assistantMessageId || null,
      offset: row ? Math.round(row.getBoundingClientRect().top - top) : null };
  });
  const wheel = async delta => {
    const box = await root.boundingBox();
    await page.mouse.move(box.x + Math.min(40, box.width / 2), box.y + box.height / 2);
    await page.mouse.wheel(0, delta);
  };
  const seed = async (mode, delay = 0, target = 'traffic-other') => {
    const response = await page.request.post(`${origin}/fixture/history-position?mode=${mode}&delay=${delay}&target=${target}`);
    assert(response.ok(), `合成会话准备失败：${mode}`);
  };
  // 在测试进程显式等待异步结果，不能把异步谓词的 Promise 当成已匹配的页面条件。
  const waitState = async (matches, label) => {
    const deadline = Date.now() + 8000;
    let sample;
    do {
      sample = await state();
      if (matches(sample)) return;
      await page.waitForTimeout(40);
    } while (Date.now() < deadline);
    throw new Error(`${label}超时，最后状态 ${JSON.stringify(sample)}`);
  };
  const waitRequest = (id, count) => waitState(sample => sample.requests.some(request =>
    request.sessionId === id && request.loadedCount === count), `等待 ${id} 从 ${count} 条继续分页`);

  // 给异步测量和跨帧已读检查留出稳定的视口，期间不轮询服务端。
  const waitStable = (frames = 4) => root.evaluate(async (element, frames) => {
    let previous = '', stable = 0;
    const deadline = performance.now() + 8000;
    while (stable < frames) {
      if (performance.now() > deadline) throw new Error('消息视口未稳定');
      await new Promise(resolve => requestAnimationFrame(resolve));
      const sample = [element.scrollTop, element.scrollHeight, element.clientHeight,
        element.dataset.renderMessageCount, element.dataset.renderComplete].join('/');
      stable = sample === previous ? stable + 1 : 0;
      previous = sample;
    }
  }, frames);

  await page.addInitScript(() => {
    let visible = 'visible', focused = false;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visible });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => visible !== 'visible' });
    document.hasFocus = () => focused;
    window.fixtureForeground = () => { visible = 'visible'; focused = true; window.dispatchEvent(new Event('focus')); };
  });

  await page.goto(`${origin}/?session=traffic-other`);
  await page.waitForFunction(() => !!window.SessionTrafficSmoke);

  // 两条消息无法填满视口。真实向上滚轮仍应只请求一次历史，补回后保留原有最新消息。
  await seed('underfilled');
  await page.evaluate(() => SessionTrafficSmoke.open('traffic-other'));
  await waitLoaded(2);
  await Promise.race([initialSnapshot, page.waitForTimeout(5000).then(() => { throw new Error('未捕获到真实 HTTP 首屏快照'); })]);
  assert(historyProgress.initial?.historyPending === true && historyProgress.initial?.historyTotal === 118
    && historyProgress.initial?.messages?.length === 2, `首屏应来自真实待加载 118 条历史中的 2 条：${JSON.stringify(historyProgress.initial && {
      historyPending: historyProgress.initial.historyPending, historyTotal: historyProgress.initial.historyTotal,
      initialCount: historyProgress.initial.messages?.length })}`);
  const originalLatest = 'history-position-underfilled-116';
  const newest = 'history-position-underfilled-117';
  assert(await root.locator(`[data-message-identity="${originalLatest}"]`).count() === 1, '首屏原始历史消息缺少稳定身份');
  const readCountBeforePage = (await state()).sessionReads;
  await wheel(-720);
  await waitRequest('traffic-other', 2);
  await page.waitForFunction(() => Number(document.getElementById('messages')?.dataset.renderMessageCount) === 26, null, { timeout: 12000 });
  await waitRendered();
  await waitStable(24);
  const preservedLatest = root.locator(`[data-message-identity="${originalLatest}"]`);
  assert(await preservedLatest.count() === 1, '补回 24 条后原始尾消息丢失');
  const isVisible = element => element.evaluate(node => {
    const root = document.getElementById('messages'); const rect = node.getBoundingClientRect();
    return !!root && rect.bottom > root.getBoundingClientRect().top && rect.top < root.getBoundingClientRect().bottom;
  });
  assert(await isVisible(preservedLatest), '补回历史后原始首条消息未留在可视区');
  const preservedNewest = root.locator(`[data-message-identity="${newest}"]`);
  assert(await preservedNewest.count() === 1 && await isVisible(preservedNewest), '补回历史后原始末条消息未留在可视区');
  const afterPageAnchor = await point();
  assert(afterPageAnchor.id && afterPageAnchor.id !== 'history-position-underfilled-92',
    `不足一屏分页误跳到新增块最旧处：${JSON.stringify(afterPageAnchor)}`);
  const underfilledRequests = await state();
  assert(historyProgress.page?.historyTotal === 118 && historyProgress.page?.historyBuffered === 26
    && historyProgress.page?.messages?.length === 24, `分页回包应将真实窗口推进到 26/118：${JSON.stringify(historyProgress.page && {
      historyTotal: historyProgress.page.historyTotal, historyBuffered: historyProgress.page.historyBuffered,
      chunkCount: historyProgress.page.messages?.length })}`);
  assert(underfilledRequests.requests.length === 1, `程序布局调整重复触发分页：${underfilledRequests.requests.length} 次`);
  assert(underfilledRequests.sessionReads === readCountBeforePage, '程序调整滚动位置后重复发送了已读回执');
  const unreadRow = page.locator('.session-item[data-id="traffic-other"]');
  assert(await unreadRow.evaluate(element => element.classList.contains('has-unread')), '未聚焦且上翻的有效未读会话应保留红点');

  // 刷新只剩 IndexedDB 磁盘缓存；同版 focus 确认含三种版本字段，不能让两条 HTTP 窗口覆盖 26 条可信正文。
  const requestsBeforeRefresh = snapshotRequests;
  focusPromise = new Promise(resolve => { focusResolve = resolve; });
  await page.reload();
  const focusResult = await Promise.race([focusPromise, page.waitForTimeout(15000).then(() => { throw new Error('刷新后未收到 focus 同版确认'); })]);
  await page.waitForFunction(() => document.getElementById('messages')?.dataset.renderComplete === 'true'
    && Number(document.getElementById('messages')?.dataset.renderMessageCount) === 26, null, { timeout: 15000 });
  const afterRefreshCount = Number(await root.getAttribute('data-render-message-count'));
  assert(afterRefreshCount === 26, `同版 focus 后磁盘缓存正文被缩短：${afterRefreshCount} 条`);
  assert(focusResult.decision === 'reuse_window' && focusResult.focusedVersion === 'history-position-underfilled-v1'
    && focusResult.focusedEventSequence === 118, `focus 未以完整同版字段确认缓存：${JSON.stringify(focusResult)}`);
  assert(snapshotRequests === requestsBeforeRefresh, `focus 同版确认后又请求了 HTTP 正文：${snapshotRequests - requestsBeforeRefresh} 次`);
  assert(await root.locator('[data-message-identity="history-position-underfilled-116"]').count() === 1,
    '刷新后可信磁盘缓存丢失原始消息');

  // 首次未聚焦加载不得确认未读；真实上翻后切到前台仍保留红点，只有主动回底才确认一次。
  await wheel(-350);
  await page.waitForFunction(() => {
    const root = document.getElementById('messages');
    return !!root && root.scrollTop > 100 && root.scrollHeight - root.clientHeight - root.scrollTop > 100;
  }, null, { timeout: 5000 });
  const beforeForeground = await state();
  assert(beforeForeground.sessionReads === 0, `失焦期间不应发初次阅读确认：${beforeForeground.sessionReads}`);
  await page.evaluate(() => window.fixtureForeground());
  await page.waitForFunction(() => document.visibilityState === 'visible' && document.hasFocus());
  await waitStable();
  const whileReading = await state();
  assert(whileReading.sessionReads === 0 && whileReading.requests.length === 1, '上翻聚焦后不应确认已读或额外翻页');
  assert(await unreadRow.evaluate(element => element.classList.contains('has-unread')), '真实上翻后聚焦仍应保留未读红点');
  await wheel(8000);
  await page.waitForFunction(() => {
    const root = document.getElementById('messages');
    return !!root && root.scrollHeight - root.clientHeight - root.scrollTop <= 4;
  }, null, { timeout: 5000 });
  await waitState(sample => sample.sessionReads >= 1, '等待回到底部的已读回执');
  await page.locator('.session-item[data-id="traffic-other"]:not(.has-unread)').waitFor({ state: 'attached', timeout: 5000 });
  await waitStable();
  const confirmedUnread = await state();
  assert(confirmedUnread.sessionReads === 1, `主动回底应恰好确认一次：${confirmedUnread.sessionReads} 次`);

  // 原首屏本身超过一屏。真实滚动请求较旧历史，延迟期间用户再次下滚；回包需以新锚点和偏移为准。
  await seed('overfull', 1400, 'traffic-session');
  await page.evaluate(() => SessionTrafficSmoke.open('traffic-session'));
  await page.waitForFunction(() => Number(document.getElementById('messages')?.dataset.renderMessageCount) === 12, null, { timeout: 12000 });
  await waitRendered();
  const overfullSize = await root.evaluate(element => ({ scrollHeight: element.scrollHeight, clientHeight: element.clientHeight }));
  assert(overfullSize.scrollHeight > overfullSize.clientHeight, `过满场景未形成可滚动消息区：${JSON.stringify(overfullSize)}`);
  await wheel(-4000);
  await waitRequest('traffic-session', 12);
  await wheel(230);
  await page.waitForFunction(() => document.getElementById('messages')?.scrollTop > 0, null, { timeout: 3000 });
  const userIntentAnchor = await point();
  assert(!!userIntentAnchor.id, '等待历史期间用户滚动后未采集可见锚点');
  await page.waitForFunction(() => Number(document.getElementById('messages')?.dataset.renderMessageCount) === 36, null, { timeout: 15000 });
  await waitRendered();
  await waitStable();
  const afterUserIntent = await point();
  assert(afterUserIntent.id === userIntentAnchor.id && Math.abs(afterUserIntent.offset - userIntentAnchor.offset) <= 6,
    `历史回包覆盖了用户新滚动位置：${JSON.stringify({ userIntentAnchor, afterUserIntent })}`);
  const finalState = await state();
  assert(finalState.requests.length === 1, `补回与程序调整造成重复分页：${finalState.requests.length} 次`);
  return { underfilledInitial: 2, underfilledAfterPage: 26, underfilledTotal: 118, refreshCacheCount: afterRefreshCount,
    unreadReads: confirmedUnread.sessionReads,
    userIntentAnchor, afterUserIntent, pageErrors: [] };
}
