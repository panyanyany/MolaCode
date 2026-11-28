// Playwright browser_run_code filename；真实生产页面录制→指定页面取回→隔离回放。
/* eslint-disable @typescript-eslint/no-unused-expressions -- MCP filename 协议要求顶层函数表达式。 */
async (page) => {
  // 每个入口自动建立独立上下文和夹具状态；失败也释放租约，不能污染下一组固定预期。
  const control = page, lease = await control.request.post('http://127.0.0.1:8127/fixture/scenario');
  if (!lease.ok()) throw new Error('通信回放夹具创建失败');
  const { scenarioId } = await lease.json();
  let context;
  try {
  context = await control.context().browser().newContext();
  page = await context.newPage();
  const assert = (value, message) => { if (!value) throw new Error(message); };
  for (const other of page.context().pages()) if (other !== page && other.url().startsWith('http://127.0.0.1:8127')) await other.close();
  const errors = [], consoleErrors = [], expectedMutationDiagnostics = [];
  let liveSocket;
  page.on('websocket', socket => { liveSocket = socket; });
  const observe = active => {
    active.on('pageerror', error => errors.push(error.message));
    active.on('console', message => {
      if (message.type() !== 'error' || message.text().includes('409 (Conflict)')) return;
      if (active.url().includes('&mutation=') && message.text().includes('[http-session-snapshot] application error') && message.text().includes('replay event')) expectedMutationDiagnostics.push(message.text());
      else consoleErrors.push(message.text());
    });
  };
  observe(page);
  await page.goto('http://127.0.0.1:8127/');
  await page.waitForFunction(() => { const state = window.SessionTrafficSmoke?.inspect(); return state?.targetId && !state.loading && !state.initialPending && !state.previewPending && state.loadedSessionId === state.sessionId; });
  await page.evaluate(() => SessionTrafficSmoke.prepare());
  await page.evaluate(() => SessionTrafficSmoke.open('traffic-other'));
  await page.waitForFunction(() => !SessionTrafficSmoke.inspect().loading && SessionTrafficSmoke.inspect().sessionId === 'traffic-other');
  await page.locator('#msg-input').fill('浏览器原始问题'); await page.locator('#send-btn').click();
  await page.waitForFunction(() => SessionTrafficSmoke.inspect().text.includes('回复前缀。'));
  await page.locator('#msg-input').fill('追加要求'); await page.locator('#msg-input').press('Enter');
  await page.waitForFunction(() => SessionTrafficSmoke.inspect().text.includes('追加后正文。'));
  assert((await page.locator('#messages').innerText()).includes('回复前缀。'), '追加丢失回复前缀');
  await page.locator('#abort-btn').click();
  await page.waitForFunction(() => !SessionTrafficSmoke.inspect().running && !SessionTrafficSmoke.inspect().loading);
  // 等到真实探测及回应均入录制，不能用睡够 3 秒推定心跳已经完成。
  await liveSocket.waitForEvent('framereceived', { timeout: 10000, predicate: frame => {
    const payload = JSON.parse(frame.payload.toString());
    return payload.type === 'pong';
  } });
  await page.evaluate(() => SessionTrafficSmoke.flush());
  const source = (await page.evaluate(() => SessionTrafficSmoke.inspect())).status.sourceId;
  const second = await page.context().newPage();
  observe(second);
  await second.goto('http://127.0.0.1:8127/');
  await second.waitForFunction(() => window.SessionTrafficSmoke?.inspect().targetId);
  const target = (await page.evaluate(() => SessionTrafficSmoke.inspect())).targetId;
  const captured = await page.evaluate(async ({ target }) => {
    const headers = { Authorization: 'Bearer fixture-agent-token', 'Content-Type': 'application/json' };
    const ambiguous = await fetch('/api/diagnostics/call', { method: 'POST', headers, body: JSON.stringify({ method: 'recording.getStatus' }) });
    const response = await fetch('/api/diagnostics/call', { method: 'POST', headers, body: JSON.stringify({ method: 'recording.export', targetId: target, params: { sessionId: 'traffic-other' } }) });
    const result = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(result));
    const artifact = result.result;
    const sample = await (await fetch(`/api/diagnostics/artifacts/${artifact.id}`, { headers })).json();
    const cli = await (await fetch(`/fixture/cli?target=${target}&artifact=${artifact.id}`)).json();
    return { ambiguous: ambiguous.status, artifact, sample, cli };
  }, { target });
  assert(captured.ambiguous === 409, '多个页面未要求选择目标');
  assert(captured.cli.status.result.recording && captured.cli.downloaded.bytes === captured.artifact.bytes, '真实 CLI 状态/下载失败');
  assert(captured.sample.sourceId === source, '取回了错误页面样本');
  assert(captured.sample.incomplete.length === 0, `样本不完整：${captured.sample.incomplete}`);
  assert(captured.sample.events.some(event => event.kind === 'ws-send' && event.data.type === 'ping'),
    `真实活性探测未捕获：${JSON.stringify(captured.sample.events.map(event => [event.seq, event.kind, event.data?.type]))}`);
  assert(!JSON.stringify(captured.sample).includes('fixture-page-token'), '凭据进入样本');
  assert(!captured.sample.events.some(event => JSON.stringify(event.data).includes('diagnostic_')), '诊断递归录制');
  await second.close();
  await page.reload(); await page.waitForFunction(() => { const state = window.SessionTrafficSmoke?.inspect(); return state?.targetId && !state.loading && !state.initialPending && !state.previewPending && state.loadedSessionId === state.sessionId; });
  assert((await page.evaluate(() => SessionTrafficSmoke.segments())).some(row => row.sourceId === source), '刷新未恢复旧录制');
  // 服务端关闭真实 socket，验证生产连接器认证、重连及 resync，不手动触发 load。
  await page.evaluate(() => SessionTrafficSmoke.open('traffic-other'));
  // 只在既有预览终态后清空录制；否则旧 HTTP 捕获被清空撤销，初态会明确声明缺口。
  await page.waitForFunction(() => { const state = SessionTrafficSmoke.inspect(); return !state.loading && !state.previewPending; });
  await page.evaluate(() => SessionTrafficSmoke.prepare());
  const oldTarget = (await page.evaluate(() => SessionTrafficSmoke.inspect())).targetId;
  await page.evaluate(target => fetch(`/fixture/disconnect?target=${target}`, { method: 'POST' }), oldTarget);
  await page.waitForFunction(old => { const state = SessionTrafficSmoke.inspect(); return state.targetId && state.targetId !== old && !state.loading && state.text.includes('重连同步正文'); }, oldTarget);
  const reconnect = await page.evaluate(async () => {
    try { return await SessionTrafficSmoke.sample(); }
    catch (error) { throw new Error(`${String(error)}; fixture=${JSON.stringify(SessionTrafficSmoke.inspect())}; segments=${JSON.stringify(await SessionTrafficSmoke.segments())}`); }
  });
  assert(['close', 'open'].every(state => reconnect.events.some(event => event.kind === 'connection' && event.data.state === state)), '重连生命周期未捕获');
  assert(reconnect.events.some(event => event.kind === 'checkpoint' && event.data.name === 'authenticated'), '重连认证里程碑缺失');
  assert(await page.locator('#send-btn').isVisible() && !(await page.locator('#abort-btn').isVisible()), '重连按钮状态错误');
  const reconnectArtifact = await page.evaluate(async () => {
    const response = await fetch('/api/diagnostics/call', { method: 'POST', headers: { Authorization: 'Bearer fixture-agent-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'recording.export', targetId: SessionTrafficSmoke.inspect().targetId, params: { sessionId: 'traffic-other' } }) });
    const body = await response.json(); if (!response.ok) throw new Error(JSON.stringify(body)); return body.result;
  });
  const replayPage = await page.context().newPage();
  observe(replayPage);
  // 仅推进外部时钟；真实前端 setTimeout/setInterval 与处理链保持完整。
  await replayPage.clock.install({ time: new Date('2026-11-12T00:00:00Z') });
  await replayPage.clock.pauseAt(new Date('2026-11-12T00:00:01Z'));
  try {
  const runReplay = async (artifact, mutation) => {
    await replayPage.goto(`http://127.0.0.1:8127/?artifact=${artifact}${mutation ? `&mutation=${mutation}` : ''}`);
    for (let step = 0; step < 1200; step++) {
      await replayPage.clock.runFor(50);
      const state = await replayPage.evaluate(() => ({ result: window.SessionTrafficSmoke?.replayResult, error: window.SessionTrafficSmoke?.replayError }));
      if (state.result || state.error) return state;
    }
    throw new Error('隔离回放超过 60s 虚拟时限');
  };
  const replay = await runReplay(captured.artifact.id);
  assert(!replay.error && replay.result?.ok, `回放失败：${replay.error}`);
  const reconnectReplay = await runReplay(reconnectArtifact.id);
  assert(!reconnectReplay.error && reconnectReplay.result?.ok, `重连回放失败：${reconnectReplay.error}`);
  for (const mutation of ['connection', 'resync']) {
    assert((await runReplay(reconnectArtifact.id, mutation)).error, `重连负向样本未失败：${mutation}`);
  }
  for (const mutation of ['missing', 'identity']) {
    assert((await runReplay(captured.artifact.id, mutation)).error, `负向样本未失败：${mutation}`);
  }
  await replayPage.close();
  assert(errors.length === 0 && consoleErrors.length === 0, `未捕获异常：${errors}; console=${consoleErrors}`);
  return { source, artifact: captured.artifact, replay, reconnectArtifact, reconnectReplay, expectedMutationDiagnostics: expectedMutationDiagnostics.length, reconnectEvents: reconnect.events.map(event => event.kind), scenarios: ['production-app', 'stream/tool/steer/abort', 'two-pages', 'cli', 'refresh', 'reconnect-resync', 'replay', 'negative-mutations'] };
  } finally { await page.clock.resume(); } // MCP 返回后会自动截图，必须恢复 context 时钟。
  } finally {
    try { await context?.close(); }
    finally {
      const finished = await control.request.post(`http://127.0.0.1:8127/fixture/scenario?finish=${scenarioId}`);
      if (!finished.ok()) throw new Error('通信回放夹具清理失败');
    }
  }
}
