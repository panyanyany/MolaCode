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
