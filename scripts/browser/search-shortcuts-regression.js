// 在隔离站点接管项目、快捷消息和发送请求，避免真实发信。
async (page) => {
  page.setDefaultTimeout(6500);
  const errors = [], sent = [];
  page.on('pageerror', error => errors.push(error.message));
  const text = '正文'.repeat(35) + '🚀提交所有修改并推送 Build 测试 原文…目标' + ' 尾部原文'.repeat(12);
  const projects = ['Alpha Demo', 'Beta Demo', 'Omega', '提交工具', 'TJ 工作台', '提取结果', 'İTJ 工作台', 'ababa']
    .map(name => ({ id: name, name, path: '/tmp/' + name }));
  projects.push({ id: 'missing-name', path: '/tmp/missing-name' });
  let pushQuickConfig;
  await page.routeWebSocket('**/*', socket => {
    const server = socket.connectToServer();
    const reply = frame => socket.send(JSON.stringify(frame));
    socket.onMessage(data => {
      const frame = JSON.parse(data);
      if (frame.type === 'get_projects') reply({ type: 'projects_config', projects });
      else if (frame.type === 'get_quick_messages') {
        pushQuickConfig = config => reply({ type: 'quick_messages_config', groups: config.groups, items: config.items });
        reply({ type: 'quick_messages_config', groups: [{ id: 'tools', name: '工具' }], items: [
          { id: 'normal', text: '日常用语' }, { id: 'long', text, groupId: 'tools' },
          { id: 'literal', text: '提交 TJ 服务再提交', groupId: 'tools' },
          { id: 'overlap', text: 'ababa', groupId: 'tools' },
          { id: 'send', text: '直接发出', immediateSend: true, groupId: 'tools' },
        ] });
      }
      else if (['message', 'steer'].includes(frame.type)) sent.push(frame);
      else server.send(data);
    });
  });
  await page.goto('http://127.0.0.1:8127/?session=traffic-session');
  await page.waitForFunction(() => {
    const state = SessionTrafficSmoke.inspect();
    return state.sessionId === 'traffic-session' && !state.loading && !state.initialPending;
  });
  const check = (ok, why) => { if (!ok) throw new Error(why); };
  const input = page.getByPlaceholder('输入消息…');
  const button = name => page.getByRole('button', { name });
  const project = page.getByRole('searchbox', { name: '搜索项目' });
  const quick = page.getByRole('searchbox', { name: '搜索快捷消息' });
  const quickId = () => page.evaluate(() => {
    const input = document.getElementById('quick-message-search');
    return document.getElementById(input.getAttribute('aria-activedescendant'))?.dataset.quickId || '';
  });
  const focused = loc => loc.evaluate(el => document.activeElement === el);
  const press = key => page.keyboard.press(key);
  const syntheticShortcut = key => page.evaluate(key => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ctrlKey: true, key });
    document.activeElement.dispatchEvent(event);
    return event.defaultPrevented;
  }, key);
  // 常驻的隐藏弹窗不拦截搜索，实际显示的弹窗和其他编辑控件保留自己的按键。
  const guards = await page.evaluate(() => {
    const probe = element => element.dispatchEvent(new KeyboardEvent('keydown', {
      bubbles: true, cancelable: true, ctrlKey: true, key: 'k',
    }));
    const dialog = document.createElement('dialog');
    const edit = document.createElement('input');
    document.body.append(dialog, edit);
    dialog.showModal();
    const modal = probe(dialog);
    dialog.close();
    const field = probe(edit);
    dialog.remove();
    edit.remove();
    return modal && field;
  });
  check(guards, '弹窗或其他编辑框被抢占');
  await page.setViewportSize({ width: 390, height: 844 });
  await input.focus();
  await press('Control+k');
  await project.waitFor();
  check(await focused(project) && await project.evaluate(el => el.getBoundingClientRect().left >= 0 || !!el.closest('.open')), '窄屏侧栏未展开');
  await press('Shift+Tab');
  const projectToggle = page.locator('#sidebar-search-toggle');
  check(await focused(projectToggle), '窄屏项目搜索 Shift+Tab 未到达项目按钮');
  await press('Escape');
  check(await project.isHidden() && await focused(input), '窄屏 Esc 未取消搜索、隐藏输入框并恢复聊天输入焦点');
  check(!await page.locator('#sidebar').evaluate(el => el.classList.contains('open')), '窄屏 Esc 未收起本次打开的侧栏');
  await page.setViewportSize({ width: 1280, height: 800 });
  await input.fill('保留草稿');
  await press('Control+k');
  await project.waitFor();
  check(await focused(project), '项目搜索未聚焦');
  // 原文匹配优先，拼音高亮必须落在连续汉字上。
  await project.fill('TJ');
  const projectMarks = page.getByRole('group', { name: /^(提交工具|TJ 工作台|提取结果)，/ }).getByRole('mark');
  check((await projectMarks.allTextContents()).join('|') === 'TJ|提交', '项目原文优先或高亮范围错误');
  check(!await button(/项目：提取结果/).count(), '项目拼音错误跳字');
  await project.fill('tijiao');
  check((await projectMarks.allTextContents()).join('|') === '提交', '项目全拼未高亮');
  await project.fill('tj');
  const dottedIProject = page.getByRole('group', { name: /^İTJ 工作台，/ }).getByRole('mark');
  check((await dottedIProject.allTextContents()).join('|') === 'TJ', 'İ 前缀后的项目命中偏移或高亮文本错误');
  await project.fill('aba');
  const overlappingProject = page.getByRole('group', { name: /^ababa，/ }).getByRole('mark');
  check((await overlappingProject.allTextContents()).join('|') === 'ababa'
    && await overlappingProject.count() === 1, '项目 ababa 的重叠命中没有合并为单个高亮');
  await project.fill('demo');
  const names = await page.getByRole('group', { name: /Demo，/ }).evaluateAll(rows => rows.map(el => el.getAttribute('aria-label').split('，')[0]));
  check(names.length === 2 && !await button(/项目：Omega/).count(), '项目过滤范围有误');
  const collapse = button('收起项目：' + names[1]);
  if (await collapse.count()) await collapse.focus();
  await press('Control+k');
  check(await project.inputValue() === 'demo', '重复触发清空了过滤');
  await project.fill('alpha');
  await press('Escape');
  const restoredCollapse = button('收起项目：' + names[1]);
  await restoredCollapse.waitFor();
  check(await focused(restoredCollapse) && !await project.isVisible() && await button(/项目：Omega/).count(), '筛选重绘后 Esc 未按项目身份恢复折叠按钮焦点');
  await input.focus();
  await press('Control+k');
  await project.fill('demo');
  await press('ArrowDown');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await restoredCollapse.waitFor();
  check(!await project.isVisible() && await button(/项目：Omega/).count(), '项目方向键及 Enter 确认未关闭搜索并恢复项目列表');
  check(await input.inputValue() === '保留草稿' && await page.evaluate(() => SessionTrafficSmoke.inspect().sessionId) === 'traffic-session', '定位改变了当前会话或草稿');
  await input.focus();
  await press('Control+k');
  check(await focused(project), '手动关闭回归未能打开项目搜索');
  await projectToggle.click();
  check(await project.isHidden() && await focused(projectToggle), '点击项目按钮未手动关闭搜索');
  await projectToggle.click();
  await press('Escape');
  check(await project.isHidden() && await focused(projectToggle), '手动关闭后按钮重开 Esc 未恢复项目按钮焦点');

  // 文件全屏覆盖时不接管任一搜索键；搜索已打开后进入覆盖层时 Enter 也不发送。
  await page.locator('#file-panel-btn').click();
  const filePanel = page.getByRole('region', { name: '文件工作区' });
  await filePanel.waitFor();
  const fileFullscreen = page.locator('#file-workspace [data-action="fullscreen"]');
  await fileFullscreen.click();
  check(await filePanel.isVisible() && await filePanel.evaluate(el => el.classList.contains('is-fullscreen')), '文件工作区未进入全屏');
  await fileFullscreen.focus();
  check(!await syntheticShortcut('k') && !await syntheticShortcut('p'), '文件全屏时拦截了搜索快捷键');
  check(await project.isHidden() && await page.locator('#quick-message-panel').isHidden()
    && await focused(fileFullscreen) && await input.inputValue() === '保留草稿' && sent.length === 0,
  '文件全屏时搜索快捷键改变焦点、搜索状态、草稿或发送了消息');
  await fileFullscreen.click();
  await syntheticShortcut('p');
  await quick.fill('直接发出');
  await button(/工具.*直接发出/).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) return false;
    const rect = active.getBoundingClientRect();
    return !!document.elementFromPoint(rect.x + 8, rect.y + 8)?.closest('#file-workspace');
  });
  check(await focused(quick), '窄屏文件面板覆盖前快捷搜索没有保留焦点');
  await press('Enter');
  check(sent.length === 0 && await input.inputValue() === '保留草稿', '快捷搜索被文件全屏覆盖后 Enter 误发或破坏聊天草稿');
  await page.locator('#file-workspace [data-action="hide"]').click();
  await page.setViewportSize({ width: 1280, height: 800 });
  await press('Escape');
  await syntheticShortcut('p');
  check(await focused(quick), '文件全屏关闭后快捷搜索无法再次使用');
  await press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#git-panel-btn').evaluate(el => el.click());
  const gitPanel = page.locator('#git-panel.visible');
  await gitPanel.waitFor();
  const gitTab = page.locator('[data-git-view="status"]');
  await gitTab.focus();
  check(!await syntheticShortcut('k') && !await syntheticShortcut('p'), '窄屏 Git 面板拦截了搜索快捷键');
  check(await project.isHidden() && await page.locator('#quick-message-panel').isHidden()
    && await focused(gitTab) && await input.inputValue() === '保留草稿' && sent.length === 0,
  '窄屏 Git 面板覆盖时搜索快捷键改变焦点、搜索状态、草稿或发送了消息');
  await page.locator('#git-panel-close').click();
  await press('Control+k');
  check(await focused(project), '窄屏 Git 面板关闭后项目搜索快捷键无法再次使用');
  await press('Escape');
  await page.setViewportSize({ width: 1280, height: 800 });
  const sessionRow = page.locator('.session-item[data-id]').first();
  await sessionRow.waitFor();
  const rowIdentity = await sessionRow.evaluate(el => ({ id: el.dataset.id, projectId: el.closest('.project-group')?.dataset.projectId }));
  const otherProject = projects.find(item => item.id !== rowIdentity.projectId);
  check(!!otherProject, '会话行没有可用的其他项目用于过滤');
  await sessionRow.focus();
  await press('Control+k');
  await project.fill(otherProject.name);
  await page.waitForFunction(id => !document.querySelector(`.session-item[data-id="${id}"]`), rowIdentity.id);
  await press('Escape');
  const restoredSessionRow = page.locator(`.session-item[data-id="${rowIdentity.id}"]`);
  await restoredSessionRow.waitFor();
  check(await focused(restoredSessionRow), '会话行被项目过滤隐藏后 Esc 未按 data-id 恢复焦点');
  await input.focus();
  await press('Control+k');
  await press('Control+p');
  await press('Escape');
  check(await focused(input), '跨搜索切换后未恢复原焦点：' + await page.evaluate(() => document.activeElement?.id || document.activeElement?.getAttribute('aria-label') || document.activeElement?.tagName));
  await press('Control+p');
  await quick.waitFor();
  check(await focused(quick), '快捷消息搜索未聚焦');
  check(await quickId() === 'normal', '主动打开快捷搜索后未默认选中首项');
  await quick.fill('aba');
  const overlappingQuick = button(/工具.*ababa/).getByRole('mark');
  check((await overlappingQuick.allTextContents()).join('|') === 'ababa'
    && await overlappingQuick.count() === 1, '快捷消息 ababa 的重叠命中没有合并为单个高亮');
  await quick.fill('tj');
  check(await quickId() === 'literal', '快捷消息原文命中未排在拼音前面');
  const mixedMarks = button(/提交 TJ 服务再提交/).getByRole('mark');
  check((await mixedMarks.allTextContents()).join('|') === '提交|TJ|提交', '同一条消息中的重复或混合命中没有全部高亮');
  const longChip = button(/工具.*提交所有修改/);
  check(await longChip.getByRole('mark').textContent() === '提交', '长消息预览未高亮拼音对应的原文');
  await quick.fill('TIJIAO');
  check(await quickId() === 'long' && await longChip.getByRole('mark').textContent() === '提交', '全拼未选中长消息');
  await quick.fill('…');
  const clipped = button(/工具.*原文.*目标/);
  check((await clipped.getByRole('mark').allTextContents()).join('|') === '…'
    && await clipped.evaluate(el => el.querySelector('mark').previousSibling.textContent.endsWith('原文')
      && el.lastChild.textContent.endsWith('…')),
  '只应高亮原文省略号，预览末尾的省略号应保留为普通文本');
  await quick.fill('提交');
  check(await longChip.getByRole('mark').textContent() === '提交', '原文匹配未高亮');
  await quick.fill('找不到的文本');
  await press('Enter');
  check(await focused(quick) && await input.inputValue() === '保留草稿', '无结果时误操作');
  await quick.fill('build');
  await button(/工具.*Build 测试/).waitFor();
  await press('Tab');
  await press('Escape');
  check(await page.locator('#quick-message-panel').isHidden() && await focused(input)
    && await input.inputValue() === '保留草稿', '快捷搜索 Tab 后 Esc 未关闭面板、恢复输入焦点或保留草稿');
  await press('Control+p');
  await quick.fill('tjsy');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  check(await input.inputValue() === text && await focused(input) && sent.length === 0, '普通消息覆盖或长按回车处理错误');
  await press('Control+p');
  // 浏览分组和跨组检索时，红底保留，正文与悬停提示都不加发送前缀。
  await page.getByRole('button', { name: '工具', exact: true }).click();
  const immediate = button(/直接发出/);
  check(await immediate.innerText() === '直接发出', '分组列表多出发送提示');
  await quick.fill('zjfc');
  await button(/工具.*直接发出/).waitFor();
  check(await immediate.getByRole('mark').textContent() === '直接发出', '红底消息未高亮');
  const style = await immediate.evaluate(el => ({
    body: el.innerText, title: el.title, description: el.getAttribute('aria-description'),
    background: getComputedStyle(el).backgroundColor,
  }));
  check(!style.body.includes('立即发送') && style.title === '直接发出' && style.description === '立即发送',
    '搜索结果应只为辅助技术保留发送说明');
  const [red, green, blue] = style.background.match(/\d+/g).map(Number);
  check(red > green && red > blue, '缺少红色背景');
  await quick.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
  check(await quick.isVisible() && !sent.length, '输入法选词时误发');
  await press('Enter');
  for (let n = 0; !sent.length && n < 80; n++) await page.waitForTimeout(25);
  check(sent.length === 1 && JSON.stringify(sent[0]).includes('直接发出'), '立即发送次数或内容不符');
  await page.reload();
  await page.waitForFunction(() => {
    const state = SessionTrafficSmoke.inspect();
    return state.sessionId === 'traffic-session' && !state.loading && !state.initialPending;
  });
  await input.fill(text);
  await press('Control+p');
  check(typeof pushQuickConfig === 'function', '快捷消息 WebSocket 配置广播未就绪');
  const config = items => ({ groups: [{ id: 'tools', name: '工具' }], items });
  const safeItem = { id: 'safe', text: 'check safe', groupId: 'tools' };
  const removableItem = { id: 'removable', text: 'check removable', groupId: 'tools' };
  pushQuickConfig(config([safeItem, removableItem]));
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.quick-message-chip')).some(row => row.dataset.quickId === 'safe'));
  await quick.fill('check');
  await button(/工具.*check safe/).waitFor();
  check(await quickId() === 'safe', '主动修改查询后未默认选中首项');
  await press('ArrowDown');
  check(await quickId() === 'removable', '初始方向键未选中第二个快捷消息');
  pushQuickConfig(config([removableItem, safeItem]));
  await page.waitForFunction(() => {
    const input = document.getElementById('quick-message-search');
    const rows = Array.from(document.querySelectorAll('.quick-message-chip')).map(row => row.dataset.quickId);
    return rows.join(',') === 'removable,safe'
      && document.getElementById(input.getAttribute('aria-activedescendant'))?.dataset.quickId === 'removable';
  });
  pushQuickConfig(config([safeItem]));
  await page.waitForFunction(() => !document.getElementById('quick-message-search').hasAttribute('aria-activedescendant'));
  pushQuickConfig(config([safeItem]));
  pushQuickConfig(config([{ ...safeItem, text: 'check safe updated' }]));
  await button(/check safe updated/).waitFor();
  check(!await quickId(), '删除后重复配置刷新自动选中了其他快捷消息');
  await press('Enter');
  check(sent.length === 1 && await input.inputValue() === text, '删除后回车误发或覆盖输入框');
  await press('ArrowDown');
  check(await quickId() === 'safe', '方向键未恢复快捷消息选择');
  pushQuickConfig(config([safeItem]));
  await page.waitForFunction(() => document.querySelector('.quick-message-chip')?.title === 'check safe');
  await press('Enter');
  check(!await quickId() && sent.length === 1 && await input.inputValue() === text, '同一 ID 改写正文后回车覆盖了草稿');
  await press('ArrowUp');
  check(await quickId() === 'safe', '修改正文后上方向键未恢复选择');
  pushQuickConfig(config([{ ...safeItem, immediateSend: true }]));
  await page.waitForFunction(() => !document.getElementById('quick-message-search').hasAttribute('aria-activedescendant'));
  await press('Enter');
  check(sent.length === 1, '同一快捷消息切换为立即发送后回车误发');
  await press('ArrowDown');
  check(await quickId() === 'safe', '同一快捷消息变更后方向键未恢复选择');
  await press('Enter');
  for (let n = 0; sent.length < 2 && n < 80; n++) await page.waitForTimeout(25);
  check(sent.length === 2 && JSON.stringify(sent[1]).includes('check safe'), '方向键恢复选择后立即发送次数或内容不符');
  // 首页无法立即发送，拒绝前不能改掉原有草稿。
  await page.reload();
  await page.waitForFunction(() => SessionTrafficSmoke.inspect().sessionId === 'traffic-session' && !SessionTrafficSmoke.inspect().loading);
  await button('返回首页').click();
  await input.fill('首页的草稿');
  await press('Control+p');
  await quick.fill('直接发出');
  await button(/工具.*直接发出/).waitFor();
  await press('Enter');
  await page.getByText('请先选择或新建会话，再发送这条消息。', { exact: true }).first().waitFor();
  check(sent.length === 2 && await input.inputValue() === '首页的草稿', '首页误发或草稿丢失');
  check(!errors.length, errors.join('\n'));
  return { expanded: names[1], sent: sent.length, errors };
}
