// 拦住真实 HTTP 请求后删除/换凭据，验证取消时立即清除对应加载 UI。
async (page) => {
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const results = [];
  for (const action of ['delete', 'credentials']) {
    await page.goto('http://127.0.0.1:8126/?scenario=large-cache');
    await page.waitForFunction(() => !!window.SessionLoadingSmoke);
    let heldRoute;
    let notify;
    const captured = new Promise(resolve => { notify = resolve; });
    const pattern = '**/api/sessions/large/snapshot?**';
    await page.route(pattern, route => { heldRoute = route; notify(); });
    await page.evaluate(() => SessionLoadingSmoke.openLargeSession('large'));
    await captured;
    await page.evaluate(action => {
      if (action === 'delete') SessionLoadingSmoke.deleteLargeSession();
      else SessionLoadingSmoke.rotateCredentials();
    }, action);
    assert(!(await page.evaluate(() => SessionLoadingSmoke.inspect())).loading, `${action} 取消后仍处于加载中`);
    assert(await page.locator('#session-loading-overlay').isHidden(), `${action} 取消后遮罩仍可见`);
    assert(await page.locator('#msg-input').isEnabled(), `${action} 取消后输入框仍禁用`);
    const loadRequestId = await page.evaluate(url => new URL(url).searchParams.get('loadRequestId'), heldRoute.request().url());
    await heldRoute.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true,
      snapshot: { sessionId: 'large', loadRequestId,
        agent: 'codex', authoritative: true, updated: 'late-response', messages: [{ role: 'assistant', content: 'late' }] } }) });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const state = await page.evaluate(() => SessionLoadingSmoke.inspect());
    assert(state.largeVersion !== 'late-response' && !state.loading, `${action} 迟到响应复活缓存或加载状态`);
    results.push({ action, loading: state.loading, lateResponseApplied: state.largeVersion === 'late-response' });
    await page.unroute(pattern);
  }
  return results;
}
