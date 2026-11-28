// 真实 App、原生 Fetch 分块响应及 WebSocket 断开/认证重连；只连接隔离 8127 站点。
async (page) => {
  // 每个入口自动建立独立上下文和夹具状态；失败也释放租约，不能污染下一组固定预期。
  const control = page, lease = await control.request.post('http://127.0.0.1:8127/fixture/scenario');
  if (!lease.ok()) throw new Error('网络恢复夹具创建失败');
  const { scenarioId } = await lease.json();
  let context;
  try {
  context = await control.context().browser().newContext();
  page = await context.newPage();
  const assert = (value, message) => { if (!value) throw new Error(message); };
  const errors = [], logs = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.text().startsWith('[connection-efficiency]')) logs.push(message.text()); });
  await page.goto('http://127.0.0.1:8127/?session=traffic-session');
  await page.waitForFunction(() => { const state = window.SessionTrafficSmoke?.inspect();
    return state?.targetId && !state.loading && !state.initialPending && state.loadedSessionId === state.sessionId; });
  await page.evaluate(() => fetch('/fixture/network-mode?mode=slow', { method: 'POST' }));
  const headers = page.waitForResponse(response => response.url().includes('/api/sessions/traffic-session/snapshot'));
  await page.evaluate(() => SessionTrafficSmoke.open('traffic-session'));
  await headers;
  const target = await page.evaluate(() => SessionTrafficSmoke.inspect().targetId);
  await page.evaluate(target => fetch(`/fixture/disconnect?target=${target}`, { method: 'POST' }), target);
  await page.waitForFunction(old => { const state = SessionTrafficSmoke.inspect();
    return state.targetId && state.targetId !== old && !state.loading && state.text.includes('traffic-session 初始正文');
  }, target, { timeout: 12000 });
  const network = await page.evaluate(() => fetch('/fixture/network-state').then(response => response.json()));
  assert(network.snapshots.filter(id => id === 'traffic-session').length === 1, '下载中重连重复请求快照');
  assert(logs.some(line => line.includes('http-session-snapshot:reused')), '没有经过真实重连复用路径');
  assert(!logs.some(line => line.includes('http-session-snapshot:timeout')), '有进展的 6 秒正文被提前超时');

  let previewCalls = 0;
  await page.route('**/api/sessions/previews?**', async route => {
    previewCalls++;
    const ids = new URL(route.request().url()).searchParams.get('ids').split(',');
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true,
      previews: ids.map(sessionId => ({ sessionId, preloadOnly: true, projection: 'preview', agent: 'codex', updated: 'v1',
        messages: [{ role: 'assistant', content: '预览正文' }] })), missing: [], failures: [] }) });
  });
  const list = [{ id: 'traffic-session', agent: 'codex', updated: 'fixture-v1' },
    ...Array.from({ length: 17 }, (_, index) => ({ id: `preview-${index}`, agent: 'codex', updated: 'v1' }))];
  await page.evaluate(list => SessionTrafficSmoke.recoveryFrame({ type: 'session_list', sessions: list }), list);
  await page.waitForFunction(() => SessionTrafficSmoke.inspect().previewPending === 0);
  assert(previewCalls === 3, `17 个预览应分成三个小批次，实际 ${previewCalls}`);
  await page.evaluate(list => SessionTrafficSmoke.recoveryFrame({ type: 'session_list', sessions: list }), list);
  await page.waitForFunction(() => SessionTrafficSmoke.inspect().previewPending === 0);
  assert(previewCalls === 3, '相同版本列表触发重复预览下载');

  await page.evaluate(() => {
    window.__copiedDebug = '';
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async text => { window.__copiedDebug = text; },
    } });
  });
  // 只延迟第一条日志行的 DOM 插入，验证实际面板刷新与非递归日志路径。
  await page.evaluate(() => {
    const original = Node.prototype.appendChild;
    Node.prototype.appendChild = function (node) {
      if (this instanceof HTMLElement && this.classList.contains('session-debug-body')) {
        Node.prototype.appendChild = original;
        const until = performance.now() + 25;
        while (performance.now() < until) { /* 模拟一次面板同步布局开销 */ }
      }
      return original.call(this, node);
    };
  });
  const panelSlow = page.waitForEvent('console', { predicate: message => message.text().includes('debug-panel:slow-refresh') });
  await page.locator('#session-debug-toggle').click();
  const panelSample = (await panelSlow).text();
  assert(panelSample.includes('"open":true') && panelSample.includes('"entryCount":'), '缺少面板慢刷新摘要');
  assert(logs.filter(line => line.includes('debug-panel:slow-refresh')).length === 1, '慢刷新摘要重复触发');
  for (const label of ['复制本组', '复制5分钟', '复制10分钟']) {
    await page.getByRole('button', { name: label, exact: true }).click();
    assert((await page.evaluate(() => window.__copiedDebug)).endsWith('\n\n当前会话 ID: traffic-session'), `${label} 缺少当前会话身份`);
  }
  // 剪贴板长时间不结算时，页面仍可记录挂起；复制内容不能夹带这次尝试产生的日志。
  await page.evaluate(() => {
    navigator.clipboard.writeText = text => new Promise(resolve => {
      window.__copiedDebug = text;
      window.__resolveDebugCopy = resolve;
    });
  });
  const waitCopy = page.waitForEvent('console', { predicate: message => message.text().includes('debug-copy:pending') });
  await page.locator('.session-debug-header .session-debug-action').first().click();
  const pending = (await waitCopy).text();
  const attempt = JSON.parse(pending.slice(pending.indexOf('{'))).copyAttemptId;
  const attemptLogs = logs.filter(line => line.includes(`"copyAttemptId":${attempt},`));
  assert(attemptLogs.some(line => line.includes('debug-copy:click')), '缺少点击进入处理日志');
  assert(attemptLogs.some(line => line.includes('debug-copy:write-start')), '缺少剪贴板调用起点');
  assert(!attemptLogs.some(line => line.includes('debug-copy:finished')), '挂起被误报为完成');
  const copied = await page.evaluate(() => window.__copiedDebug);
  assert(!copied.includes(`"copyAttemptId":${attempt},`), '同次诊断被复制进本次文本');
  const finishCopy = page.waitForEvent('console', { predicate: message => message.text().includes('debug-copy:finished') });
  await page.evaluate(() => window.__resolveDebugCopy());
  assert((await finishCopy).text().includes('"ok":true'), '剪贴板结算未记录成功');
  await page.getByRole('button', { name: '已复制', exact: true }).first().waitFor();
  // 兼容回退也必须复制同一个字符串。
  await page.evaluate(() => SessionTrafficSmoke.open('traffic-other'));
  await page.waitForFunction(() => !SessionTrafficSmoke.inspect().loading && SessionTrafficSmoke.inspect().sessionId === 'traffic-other');
  await page.evaluate(() => {
    window.__copiedDebug = ''; window.__debugFallbackCalled = false;
    navigator.clipboard.writeText = async () => { throw new Error('fixture clipboard denied'); };
    document.execCommand = () => { window.__debugFallbackCalled = true;
      window.__copiedDebug = document.querySelector('textarea[readonly]').value; return true; };
  });
  await page.locator('.session-debug-header .session-debug-action').first().click();
  await page.waitForFunction(() => window.__debugFallbackCalled);
  assert((await page.evaluate(() => window.__copiedDebug)).endsWith('当前会话 ID: traffic-other'), '复制回退没有取切换后的当前身份');
  assert(!logs.some(line => /http-session-snapshot:focus-ack|http-session-snapshot:response-headers|session-previews:http-received/.test(line)), '默认组没有精简重复边界');
  assert(errors.length === 0, `未捕获异常：${errors}`);
  return { oneDownloadAcrossReconnect: true, progressingSixSecondBody: true, previewBatches: previewCalls,
    unchangedPreviewsSkipped: true, copyButtonsWithSessionId: true, clipboardFallback: true, delayedClipboardTraced: true, slowDebugPanelTraced: true };
  } finally {
    try { await context?.close(); }
    finally {
      const finished = await control.request.post(`http://127.0.0.1:8127/fixture/scenario?finish=${scenarioId}`);
      if (!finished.ok()) throw new Error('网络恢复夹具清理失败');
    }
  }
}
