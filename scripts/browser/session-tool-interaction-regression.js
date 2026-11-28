// 合成协议事实进入真实 App；交互状态必须跨折叠保留，不能用绘制替身验收。
async (page) => {
  const control = page, lease = await control.request.post('http://127.0.0.1:8127/fixture/scenario');
  if (!lease.ok()) throw new Error('工具交互夹具创建失败');
  const { scenarioId } = await lease.json(); let context;
  try {
    context = await control.context().browser().newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }); page = await context.newPage(); page.setDefaultTimeout(10_000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto('http://127.0.0.1:8127/?session=traffic-session');
    await page.waitForFunction(() => { const state = SessionTrafficSmoke.inspect(); return state.targetId && !state.loading && !state.initialPending; });
    await page.evaluate(() => SessionTrafficSmoke.recoveryFrame({
      type: 'session_info', sessionId: 'traffic-session', agent: 'codex', authoritative: true, complete: true,
      isRunning: false, eventSequence: 100, updated: 'synthetic-interaction-v1', messages: [{ role: 'assistant',
        messageId: 'synthetic-question-message', content: '合成选项', segments: [{ type: 'tool_call', id: 'synthetic-ask',
          name: 'AskUserQuestion', done: false, input: { questions: [{ header: '合成问题', question: '选择哪项？',
            options: [{ label: '甲', description: '甲说明' }, { label: '乙', description: '乙说明' }] }] } }] }],
    }));
    const summary = page.locator('#tool-synthetic-ask > summary');
    await summary.click();
    const second = page.locator('#tool-synthetic-ask .ask-option-item').nth(1);
    await second.dispatchEvent('touchstart'); await second.click();
    await page.waitForFunction(() => document.querySelector('#tool-synthetic-ask .ask-option-selected')?.textContent.includes('乙'));
    await page.evaluate(async () => {
      const details = document.getElementById('tool-synthetic-ask');
      details.open = false; await new Promise(resolve => setTimeout(resolve, 30));
      details.open = true; await new Promise(resolve => setTimeout(resolve, 30));
    });
    await page.locator('#tool-synthetic-ask .ask-confirm-btn').click();
    const answer = await page.locator('#msg-input').inputValue();
    if (answer !== '【合成问题】乙') throw new Error(`折叠丢失选中项：${answer}`);
    // 真实 resume/tool_end 链路：折叠组和未显示批次都必须更新状态。
    await page.evaluate(() => {
      const segments = Array.from({ length: 128 }, (_, index) => ({ type: 'tool_call', id: `synthetic-resume-${index}`,
        name: 'Read', input: {}, done: index < 126 }));
      SessionTrafficSmoke.recoveryFrame({ type: 'resume_generating', sessionId: 'traffic-session', messageId: 'synthetic-running', segments });
    });
    const runningGroup = page.locator('#streaming-msg .tool-group-summary');
    await page.waitForFunction(() => document.querySelector('#streaming-msg .tool-group-summary')?.textContent.includes('2 个运行中'));
    await page.evaluate(() => SessionTrafficSmoke.recoveryFrame({ type: 'tool_end', sessionId: 'traffic-session',
      toolUseId: 'synthetic-resume-126', result: '合成完成' }));
    if (!(await runningGroup.innerText()).includes('1 个运行中')) throw new Error('折叠工具完成后分组状态未更新');
    await runningGroup.click();
    await page.waitForFunction(() => document.querySelectorAll('#streaming-msg .tool-call').length === 100);
    await page.evaluate(() => SessionTrafficSmoke.recoveryFrame({ type: 'tool_end', sessionId: 'traffic-session',
      toolUseId: 'synthetic-resume-127', result: '合成失败', kind: 'runtime_error' }));
    if ((await runningGroup.innerText()) !== '128 个工具调用 · 1 个异常') throw new Error('未显示批次的失败状态未更新');
    if (errors.length) throw new Error(`未捕获异常：${errors.join(',')}`);
    return { selectedAnswerPreserved: true, deferredCompletionAndFailureUpdated: true };
  } finally {
    try { await context?.close(); } finally {
      const finished = await control.request.post(`http://127.0.0.1:8127/fixture/scenario?finish=${scenarioId}`);
      if (!finished.ok()) throw new Error('工具交互夹具清理失败');
    }
  }
}
