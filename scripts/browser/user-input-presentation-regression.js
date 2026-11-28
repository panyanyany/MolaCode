/* eslint-disable @typescript-eslint/no-unused-expressions -- 浏览器 runner 读取并调用此函数表达式。 */
/** 验证真实题号、关闭原任务和多轮生命周期；不会修改已落盘的旧气泡。 */
async page => {
  const ensure = (value, message) => { if (!value) throw new Error(message); };
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('http://127.0.0.1:8136');
  await page.waitForFunction(() => window.userInputFixture?.ready());
  const command = type => page.evaluate(type => window.userInputFixture.command(type), type);
  const evidence = () => page.evaluate(async () => (await fetch('/evidence')).json());
  const root = page.locator('#session-user-input');
  await command('fixture_four'); await root.locator('summary').waitFor();
  ensure(await root.locator('summary').innerText() === '问题 4：首次打开对比页时，默认显示哪个版本？', '标题必须保留实际问题4，不能固定为问题1');
  await root.getByRole('radio').first().check();
  const before = await evidence();
  const original = before.website.stored[0].userInputRequests.find(request => request.status === 'pending');
  await root.getByRole('button', { name: '关闭并停止' }).click();
  await page.getByText('正在停止，等待任务结束确认…', { exact: true }).waitFor();
  await command('get_user_input');
  const stopping = await evidence();
  ensure(stopping.interrupts.length === before.interrupts.length + 1, '关闭真正发送原任务中断');
  ensure(stopping.interrupts.at(-1).params.threadId === original.threadId
    && stopping.interrupts.at(-1).params.turnId === original.turnId, '中断绑定原thread及turn');
  ensure(stopping.native.replies.length === before.native.replies.length, '关闭不作答');
  ensure(stopping.completed === before.completed && await root.isVisible(), '接受中断不冒充真实结束');
  ensure(stopping.website.stored[0].userInputRequests.find(request => request.requestId === original.requestId).status === 'stopping',
    '停止期间保留权威stopping状态');
  await command('fixture_finish'); await root.waitFor({ state: 'hidden' });
  await command('fixture_late'); await root.waitFor({ state: 'hidden' });
  ensure(await root.locator('.user-input-restore').count() === 0, '真实终态后无恢复旧问题按钮');
  await command('fixture_start'); await root.getByText('等待你回答', { exact: true }).waitFor();
  ensure(await root.locator('.user-input-card').count() === 1, '新问题正常出现，旧问题不复活');
  await command('fixture_more'); await root.locator('.user-input-card').nth(1).waitFor();
  ensure(await root.locator('.user-input-card').count() === 2, '同一任务的多个真有效问题均可显示');
  await command('fixture_finish'); await root.waitFor({ state: 'hidden' });
  await page.reload(); await command('get_user_input'); await root.waitFor({ state: 'hidden' });
  const kills = (await evidence()).kills;
  await command('fixture_async_four');
  await page.waitForFunction(async previous => (await (await fetch('/evidence')).json()).kills > previous, kills);
  await root.waitFor({ state: 'hidden' });
  ensure((await evidence()).failures > 0, '旧异步题号不再投影成永久可答卡片，必须真实停止');
  await page.evaluate(() => window.userInputFixture.restoreMessages());
  const messages = page.locator('#messages');
  await messages.getByText('此次提问未进入等待，原任务已停止。', { exact: true }).waitFor();
  ensure((await messages.innerText()).includes('选择界面风格？'), '停机后正文保留失败问题');
  ensure((await messages.innerText()).includes('浅色工作台'), '失败问题保留选项');
  ensure(await messages.locator('input, textarea, .user-input-submit').count() === 0, '只读失败记录没有回答控件');
  await page.reload();
  await page.waitForFunction(() => window.userInputFixture?.ready());
  await page.evaluate(() => window.userInputFixture.restoreMessages());
  ensure((await messages.innerText()).includes('选择界面风格？'), '刷新后失败记录仍可从存储正文恢复');
  await root.waitFor({ state: 'hidden' });
  const nullKills = (await evidence()).kills;
  await command('fixture_async_null');
  await page.waitForFunction(async previous => (await (await fetch('/evidence')).json()).kills > previous, nullKills);
  await page.evaluate(() => window.userInputFixture.restoreMessages());
  ensure((await messages.innerText()).includes('报错服务器 pnpm 版本？'), '真实null选项事件保留问题');
  ensure(!(await messages.innerText()).includes('问题内容格式不正确'), '合法null选项不得误报格式错误');
  // 回放现场顺序：卡片真显示 -> 未回答的 turn completed -> 原进程退出 -> 只读正文可刷新。
  await command('fixture_start'); await root.waitFor({ state: 'visible' });
  const premature = await evidence();
  const noticeText = '提问等待被提前结束，原任务已停止，确认框已取消。';
  const previousNotices = premature.website.stored[0].messages.filter(message => message.content?.includes(noticeText)).length;
  await command('fixture_finish'); await root.waitFor({ state: 'hidden' });
  await page.waitForFunction(async previous => (await (await fetch('/evidence')).json()).failures > previous, premature.failures);
  ensure((await evidence()).completed === premature.completed, '待答回合提前完成不能计为正常完成');
  await page.evaluate(() => window.userInputFixture.restoreMessages());
  ensure(await messages.getByText(noticeText, { exact: true }).count() === previousNotices + 1, '本次仅新增一条提前结束记录');
  await messages.getByText(noticeText, { exact: true }).last().waitFor();
  ensure((await messages.innerText()).includes('选择设计风格'), '被取消的原问题不能丢失');
  await page.reload(); await page.waitForFunction(() => window.userInputFixture?.ready());
  await page.evaluate(() => window.userInputFixture.restoreMessages());
  ensure(await messages.getByText(noticeText, { exact: true }).count() === previousNotices + 1, '本次仅新增一条提前结束记录');
  await messages.getByText(noticeText, { exact: true }).last().waitFor();
  await root.waitFor({ state: 'hidden' });
  const nextKills = (await evidence()).kills;
  await command('fixture_optional');
  await page.waitForFunction(async previous => (await (await fetch('/evidence')).json()).kills > previous, nextKills);
  await root.waitFor({ state: 'hidden' });

  // 在同一个拒绝请求中检验超长、缺失、类型错误和仍可读取的同批问题。
  const beforeInvalid = await evidence();
  await command('fixture_invalid_questions');
  await page.waitForFunction(async previous => (await (await fetch('/evidence')).json()).failures > previous, beforeInvalid.failures);
  const invalid = await evidence();
  ensure(invalid.completed === beforeInvalid.completed, '拒绝异常提问后的退出不能计为成功完成');
  ensure(!invalid.website.stored[0].userInputRequests.some(request => request.status === 'pending'), '被拒请求没有可作答记录');
  await root.waitFor({ state: 'hidden' });
  const bubble = messages.locator('.msg-bubble').filter({ hasText: '这是气泡中已经生成的正文。' });
  const verifyBubble = async () => {
    await bubble.waitFor();
    const content = await bubble.innerText();
    const preceding = await bubble.locator('hr').evaluate(rule => rule.closest('.msg-segment')?.previousElementSibling?.textContent);
    ensure(preceding?.includes('这是气泡中已经生成的正文。') && preceding.includes('尚未闭合的代码块'),
      '同一气泡的分隔线不能被前文未闭合的代码块吞掉');
    ensure(content.includes('提问正文超过 8192 的长度上限')
      && content.includes('缺少提问正文') && content.includes('提问正文类型错误'), '同一气泡显示三种具体异常原因');
    ensure(content.includes(`原文开头\n${'【段落】*_/tmp/proposal.md?'.repeat(5000)}\n原文结尾`), '超长问题原文和换行必须完整显示');
    ensure(content.includes('保留选项') && content.includes('保留选项说明')
      && content.includes('同批可读取的问题也保留。'), '保留可读取选项和同批其它问题');
    ensure(content.includes('    <原文> *星号* https://example.test/path /tmp/proposal.md'), '有缩进的标记和网址也完整按字面展示');
    ensure(await bubble.locator('.user-input-failure-copy a, .user-input-failure-copy .file-path, input, textarea, .user-input-submit').count() === 0, '异常提问没有链接或作答控件');
  };
  const liveSegments = invalid.website.stored[0].messages.at(-1).segments;
  await page.evaluate(([prefix, notice]) => window.userInputFixture.replayLiveFailure(prefix.text, notice.text), liveSegments);
  await verifyBubble();
  await page.evaluate(() => window.userInputFixture.restoreMessages());
  await verifyBubble();
  await page.reload(); await page.waitForFunction(() => window.userInputFixture?.ready());
  await page.evaluate(() => window.userInputFixture.restoreMessages());
  await verifyBubble();
  await root.waitFor({ state: 'hidden' });
  return { passed: ['实际问题4标题', '关闭绑定原任务', '关闭不是作答', 'accepted仍待终态', 'stopping权威状态',
    '旧问题无恢复且不复活', '新问题正常出现', '同批多问题', '刷新旧题不恢复', '旧异步真实停止', '非阻塞原生真实停止',
    '提前结束明确失败', '原问题不丢失', '刷新保留提前结束记录', '失败问题只读正文', '失败选项保留', '失败记录无回答控件',
    '刷新保留失败记录', '无选项真实格式保留', '异常提问按失败收尾', '同一气泡保留正文和分隔线',
    '分别显示三种异常原因', '完整保留超长问题和选项', '刷新保留完整异常提问', '无缓存实时分段保留分隔线'] };
}
