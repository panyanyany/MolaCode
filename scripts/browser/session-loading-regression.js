// 由 Playwright browser_run_code filename 执行；验证真实 openSession 到 UI 收尾。
async (page) => {
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const results = [];
  const pageErrors = [];
  const connectionLogs = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', message => {
    if (message.text().startsWith('[connection-efficiency]')) connectionLogs.push(message.text());
  });
  for (const scenario of ['404', '400', 'invalid', '200', '304', 'render-error', 'timeout', 'focus-timeout']) {
    connectionLogs.length = 0;
    await page.goto(`http://127.0.0.1:8126/?scenario=${scenario}`);
    await page.waitForFunction(() => window.SessionLoadingSmoke && !SessionLoadingSmoke.inspect().loading, null, { timeout: 10000 });
    assert(await page.locator('#session-loading-overlay').isHidden(), `${scenario} 遮罩未结束`);
    assert(await page.locator('#msg-input').isEnabled(), `${scenario} 输入框仍禁用`);
    assert(!await page.locator('body').evaluate(node => node.classList.contains('session-loading-active')), `${scenario} body 加载状态未清除`);
    if (['400', '404', 'invalid'].includes(scenario)) {
      assert(await page.locator('.fixture-error').count() === 1, `${scenario} 未显示读取错误`);
      assert((await page.evaluate(() => SessionLoadingSmoke.inspect())).generationFinishes === 0, '读取失败误终止生成');
    } else if (scenario !== 'render-error') {
      assert(await page.locator('#messages').textContent() === 'fixture complete body', `${scenario} 正文缺失`);
    }
    if (scenario === 'focus-timeout') await page.waitForFunction(() => SessionLoadingSmoke.inspect().sent.some(message => message.type === 'load_session'), null, { timeout: 5000 });
    const state = await page.evaluate(() => SessionLoadingSmoke.inspect());
    const fallbackCount = state.sent.filter(message => message.type === 'load_session').length;
    assert(fallbackCount === (['timeout', 'focus-timeout'].includes(scenario) ? 1 : 0), `${scenario} 恢复次数错误`);
    // 默认连接日志保留故障证据，重复渲染明细留给按需启用的渲染性能组。
    assert(!connectionLogs.some(line => /load:set-session-loading|load:apply-snapshot:|scroll-landing:/.test(line)), `${scenario} 连接组仍混入渲染明细`);
    if (scenario === 'timeout') {
      const timeout = connectionLogs.find(line => line.includes('http-session-snapshot:timeout '));
      assert(timeout && timeout.includes('"phase":"reading_body"') && timeout.includes('"decodedBodyBytes":10'), '真实正文超时未记录阶段及已读字节');
      const summary = connectionLogs.find(line => line.includes('session-load-e2e '));
      assert(summary && summary.includes('"transport":"ws"') && /"httpBeforeFallbackMs":\d+/.test(summary), '兜底摘要未分离 HTTP 等待');
    }
    results.push({ scenario, loading: state.loading, fallbackCount });
    if (scenario === '404') {
      await page.reload();
      await page.waitForFunction(() => !SessionLoadingSmoke.inspect().loading);
      assert(await page.locator('#msg-input').isEnabled(), '刷新后又持续加载');
    }
  }
  assert(pageErrors.length === 0, `存在未捕获异常：${pageErrors.join(',')}`);
  return results;
}
