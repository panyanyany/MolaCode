// 复用隔离站点登录和加载真实会话，只替换技能目录和消息受理回执，不调用模型。
async (page) => {
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const items = ['system', 'project'].map(scope => ({
    id: scope, name: 'review', description: '检查代码', scope, source: '', reference: '$review',
  }));
  const sent = [];
  let queries = 0;
  let reply;
  let hold = false;
  let pending;
  let stopped = false;
  let disconnect;
  await page.routeWebSocket('**/*', socket => {
    const server = socket.connectToServer();
    disconnect = () => socket.close();
    reply = frame => socket.send(JSON.stringify(frame));
    socket.onMessage(data => {
      const frame = JSON.parse(data);
      if (frame.type === 'get_session_skills') {
        queries++;
        const response = { ...frame, type: 'session_skills', items };
        if (hold) pending = response;
        else reply(response);
      }
      else if (frame.type === 'message' || frame.type === 'steer') sent.push(frame);
      else if (frame.type === 'abort') stopped = true;
      else server.send(data);
    });
  });
  await page.route('**/api/attachments', route => route.fulfill({
    json: { ok: true, attachment: { filename: 'demo.txt', id: 'demo', size: 4 } },
  }));
  await page.goto('http://127.0.0.1:8127/?session=traffic-session');
  await page.waitForFunction(() => {
    const state = SessionTrafficSmoke.inspect();
    return state.sessionId === 'traffic-session' && !state.loading && !state.initialPending;
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const toggle = button('技能');
  const menu = page.getByRole('region', { name: '技能菜单' });
  const option = name => menu.getByRole('option', { name });
  const input = page.getByPlaceholder('输入消息…');
  // 等待当前会话预取，打开时同步检查列表，避免先空白再等 WS 回执。
  for (let i = 0; i < 100 && !queries; ++i) await page.waitForTimeout(20);
  if (queries !== 1) throw new Error('当前会话没有完成一次目录预取');
  await button('快捷消息').click();
  const visible = await toggle.evaluate(el => {
    el.click();
    return document.querySelectorAll('#skill-menu-panel .skill-option').length;
  });
  if (visible !== 2) throw new Error('点击当帧没有展示缓存的技能');
  await option(/本项目/).waitFor();
  if (await button('快捷消息').getAttribute('aria-expanded') !== 'false') throw new Error('快捷消息未关闭');
  await button('指令').click();
  await menu.waitFor({ state: 'hidden' });
  reply({ type: 'skill_usage', scoredAt: Date.now(), scores: { system: { score: 2, lastUsed: Date.now() } } });
  await toggle.click();
  await menu.getByRole('option').first().filter({ hasText: '系统' }).waitFor();
  if (queries !== 1) throw new Error('重复打开或使用分数更新重新请求了目录');
  // 强制刷新期间仍可搜索和选择，回执后保留检索条件。
  hold = true;
  await button('刷新技能列表').click();
  const search = page.getByRole('combobox', { name: '搜索技能' });
  await search.fill('review');
  await option(/本项目/).waitFor();
  if (!pending || queries !== 2) throw new Error('手动刷新必须只请求一次最新目录');
  hold = false;
  reply(pending);
  await page.waitForFunction(() => !document.querySelector('[aria-label="刷新技能列表"]').disabled);
  if (await search.inputValue() !== 'review') throw new Error('刷新丢失检索条件');
  if (await button('指令').getAttribute('aria-expanded') !== 'false') throw new Error('指令菜单未关闭');
  await page.getByRole('combobox', { name: '搜索技能' }).press('Escape');
  await menu.waitFor({ state: 'hidden' });

  /** 从站点实际发出的 WS 包核对最终文本和唯一来源。 */
  async function send(type, id) {
    const count = sent.length;
    const opened = queries;
    await input.press('Enter');
    await page.waitForFunction(() => SessionTrafficSmoke.inspect().running);
    for (let i = 0; i < 100 && sent.length === count; ++i) await new Promise(resolve => setTimeout(resolve, 20));
    if (queries !== opened) throw new Error('菜单选定后再次下载了完整目录');
    const packet = sent[count];
    const binding = packet?.skillBindings?.[0];
    if (packet?.type !== type || packet.text !== '$review' || binding?.id !== id || binding.start !== 0 || binding.end !== 7) {
      throw new Error('未发出预期的技能引用 ' + JSON.stringify(packet));
    }
    return packet;
  }

  // 真正走浏览器剪贴板，覆盖粘贴后继续输入、计时中粘贴及列表已展开。
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  async function paste(text) {
    await page.evaluate(value => navigator.clipboard.writeText(value), text);
    await input.press('Control+v');
  }
  await input.focus();
  await paste('说明 $aa');
  await input.pressSequentially('b');
  await page.waitForTimeout(600);
  if (await menu.isVisible() || await input.inputValue() !== '说明 $aab') throw Error('粘贴的美元符号触发补全');
  await input.fill('');
  await input.pressSequentially('$');
  await paste('rv');
  await page.waitForTimeout(600);
  if (await menu.isVisible() || await input.inputValue() !== '$rv') throw Error('粘贴未取消定时器');
  await input.fill('');
  await input.pressSequentially('$');
  await menu.waitFor();
  await paste(' $rv');
  await page.waitForTimeout(600);
  if (await menu.isVisible() || await input.inputValue() !== '$ $rv') throw Error('粘贴后列表仍打开');

  // 已知变量在计时期间和展开后都暂时隐藏；继续输入合法后缀应沿用原起点。
  await input.fill('');
  await input.pressSequentially('$PATH');
  await page.waitForTimeout(600);
  if (await menu.isVisible()) throw Error('$PATH 被当作技能补全');
  await input.pressSequentially('X');
  await menu.waitFor();
  await input.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await input.fill('');
  await input.pressSequentially('$AA_BB');
  await menu.waitFor();
  await input.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 390, height: 844 });
  // 移动端在 500ms 计时内收起键盘，计时和候选仍应按原光标继续。
  await input.fill('');
  await input.pressSequentially('$');
  await page.waitForTimeout(150);
  await input.evaluate(el => el.blur());
  await page.waitForTimeout(450);
  await menu.waitFor();
  await input.focus();
  await input.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  // 展开候选后收起键盘，点选应替换原片段且不重新抢焦点。
  await input.fill('');
  await input.pressSequentially('$rv');
  await menu.waitFor();
  await input.evaluate(el => el.blur());
  await page.waitForTimeout(30);
  if (!await menu.isVisible()) throw Error('移动端收起键盘关闭了已展开候选');
  await option(/本项目/).click();
  if (await input.inputValue() !== '$review ' || await input.evaluate(el => el === document.activeElement)) {
    throw Error('移动端失焦点选抢回输入焦点或没有替换原片段');
  }
  // 计时阶段和展开阶段的外点都应关闭补全。
  await input.focus();
  await input.fill('');
  await input.pressSequentially('$');
  await page.waitForTimeout(120);
  await button('快捷消息').click();
  await menu.waitFor({ state: 'hidden' });
  await button('快捷消息').click();
  await input.fill('');
  await input.pressSequentially('$rv');
  await menu.waitFor();
  await input.evaluate(el => el.blur());
  await button('快捷消息').click();
  await menu.waitFor({ state: 'hidden' });
  await button('快捷消息').click();
  await page.setViewportSize({ width: 1280, height: 900 });
  await input.fill('');
  await paste('$PATH');
  await page.waitForTimeout(600);
  if (await menu.isVisible()) throw Error('粘贴的环境变量触发补全');

  // 行内补全不抢焦点，非搜索字符在等待中和打开后都能取消。
  await input.fill('');
  await input.pressSequentially('$');
  await page.waitForTimeout(200);
  if (await menu.isVisible()) throw Error('补全提前打开');
  await input.pressSequentially('1');
  await page.waitForTimeout(400);
  if (await menu.isVisible()) throw Error('金额触发补全');
  await input.fill('');
  await input.pressSequentially('$');
  await menu.waitFor();
  await input.pressSequentially('rv');
  if (await menu.locator('mark').count() < 2 || !await input.evaluate(el => el === document.activeElement)) {
    throw Error('模糊匹配没有高亮或焦点丢失');
  }
  await input.fill('$rv中');
  await menu.waitFor({ state: 'hidden' });
  if (await input.inputValue() !== '$rv中') throw Error('关闭时丢失草稿');
  await input.fill('');
  await input.pressSequentially('$rv');
  await menu.waitFor();
  await input.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  if (await input.inputValue() !== '$rv') throw Error('Esc 未保留搜索片段');
  await input.fill('前文  后文');
  await input.evaluate(el => el.setSelectionRange(3, 3));
  await input.pressSequentially('$rv');
  await option(/本项目/).click();
  await page.waitForTimeout(550);
  if (await menu.isVisible() || await input.inputValue() !== '前文 $review 后文' || sent.length) throw Error('点击未原位补全');
  await input.fill('');

  const picker = page.waitForEvent('filechooser');
  await button('上传文件').click();
  await (await picker).setFiles({ name: 'demo.txt', mimeType: 'text/plain', buffer: Buffer.from('demo') });
  const attached = page.getByText(/将随下一条消息发送/);
  await attached.waitFor();
  await input.fill('');
  await input.pressSequentially('$rv');
  await option(/系统/).waitFor();
  const sentBeforeHeldEnter = sent.length;
  await page.keyboard.down('Enter');
  await page.keyboard.press('Shift');
  await page.keyboard.down('Enter');
  await page.waitForTimeout(150);
  await page.keyboard.up('Enter');
  await menu.waitFor({ state: 'hidden' });
  const heldText = (await input.inputValue()).trim();
  if (sent.length !== sentBeforeHeldEnter || heldText !== '$review') {
    throw Error('长按 Enter 重复发送或重复插入 ' + JSON.stringify({ sent: sent.length - sentBeforeHeldEnter, text: heldText }));
  }
  await input.fill('');
  await input.pressSequentially('$rv');
  await option(/系统/).waitFor();
  // 刷新会重置夹具热度，按当前选中来源验证键盘导航。
  const project = option(/本项目/);
  if (await project.getAttribute('aria-selected') === 'true') await input.press('ArrowDown');
  await input.press('ArrowDown');
  if (await project.getAttribute('aria-selected') !== 'true') throw Error('键盘未切到项目技能');
  await input.press('Enter');
  if ((await input.inputValue()).trim() !== '$review' || sent.length) throw new Error('点选应仅插入引用');
  const original = await send('message', 'project');
  if (!original.attachments?.length || original.command !== false) throw new Error('普通消息附件或来源不符');
  // 只剩同名系统技能时，拒绝后的重试必须要求重新选择。
  const local = items.pop();
  reply({ type: 'error', code: 'skill_rejected', message: '技能来源变化',
    sessionId: original.sessionId, clientMessageId: original.clientMessageId });
  await attached.waitFor();
  await input.press('Enter');
  await option(/系统/).waitFor();
  if (sent.length !== 1) throw new Error('拒绝后意外改用其他来源');
  items.push(local);
  await page.getByTitle('移除', { exact: true }).last().click();
  await option(/系统/).click();
  await send('message', 'system');
  const beforeChoice = queries;
  await input.fill('$review');
  await input.press('Enter');
  await option(/本项目/).click();
  if (queries !== beforeChoice + 1) throw new Error('手打消歧重复读取目录');
  if (await input.inputValue() !== '$review') throw new Error('手打消歧重复插入引用');
  const steer = await send('steer', 'project');
  items.pop();
  // 原生拒绝在用户切回原会话后才到达，不能丢掉同名引用的原始来源。
  for (const id of ['traffic-other', 'traffic-session']) {
    await page.evaluate(id => SessionTrafficSmoke.open(id), id);
    await page.waitForFunction(id => {
      const state = SessionTrafficSmoke.inspect();
      return state.sessionId === id && !state.loading;
    }, id);
  }
  await page.evaluate(() => SessionTrafficSmoke.startStaleStreaming());
  reply({ type: 'steer_result', accepted: false, message: '追加失败',
    sessionId: steer.sessionId, clientMessageId: steer.clientMessageId, text: steer.text });
  await page.getByText(/追加失败/).last().waitFor();
  await input.press('Enter');
  await option(/系统/).waitFor();
  if (sent.length !== 3 || errors.length) throw new Error('追加恢复错误 ' + errors.join(','));
  // 让回合变化或停止操作先于目录回执到达。保持运行布尔值不变，避免误测同步分支。
  await page.getByRole('combobox', { name: '搜索技能' }).press('Escape');
  await input.fill('补充 $review');
  hold = true;
  for (const action of ['boundary', 'abort']) {
    pending = undefined;
    await input.press('Enter');
    for (let i = 0; i < 100 && !pending; ++i) await page.waitForTimeout(20);
    if (!pending) throw new Error('没有发起手打引用校验');
    if (action === 'boundary') {
      await page.evaluate(() => SessionTrafficSmoke.recoveryFrame({
        type: 'codex_turn_boundary', sessionId: 'traffic-session', runtimeId: 'next', turnSegmentStart: 2,
      }));
    } else await page.locator('#abort-btn').click();
    reply(pending);
    await page.waitForTimeout(150);
    if (sent.length !== 3 || await input.inputValue() !== '补充 $review' || errors.length) {
      throw new Error(action + ' 后仍然发出追加或丢失原文 ' + errors.join(','));
    }
  }
  if (!stopped) throw new Error('未发出停止请求');
  // 已输入新草稿时拒绝只清理旧目录，重新打开须获取新目录。断线撤销可点击的选项。
  hold = false;
  await input.fill('');
  await toggle.click();
  await option(/系统/).click();
  const next = await send('steer', 'system');
  await input.fill('保留我的新草稿');
  await toggle.click();
  await option(/系统/).waitFor();
  items.push(local);
  reply({ type: 'steer_result', accepted: false, message: '目录有变',
    sessionId: next.sessionId, clientMessageId: next.clientMessageId, text: next.text });
  await menu.waitFor({ state: 'hidden' });
  await toggle.click();
  await option(/本项目/).waitFor();
  await disconnect();
  await menu.waitFor({ state: 'hidden' });
  if (await input.inputValue() !== '保留我的新草稿' || errors.length) throw new Error('草稿丢失或异常 ' + errors.join(','));
  return { cachedOpen: true, usagePush: true, manualRefresh: true, stoppedPreflight: true, panelSwitching: true, editableReference: true, restoredAttachments: true, staleSourceProtected: true, disconnect: true, draftPreserved: true };
}
