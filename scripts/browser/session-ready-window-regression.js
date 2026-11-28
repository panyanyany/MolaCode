// 真实 App + 原生 Fetch/WebSocket，重演“正文已显示但同步/重连迟迟未完成”。
async (control) => {
  const response = await control.request.post('http://127.0.0.1:8127/fixture/scenario');
  if (!response.ok()) throw new Error('创建窗口验收场景失败');
  const { scenarioId } = await response.json();
  const context = await control.context().browser().newContext();
  try {
    const page = await context.newPage(), errors = [], logs = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.text().startsWith('[connection-efficiency]')) logs.push(message.text()); });
    const assert = (value, message) => { if (!value) throw new Error(message); };
    const idle = id => page.waitForFunction(id => {
      const state = SessionTrafficSmoke.inspect(); return state.sessionId === id && !state.loading;
    }, id);
    await page.goto('http://127.0.0.1:8127/?session=traffic-session');
    await page.waitForFunction(() => window.SessionTrafficSmoke?.inspect().targetId && !SessionTrafficSmoke.inspect().loading);
    await page.evaluate(() => SessionTrafficSmoke.recoveryFrame({ type: 'debug_settings_config', settings: { sessionReply: true, sessionFlow: true } }));
    await page.request.post('http://127.0.0.1:8127/fixture/window-mode');
    await page.evaluate(() => SessionTrafficSmoke.navigate('traffic-other')); await idle('traffic-other');
    const before = await page.evaluate(() => fetch('/fixture/network-state').then(r => r.json()));
    await page.evaluate(() => SessionTrafficSmoke.navigate('traffic-session')); await idle('traffic-session');
    await page.evaluate(() => SessionTrafficSmoke.navigate('traffic-other')); await idle('traffic-other');
    const after = await page.evaluate(() => fetch('/fixture/network-state').then(r => r.json()));
    assert(after.snapshots.filter(id => id === 'traffic-other').length === before.snapshots.filter(id => id === 'traffic-other').length,
      '旧历史未加载完导致重复拉取最新窗口');
    assert(await page.locator('#messages').textContent().then(text => text.includes('最新窗口验收正文 30')), '复用后最新正文缺失');
    assert(logs.some(line => line.includes('session-cache:focus-complete') && line.includes('reuse_window')), '复用时未确认实时 viewer');

    // 前台恢复只核对版本：已完成正文没有变化时不得重新下载。
    const beforeSync = await page.evaluate(() => fetch('/fixture/network-state').then(r => r.json()));
    await page.evaluate(() => SessionTrafficSmoke.sync('traffic-other')); await idle('traffic-other');
    const afterSync = await page.evaluate(() => fetch('/fixture/network-state').then(r => r.json()));
    assert(afterSync.snapshots.length === beforeSync.snapshots.length, '已完成会话恢复重复下载正文');

    // 暂存真实 HTTP 304，确保提示先出现，再由实际响应收尾。
    let release;
    await page.route('**/api/sessions/traffic-other/snapshot?**', async route => {
      await new Promise(resolve => { release = resolve; });
      await route.fulfill({ status: 304 });
    });
    const delayLog = page.waitForEvent('console', { predicate: message => message.text().includes('session-sync:hint-delay') });
    await page.evaluate(() => {
      SessionTrafficSmoke.sync('traffic-other', 'active_session_refresh');
      // 人为延后提示回调；快照保持挂起，避免网络完成抢先收尾。
      setTimeout(() => {
        const busyUntil = performance.now() + 3300;
        while (performance.now() < busyUntil) { /* 模拟浏览器长任务 */ }
      }, 250);
    });
    await page.locator('#session-sync-hint').waitFor({ state: 'visible' });
    const lateHint = (await delayLog).text();
    assert(lateHint?.includes('"longTaskSupported":true'), '提示迟到时应记录 Chrome 长任务观测能力');
    assert(Number(lateHint.match(/"maxLongTaskMs":(\d+)/)?.[1]) >= 3000, `应捕获延迟提示的实际长任务：${lateHint}`);
    assert((await page.locator('#session-sync-hint-label').textContent()).includes('正在确认是否有更新'), '缓存可见时仍提示加载完整历史');
    assert(await page.locator('#msg-input').isEnabled(), '后台同步禁用了输入');
    release(); await idle('traffic-other');
    assert(await page.locator('#session-sync-hint').isHidden(), '304 完成仍显示等待文案');
    await page.unroute('**/api/sessions/traffic-other/snapshot?**');

    await page.request.post('http://127.0.0.1:8127/fixture/window-mode?mode=paused');
    const fallback = page.waitForEvent('console', { predicate: message => message.text().includes('http-session-snapshot:fallback-ws') });
    await page.evaluate(() => SessionTrafficSmoke.sync('traffic-other', 'active_session_refresh'));
    await fallback;
    const target = await page.evaluate(() => SessionTrafficSmoke.inspect().targetId);
    await page.request.post(`http://127.0.0.1:8127/fixture/disconnect?target=${target}`);
    await page.waitForFunction(() => document.getElementById('session-sync-hint-label').textContent.includes('连接恢复中'));
    assert(await page.locator('#session-sync-hint').isVisible(), '连接恢复文案已更新但提示被清理');
    assert(await page.locator('#session-loading-overlay').isHidden(), '断线时重新阻塞了已显示的消息');
    assert(await page.locator('#msg-input').isEnabled(), '连接恢复禁用了消息输入');
    await page.request.post('http://127.0.0.1:8127/fixture/window-mode?update=1');
    await page.waitForFunction(() => !SessionTrafficSmoke.inspect().loading
      && document.getElementById('messages').textContent.includes('断线期间的最新窗口正文'), null, { timeout: 15000 });
    assert(await page.locator('#session-sync-hint').isHidden(), '恢复后同步提示未结束');
    assert(logs.some(line => line.includes('session-load:phase') && line.includes('recovering_connection')), '缺少恢复阶段诊断');
    assert(logs.some(line => line.includes('ws:connect-start') && line.includes('chainRequestId')), '重连日志缺少链路身份');
    assert(errors.length === 0, `未捕获异常：${errors}`);
    return { readyWindowReused: true, completedRecoveryNoDownload: true, viewerConfirmed: true, backgroundSyncLabel: true, immediate304Finish: true,
      reconnectReadable: true, missedMessagesRecovered: true, linkedDiagnostics: true, lateHintLongTaskObserved: true };
  } finally {
    await context.close();
    const finished = await control.request.post(`http://127.0.0.1:8127/fixture/scenario?finish=${scenarioId}`);
    if (!finished.ok()) throw new Error('窗口验收场景清理失败');
  }
}
