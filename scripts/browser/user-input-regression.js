/* eslint-disable @typescript-eslint/no-unused-expressions -- 浏览器 runner 读取并调用此函数表达式。 */
/** 隔离外部 Codex 进程；使用真实 UI、WS、问答服务及唯一身份表。 */
async (page) => {
  const ensure = (value, message) => { if (!value) throw new Error(message); };
  const command = type => page.evaluate(type => window.userInputFixture.command(type), type);
  const evidence = () => page.evaluate(async () => (await fetch('/evidence')).json());
  const root = page.locator('#session-user-input');
  const frames = [];
  page.on('websocket', socket => socket.on('framesent', event => {
    const message = JSON.parse(String(event.payload));
    if (['answer_user_input', 'stop_user_input'].includes(message.type)) frames.push(message);
  }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('http://127.0.0.1:8136');
  await page.waitForFunction(() => window.userInputFixture?.ready());
  await command('fixture_start');
  await page.getByText('等待你回答', { exact: true }).waitFor();
  ensure(await root.locator('input:checked').count() === 0, '不得默认选择');
  ensure(await root.locator('script').count() === 0, '问题 HTML 必须只作文本');
  const questionCopy = root.locator('.user-input-question-copy');
  ensure(await questionCopy.locator('strong').textContent() === '下一行', '问题正文显示 Markdown 加粗');
  ensure(await questionCopy.locator('br').count() === 1, '保留正文单换行');
  ensure(await questionCopy.locator('ol > li').count() === 2, '问题正文显示有序列表');
  ensure(await questionCopy.locator('a, img, input').count() === 0, '正文中的链接、图片和任务项只展示文本');
  ensure((await questionCopy.textContent()).includes('<script>不可执行</script>'), '原始 HTML 可见且不可执行');
  ensure(await root.getByRole('button', { name: '提交回答' }).isDisabled(), '空答案不能提交');
  await root.getByRole('radio').first().check();
  ensure((await evidence()).native.replies.length === 0, '选择不能自动发送');
  await root.locator('.user-input-free').press('Enter');
  await root.locator('form').evaluate(form => {
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    form.dispatchEvent(new Event('submit', { cancelable: true }));
  });
  await command('get_user_input');
  ensure(frames.filter(frame => frame.type === 'answer_user_input').length === 1, 'Enter只提交一次');
  await page.getByText('答案已发送，等待 Agent 确认', { exact: true }).waitFor();
  ensure(await root.getByRole('button', { name: '关闭并停止' }).isDisabled(), '提交后不能抢占停止');
  await command('fixture_resolve'); await root.waitFor({ state: 'hidden' });
  const consumed = (await evidence()).native.replies;
  ensure(consumed.length === 1 && consumed[0].id === 'native-1' && consumed[0].result.success === true
    && consumed[0].result.contentItems.length === 1, '动态答案必须仅回原RPC一次');
  const firstTurn = (await evidence()).turnId;
  await command('fixture_finish');

  await command('fixture_start'); await root.waitFor({ state: 'visible' });
  ensure((await evidence()).turnId !== firstTurn, '每轮必须真实启动独立turn');
  await page.reload(); await root.waitFor({ state: 'visible' });
  ensure(await root.locator('input:checked').count() === 0, '刷新不伪造答案');
  const second = await page.context().newPage();
  try {
    await second.goto('http://127.0.0.1:8136');
    await second.getByText('等待你回答', { exact: true }).waitFor();
    const before = await evidence();
    await root.getByRole('button', { name: '关闭并停止' }).click();
    await page.getByText('正在停止，等待任务结束确认…', { exact: true }).waitFor();
    await second.getByText('正在停止，等待任务结束确认…', { exact: true }).waitFor();
    await second.evaluate(() => window.userInputFixture.replayAnswer());
    await command('get_user_input');
    const stopped = await evidence();
    ensure(stopped.interrupts.length === before.interrupts.length + 1, '双设备竞争只中断原turn一次');
    ensure(stopped.native.replies.length === before.native.replies.length, '关闭不是答案');
    ensure(stopped.completed === before.completed, 'accepted不等于任务已结束');
    ensure(await root.isVisible(), '真实终态前保留问题卡片');
    await command('fixture_finish'); await root.waitFor({ state: 'hidden' });
    await second.locator('#session-user-input').waitFor({ state: 'hidden' });
  } finally { await second.close(); }
  await command('fixture_late'); await command('get_user_input');
  await page.evaluate(() => window.userInputFixture.switchSession('other-session'));
  await root.waitFor({ state: 'hidden' });
  await page.evaluate(() => window.userInputFixture.switchSession('fixture-session'));
  await command('get_user_input'); await root.waitFor({ state: 'hidden' });
  ensure(await root.locator('.user-input-restore').count() === 0, '结束后没有恢复旧问题入口');

  await command('fixture_secret'); await root.locator('input[type="password"]').waitFor();
  ensure(await root.locator('.user-input-draft').count() === 0, '没有普通消息复制入口');
  await root.locator('input[type="password"]').fill('FIXTURE_PRIVATE_ANSWER');
  await root.getByRole('button', { name: '提交回答' }).click();
  await page.getByText('答案已发送，等待 Agent 确认', { exact: true }).waitFor();
  await command('fixture_resolve'); await root.waitFor({ state: 'hidden' });
  const secret = await evidence();
  ensure(JSON.stringify(secret.native.replies).includes('FIXTURE_PRIVATE_ANSWER'), '答案只回真实原RPC');
  ensure(!JSON.stringify(secret.website).includes('FIXTURE_PRIVATE_ANSWER'), '网站存储及运行时投影不含原始秘密答案');
  ensure(await page.locator('#msg-input').inputValue() === '', '答案不进入普通消息');
  await command('fixture_finish');

  await page.setViewportSize({ width: 390, height: 844 });
  await command('fixture_start'); await root.waitFor({ state: 'visible' });
  await command('fixture_more'); await root.locator('.user-input-card').nth(1).waitFor();
  ensure(await root.locator('.user-input-card').count() === 2, '同批多个有效问题均保留');
  const bounds = await root.boundingBox();
  ensure(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 391, '手机面板不能横向溢出');
  ensure(await root.locator('.user-input-close').first().evaluate(node => parseFloat(getComputedStyle(node).fontSize)) <= 14,
    '中文停止按钮应使用正文尺寸');
  await root.locator('.user-input-free').first().fill('保留的待答草稿');
  await root.locator('summary').first().click();
  await page.evaluate(() => window.userInputFixture.switchSession('other-session'));
  await root.waitFor({ state: 'hidden' });
  await page.evaluate(() => window.userInputFixture.switchSession('fixture-session'));
  await root.waitFor({ state: 'visible' });
  ensure(await root.locator('details').first().evaluate(node => !node.open), '切会话保留收起状态');
  await root.locator('summary').first().click();
  ensure(await root.locator('.user-input-free').first().inputValue() === '保留的待答草稿', '活等待草稿不因切换丢失');
  const beforeMultiStop = await evidence();
  await root.getByRole('button', { name: '关闭并停止' }).first().click();
  await page.getByText('正在停止，等待任务结束确认…', { exact: true }).waitFor();
  await command('fixture_finish'); await root.waitFor({ state: 'hidden' });
  await command('fixture_late'); await root.waitFor({ state: 'hidden' });
  await page.reload(); await command('get_user_input'); await root.waitFor({ state: 'hidden' });
  ensure((await evidence()).failures === beforeMultiStop.failures, '关闭一张卡片停止整轮，其余未答问题不误报异常');

  const kills = (await evidence()).kills;
  await command('fixture_async');
  await page.waitForFunction(async previous => (await (await fetch('/evidence')).json()).kills > previous, kills);
  await root.waitFor({ state: 'hidden' });
  ensure((await evidence()).failures > 0, '旧异步确实停止并确认进程退出');
  await command('fixture_start'); await root.waitFor({ state: 'visible' });
  await command('fixture_reset'); await root.waitFor({ state: 'hidden' });
  ensure((await evidence()).website.stored[0].userInputRequests === undefined, '真实上下文重置清除问题存储');
  await command('fixture_start'); await root.waitFor({ state: 'visible' });
  await command('fixture_restart'); await root.waitFor({ state: 'hidden' });
  await page.reload(); await command('get_user_input'); await root.waitFor({ state: 'hidden' });
  const inlinePeer = await page.context().newPage();
  await inlinePeer.goto('http://127.0.0.1:8136');
  await inlinePeer.waitForFunction(() => window.userInputFixture?.ready());
  await command('fixture_inline_recover');
  const inline = page.locator('#messages .msg.assistant .msg-bubble .user-input-card');
  await inline.waitFor({ state: 'visible' });
  const peerCard = inlinePeer.locator('#messages .msg.assistant .msg-bubble .user-input-card');
  await peerCard.waitFor({ state: 'visible' });
  ensure(await root.locator('.user-input-card').count() === 0, '有权威身份的卡片只出现在原气泡');
  await inline.getByRole('button', { name: '关闭并停止' }).click();
  await inline.getByText('正在停止，等待任务结束确认…').waitFor();
  await command('fixture_inline_stop_confirmed');
  await inline.waitFor({ state: 'hidden' });
  await peerCard.waitFor({ state: 'hidden' });
  await inlinePeer.close();
  await page.reload();
  await page.waitForFunction(() => window.userInputFixture?.ready());
  await page.evaluate(() => window.userInputFixture.restoreMessages());
  const history = page.locator('#messages [data-question-status="stopped"]');
  await history.getByText('浅色工作台').waitFor();
  ensure(await history.locator('form, input, button').count() === 0, '停止的历史保留选项但不可操作');
  await command('fixture_inline_start');
  await inline.getByRole('radio', { name: /浅色工作台/ }).check();
  await inline.getByRole('button', { name: '提交回答' }).click();
  await command('fixture_resolve');
  await inline.waitFor({ state: 'hidden' });
  const confirmedQuestion = page.locator('#messages [data-question-status="answered-preview"]');
  await confirmedQuestion.getByText('已回答', { exact: true }).waitFor();
  ensure(await confirmedQuestion.locator('form, input, button').count() === 0, '确认后原气泡立即显示只读题目');
  await page.evaluate(() => window.userInputFixture.appendReplyChunks(['接着', '处理', '下一题。']));
  const orderedReply = await confirmedQuestion.evaluate(node =>
    node.nextElementSibling?.dataset.rawText === '接着处理下一题。'
      && node.parentElement.lastElementChild.classList.contains('msg-meta-bar'));
  ensure(orderedReply, '已答题面之后的多批增量应合成一段，底栏应在气泡末尾');
  await page.evaluate(() => window.userInputFixture.redrawPendingHistory('接着处理下一题。'));
  ensure(await confirmedQuestion.evaluate(node => node.nextElementSibling?.dataset.rawText === '接着处理下一题。'),
    '重绘仍为 pending 的分段时，已答题面应保留在后续回复之前');
  await command('fixture_finish');
  await page.waitForFunction(async () => (await (await fetch('/evidence')).json()).website.stored[0].messages
    .some(message => message.segments?.some(segment => segment.type === 'question_history' && segment.status === 'answered')));
  await page.evaluate(() => window.userInputFixture.restoreMessages());
  const answered = page.locator('#messages [data-question-status="answered"]');
  await answered.getByText(/回答：浅色工作台/).waitFor();

  await command('fixture_inline_closing');
  await page.waitForFunction(async () => (await (await fetch('/evidence')).json()).website.stored[0].messages
    .some(message => message.segments?.some(segment => segment.type === 'question_history' && segment.mode === 'closing')));
  await page.evaluate(() => window.userInputFixture.restoreMessages());
  await page.locator('#messages [data-question-mode="closing"]').getByText('下一轮先优化速度还是界面？').waitFor();
  ensure(await inline.count() === 0, '收尾提问只渲染普通正文');
  return { passed: ['双端气泡内活卡片与停止后刷新保留原题', '已回答历史保留选择', '回答后多批文字合段与原位重绘', '收尾题只显示正文', '显式Enter单次', '无预选或HTML执行', '动态RPC答案消费', '刷新恢复', '双设备答停竞争', 'accepted非终态',
    '关闭原turn不作答', '真实终态撤下', '旧状态不复活', '秘密答案隔离', '手机中文按钮', '同批多问题', '多问题关闭不误报', '活等待草稿', '异步真实停止', '真实重置', '进程重启过期'] };
}
