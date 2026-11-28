// 通过 Playwright browser_run_code 的 filename 运行；先启动 interaction-fixture.ts。
async (page) => {
  const assert = (value, message) => { if (!value) throw new Error(message); };
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('http://127.0.0.1:8124/steering');
  const steering = await page.evaluate(() => window.runSteeringSmoke());
  assert(steering.prefixPreserved && steering.assistantCount === 1 && steering.renderedCount === 186, '追加消息丢失正文或顺序异常');
  await page.goto('http://127.0.0.1:8124/sidebar');
  await page.evaluate(() => localStorage.removeItem('webcoding-sidebar-sort'));
  await page.reload();
  const toolbar = page.locator('#sidebar-toolbar');
  const input = page.locator('#project-search-input');
  await page.locator('#sidebar-search-toggle').click();
  assert(await input.isVisible() && await input.evaluate(el => el === document.activeElement), '搜索未展开或未聚焦');
  await input.fill('Beta');
  assert(!(await page.locator('#session-list').innerText()).includes('Alpha'), '搜索过滤未生效');
  await input.press('Escape');
  assert(!(await input.isVisible()) && (await page.locator('#session-list').innerText()).includes('Alpha'), '收起未清除过滤');
  await page.locator('#sidebar-settings-btn').click();
  await page.getByText('按更新时间排序（最新在前）', { exact: true }).click();
  assert(await page.evaluate(() => localStorage.getItem('webcoding-sidebar-sort')) === 'updated', '排序偏好未保存');
  await page.reload();
  const updated = await page.locator('#session-list').innerText();
  assert(updated.indexOf('Beta') < updated.indexOf('Alpha'), '更新时间顺序未恢复');
  await page.locator('#sidebar-settings-btn').click();
  await page.getByText('默认排序', { exact: true }).click();
  const restored = await page.locator('#session-list').innerText();
  assert(restored.indexOf('Alpha') < restored.indexOf('Beta'), '默认排序未恢复');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => document.getElementById('sidebar').classList.add('open'));
  assert(await toolbar.evaluate(el => el.scrollWidth <= el.clientWidth), '移动端工具栏溢出');
  return { steering, sidebar: '搜索、排序持久化、默认恢复、移动端尺寸通过' };
}
