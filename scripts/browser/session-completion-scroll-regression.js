// 用有序终态验证虚拟化 Keyed 消息列表：图片晚到保持贴底、非贴底终态不跳回历史顶部、大纲与回底按钮正常。
async (page) => {
  const origin = 'http://127.0.0.1:8127';
  const logs = [];
  const pageErrors = [];
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const count = 220;
  const root = page.locator('#messages');
  const image = page.getByRole('img', { name: '延迟加载图片' });
  const distance = () => root.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop);
  const holdImage = async round => {
    let release;
    const ready = new Promise(resolve => { release = resolve; });
    await page.route(`**/fixture/late-preview-${round}.svg`, async route => {
      await ready;
      await route.fulfill({ contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="360" height="560"><rect width="360" height="560" fill="#357"/></svg>' });
    });
    return release;
  };
  page.on('console', message => {
    const separator = 'completion-scroll:summary ';
    if (message.text().includes(separator)) logs.push(JSON.parse(message.text().split(separator)[1]));
  });
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(`${origin}/?session=traffic-session`);
  await page.waitForFunction(() => {
    const state = window.SessionTrafficSmoke?.inspect();
    return state?.targetId && !state.loading && !state.initialPending && state.loadedSessionId === state.sessionId;
  });
  await page.evaluate(count => {
    const sessionId = 'traffic-session';
    const messages = Array.from({ length: count }, (_, index) => ({
      role: 'user', clientMessageId: `completion-message-${index}`, content: `夹具消息 ${index}`,
    }));
    const snapshot = { sessionId, agent: 'codex', authoritative: true, isRunning: false,
      historyPending: true, historyBuffered: count, historyTotal: count + 1, messages };
    SessionTrafficSmoke.recoveryFrame({ ...snapshot, type: 'session_info', eventSequence: 100 });
  }, count);
  const waitForRender = () => page.waitForFunction(() => document.getElementById('messages').dataset.renderComplete === 'true');
  await waitForRender();
  assert(await distance() <= 2, '终态前的消息区应已贴底');

  // 确认虚拟列表已激活：逻辑总数 220，但 DOM 仅挂载视口窗口，不再塞满 220 个节点。
  const initialCounts = await root.evaluate(element => ({
    logical: Number(element.dataset.renderMessageCount || 0),
    mounted: element.querySelectorAll('.messages-virtual-item').length,
    overflowAnchor: getComputedStyle(element).overflowAnchor,
  }));
  assert(initialCounts.logical === count, `逻辑消息数应为 ${count}，实际 ${initialCounts.logical}`);
  assert(initialCounts.mounted > 0 && initialCounts.mounted < 60, `虚拟列表应只挂载可视窗口，实际 ${initialCounts.mounted}`);
  assert(initialCounts.overflowAnchor === 'none', `消息区必须禁用原生 overflow-anchor，实际 ${initialCounts.overflowAnchor}`);

  // 标记一条未变的历史 DOM 节点，验证同会话终态更新执行 Keyed 原地协调而非整页清空重建。
  await root.evaluate(() => {
    const existing = document.querySelector('[data-message-identity="completion-message-218"]');
    if (existing) existing.dataset.keyedKeepMarker = 'kept';
  });

  const sendTerminal = (round, appendExtra = false) => page.evaluate(({ count, origin, round, appendExtra }) => {
    const sessionId = 'traffic-session';
    const messages = Array.from({ length: count - 1 }, (_, index) => ({
      role: 'user', clientMessageId: `completion-message-${index}`, content: `夹具消息 ${index}`,
    }));
    messages.push({ role: 'assistant', messageId: 'completion-reply-1', timestamp: '2026-11-27T13:19:06Z',
      status: 'completed', content: `最终回复\n\n![延迟加载图片](${origin}/fixture/late-preview-1.svg)` });
    if (appendExtra) {
      messages.push({ role: 'assistant', messageId: `completion-reply-${round}`, timestamp: '2026-11-27T13:20:06Z',
        status: 'completed', content: `第二轮回复\n\n![延迟加载图片2](${origin}/fixture/late-preview-${round}.svg)` });
    }
    SessionTrafficSmoke.recoveryFrame({
      type: 'session_event', event: { eventId: `fixture-terminal-${round}`, sessionId, sessionSeq: 100 + round, type: 'assistant_completed',
        timestamp: '2026-11-27T13:20:06Z', payload: { turnTerminal: true, snapshot: {
          sessionId, agent: 'codex', authoritative: true, isRunning: false,
          historyPending: true, historyBuffered: messages.length, historyTotal: messages.length + 1, messages,
        } } },
    });
  }, { count, origin, round, appendExtra });

  // 滑块点按和触底下拖都不应撤销跟随，实际向上拖动才改变阅读位置。
  const dragThumb = dy => page.locator('#custom-scrollbar-thumb').evaluate((thumb, dy) => {
    thumb.dispatchEvent(new MouseEvent('mousedown', { clientY: 100, bubbles: true }));
    if (dy) document.dispatchEvent(new MouseEvent('mousemove', { clientY: 100 + dy }));
    document.dispatchEvent(new MouseEvent('mouseup'));
  }, dy);
  await dragThumb(0);
  await dragThumb(10);
  assert(await distance() <= 2, '点按和触底下拖应保持贴底');

  // Round 1：贴底状态下终态快照带晚到 560px 图片 -> 未变历史节点原样保留，图片加载完仍保持贴底。
  const releaseImage = await holdImage(1);
  try {
    await sendTerminal(1);
    await image.waitFor({ state: 'attached' });
  } finally {
    releaseImage();
  }
  await waitForRender();
  await page.waitForFunction(() => document.querySelector('#messages img[alt="延迟加载图片"]')?.naturalHeight > 0);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const keptMarker = await root.evaluate(() => document.querySelector('[data-message-identity="completion-message-218"]')?.dataset.keyedKeepMarker);
  assert(keptMarker === 'kept', '同会话终态快照不得销毁重建未变历史消息 DOM');
  const distanceAfterImage = await distance();
  assert(distanceAfterImage <= 4, `图片取得尺寸后视口丢失贴底，距底 ${distanceAfterImage}px`);

  // Round 2：复现 7ec4a5e6 事故场景——先真滚轮离开贴底（约 480px），再到达终态快照与 560px 晚到图片，
  // 验证阅读锚点消息纹丝不动，绝不跳回历史顶部！
  const readAnchor = () => root.evaluate(element => {
    const top = element.getBoundingClientRect().top + element.clientTop;
    const wrappers = Array.from(element.querySelectorAll('.messages-virtual-item'))
      .sort((a, b) => Number(a.dataset.index || 0) - Number(b.dataset.index || 0));
    const anchorWrapper = wrappers.find(wrapper => wrapper.getBoundingClientRect().bottom > top);
    const msg = anchorWrapper?.querySelector('.msg');
    return {
      id: msg?.dataset.messageIdentity || msg?.dataset.assistantMessageId || null,
      offset: anchorWrapper ? Math.round(anchorWrapper.getBoundingClientRect().top - top) : null,
    };
  });
  await dragThumb(-5);
  assert(await distance() > 4, '向上拖动滑块应离开底部');
  const box = await root.boundingBox();
  await page.mouse.move(box.x + 40, box.y + box.height / 2);
  await page.mouse.wheel(0, -480);
  await page.waitForFunction(() => {
    const element = document.getElementById('messages');
    return element.scrollHeight - element.clientHeight - element.scrollTop >= 400;
  });
  const readingAnchor = await readAnchor();
  assert(!!readingAnchor.id, '上滚后必须捕获到有效的可见锚点消息');

  const releaseReadingImage = await holdImage(2);
  try {
    await sendTerminal(2, true);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  } finally {
    releaseReadingImage();
  }
  await waitForRender();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const finalAnchor = await readAnchor();
  assert(finalAnchor.id === readingAnchor.id && Math.abs(finalAnchor.offset - readingAnchor.offset) <= 4,
    `非贴底终态落定后阅读锚点漂移：${JSON.stringify({ readingAnchor, finalAnchor })}`);

  const latest = page.locator('#scroll-bottom-btn');
  await latest.click();
  await page.waitForFunction(() => {
    const element = document.getElementById('messages');
    return element.scrollHeight - element.clientHeight - element.scrollTop <= 4;
  });

  // 回归：虚拟行使用 transform 定位会创建独立层叠上下文，展开用户消息「⋯」操作菜单时必须浮在下方助手消息之上不被遮挡。
  const menuHitResult = await page.evaluate(() => {
    const messages = document.getElementById('messages');
    const userRows = Array.from(document.querySelectorAll('.messages-virtual-item'))
      .filter(row => row.querySelector('.msg.user .msg-meta-menu-trigger'))
      .sort((a, b) => Number(a.dataset.index || 0) - Number(b.dataset.index || 0));
    const targetRow = userRows.at(-1);
    if (!targetRow || !messages) return { ok: false, reason: 'no_user_row' };
    // 把目标用户行滚入视口上部，让其下方的助手消息紧贴下方并覆盖菜单纵向范围，真实检验层叠顺序。
    const rowTop = Number.parseFloat((targetRow.style.transform || '').replace(/[^\d.-]/g, '')) || 0;
    messages.scrollTop = Math.max(0, rowTop - 40);
    const trigger = targetRow.querySelector('.msg-meta-menu-trigger');
    const menu = targetRow.querySelector('.msg-meta-menu');
    trigger.click();
    const rect = menu.getBoundingClientRect();
    const hitBottom = document.elementFromPoint(rect.left + rect.width / 2, rect.bottom - 6);
    const hitTop = document.elementFromPoint(rect.left + rect.width / 2, rect.top + 6);
    const rowZ = getComputedStyle(targetRow).zIndex;
    const ok = !menu.hidden && rowZ === '30' && !!hitTop && menu.contains(hitTop) && !!hitBottom && menu.contains(hitBottom);
    trigger.click();
    return {
      ok,
      rowZ,
      menuTop: Math.round(rect.top),
      menuBottom: Math.round(rect.bottom),
      hitTopClass: hitTop?.className || null,
      hitBottomClass: hitBottom?.className || null,
    };
  });
  assert(menuHitResult.ok, `虚拟行操作菜单被下方消息遮挡：${JSON.stringify(menuHitResult)}`);

  if (!logs.some(summary => summary.eventId === 'fixture-terminal-2')) {
    await page.waitForEvent('console', { predicate: message => message.text().includes('completion-scroll:summary ')
      && message.text().includes('fixture-terminal-2'), timeout: 8000 });
  }
  assert(logs.some(summary => summary.eventId === 'fixture-terminal-1'), '缺少第一回合完成滚动诊断摘要');
  assert(logs.some(summary => summary.eventId === 'fixture-terminal-2'), '缺少第二回合完成滚动诊断摘要');
  assert(pageErrors.length === 0, `页面出现异常：${pageErrors.join(', ')}`);
  return {
    mountedWindow: initialCounts.mounted,
    keyedReuse: true,
    distanceAfterImage,
    readingAnchorPreserved: true,
    latestButtonWorks: true,
    summaryCount: logs.length,
  };
}
