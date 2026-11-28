// 缺工具 ID 的旧历史仍须可录制和回放；双分组/翻页不能定位到另一组。
async (page) => {
  const control = page, lease = await control.request.post('http://127.0.0.1:8127/fixture/scenario');
  if (!lease.ok()) throw new Error('旧工具回放夹具创建失败');
  const { scenarioId } = await lease.json(); let context;
  try {
    context = await control.context().browser().newContext(); page = await context.newPage();
    await page.goto('http://127.0.0.1:8127/?session=traffic-session');
    await page.waitForFunction(() => { const state = SessionTrafficSmoke.inspect(); return state.targetId && !state.loading && !state.initialPending && !state.previewPending; });
    await control.request.post('http://127.0.0.1:8127/fixture/tool-mode?count=256&legacy=1');
    await page.evaluate(() => SessionTrafficSmoke.prepare());
    await page.evaluate(() => SessionTrafficSmoke.open('traffic-other'));
    await page.waitForFunction(() => !SessionTrafficSmoke.inspect().loading && document.querySelectorAll('.tool-group').length === 2);
    for (let index = 0; index < 2; index++) {
      const group = page.locator('.tool-group').nth(index);
      await group.locator('summary.tool-group-summary').click();
      await group.getByRole('button', { name: '显示更多工具', exact: true }).click();
      if (await group.locator('.tool-call').count() !== 128) throw new Error('旧分组批次错误');
      const names = await group.locator('.tool-call-label').allTextContents();
      if (JSON.stringify(names) !== JSON.stringify(Array.from({ length: 128 }, (_, offset) => `SyntheticLegacyTool ${index * 128 + offset}`))) {
        throw new Error('旧工具分批插入改变了工具顺序');
      }
    }
    const artifact = await page.evaluate(async () => {
      const sample = await SessionTrafficSmoke.sample();
      if (sample.incomplete.length) throw new Error(`样本缺口：${sample.incomplete}`);
      const actions = sample.events.filter(event => event.kind === 'action' && event.data.name === 'showToolGroupBatch');
      if (actions.length !== 4 || actions.some(event => !event.data.groupId)) throw new Error('旧工具批次没有稳定分组身份');
      if (new Set(actions.map(event => event.data.groupId)).size !== 2) throw new Error('双分组身份冲突');
      const response = await fetch('/api/diagnostics/call', { method: 'POST', headers: { Authorization: 'Bearer fixture-agent-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'recording.export', targetId: SessionTrafficSmoke.inspect().targetId, params: { sessionId: 'traffic-other' } }) });
      const body = await response.json(); if (!response.ok) throw new Error(JSON.stringify(body)); return body.result.id;
    });
    const replay = await context.newPage();
    await replay.clock.install({ time: new Date('2026-11-12T00:00:00Z') });
    await replay.clock.pauseAt(new Date('2026-11-12T00:00:01Z'));
    await replay.goto(`http://127.0.0.1:8127/?artifact=${artifact}&contract=legacy-tool-groups`);
    for (let step = 0; step < 600; step++) {
      await replay.clock.runFor(50);
      const state = await replay.evaluate(() => ({ result: SessionTrafficSmoke.replayResult, error: SessionTrafficSmoke.replayError }));
      if (state.error) throw new Error(state.error);
      if (state.result) return { legacyGroupsRecordingAndReplay: state.result };
    }
    throw new Error('旧工具分组回放未收敛');
  } finally {
    try { await context?.close(); } finally {
      const finished = await control.request.post(`http://127.0.0.1:8127/fixture/scenario?finish=${scenarioId}`);
      if (!finished.ok()) throw new Error('旧工具回放夹具清理失败');
    }
  }
}
