/** 让两家额度与用量分别经历重启、挂起和首轮失败，推进浏览器时钟验证各自恢复。 */
async page => {
  const start = Date.now();
  let codex = 0, agy = 0, usage = 0;
  await page.clock.install({ time: new Date(start) });
  await page.route('**/api/model-usage**', async route => {
    const agent = new URL(route.request().url()).searchParams.get('agent');
    if (!agent) {
      usage++;
      return route.fulfill({ json: { rows: [], checkedAt: 0, errors: ['用量统计暂不可用'], pending: false, missing: 0 } });
    }
    // 第一次 Antigravity 请求不返回，交给客户端自行超时。
    if (agent === 'agy' && ++agy === 1) return;
    if (agent === 'codex') codex++;
    const now = await page.evaluate(() => Date.now());
    const pending = agent === 'codex' && codex === 2;
    const late = agent === 'codex' && codex === 4;
    const windows = pending ? [] : [{ group: agent, label: '5 小时', remainingPercent: 80 - codex, resetsAt: now + 3600000 }];
    await route.fulfill({ json: { agent, checkedAt: pending ? 0 : late ? start : now, pending, windows } });
  });
  await page.goto('http://127.0.0.1:8127/?session=traffic-session');
  await page.waitForFunction(() => window.SessionTrafficSmoke?.inspect().loadedSessionId === 'traffic-session');
  const battery = page.locator('#model-usage-btn');
  const expectLabel = value => page.waitForFunction(expected => document.querySelector('#model-usage-btn span')?.textContent === expected, value, { timeout: 5000 });
  await expectLabel('79%');
  await battery.click();
  await page.locator('.model-usage-state').filter({ hasText: '暂不可用' }).waitFor({ timeout: 5000 });
  await page.clock.fastForward(61_000);
  await expectLabel('—');
  await page.clock.fastForward(2500);
  await expectLabel('77%');
  // 第四次返回更旧的时间戳，必须舍弃该值并继续第五次读取。
  const late = page.waitForResponse(response => response.url().includes('/quota?agent=codex'), { timeout: 5000 });
  await page.clock.fastForward(61_000);
  await (await late).finished();
  await expectLabel('77%');
  await page.clock.fastForward(61_000);
  await expectLabel('75%');
  if (agy < 2 || usage < 3) throw new Error('挂起的额度或首次失败的统计没有独立恢复');
  // 非当前账户在面板关闭时停止。61 秒后重新打开，仍在有效期内也必须恢复读取。
  await page.keyboard.press('Escape');
  const before = agy;
  await page.clock.fastForward(61_000);
  await expectLabel('74%');
  if (agy !== before) throw new Error('关闭面板后仍在轮询非当前账户');
  const resumed = page.waitForResponse(response => response.url().includes('/quota?agent=agy'), { timeout: 5000 });
  await battery.click();
  await resumed;
  return { codex, agy, usage };
}
