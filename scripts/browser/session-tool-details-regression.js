// 真实 App + 生产快照/详情 HTTP 路由；所有工具输入、输出和身份均为合成数据。
async (page) => {
  const control = page, lease = await control.request.post('http://127.0.0.1:8127/fixture/scenario');
  if (!lease.ok()) throw new Error('工具详情夹具创建失败');
  const { scenarioId } = await lease.json();
  let context;
  try {
    context = await control.context().browser().newContext(); page = await context.newPage();
    const assert = (value, message) => { if (!value) throw new Error(message); };
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto('http://127.0.0.1:8127/?session=traffic-session');
    await page.waitForFunction(() => { const state = SessionTrafficSmoke.inspect(); return state.targetId && !state.loading && !state.initialPending; });
    await control.request.post('http://127.0.0.1:8127/fixture/tool-mode');
    const responsePromise = page.waitForResponse(response => response.url().includes('/api/sessions/traffic-other/snapshot'));
    await page.evaluate(() => SessionTrafficSmoke.navigate('traffic-other'));
    const response = await responsePromise, body = await response.body();
    const waitReady = () => page.waitForFunction(() => {
      const state = SessionTrafficSmoke.inspect(); return state.sessionId === 'traffic-other' && !state.loading && state.loadedSessionId === state.sessionId && state.text.includes('完整合成回答');
    });
    await waitReady();
    assert(body.byteLength < 5_000_000, `首屏载荷失控：${body.byteLength}`);
    assert(await page.locator('.tool-call').count() === 0, '折叠分组提前创建数千工具 DOM');
    assert(await page.locator('.tool-group-summary').innerText() === '6741 个工具调用', '工具总数错误');
    assert((await (await control.request.get('http://127.0.0.1:8127/fixture/tool-state')).json()).requests.length === 0, '未展开已下载工具详情');
    await page.locator('.tool-group-summary').click();
    await page.waitForFunction(() => document.querySelectorAll('.tool-call').length === 100);
    await page.getByRole('button', { name: '显示更多工具', exact: true }).click();
    assert(await page.locator('.tool-call').count() === 200, '展开后工具没有分批绘制');
    await page.locator('#tool-synthetic-tool-0 > summary').click();
    await page.waitForFunction(() => document.querySelector('#tool-synthetic-tool-0 .tool-call-content').textContent.includes('synthetic detail 0:'));
    await page.locator('#tool-synthetic-tool-0 > summary').click();
    await page.locator('#tool-synthetic-tool-0 > summary').click();
    assert((await (await control.request.get('http://127.0.0.1:8127/fixture/tool-state')).json()).requests.length === 1, '相同详情重复下载');

    // 同一版本摘要遇到服务器工具改写必须报错，刷新后再取回，不能偷换历史内容。
    await control.request.post('http://127.0.0.1:8127/fixture/tool-mode?mutate=1&index=2');
    await page.locator('#tool-synthetic-tool-2 > summary').click();
    await page.waitForFunction(() => document.querySelector('#tool-synthetic-tool-2 .tool-call-content').textContent.includes('工具详情版本已变化'));
    await page.locator('#tool-synthetic-tool-2').getByRole('button', { name: '刷新会话', exact: true }).click(); await waitReady();
    await page.locator('.tool-group-summary').click();
    await page.locator('#tool-synthetic-tool-2 > summary').click();
    await page.waitForFunction(() => document.querySelector('#tool-synthetic-tool-2 .tool-call-content').textContent.includes('synthetic changed detail'));

    // 响应在切换会话后才到达，也不能重新写入新页面。
    await control.request.post('http://127.0.0.1:8127/fixture/tool-mode?mutate=1&delay=500');
    const delayed = page.waitForRequest(request => request.url().includes('/tool-details') && request.url().includes('synthetic-tool-1'));
    await page.locator('#tool-synthetic-tool-1 > summary').click(); await delayed;
    await page.evaluate(() => SessionTrafficSmoke.navigate('traffic-session'));
    await page.waitForFunction(() => SessionTrafficSmoke.inspect().sessionId === 'traffic-session');
    await page.waitForResponse(response => response.url().includes('/tool-details') && response.url().includes('synthetic-tool-1'));
    assert(await page.locator('#tool-synthetic-tool-1').count() === 0, '迟到详情污染切换后的页面');
    await page.evaluate(() => SessionTrafficSmoke.navigate('traffic-other')); await waitReady();
    assert(await page.locator('.tool-call').count() === 0, '缓存恢复仍在预构建折叠详情');
    assert((await (await control.request.get('http://127.0.0.1:8127/fixture/tool-state')).json()).rawBytes > 30_000_000, '原始完整历史被裁剪');
    await page.locator('.tool-group-summary').click();
    // 仅拦截外部 HTTP 结果；恢复按钮、登录处理仍走生产 UI。
    let temporaryFailure = true;
    await page.route('**/api/sessions/traffic-other/tool-details?*', async route => {
      const id = new URL(route.request().url()).searchParams.get('toolId');
      if (id === 'synthetic-tool-4') return route.fulfill({ status: 404, json: { ok: false, code: 'tool_not_found' } });
      if (id === 'synthetic-tool-5' && temporaryFailure) {
        temporaryFailure = false; return route.fulfill({ status: 500, json: { ok: false, code: 'tool_details_internal_error' } });
      }
      if (id === 'synthetic-tool-6') return route.fulfill({ status: 401, json: { ok: false, code: 'unauthorized' } });
      return route.continue();
    });
    await page.locator('#tool-synthetic-tool-4 > summary').click();
    await page.waitForFunction(() => document.querySelector('#tool-synthetic-tool-4').textContent.includes('已不存在'));
    assert(await page.locator('#tool-synthetic-tool-4 button').count() === 0, '永久缺失不应提供无效重试');
    await page.locator('#tool-synthetic-tool-5 > summary').click();
    await page.locator('#tool-synthetic-tool-5').getByRole('button', { name: '重试', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#tool-synthetic-tool-5').textContent.includes('synthetic detail 5:'));
    await page.locator('#tool-synthetic-tool-6 > summary').click();
    await page.waitForFunction(() => !document.getElementById('login-overlay').hidden && localStorage.getItem('webcoding-token') === null);
    assert(errors.length === 0, `未捕获异常：${errors}`);
    return { initialPayloadBytes: body.byteLength, toolCount: 6741, initiallyRenderedTools: 0,
      pagedTools: 200, authenticatedDetails: true, detailsDownloadedOnce: true, lateResponseIsolated: true, fullHistoryRetained: true, statusAwareRecovery: true };
  } finally {
    try { await context?.close(); } finally {
      const response = await control.request.post(`http://127.0.0.1:8127/fixture/scenario?finish=${scenarioId}`);
      if (!response.ok()) throw new Error('工具详情夹具清理失败');
    }
  }
}
