// 流式回复原位完成时，缓存图片会在同一帧恢复原高。实际发送下一条消息检查行间距。
async (page) => {
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // 拦截发信，保留客户端真实的用户消息和等待气泡，不让服务端快照重绘后掩盖重叠。
  await page.routeWebSocket('**/*', socket => {
    const server = socket.connectToServer();
    socket.onMessage(data => {
      if (JSON.parse(data).type !== 'message') server.send(data);
    });
  });
  await page.goto('http://127.0.0.1:8127/?session=traffic-session');
  await page.waitForFunction(() => {
    const state = window.SessionTrafficSmoke?.inspect();
    return state?.targetId && !state.loading && !state.initialPending && state.loadedSessionId === state.sessionId;
  });

  // 固定图片大小，缩略图请求和本地缓存仍走生产代码。
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 180;
    return canvas.toDataURL('image/png').split(',')[1];
  });
  let imageRequests = 0;
  await page.route('**/api/files/image?**', async route => {
    imageRequests++;
    await route.fulfill({ contentType: 'image/png', body: Buffer.from(png, 'base64') });
  });

  const showReply = running => page.evaluate(running => {
    const text = '图片已收到。\n\n![回归图片](sandbox:/mnt/data/row-height-cache-regression.png)';
    SessionTrafficSmoke.recoveryFrame({
      type: 'session_info', sessionId: 'traffic-session', agent: 'codex', authoritative: true,
      historyPending: false, isRunning: running, eventSequence: running ? 100 : 101,
      messages: [
        { role: 'user', clientMessageId: 'first-user', content: '请检查这张图片。' },
        { role: 'assistant', messageId: 'image-reply', timestamp: '2026-12-24T10:00:00Z',
          status: running ? 'streaming' : 'completed', content: text,
          segments: [{ type: 'text', text, phase: 'final' }] },
      ],
    });
  }, running);
  const image = page.locator('[data-assistant-message-id="image-reply"] .chat-local-image img');
  await showReply(true);
  await image.waitFor();
  // 触发生产流式接管入口，让恢复的运行中回复变成真实流式气泡。
  await page.evaluate(() => SessionTrafficSmoke.startStaleStreaming());
  await page.locator('#streaming-msg').waitFor({ state: 'attached' });
  const firstImage = await image.elementHandle();
  const streamingBubble = await firstImage.evaluateHandle(img => img.closest('.msg.assistant'));
  const streamingId = await streamingBubble.evaluate(node => node.id);
  if (streamingId !== 'streaming-msg') throw Error('完成前图片回复未挂在流式气泡中：' + streamingId);
  const row = await firstImage.evaluateHandle(img => img.closest('.messages-virtual-item'));
  // 等图片解码并经历一轮真实的布局观察，保证替换前已测得完整高度。
  const initialHeight = await firstImage.evaluate(async img => {
    await img.decode();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return img.closest('.messages-virtual-item').offsetHeight;
  });
  await showReply(false);
  await firstImage.waitForElementState('hidden');
  const completedBubble = page.locator('[data-assistant-message-id="image-reply"]');
  const completion = await streamingBubble.evaluate((before, after) => ({
    sameRoot: before === after,
    temporaryId: before.id,
    messageId: before.dataset.assistantMessageId,
  }), await completedBubble.elementHandle());
  if (!completion.sameRoot || completion.temporaryId || completion.messageId !== 'image-reply') {
    throw Error('流式图片气泡未原位完成或临时 ID 未清除 ' + JSON.stringify(completion));
  }
  await image.evaluate(img => img.decode());
  const restored = await image.evaluate((img, row) =>
    img.closest('.messages-virtual-item') === row && row.offsetHeight, row);
  if (imageRequests !== 1 || !restored || restored !== initialHeight) {
    throw Error('未复现同一行缓存图片恢复原高 ' + JSON.stringify({ imageRequests, initialHeight, restored }));
  }

  await page.locator('#msg-input').fill('再检查一次。');
  await page.locator('#send-btn').click();
  await page.locator('#streaming-msg').waitFor({ state: 'attached' });
  const gaps = await row.evaluate(row => {
    const user = row.nextElementSibling;
    const waiting = user?.nextElementSibling;
    if (!user?.querySelector('.msg.user') || !waiting?.querySelector('#streaming-msg')) throw Error('新回合行顺序异常');
    const [a, b, c] = [row, user, waiting].map(el => el.getBoundingClientRect());
    return [b.top - a.bottom, c.top - b.bottom];
  });
  if (gaps.some(gap => Math.abs(gap - 10) > 1)) throw Error('消息行间距异常 ' + JSON.stringify(gaps));
  if (errors.length) throw Error(errors.join('\n'));
  return { imageRequests, initialHeight, restored, completion, gaps };
}
