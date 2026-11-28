/** 原生键盘输入经过真实侧边栏行、编辑框、blur 保存和发送边界，避免 fill 绕过空格默认行为。 */
async page => {
  const ensure = (value, message) => { if (!value) throw new Error(message); };
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('http://127.0.0.1:8124/sidebar');
  const row = page.locator('.session-item[data-id="a1"]');
  const input = row.locator('.session-item-edit-input');
  const inspect = () => page.evaluate(() => ({ opened: window.sidebarFixture.opened, sent: window.sidebarFixture.sent }));
  const acknowledge = () => page.evaluate(() => window.sidebarFixture.acknowledge());
  const checkSubmission = async (count, title) => {
    const { sent } = await inspect();
    ensure(sent.length === count, '每次保存应只发送一次请求');
    ensure(JSON.stringify(sent.at(-1)) === JSON.stringify({ type: 'rename_session', sessionId: 'a1', title }), '请求类型、会话归属和标题必须完整一致');
    await acknowledge();
    ensure(await row.locator('.session-item-title').textContent() === title, '保存回执必须更新列表标题');
    ensure(await page.locator('#chat-title').textContent() === title, '保存回执必须更新当前会话标题');
  };
  // 后台列表重绘不得把输入框移除引发的 blur 当作用户确认。
  await row.getByRole('button', { name: '重命名会话' }).click();
  await input.fill('未确认的 草稿');
  await input.evaluate(el => el.setSelectionRange(1, 4));
  await page.evaluate(() => window.sidebarFixture.refresh());
  ensure((await inspect()).sent.length === 0, '后台刷新不得提交草稿');
  ensure(await page.locator('.session-item[data-id="b1"] .session-item-title').textContent() === '后台更新', '编辑中其他会话仍应正常更新');
  ensure(await input.count() === 1 && await input.inputValue() === '未确认的 草稿', '刷新必须保留编辑草稿');
  ensure(await input.evaluate(el => document.activeElement === el && el.selectionStart === 1 && el.selectionEnd === 4), '刷新必须恢复焦点及选区');
  // 中文输入法确认候选的 Enter 不得变成保存；Escape 同样归输入法处理。
  await input.evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })));
  ensure(await input.count() === 1 && (await inspect()).sent.length === 0, '组合输入 Enter 不得提交');
  await input.evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true })));
  ensure(await input.count() === 1, '组合输入 Escape 不得取消编辑');
  await input.evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, keyCode: 229 })));
  ensure(await input.count() === 1, '输入法 229 兼容事件不得提交');
  await input.press('Escape');
  await row.getByRole('button', { name: '重命名会话' }).click();
  await input.click();
  ensure((await inspect()).opened.length === 0, '点击编辑框定位光标不能打开会话');
  await input.fill('Alpha');
  await input.press('End');
  await input.press('Space');
  ensure(await input.inputValue() === 'Alpha ', '输入框空格被会话行快捷键拦截');
  await input.press('Space');
  await input.press('B');
  ensure(await input.inputValue() === 'Alpha  B', '连续空格应保留');
  ensure((await inspect()).opened.length === 0, '输入空格不能打开会话或抢走焦点');
  await input.press('Enter');
  await input.waitFor({ state: 'detached' });
  await checkSubmission(1, 'Alpha  B');
  ensure((await inspect()).opened.length === 0, '保存 Enter 不能同时打开会话');

  // Escape 保留原名称，失焦仍沿用已有保存行为；不更改首尾 trim 或 100 字上限。
  const beforeCancel = (await inspect()).sent.length;
  await row.getByRole('button', { name: '重命名会话' }).click();
  ensure(await input.inputValue() === 'Alpha  B', '再次编辑必须读取已确认的新标题');
  await input.fill('放弃 修改'); await input.press('Escape');
  ensure((await inspect()).sent.length === beforeCancel, 'Escape 不得提交修改');
  await row.getByRole('button', { name: '重命名会话' }).click();
  await input.fill('  中文 会话  '); await input.press('Tab');
  await checkSubmission(2, '中文 会话');

  // 行本身保留键盘导航；操作按钮的 Enter/Space 交给浏览器产生原生 click。
  await row.focus(); await row.press('Space'); await row.press('Enter');
  ensure((await inspect()).opened.length === 2, '行本身的 Enter/空格仍应打开会话');
  for (const key of ['Enter', 'Space']) {
    await row.getByRole('button', { name: '重命名会话' }).focus();
    await row.getByRole('button', { name: '重命名会话' }).press(key);
    await input.waitFor(); await input.press('Escape');
    ensure((await inspect()).opened.length === 2, '重命名按钮键盘激活不得误切会话');
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => document.getElementById('sidebar').classList.add('open'));
  await row.getByRole('button', { name: '更多操作' }).click();
  await page.getByText('✎ 重命名', { exact: true }).click();
  await input.fill('Mobile'); await input.press('End'); await input.press('Space'); await input.press('N');
  ensure(await input.inputValue() === 'Mobile N', '手机视口仍允许名称空格');
  await input.press('Enter');
  await checkSubmission(3, 'Mobile N');

  // 同会话远端更新不能覆盖本地草稿；取消后显示最新服务端名称。
  await page.setViewportSize({ width: 1440, height: 900 });
  await row.getByRole('button', { name: '重命名会话' }).click();
  await input.fill('本地未提交');
  await page.evaluate(() => window.sidebarFixture.receiveRename('a1', '远端 新标题'));
  ensure(await input.inputValue() === '本地未提交', '远端回执不得覆盖草稿');
  await input.press('Escape');
  ensure(await row.locator('.session-item-title').textContent() === '远端 新标题', '取消应显示最新权威名称');
  const removedRow = page.locator('.session-item[data-id="a2"]');
  await removedRow.getByRole('button', { name: '重命名会话' }).click();
  await removedRow.locator('input').fill('不应保存的删除草稿');
  await page.evaluate(() => window.sidebarFixture.removeSession('a2'));
  ensure(await removedRow.count() === 0 && (await inspect()).sent.length === 3, '删除中的会话不得留下编辑器或提交草稿');
  ensure(errors.length === 0, `未捕获页面异常：${errors.join('; ')}`);
  return { spacesPreserved: true, cursorClickDoesNotNavigate: true, enterSavesOnly: true, escapeCancels: true, blurTrimsEdgesOnly: true,
    rowKeyboardNavigation: true, buttonKeyboardActivation: true, mobileSpaces: true, refreshPreservesDraftAndSelection: true,
    compositionKeysPreserved: true, acknowledgedTitleReopens: true, remoteRenamePreservesDraft: true, deletionDoesNotSubmit: true };
}
