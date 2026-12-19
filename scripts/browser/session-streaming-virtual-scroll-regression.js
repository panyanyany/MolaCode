// Playwright browser_run_code filename；验证真实发送、长流式输出及非贴底终态的虚拟列表行身份和阅读位置。
/* eslint-disable @typescript-eslint/no-unused-expressions -- MCP filename 协议要求顶层函数表达式。 */
async (page) => {
  const control = page;
  const lease = await control.request.post('http://127.0.0.1:8127/fixture/scenario');
  if (!lease.ok()) throw new Error('长流式虚拟滚动夹具创建失败');
  const { scenarioId } = await lease.json();
  let context;
  try {
    context = await control.context().browser().newContext();
    page = await context.newPage();
    const assert = (condition, message) => { if (!condition) throw new Error(message); };
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.request.post('http://127.0.0.1:8127/fixture/long-scroll-session');
    await page.goto('http://127.0.0.1:8127/?session=traffic-session');
    await page.waitForFunction(() => {
      const state = window.SessionTrafficSmoke?.inspect();
      return state?.targetId && !state.loading && !state.initialPending && state.loadedSessionId === state.sessionId;
    });
    await page.evaluate(() => SessionTrafficSmoke.open('traffic-session'));
    await page.waitForFunction(() => !SessionTrafficSmoke.inspect().loading
      && SessionTrafficSmoke.inspect().messages?.length >= 120);
    const messages = page.locator('#messages');
    const distance = () => messages.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop);
    await page.waitForFunction(() => document.getElementById('messages')?.dataset.renderComplete === 'true');
    await page.waitForFunction(async () => {
      const element = document.getElementById('messages');
      return element && element.scrollHeight - element.clientHeight - element.scrollTop <= 4;
    });

    await page.locator('#msg-input').fill('browser-long-virtual-scroll');
    await page.locator('#send-btn').click();
    await page.waitForFunction(() => document.getElementById('messages')?.textContent.includes('第 1 回合流式正文第 6 段'));
    const liveRows = await page.evaluate(() => {
      const stage = document.querySelector('#messages .messages-virtual-list');
      const user = [...(stage?.querySelectorAll('.msg.user') || [])]
        .find(node => node.textContent.includes('browser-long-virtual-scroll'));
      const assistant = [...(stage?.querySelectorAll('.msg.assistant') || [])]
        .find(node => node.textContent.includes('第 1 回合流式正文第 6 段'));
      return {
        stage: !!stage,
        userKey: user?.closest('.messages-virtual-item')?.dataset.virtualKey || null,
        userIdentity: user?.dataset.messageIdentity || null,
        assistantKey: assistant?.closest('.messages-virtual-item')?.dataset.virtualKey || null,
        assistantIdentity: assistant?.dataset.messageIdentity || assistant?.dataset.assistantMessageId || null,
        assistantItemId: assistant?.dataset.assistantItemId || null,
        assistantIsInStage: !!assistant,
        liveTailPresent: !!document.querySelector('#messages > #streaming-msg'),
        liveTailIdCount: document.querySelectorAll('#streaming-msg').length,
      };
    });
    assert(liveRows.stage && liveRows.userKey && liveRows.assistantKey,
      `新用户消息和流式 AI 气泡必须从开始就在虚拟舞台行内：${JSON.stringify(liveRows)}`);
    assert(liveRows.assistantIdentity?.startsWith('fixture-long-scroll-reply-')
      && liveRows.assistantItemId === 'fixture-long-scroll-item-1',
      `正式启动帧身份必须绑定到唯一活气泡：${JSON.stringify(liveRows)}`);
    assert(liveRows.liveTailIdCount === 1, `运行中必须只有一个活气泡：${JSON.stringify(liveRows)}`);
    assert(!liveRows.liveTailPresent, `流式 AI 气泡不应脱离虚拟舞台放入尾部普通流：${JSON.stringify(liveRows)}`);

    // 真正滚轮上翻约 400px，确保流式中用户主动离开贴底状态。
    const box = await messages.boundingBox();
    await page.mouse.move(box.x + 60, box.y + box.height / 2);
    await page.mouse.wheel(0, -420);
    await page.waitForFunction(() => {
      const element = document.getElementById('messages');
      const gap = element.scrollHeight - element.clientHeight - element.scrollTop;
      return gap >= 380 && gap <= 650;
    });
    const readAnchor = async () => messages.evaluate(element => {
      const top = element.getBoundingClientRect().top + element.clientTop;
      const rows = [...element.querySelectorAll('.messages-virtual-item')]
        .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index));
      const row = rows.find(item => item.getBoundingClientRect().bottom > top);
      const msg = row?.querySelector('.msg');
      return { id: msg?.dataset.messageIdentity || msg?.dataset.assistantMessageId || null,
        offset: row ? Math.round(row.getBoundingClientRect().top - top) : null,
        scrollTop: Math.round(element.scrollTop), scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight };
    });
    const waitForStableGeometry = () => messages.evaluate(element => new Promise(resolve => {
      let previous = '', stableFrames = 0;
      const sample = () => {
        const current = `${element.scrollTop}:${element.scrollHeight}:${element.clientHeight}`;
        stableFrames = current === previous ? stableFrames + 1 : 0;
        previous = current;
        if (stableFrames >= 3) resolve();
        else requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    }));
    const readingAnchor = await readAnchor();
    assert(readingAnchor.id, '流式期间上翻后未能取得可见阅读锚点');
    await page.waitForFunction(() => document.getElementById('messages')?.textContent.includes('第 1 回合流式正文第 36 段'));
    await waitForStableGeometry();
    const anchorBeforeTerminal = await readAnchor();
    const gapBeforeTerminal = await distance();
    const streamingEndState = await page.evaluate(() => {
      const state = SessionTrafficSmoke.inspect();
      const liveBubbles = [...document.querySelectorAll('#messages #streaming-msg')];
      const bubble = liveBubbles[0];
      return { running: state.running, count: liveBubbles.length,
        messageId: bubble?.dataset.assistantMessageId || bubble?.dataset.messageIdentity || null,
        assistantItemId: bubble?.dataset.assistantItemId || null,
        lastSegmentPresent: !!bubble?.textContent.includes('第 1 回合流式正文第 36 段') };
    });
    assert(streamingEndState.running && streamingEndState.count === 1 && streamingEndState.lastSegmentPresent
      && streamingEndState.messageId?.startsWith('fixture-long-scroll-reply-')
      && streamingEndState.assistantItemId === 'fixture-long-scroll-item-1',
      `放行终态前必须确认运行态末段及正式身份：${JSON.stringify(streamingEndState)}`);
    assert(anchorBeforeTerminal.id === readingAnchor.id && Math.abs(anchorBeforeTerminal.offset - readingAnchor.offset) <= 4,
      `流式末段前阅读锚点偏移：${JSON.stringify({ readingAnchor, anchorBeforeTerminal })}`);
    const releaseFirstTerminal = await control.request.post('http://127.0.0.1:8127/fixture/long-scroll-terminal?run=1');
    assert(releaseFirstTerminal.ok(), '流式末段采样完成后无法放行终态');

    await page.waitForFunction(() => !SessionTrafficSmoke.inspect().running
      && document.getElementById('messages')?.textContent.includes('第 1 回合流式正文第 36 段'), { timeout: 15000 });
    await page.waitForFunction(() => document.getElementById('messages')?.dataset.renderComplete === 'true');
    await waitForStableGeometry();
    const finalAnchor = await readAnchor();
    const after = await page.evaluate(() => {
      const stage = document.querySelector('#messages .messages-virtual-list');
      const assistant = [...(stage?.querySelectorAll('.msg.assistant') || [])]
        .find(node => node.textContent.includes('第 1 回合流式正文第 36 段'));
      return { key: assistant?.closest('.messages-virtual-item')?.dataset.virtualKey || null,
        identity: assistant?.dataset.messageIdentity || assistant?.dataset.assistantMessageId || null,
        status: assistant?.dataset.status || assistant?.getAttribute('data-status') || null,
        liveTailPresent: !!document.querySelector('#messages > #streaming-msg') };
    });
    const gapAfterTerminal = await distance();
    assert(after.key === liveRows.assistantKey,
      `终态必须复用流式阶段助手虚拟行 key：${JSON.stringify({ before: liveRows.assistantKey, after })}`);
    assert(!after.liveTailPresent, '终态后流式尾部普通节点未清理');
    assert(finalAnchor.id === anchorBeforeTerminal.id && Math.abs(finalAnchor.offset - anchorBeforeTerminal.offset) <= 4,
      `终态后阅读锚点跳动：${JSON.stringify({ anchorBeforeTerminal, finalAnchor })}`);
    assert(finalAnchor.id === readingAnchor.id && Math.abs(finalAnchor.offset - readingAnchor.offset) <= 4,
      `上翻、流式末段与终态的阅读锚点未保持一致：${JSON.stringify({ readingAnchor, anchorBeforeTerminal, finalAnchor })}`);
    assert(Math.abs(finalAnchor.scrollTop - anchorBeforeTerminal.scrollTop) <= 4
      && Math.abs(finalAnchor.scrollHeight - anchorBeforeTerminal.scrollHeight) <= 8,
    `终态前后等价正文的几何尺寸发生变化：${JSON.stringify({ anchorBeforeTerminal, finalAnchor })}`);
    assert(Math.abs(gapAfterTerminal - gapBeforeTerminal) <= 8,
      `等价流式内容终态后距底发生变化：${JSON.stringify({ anchorBeforeTerminal, finalAnchor, gapBeforeTerminal, gapAfterTerminal })}`);

    // 贴底状态下同类流式回合应跟随正文增长，终态仍保持贴底。
    await page.locator('#scroll-bottom-btn').click();
    await page.waitForFunction(() => {
      const element = document.getElementById('messages');
      return element.scrollHeight - element.clientHeight - element.scrollTop <= 4;
    });
    await page.locator('#msg-input').fill('browser-long-virtual-scroll:follow');
    await page.locator('#send-btn').click();
    await page.waitForFunction(() => document.getElementById('messages')?.textContent.includes('第 2 回合流式正文第 6 段'));
    const followDuringStream = await distance();
    assert(followDuringStream <= 8, `贴底用户消息/流式正文未跟随：距底 ${followDuringStream}px`);
    await page.waitForFunction(() => document.getElementById('messages')?.textContent.includes('第 2 回合流式正文第 36 段'));
    const secondRunState = await page.evaluate(() => ({ running: SessionTrafficSmoke.inspect().running,
      liveCount: document.querySelectorAll('#messages #streaming-msg').length,
      messageId: document.querySelector('#messages #streaming-msg')?.dataset.assistantMessageId || null,
      assistantItemId: document.querySelector('#messages #streaming-msg')?.dataset.assistantItemId || null }));
    assert(secondRunState.running && secondRunState.liveCount === 1
      && secondRunState.messageId?.startsWith('fixture-long-scroll-reply-')
      && secondRunState.assistantItemId === 'fixture-long-scroll-item-2',
      `贴底流式回合身份无效：${JSON.stringify(secondRunState)}`);
    const releaseSecondTerminal = await control.request.post('http://127.0.0.1:8127/fixture/long-scroll-terminal?run=2');
    assert(releaseSecondTerminal.ok(), '贴底流式末段采样完成后无法放行终态');
    await page.waitForFunction(() => !SessionTrafficSmoke.inspect().running
      && document.getElementById('messages')?.textContent.includes('第 2 回合流式正文第 36 段'), { timeout: 15000 });
    await page.waitForFunction(() => document.getElementById('messages')?.dataset.renderComplete === 'true');
    const followAfterTerminal = await distance();
    assert(followAfterTerminal <= 8, `贴底终态后未保持贴底：距底 ${followAfterTerminal}px`);
    assert(pageErrors.length === 0, `页面异常：${pageErrors.join(', ')}`);
    return { historyMessages: 120, streamedSegments: 36, assistantVirtualKeyPreserved: true,
      readingAnchorPreserved: true, gapBeforeTerminal, gapAfterTerminal,
      followDuringStream, followAfterTerminal, latestButtonWorks: true };
  } finally {
    try { await context?.close(); }
    finally {
      const finished = await control.request.post(`http://127.0.0.1:8127/fixture/scenario?finish=${scenarioId}`);
      if (!finished.ok()) throw new Error('长流式虚拟滚动夹具清理失败');
    }
  }
}
