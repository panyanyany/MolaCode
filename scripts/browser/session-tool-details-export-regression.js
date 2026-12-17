// 显式导出维持原语义：默认无工具；勾选后 JSON/Markdown 均包含真实取回的完整合成详情。
async (page) => {
  const control = page, lease = await control.request.post('http://127.0.0.1:8127/fixture/scenario');
  if (!lease.ok()) throw new Error('导出夹具创建失败');
  const { scenarioId } = await lease.json(); let context;
  try {
    context = await control.context().browser().newContext(); page = await context.newPage();
    await page.goto('http://127.0.0.1:8127/?session=traffic-session');
    await page.waitForFunction(() => { const state = SessionTrafficSmoke.inspect(); return state.targetId && !state.loading && !state.initialPending; });
    await control.request.post('http://127.0.0.1:8127/fixture/tool-mode?count=128');
    await page.evaluate(() => SessionTrafficSmoke.open('traffic-other'));
    await page.waitForFunction(() => !SessionTrafficSmoke.inspect().loading && !!document.querySelector('.tool-group-summary'));
    let fullRequests = 0;
    page.on('request', request => { if (request.url().includes('scope=message')) fullRequests++; });
    const download = async (format, includeTools) => {
      const row = page.locator('.session-item[data-id="traffic-other"]');
      await row.hover();
      await row.locator('.session-item-more-btn').click();
      await page.locator('.sidebar-ctx-menu-item').filter({ hasText: '导出' }).click();
      await page.locator(`input[name="export-format"][value="${format}"]`).check();
      if (includeTools) await page.locator('#export-include-tools').check();
      const pending = page.waitForEvent('download');
      await page.locator('#export-session-confirm').click();
      const file = await pending;
      const stream = await file.createReadStream();
      let text = '';
      for await (const chunk of stream) text += chunk;
      return text;
    };
    const plain = JSON.parse(await download('json', false));
    if (plain.messages.length !== 14 || plain.messages[0].content !== '合成问题 0') throw new Error('导出缺失早期历史');
    if (plain.messages.some(message => message.toolCalls?.length)) throw new Error('默认导出意外包含工具');
    if (fullRequests !== 0) throw new Error('默认导出意外下载工具正文');
    const full = JSON.parse(await download('json', true));
    const assistant = full.messages.find(message => message.messageId === 'synthetic-assistant');
    if (assistant.toolCalls.length !== 128 || !assistant.toolCalls[0].result.includes('synthetic detail 0:')
      || assistant.toolCalls[0].detailRef || assistant.segments[1].input.query !== 'synthetic-input-'.repeat(30)) throw new Error('JSON 完整导出丢失详情');
    const markdown = await download('markdown', true);
    if (!markdown.includes('synthetic detail 0:') || !markdown.includes('synthetic detail 127:')) throw new Error('Markdown 完整导出丢失详情');
    if (fullRequests !== 2) throw new Error(`完整导出应每次按消息一次请求：${fullRequests}`);
    const state = await page.evaluate(() => SessionTrafficSmoke.inspect());
    if (state.messages.at(-1).toolCalls[0].result !== undefined || await page.locator('.tool-call').count() !== 0) throw new Error('导出污染首屏缓存/DOM');
    return { defaultExportUnchanged: true, jsonFullToolDetails: true, markdownFullToolDetails: true,
      oneRequestPerMessage: true, compactCacheRetained: true };
  } finally {
    try { await context?.close(); } finally {
      const finished = await control.request.post(`http://127.0.0.1:8127/fixture/scenario?finish=${scenarioId}`);
      if (!finished.ok()) throw new Error('导出夹具清理失败');
    }
  }
}
