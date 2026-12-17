// 使用真实页面与合成额度，验证右侧电池、抽屉切换，以及导出非当前会话不改变导航。
async page => {
  const check = (condition, text) => { if (!condition) throw new Error(text); };
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const scopes = [];
  let quotaReads = 0;
  const row = { agent: 'codex', model: 'gpt-6.3-astra', name: '主代理', id: 'main', role: 'main', input: 70, cached: 10, output: 20, reasoning: 3 };
  await page.route('**/api/model-usage**', async route => {
    const url = new URL(route.request().url());
    check(route.request().headers().authorization === 'Bearer fixture-page-token', '用量请求缺少认证');
    check(!url.searchParams.has('refresh'), '前端请求必须只读取后台缓存');
    if (url.pathname.endsWith('/quota')) {
      quotaReads++;
      const agent = url.searchParams.get('agent');
      const windows = [{ group: agent === 'codex' ? 'codex' : 'Gemini Models', label: '短窗口', remainingPercent: 0, resetsAt: Date.now() - 1000 },
        { group: agent === 'codex' ? 'codex' : 'Gemini Models', label: '每周', remainingPercent: 0.4, resetsAt: Date.now() + 3600000 }];
      return route.fulfill({ json: { agent, windows, checkedAt: Date.now() } });
    }
    scopes.push(url.searchParams.get('scope'));
    return route.fulfill({ json: { rows: [row, { ...row, id: 'child', role: 'child', name: '子代理' },
      { ...row, model: 'gpt-6-luna', id: 'child', role: 'child' }], checkedAt: Date.now(), missing: 0, errors: [] } });
  });
  await page.goto('http://127.0.0.1:8127/?session=traffic-session');
  await page.waitForFunction(() => window.SessionTrafficSmoke?.inspect().loadedSessionId === 'traffic-session');
  const battery = page.locator('#model-usage-btn');
  await page.waitForFunction(() => document.querySelector('#model-usage-btn span')?.textContent === '<1%');
  check(!scopes.length && !(await page.locator('#export-session-btn').count()), '电池预取不得扫历史，导出入口仅在侧栏');
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 320 ? 640 : 844 });
    const rect = await battery.boundingBox(), outline = await page.locator('#chat-outline-btn').boundingBox();
    check(rect.x > outline.x && rect.x + rect.width <= width && await battery.getAttribute('data-charge-state') === 'low', '电池位置或剩余提示不符');
    await battery.click();
    await page.locator('.model-usage-total-head').waitFor();
    check(await page.getByTitle('重新读取缓存（后台每 5 分钟自动更新）').count() === 1, '手动按钮应标明只读取缓存');
    check((await page.locator('.model-usage-footer').first().textContent()).includes('后台每 5 分钟自动更新'), '面板需标明后台自动更新周期');
    check(await page.locator('.model-usage-composition-segment').count() === 2, '占比条必须按模型归并');
    check((await page.locator('.model-usage-agent-total').textContent()).includes('2 个'), '多模型线程去重');
    const panel = await page.locator('.model-usage-panel').boundingBox();
    check(Math.abs(panel.x + panel.width - width) < 2 && (width > 728 ? panel.x > 0 : panel.x === 0), '面板不贴右侧或手机未撑满');
    await page.locator('.model-usage-tab').filter({hasText:'本项目'}).click();
    await page.locator('.model-usage-total-head').waitFor();
    await page.locator('.model-usage-tab').filter({hasText:'全部'}).click();
    await page.locator('.model-usage-total-head').waitFor();
    check(quotaReads <= 2, '切换统计范围不能重复读取账户额度');
    await page.locator('.model-usage-quota-summary').click();
    await page.locator('.model-usage-progress').first().waitFor();
    check((await page.locator('.model-usage-quota-alert').textContent()).includes('<1%'), '面板百分比应与电池一致');
    check(await page.locator('.model-usage-quota-alert').count() === 1, '过期窗口不能触发额度预警');
    await page.locator('.model-usage-quota-summary').click();
    if (width === 1440) {
      await page.keyboard.press('Escape');
      check(await battery.getAttribute('aria-expanded') === 'false', '重绘后 Escape 无法关闭面板');
    } else await page.getByRole('dialog').getByRole('button', {name:'关闭模型用量'}).click();
    if (width < 728) await page.locator('#menu-btn').click();
    const other = page.locator('.session-item[data-id="traffic-other"]');
    await other.hover();
    await other.locator('.session-item-more-btn').click();
    await page.locator('.sidebar-ctx-menu-item').filter({ hasText: '导出' }).click();
    await page.locator('#export-session-title').waitFor();
    await page.locator('input[name="export-format"][value="json"]').check();
    const file = page.waitForEvent('download', { timeout: 6000 });
    await page.locator('#export-session-confirm').click();
    const stream = await (await file).createReadStream();
    let text = '';
    for await (const chunk of stream) text += chunk;
    check(JSON.parse(text).sessionId === 'traffic-other', '导出串会话');
    check(await page.evaluate(() => SessionTrafficSmoke.inspect().sessionId === 'traffic-session'), '导出改变了当前会话');
    if (width < 728) await page.locator('#sidebar-overlay').click({ position: { x: width - 8, y: 270 } });
  }
  check(scopes.includes('all') && scopes.includes('session') && scopes.includes('project'), '未覆盖所有统计范围 ' + scopes.join(','));
  check(!errors.length, errors.join(','));
  return { battery: true, scope: true, sidebarExport: true, widths: [1440,390,320] };
}
