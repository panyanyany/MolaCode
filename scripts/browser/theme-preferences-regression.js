// 在真实 App 的认证夹具中验收深浅双模式三层表面、切换持久化、高对比浮层与窄屏控制入口。
async (page) => {
  const url = 'http://127.0.0.1:8127/?session=traffic-session';
  const ready = async (view) => {
    await view.locator('#app').waitFor({ state: 'visible' });
    await view.waitForFunction(() => window.SessionTrafficSmoke?.inspect().loadedSessionId === 'traffic-session');
  };
  const assert = (value, message) => { if (!value) throw new Error(message); };

  // 共享页面内高对比与三层表面验收器（支持 rgba 透明度合成、try/finally 恢复临时 DOM、分项精确报错）。
  const verifyThemeVisuals = async (view, expected) => {
    await view.locator('#settings-btn').click();
    await view.locator('#unified-save-btn').waitFor({ state: 'visible' });
    let failures;
    try {
      failures = await view.evaluate((spec) => {
      const parseRgba = (str) => {
        const m = String(str || '').match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
        return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : [0, 0, 0, 1];
      };
      const composite = (fg, bg) => {
        const a = fg[3];
        return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
      };
      const luminance = ([r, g, b]) => [r, g, b].map((v) => {
        const c = v / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      }).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
      const contrastRatio = (fgStr, bgStr, backdropStr) => {
        const backdrop = parseRgba(backdropStr || 'rgb(0, 0, 0)');
        const bg = composite(parseRgba(bgStr), backdrop);
        const fg = composite(parseRgba(fgStr), bg);
        const l1 = luminance(fg);
        const l2 = luminance(bg);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const errors = [];
      const checkContrast = (label, fgStr, bgStr, backdropStr, min = 4.5) => {
        const ratio = contrastRatio(fgStr, bgStr, backdropStr);
        if (!(ratio >= min)) errors.push(`${label} 对比度不足: ${ratio.toFixed(2)} < ${min} (fg=${fgStr}, bg=${bgStr})`);
      };

      const sidebarBg = getComputedStyle(document.querySelector('#sidebar')).backgroundColor;
      const chatBg = getComputedStyle(document.querySelector('.chat-main')).backgroundColor;
      const inputBg = getComputedStyle(document.querySelector('.input-area')).backgroundColor;
      if (sidebarBg !== spec.sidebarBg) errors.push(`${spec.name} 侧栏底色不符: ${sidebarBg} !== ${spec.sidebarBg}`);
      if (chatBg !== spec.chatBg) errors.push(`${spec.name} 主画布底色不符: ${chatBg} !== ${spec.chatBg}`);
      if (inputBg !== spec.inputBg) errors.push(`${spec.name} 浮动输入台底色不符: ${inputBg} !== ${spec.inputBg}`);

      // 常显「⋯」在选中和未选中行都应透出侧栏底色。
      const moreButtons = document.querySelectorAll('.session-item-more-btn');
      if (!moreButtons.length) errors.push('缺少会话更多按钮');
      for (const button of moreButtons) {
        const style = getComputedStyle(button);
        if (parseRgba(style.backgroundColor)[3] || parseRgba(style.borderTopColor)[3]) {
          errors.push(`${spec.name} 会话更多按钮出现不透明底色或边框`);
        }
      }
      const activeItem = document.querySelector('.session-item.active');
      if (!activeItem) {
        errors.push(`${spec.name} 缺少选中会话 .session-item.active`);
      } else {
        const activeBg = getComputedStyle(activeItem).backgroundColor;
        const activeTitle = activeItem.querySelector('.session-item-title');
        const activeMeta = activeItem.querySelector('.session-item-updated');
        const activeCount = activeItem.querySelector('.session-item-updated-count');
        if (!activeTitle || !activeMeta) {
          errors.push(`${spec.name} 选中会话缺少标题或时间节点`);
        } else {
          checkContrast(`${spec.name} 选中会话标题`, getComputedStyle(activeTitle).color, activeBg, sidebarBg);
          checkContrast(`${spec.name} 选中会话时间`, getComputedStyle(activeMeta).color, activeBg, sidebarBg);
          if (activeCount) checkContrast(`${spec.name} 选中会话计数`, getComputedStyle(activeCount).color, activeBg, sidebarBg);
        }
      }

      const sendBtn = document.querySelector('#send-btn');
      const abortBtn = document.querySelector('#abort-btn');
      const newChatBtn = document.querySelector('#new-chat-btn');
      const gitBadge = document.querySelector('#git-badge');
      const saveBtn = document.querySelector('#unified-save-btn');
      for (const [label, el, backdrop] of [
        ['发送按钮', sendBtn, inputBg],
        ['停止按钮', abortBtn, inputBg],
        ['新建按钮', newChatBtn, sidebarBg],
        ['Git 徽标', gitBadge, chatBg],
        ['设置保存按钮', saveBtn, chatBg],
      ]) {
        if (!el) {
          errors.push(`${spec.name} 缺少 ${label}`);
        } else {
          const s = getComputedStyle(el);
          checkContrast(`${spec.name} ${label}`, s.color, s.backgroundColor, backdrop);
        }
      }

      const hint = document.querySelector('#session-sync-hint');
      const prevHintHidden = hint.hidden;
      const prevHintClass = hint.className;
      try {
        hint.hidden = false;
        hint.className = 'toast-notification session-sync-hint show';
        const normalStyle = getComputedStyle(hint);
        checkContrast(`${spec.name} 顶部同步提示`, normalStyle.color, normalStyle.backgroundColor, chatBg);
        if (normalStyle.textTransform !== 'none') errors.push(`${spec.name} 同步提示不应强制大写: ${normalStyle.textTransform}`);

        hint.className = 'toast-notification session-sync-hint warning show';
        const warnStyle = getComputedStyle(hint);
        checkContrast(`${spec.name} 顶部慢同步警告`, warnStyle.color, warnStyle.backgroundColor, chatBg);
        if (warnStyle.textTransform !== 'none') errors.push(`${spec.name} 警告提示不应强制大写: ${warnStyle.textTransform}`);
      } finally {
        hint.className = prevHintClass;
        hint.hidden = prevHintHidden;
      }

      const hadReconnecting = document.body.classList.contains('ws-reconnecting');
      try {
        document.body.classList.add('ws-reconnecting');
        const reconnectStyle = getComputedStyle(document.body, '::before');
        checkContrast(`${spec.name} 断线重连横幅`, reconnectStyle.color, reconnectStyle.backgroundColor, chatBg);
      } finally {
        if (!hadReconnecting) document.body.classList.remove('ws-reconnecting');
      }

      const loadingOverlay = document.querySelector('#session-loading-overlay');
      const prevLoadingHidden = loadingOverlay.hidden;
      try {
        loadingOverlay.hidden = false;
        const card = loadingOverlay.querySelector('.session-loading-card');
        const title = loadingOverlay.querySelector('.session-loading-title');
        checkContrast(`${spec.name} 会话加载卡片标题`, getComputedStyle(title).color, getComputedStyle(card).backgroundColor, chatBg);
      } finally {
        loadingOverlay.hidden = prevLoadingHidden;
      }

      const assistantBubble = document.querySelector('.msg.assistant .msg-bubble');
      if (assistantBubble) {
        const probeLink = document.createElement('a');
        probeLink.href = 'https://example.com';
        probeLink.textContent = '示例链接';
        assistantBubble.appendChild(probeLink);
        const probeTyping = document.createElement('div');
        probeTyping.className = 'typing-indicator';
        probeTyping.innerHTML = '<span></span><span></span><span></span>';
        assistantBubble.appendChild(probeTyping);
        const probeCrumb = document.createElement('span');
        probeCrumb.className = 'dir-browser-crumb-current';
        probeCrumb.textContent = 'webcoding';
        document.body.appendChild(probeCrumb);
        try {
          const linkStyle = getComputedStyle(probeLink);
          const bubbleStyle = getComputedStyle(assistantBubble);
          checkContrast(`${spec.name} 正文链接`, linkStyle.color, bubbleStyle.backgroundColor, chatBg);
          if (linkStyle.color === bubbleStyle.color) errors.push(`${spec.name} 正文链接颜色与普通正文相同: ${linkStyle.color}`);
          if (!linkStyle.textDecorationLine.includes('underline')) errors.push(`${spec.name} 正文链接缺少默认下划线: ${linkStyle.textDecorationLine}`);
          const dotStyle = getComputedStyle(probeTyping.querySelector('span'));
          checkContrast(`${spec.name} 等待三点指示器`, dotStyle.backgroundColor, bubbleStyle.backgroundColor, chatBg, 3.0);
          const crumbStyle = getComputedStyle(probeCrumb);
          checkContrast(`${spec.name} 目录当前路径胶囊`, crumbStyle.color, crumbStyle.backgroundColor, chatBg);
        } finally {
          probeLink.remove();
          probeTyping.remove();
          probeCrumb.remove();
        }
      }

      const assistantAvatarIcon = document.querySelector('.msg.assistant .msg-avatar .msg-avatar-icon[data-agent]');
      if (!assistantAvatarIcon) {
        errors.push(`${spec.name} 助手头像缺少对应 Agent 图标`);
      } else if (getComputedStyle(assistantAvatarIcon).backgroundImage === 'none') {
        errors.push(`${spec.name} 助手头像 Agent 图标未加载背景图`);
      }

      return errors;
      }, expected);
    } finally {
      await view.locator('#settings-overlay .settings-close').click();
    }
    assert(failures.length === 0, failures.join('；'));
  };

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url);
  await ready(page);
  assert(await page.locator('html').getAttribute('data-theme') === 'molacode', '新用户默认使用深色主题');
  assert(await page.locator('.brand-molacode').isVisible(), '显示 MolaCode 主题标识');
  assert(await page.getByRole('button', { name: '返回首页' }).isVisible(), '品牌是可访问的首页按钮');
  assert(await page.getByRole('button', { name: '返回首页' }).evaluate(button => {
    button.focus();
    return document.activeElement === button;
  }), '品牌按钮可用键盘聚焦');
  assert(await page.locator('#sidebar').evaluate(el => el.getBoundingClientRect().width) === 244, '默认桌面侧栏收紧');
  assert(await page.evaluate(() => localStorage.getItem('webcoding-theme')) === null, '默认值没有误写为用户偏好');
  await verifyThemeVisuals(page, {
    name: '深色模式',
    sidebarBg: 'rgb(27, 43, 34)',
    chatBg: 'rgb(21, 22, 20)',
    inputBg: 'rgb(43, 46, 42)',
  });

  await page.locator('#settings-btn').click();
  assert(await page.locator('#theme-select option[value="molacode"]').textContent().then(text => /深色/.test(text)), '设置清晰标注 MolaCode 深色主题');
  assert(await page.locator('#theme-select option[value="molacode-light"]').textContent().then(text => /亮色/.test(text)), '设置清晰标注 MolaCode 亮色主题');
  await page.locator('#theme-select').selectOption('molacode-light');
  await page.locator('#settings-overlay .settings-close').click();
  assert(await page.locator('html').getAttribute('data-theme') === 'molacode-light', '设置切换到亮色主题');
  await page.reload();
  await ready(page);
  assert(await page.locator('html').getAttribute('data-theme') === 'molacode-light', '刷新保留亮色主题');
  await verifyThemeVisuals(page, {
    name: '亮色模式',
    sidebarBg: 'rgb(220, 231, 220)',
    chatBg: 'rgb(245, 241, 232)',
    inputBg: 'rgb(255, 255, 255)',
  });

  await page.locator('#settings-btn').click();
  await page.locator('#theme-select').selectOption('localhost');
  assert(await page.locator('html').getAttribute('data-theme') === 'localhost', '极简主题仍可切换');
  await page.locator('#theme-select').selectOption('default');
  await page.reload();
  await ready(page);
  assert(await page.locator('html').getAttribute('data-theme') === 'default', '刷新保留经典主题');
  assert(await page.locator('.brand-classic').isVisible(), '旧主题显示原有标识');
  assert(await page.locator('#sidebar').evaluate(el => el.getBoundingClientRect().width) === 320, '旧主题使用原有侧栏宽度');
  await page.locator('#settings-btn').click();
  await page.locator('#theme-select').selectOption('molacode');
  await page.reload();
  await ready(page);
  assert(await page.locator('html').getAttribute('data-theme') === 'molacode', '刷新保留深色主题');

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
    assert(await view.locator('#unified-status').isHidden(), '空渠道状态不占用设置面板空间');
    await view.locator('#settings-overlay .settings-close').click();
    const supportsSpeech = await view.evaluate(() =>
      typeof (window.SpeechRecognition || window.webkitSpeechRecognition) === 'function');
    assert(await view.locator('#voice-input-btn').isVisible() === supportsSpeech, '手机保留原有的语音能力检测');
    assert(await view.evaluate(() => {
      const icon = document.querySelector('.msg.assistant .msg-avatar .msg-avatar-icon[data-agent]');
      if (!icon) return false;
      const style = getComputedStyle(icon);
      const rect = icon.getBoundingClientRect();
      return style.backgroundImage !== 'none' && Math.round(rect.width) === 14 && Math.round(rect.height) === 14;
    }), '手机助手头像 Agent 图标正常加载且尺寸为 14px');
    for (const id of ['menu-btn', 'file-panel-btn', 'git-panel-btn', 'settings-btn', 'model-usage-btn',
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
        const input = document.querySelector('.input-area').getBoundingClientRect();
        const user = document.querySelector('.messages .msg.user');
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
        const inputAligned = Math.abs(input.left - 6) <= 1 && Math.abs(innerWidth - input.right - 6) <= 1;
        return fillsRow(user) && fillsRow(assistant) && inputAligned &&
          assistantAvatar.right < midpoint && userAvatar.left > midpoint &&
          assistantAvatar.bottom <= assistant.querySelector('.msg-bubble').getBoundingClientRect().top &&
          userAvatar.bottom <= user.querySelector('.msg-bubble').getBoundingClientRect().top;
      }), `${width}px 下双方气泡与浮动输入台对齐 6px 边距，头像分别位于左上和右上`);
      assert(await view.locator('#model-picker-label').evaluate(label =>
        label.textContent === 'gpt-6.2-sol' && label.scrollWidth <= label.clientWidth),
      `${width}px 下工具栏完整显示常用 Codex 模型名`);
      assert(await view.locator('.msg.assistant:not(#streaming-msg) .msg-meta-left').last().evaluate(meta =>
        meta.textContent.includes('模型 gpt-6.2-sol') && getComputedStyle(meta).whiteSpace === 'normal'
          && meta.scrollWidth <= meta.clientWidth),
      `${width}px 下回复页脚可换行以完整显示模型`);
    }
    // 切换亮色模式验收移动端内边距未遭桌面规则覆写且深浅选中态更多按钮高对比。
    await view.setViewportSize({ width: 390, height: 844 });
    await view.locator('#settings-btn').click();
    await view.locator('#theme-select').selectOption('molacode-light');
    await view.locator('#settings-overlay .settings-close').click();
    assert(await view.locator('html').getAttribute('data-theme') === 'molacode-light', '移动端可切换到亮色主题');
    assert(await view.evaluate(() => {
      const bubble = document.querySelector('.msg.assistant .msg-bubble');
      const style = getComputedStyle(bubble);
      const input = document.querySelector('.input-area').getBoundingClientRect();
      return parseFloat(style.paddingLeft) === 10 && parseFloat(style.paddingRight) === 10
        && Math.abs(input.left - 6) <= 1 && Math.abs(innerWidth - input.right - 6) <= 1;
    }), '亮色移动端保留 10px 紧凑气泡内边距与 6px 浮动输入台边距');
    await view.locator('#settings-btn').click();
    await view.locator('#theme-select').selectOption('molacode');
    await view.locator('#settings-overlay .settings-close').click();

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
