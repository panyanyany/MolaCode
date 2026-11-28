// 用有序终态重绘真实消息区，图片响应由浏览器验收控制。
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

  const sendTerminal = round => page.evaluate(({ count, origin, round }) => {
    const sessionId = 'traffic-session';
    const messages = Array.from({ length: count - 1 }, (_, index) => ({
      role: 'user', clientMessageId: `completion-message-${index}`, content: `夹具消息 ${index}`,
    }));
    messages.push({ role: 'assistant', messageId: `completion-reply-${round}`, timestamp: '2026-11-27T13:19:06Z',
      status: 'completed', content: `最终回复\n\n![延迟加载图片](${origin}/fixture/late-preview-${round}.svg)` });
    SessionTrafficSmoke.recoveryFrame({
      type: 'session_event', event: { eventId: `fixture-terminal-${round}`, sessionId, sessionSeq: 100 + round, type: 'assistant_completed',
        timestamp: '2026-11-27T13:19:06Z', payload: { turnTerminal: true, snapshot: {
          sessionId, agent: 'codex', authoritative: true, isRunning: false,
          historyPending: true, historyBuffered: count, historyTotal: count + 1, messages,
        } } },
    });
    document.querySelector('#messages img[alt="延迟加载图片"]')?.addEventListener('load', () => {
      const root = document.getElementById('messages');
      root.dataset.fixtureImageLoadedDuringRender = String(root.dataset.renderComplete === 'false');
    });
  }, { count, origin, round });
  const releaseImage = await holdImage(1);
  try {
    await sendTerminal(1);
    await image.waitFor({ state: 'attached' });
  } finally {
    releaseImage();
  }
  await waitForRender();
  assert(await root.getAttribute('data-fixture-image-loaded-during-render') === 'true', '图片须在前置历史批次期间取得尺寸');
  assert(await root.locator('.msg').count() === count, '终态重绘须补齐历史');
  const distanceAfterImage = await distance();
  assert(distanceAfterImage <= 2, `图片取得尺寸后视口丢失贴底，距底 ${distanceAfterImage}px`);

  // 真滚轮先离开贴底，再放行第二张图片。比较可见消息和偏移，排除仅 scrollTop 稳定的假通过。
  const readAnchor = () => root.evaluate(element => {
    const top = element.getBoundingClientRect().top;
    const anchor = Array.from(element.children).find(child => child.getBoundingClientRect().bottom > top);
    return { id: anchor?.dataset.messageIdentity, offset: Math.round(anchor.getBoundingClientRect().top - top) };
  });
  const releaseReadingImage = await holdImage(2);
  let readingAnchor;
  try {
    await sendTerminal(2);
    await page.waitForFunction(() => {
      const element = document.getElementById('messages');
      return element.children.length >= 24 && element.dataset.renderComplete === 'false';
    });
    const box = await root.boundingBox();
    await page.mouse.move(box.x + 40, box.y + box.height / 2);
    await page.mouse.wheel(0, -480);
    await page.waitForFunction(() => {
      const element = document.getElementById('messages');
      return element.scrollHeight - element.clientHeight - element.scrollTop >= 400;
    });
    assert(await root.getAttribute('data-render-complete') === 'false', '主动上滚须发生于分批期间');
    readingAnchor = await readAnchor();
  } finally {
    releaseReadingImage();
  }
  await waitForRender();
  await page.waitForFunction(() => document.querySelector('#messages img[alt="延迟加载图片"]')?.naturalHeight > 0);
  const finalAnchor = await readAnchor();
  assert(finalAnchor.id === readingAnchor.id && Math.abs(finalAnchor.offset - readingAnchor.offset) <= 4,
    `上滚后的阅读锚点被移动：${JSON.stringify({ readingAnchor, finalAnchor })}`);
  const latest = page.locator('#scroll-bottom-btn');
  await latest.click();
  await page.waitForFunction(() => {
    const element = document.getElementById('messages');
    return element.scrollHeight - element.clientHeight - element.scrollTop <= 2;
  });
  // 完成摘要按回合输出，第二回合必须能说明为何主动放弃贴底。
  if (!logs.some(summary => summary.eventId === 'fixture-terminal-2')) {
    await page.waitForEvent('console', { predicate: message => message.text().includes('completion-scroll:summary ')
      && message.text().includes('fixture-terminal-2'), timeout: 8000 });
  }
  const first = logs.find(summary => summary.eventId === 'fixture-terminal-1');
  const second = logs.find(summary => summary.eventId === 'fixture-terminal-2');
  const correction = first?.firstBatchAwayFromBottom;
  const correctedByBatch = correction?.followBottom && correction.distanceBefore >= 400 && correction.distanceAfter <= 2;
  const correctedOnLoad = first?.stages.some(stage => stage.phase === 'async-layout-bottom-restore' && stage.detail.source === 'image'
    && stage.detail.distanceBefore >= 400 && stage.detail.distanceAfter <= 2);
  // 浏览器可能在 load 派发之前就已布局；哪条入口先校正由帧调度决定。
  assert(correctedByBatch || correctedOnLoad, '缺少图片展开后的贴底校正诊断');
  assert(second?.firstBatchAwayFromBottom?.intentSource === 'wheel_up' && !second.firstBatchAwayFromBottom.followBottom,
    '首次偏离摘要须区分主动上滚');
  assert(pageErrors.length === 0, `页面出现异常：${pageErrors.join(', ')}`);
  return { distanceAfterImage, readingAnchorPreserved: true, latestButtonWorks: true, summaryCount: logs.length };
}
