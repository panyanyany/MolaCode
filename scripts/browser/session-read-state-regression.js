// 阅读回执只在当前页可见、聚焦且消息区贴底后发送，并保持列表与正文版本分离。
async (page) => {
  const origin = 'http://127.0.0.1:8127';
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const sent = [];
  page.on('websocket', socket => socket.on('framesent', frame => {
    try { const value = JSON.parse(frame.payload); if (value.type === 'session_read') sent.push(value); } catch {}
  }));
  await page.addInitScript(() => {
    let visible = 'hidden', focused = false;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visible });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => visible !== 'visible' });
    document.hasFocus = () => focused;
    window.fixtureVisibility = (next, nextFocus) => {
      visible = next; focused = nextFocus;
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event(nextFocus ? 'focus' : 'blur'));
    };
    window.fixtureForeground = () => { visible = 'visible'; focused = true; window.dispatchEvent(new Event('focus')); };
  });
  await page.goto(`${origin}/?session=traffic-session`);
  await page.waitForFunction(() => {
    const state = window.SessionTrafficSmoke?.inspect();
    return state?.targetId && !state.loading && !state.initialPending && state.loadedSessionId === state.sessionId;
  });
  await page.evaluate(() => {
    const sessions = [
      { id: 'traffic-session', title: 'traffic-session', agent: 'codex', notificationVersion: 7, readVersion: 2, hasUnread: true },
      { id: 'traffic-other', title: 'traffic-other', agent: 'codex', notificationVersion: 4, readVersion: 0, hasUnread: true },
    ];
    SessionTrafficSmoke.recoveryFrame({ type: 'session_list', sessions });
    const messages = Array.from({ length: 80 }, (_, index) => ({ role: 'user', clientMessageId: `read-${index}`, content: `未读回执长历史 ${index}` }));
    SessionTrafficSmoke.recoveryFrame({ type: 'session_info', sessionId: 'traffic-session', agent: 'codex', authoritative: true,
      notificationVersion: 7, readVersion: 2, hasUnread: true, isRunning: false,
      historyTotal: messages.length, historyBuffered: messages.length, messages });
  });
  await page.waitForFunction(() => document.getElementById('messages')?.dataset.renderComplete === 'true');
  const row = id => page.locator(`.session-item[data-id="${id}"]`);
  await page.waitForFunction(() => document.querySelector('.session-item[data-id="traffic-other"]'));
  assert(await row('traffic-other').evaluate(element => element.classList.contains('has-unread')), '另一会话应保留未读标记');
  await page.waitForTimeout(250);
  assert(sent.length === 0, `后台未聚焦时不应发送读回执：${JSON.stringify(sent)}`);

  // 列表的较新提醒版应胜过稍后到达的旧正文快照，不允许正文投影冒领最新通知版。
  await page.evaluate(() => SessionTrafficSmoke.recoveryFrame({ type: 'session_list', sessions: [
    { id: 'traffic-session', title: 'traffic-session', agent: 'codex', notificationVersion: 9, readVersion: 2, hasUnread: true },
    { id: 'traffic-other', title: 'traffic-other', agent: 'codex', notificationVersion: 4, readVersion: 0, hasUnread: true },
  ] }));
  await page.evaluate(() => SessionTrafficSmoke.recoveryFrame({ type: 'session_info', sessionId: 'traffic-session', agent: 'codex', authoritative: true,
    notificationVersion: 7, readVersion: 2, hasUnread: true, isRunning: false,
    messages: [{ role: 'user', clientMessageId: 'stale-body', content: '旧正文' }] }));
  assert(await row('traffic-other').evaluate(element => element.classList.contains('has-unread')), '旧正文不能清除其他会话提醒');
  await page.evaluate(() => {
    const messages = Array.from({ length: 80 }, (_, index) => ({ role: 'user', clientMessageId: `read-again-${index}`, content: `重新载入长历史 ${index}` }));
    SessionTrafficSmoke.recoveryFrame({ type: 'session_info', sessionId: 'traffic-session', agent: 'codex', authoritative: true,
      notificationVersion: 7, readVersion: 2, hasUnread: true, isRunning: false,
      historyTotal: messages.length, historyBuffered: messages.length, messages });
  });
  await page.waitForFunction(() => document.getElementById('messages')?.dataset.renderComplete === 'true');
  const messagesRoot = page.locator('#messages');
  const box = await messagesRoot.boundingBox();
  await page.mouse.move(box.x + 40, box.y + box.height / 2);
  await page.mouse.wheel(0, -480);
  await page.waitForFunction(() => {
    const element = document.getElementById('messages');
    return element.scrollHeight - element.clientHeight - element.scrollTop > 100;
  });
  const anchor = () => page.locator('#messages').evaluate(element => {
    const top = element.getBoundingClientRect().top + element.clientTop;
    const wrappers = Array.from(element.querySelectorAll('.messages-virtual-item'))
      .sort((a, b) => Number(a.dataset.index || 0) - Number(b.dataset.index || 0));
    const item = wrappers.find(node => node.getBoundingClientRect().bottom > top);
    const msg = item?.querySelector('.msg');
    return item ? { id: msg?.dataset.messageIdentity || msg?.dataset.assistantMessageId, offset: Math.round(item.getBoundingClientRect().top - top) } : null;
  });
  const beforeAnchor = await anchor();
  await page.evaluate(() => {
    const messages = Array.from({ length: 80 }, (_, index) => ({ role: 'user', clientMessageId: `read-again-${index}`, content: `重新载入长历史 ${index}` }));
    messages.push({ role: 'assistant', messageId: 'read-terminal', content: '终态正文', status: 'completed' });
    SessionTrafficSmoke.recoveryFrame({ type: 'session_info', sessionId: 'traffic-session', agent: 'codex', authoritative: true,
      notificationVersion: 7, readVersion: 2, hasUnread: true, isRunning: false,
      historyTotal: messages.length, historyBuffered: messages.length, messages });
  });
  await page.waitForFunction(() => document.getElementById('messages')?.dataset.renderComplete === 'true');
  const afterAnchor = await anchor();
  assert(beforeAnchor && afterAnchor?.id === beforeAnchor.id && Math.abs(afterAnchor.offset - beforeAnchor.offset) <= 4,
    `历史上翻时终态快照应保留视口锚点：${JSON.stringify({ beforeAnchor, afterAnchor })}`);
  const scrollMetrics = await messagesRoot.evaluate(element => ({ height: element.scrollHeight, client: element.clientHeight, top: element.scrollTop,
    distance: element.scrollHeight - element.clientHeight - element.scrollTop }));
  await page.evaluate(() => window.fixtureForeground());
  await page.waitForTimeout(300);
  assert(sent.length === 0, `用户上翻历史时不应发送读回执：${JSON.stringify({ sent, scrollMetrics })}`);

  // 回到底部时只确认实际读到的版本，列表中较新的提醒仍保持未读。
  await page.evaluate(() => {
    const messages = document.getElementById('messages');
    messages.scrollTop = messages.scrollHeight;
    messages.dispatchEvent(new Event('scroll'));
  });
  await page.waitForFunction(() => document.getElementById('messages').scrollHeight > 0);
  await page.waitForTimeout(300);
  assert(sent.some(message => message.sessionId === 'traffic-session' && message.notificationVersion === 7),
    `正文实际呈现通知版 7 后应确认 7，不能冒领列表版 9：${JSON.stringify(sent)}`);
  assert(!sent.some(message => message.sessionId === 'traffic-session' && message.notificationVersion === 9),
    '较新的列表通知版不能冒领未下载的正文');
  assert(await row('traffic-other').evaluate(element => element.classList.contains('has-unread')), '其他会话红点不应随当前阅读消失');

  // 上翻后切走再切回同版缓存，书签恢复前不能确认临时贴底位置。
  // 先暖入另一个会话缓存，确保第二次切换走真实强缓存与书签路径。
  await page.evaluate(() => SessionTrafficSmoke.navigate('traffic-other'));
  await page.waitForFunction(() => !SessionTrafficSmoke.inspect().loading && SessionTrafficSmoke.inspect().sessionId === 'traffic-other');
  await page.evaluate(() => SessionTrafficSmoke.navigate('traffic-session'));
  await page.waitForFunction(() => !SessionTrafficSmoke.inspect().loading && SessionTrafficSmoke.inspect().sessionId === 'traffic-session');
  await page.evaluate(() => window.fixtureVisibility('visible', false));
  await page.evaluate(() => SessionTrafficSmoke.recoveryFrame({ type: 'session_list', sessions: [
    { id: 'traffic-session', title: 'traffic-session', agent: 'codex', updated: 'fixture-v1', notificationVersion: 10, readVersion: 7, hasUnread: true },
    { id: 'traffic-other', title: 'traffic-other', agent: 'codex', notificationVersion: 4, readVersion: 0, hasUnread: true },
  ] }));
  await page.evaluate(() => SessionTrafficSmoke.recoveryFrame({ type: 'session_info', sessionId: 'traffic-session', agent: 'codex', updated: 'fixture-v1', authoritative: true,
    notificationVersion: 10, readVersion: 7, hasUnread: true, isRunning: false,
    messages: Array.from({ length: 42 }, (_, index) => ({ role: 'user', clientMessageId: `bookmark-${index}`, content: `书签回归历史 ${index}` })) }));
  await page.waitForFunction(() => document.getElementById('messages')?.dataset.renderComplete === 'true');
  await page.locator('#messages').hover();
  await page.mouse.wheel(0, -740);
  await page.waitForFunction(() => {
    const root = document.getElementById('messages');
    return root.scrollHeight - root.clientHeight - root.scrollTop > 100;
  });
  await page.evaluate(() => SessionTrafficSmoke.navigate('traffic-other'));
  await page.waitForFunction(() => !SessionTrafficSmoke.inspect().loading && SessionTrafficSmoke.inspect().sessionId === 'traffic-other');
  await page.evaluate(() => { window.fixtureForeground(); SessionTrafficSmoke.navigate('traffic-session'); });
  await page.waitForFunction(() => !SessionTrafficSmoke.inspect().loading && SessionTrafficSmoke.inspect().sessionId === 'traffic-session');
  await page.waitForTimeout(180);
  const restoredDistance = await page.locator('#messages').evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop);
  assert(restoredDistance > 100, `切回后应先还原上翻书签：${restoredDistance}`);
  assert(!sent.some(message => message.sessionId === 'traffic-session' && message.notificationVersion === 10),
    `切回上翻中的缓存会话不能发送阅读确认：${JSON.stringify(sent)}`);
  await page.locator('#messages').evaluate(element => { element.scrollTop = element.scrollHeight; element.dispatchEvent(new Event('scroll')); });
  await page.waitForFunction(() => document.getElementById('messages').scrollHeight > 0);
  await page.waitForTimeout(150);
  assert(sent.some(message => message.sessionId === 'traffic-session' && message.notificationVersion === 10),
    '用户主动回到底部后应确认实际呈现的版本 10');

  // 模拟另一已认证页面收到服务端广播，验证其列表能独立清除同一会话红点。
  const second = await page.context().newPage();
  try {
    await second.goto(`${origin}/?session=traffic-other`);
    await second.waitForFunction(() => window.SessionTrafficSmoke?.inspect().targetId);
    await second.evaluate(() => SessionTrafficSmoke.recoveryFrame({ type: 'session_list', sessions: [
      { id: 'traffic-session', title: 'traffic-session', agent: 'codex', notificationVersion: 9, readVersion: 2, hasUnread: true },
      { id: 'traffic-other', title: 'traffic-other', agent: 'codex', notificationVersion: 4, readVersion: 0, hasUnread: true },
    ] }));
    await second.waitForFunction(() => document.querySelector('.session-item[data-id="traffic-session"]'));
    assert(await second.locator('.session-item[data-id="traffic-session"]').evaluate(element => element.classList.contains('has-unread')),
      '收到较旧正文对应的回执前，新提醒版本仍应亮红点');
    await second.evaluate(() => SessionTrafficSmoke.recoveryFrame({ type: 'session_read_state', sessionId: 'traffic-session',
      notificationVersion: 9, readVersion: 9, hasUnread: false }));
    assert(!await second.locator('.session-item[data-id="traffic-session"]').evaluate(element => element.classList.contains('has-unread')),
      '另一客户端收到已读广播后应清除对应会话红点');
    await second.evaluate(() => SessionTrafficSmoke.recoveryFrame({ type: 'session_cleared', sessionId: 'traffic-session',
      notificationVersion: 10, readVersion: 10, hasUnread: false }));
    await second.evaluate(() => SessionTrafficSmoke.recoveryFrame({ type: 'session_list', sessions: [
      { id: 'traffic-session', title: 'traffic-session', agent: 'codex', notificationVersion: 9, readVersion: 2, hasUnread: true },
      { id: 'traffic-other', title: 'traffic-other', agent: 'codex', notificationVersion: 4, readVersion: 0, hasUnread: true },
    ] }));
    assert(!await second.locator('.session-item[data-id="traffic-session"]').evaluate(element => element.classList.contains('has-unread')),
      '另一设备收到清空事件后，即使旧列表迟到也应保持红点清除');
  } finally { await second.close(); }
}
