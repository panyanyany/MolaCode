// 真实终态广播没有 authoritative 字段，短会话投影为空，长会话只下发尾窗。
async (page) => {
  const sent = [];
  page.on('websocket', socket => socket.on('framesent', frame => {
    const msg = JSON.parse(frame.payload);
    if (msg.type === 'session_read') sent.push(msg);
  }));
  await page.goto('http://127.0.0.1:8127/?session=traffic-session');
  await page.waitForFunction(() => {
    const state = window.SessionTrafficSmoke?.inspect();
    return state?.targetId && !state.loading && !state.initialPending && state.loadedSessionId === state.sessionId;
  });
  await page.evaluate(() => {
    const deliver = SessionTrafficSmoke.recoveryFrame;
    const sessionId = 'traffic-session';
    const messages = Array.from({ length: 12 }, (_, i) => ({ role: 'user', clientMessageId: 'u' + i, content: '用户' + i }));
    const snapshot = { sessionId, agent: 'codex', isRunning: false, messages, historyTotal: 12, historyBuffered: 12 };
    deliver({ ...snapshot, type: 'session_info', eventSequence: 100, authoritative: true, notificationVersion: 0, readVersion: 0 });
    deliver({ type: 'projects_config', projects: [{ id: 'read-project', name: '未读测试', path: '/tmp/traffic-fixture' }] });
    window.deliverResult = n => {
      const tail = n === 2;
      const prefix = tail ? [...messages.slice(-6), { role: 'assistant', messageId: 'final-1', content: '完成1', status: 'completed' },
        { role: 'user', clientMessageId: 'next', content: '继续' }] : messages;
      const next = [...prefix, { role: 'assistant', messageId: 'final-' + n, content: '完成' + n, status: 'completed' }];
      const unread = { notificationVersion: n, readVersion: n - 1, hasUnread: true };
      const latest = { ...snapshot, type: 'session_info', messages: next, historyTotal: tail ? 90 : next.length,
        historyBuffered: next.length, historyPending: tail, projection: tail ? 'turn_terminal_tail' : null, ...unread };
      deliver({ type: 'session_event', event: { eventId: 'event-' + n, sessionId, sessionSeq: 100 + n,
        type: 'session_snapshot', timestamp: new Date().toISOString(), payload: { turnTerminal: true, snapshot: latest } } });
      deliver({ type: 'session_list', sessions: [{ id: sessionId, title: '验收', agent: 'codex', projectId: 'read-project', ...unread }] });
    };
  });
  const group = page.locator('.project-group[data-project-id="read-project"]');
  for (const n of [1, 2]) {
    await page.evaluate(n => window.deliverResult(n), n);
    await page.locator('#messages').getByText('完成' + n, { exact: true }).first().waitFor({ timeout: 5000 });
    for (let i = 0; i < 50 && sent.length < n; i++) await page.waitForTimeout(40);
    if (sent.length !== n || sent[n - 1].notificationVersion !== n || sent[n - 1].sessionId !== 'traffic-session') {
      throw Error('终态回执错误 ' + JSON.stringify(sent));
    }
    if (await group.getAttribute('data-unread-count') !== '1') throw Error('确认前项目应包含一个未读会话');
    if (n === 1) {
      if (await group.locator('.session-item.active.has-unread').count() !== 1) throw Error('当前会话仍在等待服务端确认');
      await group.locator('.project-group-chevron').click();
    }
    await page.evaluate(n => SessionTrafficSmoke.recoveryFrame({ type: 'session_read_state', sessionId: 'traffic-session',
      notificationVersion: n, readVersion: n, hasUnread: false }), n);
    if (await group.evaluate(el => el.classList.contains('has-unread'))) throw Error('折叠项目的红点未随已读回执消失');
  }
}
