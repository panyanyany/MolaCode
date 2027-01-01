// 在真实页面重放当前会话的终态与乱序摘要，全程不切换会话。
async (page) => {
  const requests = [];
  const details = [];
  page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
    if (typeof payload === 'string' && payload.includes('git_command')) {
      const msg = JSON.parse(payload);
      if (msg.action === 'status') details.push(msg);
    }
    if (typeof payload === 'string' && payload.includes('get_projects_git_status')) requests.push(JSON.parse(payload));
  }));
  await page.goto('http://127.0.0.1:8127/?session=traffic-session');
  await page.waitForFunction(() => window.SessionTrafficSmoke?.inspect().loadedSessionId === 'traffic-session');
  await page.evaluate(() => {
    const send = window.SessionTrafficSmoke.recoveryFrame;
    const cwd = '/tmp/traffic-fixture';
    send({ type: 'projects_config', projects: [{ id: 'p65', name: 'FixtureRepo', path: cwd }] });
    send({ type: 'session_list', sessions: [{ id: 'traffic-session', title: 'Test', agent: 'codex', projectId: 'p65', cwd }] });
    send({ type: 'done', sessionId: 'traffic-session', eventSequence: 123 });
    send({ type: 'background_done', sessionId: 'traffic-session', eventSequence: 123, status: 'completed' });
    for (const [version, total] of [[5, 4], [3, 0]]) {
      send({ type: 'projects_git_status', versions: { p65: version }, paths: { p65: cwd },
        statuses: { p65: { isRepo: true, branch: 'main', total, modified: total } } });
    }
  });
  for (const selector of ['#git-badge', '[data-project-id="p65"] .project-group-git']) {
    const badge = page.locator(selector).first();
    if (!await badge.isVisible() || (await badge.textContent()).trim() !== '4') throw new Error(selector + ' 未显示 4');
  }
  const forced = requests.filter(msg => msg.force);
  if (forced.length !== 1 || forced[0].projectIds?.join() !== 'p65') throw new Error(JSON.stringify(requests));
  // 文件页收到落后的详情后应补读一次，切到提交页后回执不能清空草稿。
  await page.locator('#git-panel-btn').click();
  if ((await page.locator('#git-panel-content').textContent()).includes('工作区干净')) throw new Error('缺少详情时误报干净');
  const before = details.length;
  if (!before) throw new Error('缺少状态读取');
  const reply = (request, version) => page.evaluate(({ request, version }) => {
    window.SessionTrafficSmoke.recoveryFrame({ ...request, type: 'git_result', version, success: true,
      data: { cwd: request.cwd, branch: 'main', files: [], summary: { total: 2 } } });
  }, { request, version });
  await reply(details.at(-1), 4);
  await page.locator('#git-panel-toolbar [data-workspace-action="git-commit"]').click();
  if (details.length !== before + 1) throw new Error('过期详情没有补读一次');
  const draft = page.locator('#git-panel-commit-message');
  await draft.fill('保留草稿');
  await reply(details.at(-1), 6);
  await page.evaluate(() => window.SessionTrafficSmoke.recoveryFrame({
    type: 'projects_git_status', versions: { p65: 7 }, statuses: { p65: { isRepo: true, total: 3, staged: 2 } },
  }));
  if (await page.locator('#git-panel-commit-submit').isDisabled()
    || !(await page.locator('#git-panel-staged-note').textContent()).includes('2')) throw new Error('提交页未同步暂存数');
  if (await draft.inputValue() !== '保留草稿' || details.length !== before + 1) throw new Error('刷新干扰提交页');
  return '终态定向请求去重，双徽标防回滚，过期详情补读并保留提交草稿';
}
