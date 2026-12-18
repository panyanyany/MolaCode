/** 用真实 WebSocket 驱动生产查询器。HTTP 只提供合成快照，时钟复现旧版刷新错位。 */
async page => {
  const base = 'http://127.0.0.1:8127';
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const reads = { codex: 0, agy: 0, usage: 0 };
  const errors = [];
  let value = 38, age = 52_000, pending = false, usageReady = false;
  const row = { id: 'main', agent: 'codex', model: 'sample', name: '主代理', role: 'main', input: 100, cached: 0, output: 0, reasoning: 0 };
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install();
  await page.route('**/api/model-usage**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    check(request.headers().authorization === 'Bearer fixture-page-token' && !url.searchParams.has('refresh'), '用量只能鉴权读取快照');
    const agent = url.searchParams.get('agent');
    const now = await page.evaluate(() => Date.now());
    if (!agent) {
      reads.usage++;
      return route.fulfill({ json: { rows: usageReady ? [row] : [], checkedAt: usageReady ? now : 0,
        errors: usageReady ? [] : ['用量统计暂不可用'], pending: false, missing: 0 } });
    }
    reads[agent]++;
    // 首次读取另一个渠道时模拟挂起，确保 Codex 和 Token 仍能独立刷新。
    if (agent === 'agy' && reads.agy === 1) return;
    const waiting = agent === 'codex' && pending;
    const windows = waiting ? [] : [{ group: agent === 'codex' ? 'codex' : 'Gemini Models',
      label: '每周', remainingPercent: agent === 'codex' ? value : 60, resetsAt: now + 3_600_000 }];
    await route.fulfill({ json: { agent, checkedAt: waiting ? 0 : now - (agent === 'codex' ? age : 0), pending: waiting, windows } });
  });
  const notify = async target => {
    const result = await page.request.post(base + '/fixture/model-usage?target=' + target);
    check(result.ok(), '夹具无法投递 ' + target);
  };
  const battery = page.locator('#model-usage-btn');
  const expectLabel = label => page.waitForFunction(expected => document.querySelector('#model-usage-btn span')?.textContent === expected, label, { timeout: 6000 });
  const updateQuota = async () => {
    const response = page.waitForResponse(res => res.url().includes('/quota?agent=codex'), { timeout: 6000 });
    await notify('codex');
    await (await response).finished();
    await page.waitForTimeout(80);
  };
  await page.goto(base + '/?session=traffic-session');
  await page.waitForFunction(() => window.SessionTrafficSmoke?.inspect().loadedSessionId === 'traffic-session');
  await expectLabel('38%');
  check(reads.codex === 1 && !reads.agy && !reads.usage, '首次登录只应拉一次当前账户额度');
  // 已采集 52 秒的快照，42 秒后切会话，旧版在此处误显示「—」。
  await page.clock.fastForward(42_000);
  await page.evaluate(() => window.SessionTrafficSmoke.navigate('traffic-other'));
  await page.waitForFunction(() => window.SessionTrafficSmoke.inspect().loadedSessionId === 'traffic-other');
  await expectLabel('38%');
  check((await battery.getAttribute('title')).includes('过期'), '过期读数应明确标注');
  await notify('agy');
  await notify('usage');
  await page.clock.fastForward(20_000);
  await page.waitForTimeout(120);
  check(reads.codex === 1 && !reads.agy && !reads.usage, '不应按分钟轮询或预读未订阅资源');
  await battery.click();
  await page.locator('.model-usage-state').filter({ hasText: '暂不可用' }).waitFor({ timeout: 6000 });
  usageReady = true;
  await notify('usage');
  await page.locator('.model-usage-total-head').waitFor({ timeout: 6000 });
  check(reads.codex === 1 && reads.usage === 2, '统计通知只刷新当前范围');
  // 在其他渠道挂起、后台重启预热、返回旧采集时间这三种情况下，电池都应保留可用值。
  pending = true;
  await updateQuota();
  await expectLabel('38%');
  pending = false; age = 0; value = 29;
  await updateQuota();
  await expectLabel('29%');
  age = 120_000; value = 10;
  await updateQuota();
  await expectLabel('29%');
  age = 0; value = 0;
  await updateQuota();
  await expectLabel('0%');
  check(await battery.getAttribute('data-charge-state') === 'low', '真 0% 必须报警');
  await page.clock.fastForward(16_000);
  await page.clock.fastForward(2500);
  await page.waitForFunction(() => document.querySelector('#model-usage-btn span')?.textContent === '0%');
  await page.locator('.model-usage-quota-summary').click();
  await page.locator('.model-usage-quota-window').filter({ hasText: '60%' }).waitFor({ timeout: 6000 });
  check(reads.agy >= 2, '挂起请求超时后应独立恢复');
  await page.keyboard.press('Escape');
  const before = { ...reads };
  value = 55;
  await notify('disconnect');
  await page.waitForFunction(() => !window.SessionTrafficSmoke.connected(), undefined, { timeout: 4000 });
  await page.clock.fastForward(3500);
  await expectLabel('55%');
  check(reads.agy === before.agy && reads.usage === before.usage, '重连只重验仍然订阅的资源');
  check(!errors.length, errors.join(','));
  return { reads, noBlankOnSwitch: true, reconnect: true };
}
