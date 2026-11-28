// 在真实 App 的认证夹具中验收默认主题、切换持久化和窄屏控制入口。
async (page) => {
  const url = 'http://127.0.0.1:8127/?session=traffic-session';
  const ready = async (view) => {
    await view.locator('#app').waitFor({ state: 'visible' });
    await view.waitForFunction(() => window.SessionTrafficSmoke?.inspect().loadedSessionId === 'traffic-session');
  };
  const assert = (value, message) => { if (!value) throw new Error(message); };
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url);
  await ready(page);
  assert(await page.locator('html').getAttribute('data-theme') === 'molacode', '新用户默认使用墨绿主题');
  assert(await page.locator('.brand-molacode').isVisible(), '显示墨绿主题标识');
  assert(await page.locator('#theme-toggle-btn').isVisible(), 'MolaCode 主题显示顶栏深浅切换按钮');
  assert(await page.locator('#sidebar').evaluate(el => el.getBoundingClientRect().width) === 244, '默认桌面侧栏收紧');
  assert(await page.evaluate(() => localStorage.getItem('webcoding-theme')) === null, '默认值没有误写为用户偏好');
  await page.locator('#theme-toggle-btn').click();
  assert(await page.locator('html').getAttribute('data-theme') === 'molacode-light', '顶栏一键切换到亮色瓷绿主题');
  await page.reload();
  await ready(page);
  assert(await page.locator('html').getAttribute('data-theme') === 'molacode-light', '刷新保留亮色瓷绿主题');
  await page.locator('#settings-btn').click();
  await page.locator('#theme-select').selectOption('localhost');
  assert(await page.locator('html').getAttribute('data-theme') === 'localhost', '极简主题仍可切换');
  assert(await page.locator('#theme-toggle-btn').isHidden(), '极简主题下隐藏 MolaCode 深浅切换按钮');
  await page.locator('#theme-select').selectOption('default');
  await page.reload();
  await ready(page);
  assert(await page.locator('html').getAttribute('data-theme') === 'default', '刷新保留经典主题');
  assert(await page.locator('.brand-classic').isVisible(), '旧主题显示原有标识');
  assert(await page.locator('#theme-toggle-btn').isHidden(), '经典主题下隐藏 MolaCode 深浅切换按钮');
  assert(await page.locator('#sidebar').evaluate(el => el.getBoundingClientRect().width) === 320, '旧主题使用原有侧栏宽度');
  await page.locator('#settings-btn').click();
  await page.locator('#theme-select').selectOption('molacode');
  await page.reload();
  await ready(page);
  assert(await page.locator('html').getAttribute('data-theme') === 'molacode', '刷新保留墨绿主题');

  const mobile = await page.context().browser().newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  });
  try {
    const view = await mobile.newPage();
    await view.goto(url);
    await ready(view);
    await view.locator('#menu-btn').click();
    const sessionRow = view.locator('.session-item[data-id="traffic-session"]');
    await sessionRow.locator('.session-item-more-btn').waitFor();
    assert(await sessionRow.evaluate(row => {
      const meta = row.querySelector('.session-item-updated').getBoundingClientRect();
      const menu = row.querySelector('.session-item-more-btn').getBoundingClientRect();
      return menu.left - meta.right >= 4 && menu.right <= row.getBoundingClientRect().right;
    }), '移动侧栏的会话时间和计数与更多按钮留出间距');
    await view.evaluate(() => {
      window.SessionTrafficSmoke?.recoveryFrame?.({
        type: 'projects_config',
        projects: [{ id: 'fixture-proj', name: 'FixtureRepo', path: '/tmp/fixture-repo' }],
      });
      window.SessionTrafficSmoke?.recoveryFrame?.({
        type: 'projects_git_status',
        statuses: { 'fixture-proj': { isRepo: true, branch: 'main', total: 4, modified: 4 } },
      });
    });
    assert(await view.locator('.project-group-header').first().evaluate(header => {
      const git = header.querySelector('.project-group-git')?.getBoundingClientRect();
      const count = header.querySelector('.project-group-count')?.getBoundingClientRect();
      const actions = header.querySelector('.project-group-actions')?.getBoundingClientRect();
      if (!git || !count || !actions || git.width <= 0) return false;
      return git.right <= count.left + 1 && actions.left >= count.right - 1 && actions.right <= header.getBoundingClientRect().right + 1;
    }), '移动侧栏的项目操作按钮不遮挡项目计数与 Git 徽标');
    await sessionRow.getByRole('button', { name: '更多操作' }).click();
    assert(await view.locator('.sidebar-ctx-menu').getByRole('button', { name: /重命名/ }).isVisible(), '侧栏更多菜单仍可打开');
    await view.locator('#sidebar-overlay').click({ position: { x: 365, y: 390 } });
    await view.locator('#settings-btn').click();
    const save = view.locator('#unified-save-btn');
    const hasReadableContrast = control => control.evaluate(element => {
      const luminance = color => color.match(/\d+/g).slice(0, 3).map(value => {
        const channel = Number(value) / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      }).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
      const style = getComputedStyle(element);
      const colors = [luminance(style.color), luminance(style.backgroundColor)];
      return (Math.max(...colors) + 0.05) / (Math.min(...colors) + 0.05) >= 4.5;
    });
    assert(await hasReadableContrast(save), '设置保存按钮文字与底色的对比度至少为 4.5');
    assert(await hasReadableContrast(view.locator('#git-badge')), 'Git 数字徽标文字与底色的对比度至少为 4.5');
    assert(await view.locator('#unified-status').isHidden(), '空渠道状态不占用设置面板空间');
    await view.locator('#settings-overlay .settings-close').click();
    const supportsSpeech = await view.evaluate(() =>
      typeof (window.SpeechRecognition || window.webkitSpeechRecognition) === 'function');
    assert(await view.locator('#voice-input-btn').isVisible() === supportsSpeech, '手机保留原有的语音能力检测');
    for (const id of ['menu-btn', 'file-panel-btn', 'git-panel-btn', 'theme-toggle-btn', 'settings-btn', 'export-session-btn',
      'chat-outline-btn', 'model-picker-btn', 'effort-control-btn', 'mode-control-btn', 'provider-control-btn',
      ...(supportsSpeech ? ['voice-input-btn'] : []), 'attach-btn', 'session-debug-toggle']) {
      const control = view.locator(`#${id}`);
      assert(await control.isVisible(), `手机缺少 ${id}`);
      assert(await control.evaluate(el => el.getBoundingClientRect().right <= innerWidth), `手机控件溢出 ${id}`);
    }
    if (await view.locator('#topbar-project-wrap').isVisible()) {
      assert(await view.locator('#topbar-project-btn').evaluate(el => el.getBoundingClientRect().right <= innerWidth), '手机顶栏项目胶囊不溢出');
    }
    assert(await view.locator('#send-btn').isVisible(), '空闲时能发送');
    assert(await view.locator('#abort-btn').isHidden(), '空闲时不显示停止');
    await view.locator('#session-debug-toggle').click();
    assert(await view.locator('#session-debug-panel').isVisible(), '手机能打开调试面板');
    await view.locator('#session-debug-toggle').click();
    await view.evaluate(() => {
      const smoke = window.SessionTrafficSmoke;
      const sessionId = smoke.inspect().sessionId;
      const timestamp = new Date().toISOString();
      const requestId = 'theme-mobile-question';
      const messageId = 'theme-mobile-assistant';
      const questions = [{ id: 'scope', header: '验证范围', question: '这次要验证哪些端？',
        options: [{ label: '桌面端和移动端', description: '' }, { label: '仅桌面端', description: '' }] }];
      const messages = [
        { role: 'assistant', content: '上一轮回复。', status: 'completed', model: 'gpt-6.2-sol',
          timestamp, turnStartedAt: timestamp, firstResponseAt: timestamp, completedAt: timestamp },
        { role: 'user', content: '修复回复完成时的视口跳动。', clientMessageId: 'theme-mobile-user', timestamp },
        { role: 'assistant', content: '', status: 'streaming', messageId,
          segments: [{ type: 'question_history', questionBatchId: requestId, mode: 'blocking', status: 'pending', questions }] },
      ];
      smoke.startFreshStreaming();
      smoke.recoveryFrame({ type: 'user_input_state', sessionId, requests: [{
        sessionId, requestId, assistantMessageId: messageId, threadId: 'fixture-thread', turnId: 'fixture-turn',
        itemId: 'fixture-item', replyMode: 'native', isBlocking: true, status: 'pending', createdAt: timestamp, questions,
      }] });
      smoke.recoveryFrame({ type: 'session_info', sessionId, agent: 'codex', authoritative: true, replaceMessages: true,
        isRunning: true, model: 'gpt-6.2-sol', eventSequence: 1000, updated: timestamp, messages, historyBuffered: messages.length,
        historyTotal: messages.length, historyPending: false });
    });
    const card = view.locator('#streaming-msg .user-input-card');
    await card.getByText('等待你回答').waitFor();
    for (const width of [390, 320]) {
      await view.setViewportSize({ width, height: 844 });
      assert(await view.evaluate(() => {
        const chat = document.querySelector('.messages').getBoundingClientRect();
        const user = document.querySelector('.messages > .msg.user');
        const assistant = document.querySelector('#streaming-msg');
        const fillsRow = message => {
          const bubble = message.querySelector('.msg-bubble');
          const rect = bubble.getBoundingClientRect();
          const style = getComputedStyle(bubble);
          return Math.abs(rect.left - chat.left - 6) <= 1 && Math.abs(chat.right - rect.right - 6) <= 1
            && parseFloat(style.paddingLeft) >= 8 && parseFloat(style.paddingRight) >= 8;
        };
        const assistantAvatar = assistant.querySelector('.msg-avatar').getBoundingClientRect();
        const userAvatar = user.querySelector('.msg-avatar').getBoundingClientRect();
        const midpoint = chat.left + chat.width / 2;
        return fillsRow(user) && fillsRow(assistant) &&
          assistantAvatar.right < midpoint && userAvatar.left > midpoint &&
          assistantAvatar.bottom <= assistant.querySelector('.msg-bubble').getBoundingClientRect().top &&
          userAvatar.bottom <= user.querySelector('.msg-bubble').getBoundingClientRect().top;
      }), `${width}px 下双方气泡铺满消息区，头像分别位于左上和右上`);
      assert(await view.locator('#model-picker-label').evaluate(label =>
        label.textContent === 'gpt-6.2-sol' && label.scrollWidth <= label.clientWidth),
      `${width}px 下工具栏完整显示常用 Codex 模型名`);
      assert(await view.locator('.msg.assistant:not(#streaming-msg) .msg-meta-left').last().evaluate(meta =>
        meta.textContent.includes('模型 gpt-6.2-sol') && getComputedStyle(meta).whiteSpace === 'normal'
          && meta.scrollWidth <= meta.clientWidth),
      `${width}px 下回复页脚可换行以完整显示模型`);
    }
    assert(await card.getByRole('button', { name: '关闭并停止' }).isVisible(), '移动端仍可停止原任务');
    const submit = card.getByRole('button', { name: '提交回答' });
    assert(await submit.isDisabled(), '未选择答案时禁用提交');
    await card.getByRole('radio', { name: '桌面端和移动端' }).check();
    assert(await submit.isEnabled(), '选择后可显式提交');
    assert(await view.locator('#abort-btn').isVisible(), '运行中停止按钮可达');
    assert(await view.locator('#send-btn').isVisible(), 'Codex 支持在运行时追加');
  } finally {
    await mobile.close();
  }
  return { defaultTheme: 'molacode', persistedThemes: true, mobileLayoutWidths: [390, 320], mobileControlsReachable: true };
}
