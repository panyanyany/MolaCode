// 合成 128 工具场景：真实点击录制 → 私有导出 → 替换网络 → 同一 App 展开详情。
async (page) => {
  const control = page, lease = await control.request.post('http://127.0.0.1:8127/fixture/scenario');
  if (!lease.ok()) throw new Error('详情回放夹具创建失败');
  const { scenarioId } = await lease.json(); let context;
  try {
    context = await control.context().browser().newContext(); page = await context.newPage();
    await page.goto('http://127.0.0.1:8127/?session=traffic-session');
    await page.waitForFunction(() => { const state = SessionTrafficSmoke.inspect(); return state.targetId && !state.loading && !state.initialPending && !state.previewPending; });
    await control.request.post('http://127.0.0.1:8127/fixture/tool-mode?count=128');
    await page.evaluate(() => SessionTrafficSmoke.prepare());
    await page.evaluate(() => SessionTrafficSmoke.open('traffic-other'));
    await page.waitForFunction(() => !SessionTrafficSmoke.inspect().loading && !!document.querySelector('.tool-group-summary'));
    await page.locator('.tool-group-summary').click();
    await page.locator('#tool-synthetic-tool-0 > summary').click();
    await page.waitForFunction(() => document.getElementById('tool-synthetic-tool-0').textContent.includes('synthetic detail 0:'));
    const artifact = await page.evaluate(async () => {
      const sample = await SessionTrafficSmoke.sample();
      if (sample.incomplete.length) throw new Error(`样本缺口：${sample.incomplete}`);
      for (const name of ['showToolGroupBatch', 'openToolDetail']) {
        if (!sample.events.some(event => event.kind === 'action' && event.data.name === name)) throw new Error(`缺少动作 ${name}`);
      }
      const response = await fetch('/api/diagnostics/call', { method: 'POST', headers: { Authorization: 'Bearer fixture-agent-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'recording.export', targetId: SessionTrafficSmoke.inspect().targetId, params: { sessionId: 'traffic-other' } }) });
      const body = await response.json(); if (!response.ok) throw new Error(JSON.stringify(body)); return body.result.id;
    });
    const replay = await context.newPage();
    await replay.clock.install({ time: new Date('2026-11-12T00:00:00Z') });
    await replay.clock.pauseAt(new Date('2026-11-12T00:00:01Z'));
    await replay.goto(`http://127.0.0.1:8127/?artifact=${artifact}&contract=tool-details`);
    for (let step = 0; step < 600; step++) {
      await replay.clock.runFor(50);
      const state = await replay.evaluate(() => ({ result: SessionTrafficSmoke.replayResult, error: SessionTrafficSmoke.replayError }));
      if (state.error) throw new Error(state.error);
      if (state.result) return { toolDetailsRecordingAndBrowserReplay: state.result };
    }
    throw new Error('工具详情回放未收敛');
  } finally {
    try { await context?.close(); } finally {
      const finished = await control.request.post(`http://127.0.0.1:8127/fixture/scenario?finish=${scenarioId}`);
      if (!finished.ok()) throw new Error('详情回放夹具清理失败');
    }
  }
}
