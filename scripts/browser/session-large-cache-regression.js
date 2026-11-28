// 浏览器原生 IndexedDB + 实际 manager/handler/HTTP/UI；可用真实大会话尾窗只读重放。
async (page) => {
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const responses = []; const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    if (response.url().includes('/api/sessions/large/snapshot')) responses.push(response.status());
  });
  const enter = async () => {
    await page.goto('http://127.0.0.1:8126/?scenario=large-cache');
    await page.waitForFunction(() => !!window.SessionLoadingSmoke);
    await page.evaluate(() => {
      window.blockingOverlays = 0;
      const overlay = document.getElementById('session-loading-overlay');
      new MutationObserver(() => { if (!overlay.hidden) window.blockingOverlays++; })
        .observe(overlay, { attributes: true });
    });
  };
  const open = async id => {
    await page.evaluate(id => SessionLoadingSmoke.openLargeSession(id), id);
    await page.waitForFunction(id => {
      const state = SessionLoadingSmoke.inspect(); return state.currentSessionId === id && !state.loading;
    }, id, { timeout: 20000 });
  };
  await enter();
  await page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase('webcoding-session-cache-v1');
    request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
  }));
  await open('large');
  assert(responses[0] === 200, '首次加载必须取得权威正文');
  await open('small'); await open('large');
  await page.evaluate(() => { window.blockingOverlays = 0; });
  for (let round = 0; round < 3; round++) { await open('small'); await open('large'); }
  const afterSwitch = await page.evaluate(() => ({ ...SessionLoadingSmoke.inspect(), overlays: window.blockingOverlays }));
  assert(afterSwitch.overlays === 0, '重复切换出现阻塞遮罩');
  assert(responses.slice(1).every(status => status === 304) && responses.length === 5, '重复切换重新下载了大会话');
  assert(afterSwitch.historyPending && afterSwitch.historyBuffered === 12 && afterSwitch.historyTotal === 121, '分页进度被伪造成完整');
  assert(await page.locator('#msg-input').isEnabled(), '恢复后输入框禁用');
  // 本地读取期间立即改选当前小会话，等存储队列完成后不能被迟到读取切回。
  await open('small');
  await page.evaluate(async () => {
    SessionLoadingSmoke.openLargeSession('large');
    SessionLoadingSmoke.openLargeSession('small');
    await SessionLoadingSmoke.waitForStorage();
  });
  assert((await page.evaluate(() => SessionLoadingSmoke.inspect())).currentSessionId === 'small', '迟到磁盘读取抢回视图');
  // 刷新后只剩持久层：仍先恢复正文，并使用随正文保存的 ETag。
  await enter(); await open('large');
  assert(responses.at(-1) === 304, '刷新恢复丢失正文对应 ETag');
  assert(await page.evaluate(() => window.blockingOverlays) === 0, '磁盘命中仍出现阻塞遮罩');
  // 服务端版本变化必须返回 200，不得用缓存掩盖更新。
  await page.request.get('http://127.0.0.1:8126/fixture/update');
  await open('small'); await open('large');
  assert(responses.at(-1) === 200, '版本变化未请求新正文');
  assert((await page.evaluate(() => SessionLoadingSmoke.inspect())).largeVersion !== afterSwitch.largeVersion, '新权威版本未应用');
  // 先确保已离开大正文工作集，再删除；下次打开必须重新取得正文。
  await open('small');
  await page.evaluate(() => SessionLoadingSmoke.deleteLargeSession());
  await open('large');
  assert(responses.at(-1) === 200, '删除后仍从本地复活旧正文');
  await enter();
  await page.evaluate(() => {
    indexedDB.open = () => { throw new DOMException('fixture storage disabled', 'SecurityError'); };
  });
  await open('large');
  assert(responses.at(-1) === 200 && await page.locator('#msg-input').isEnabled(), '存储失败未回到可用的网络加载');
  assert(errors.length === 0, `未捕获异常：${errors.join(',')}`);
  return { largeResponses: responses, repeatSwitchOverlays: afterSwitch.overlays,
    historyBuffered: afterSwitch.historyBuffered, historyTotal: afterSwitch.historyTotal, pageErrors: errors };
}
