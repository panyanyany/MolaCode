// 使用真实 Chromium 布局与项目的 VirtualMessageList，锁定长流式回复完成时 3175px 回跳。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildSync } from 'esbuild';
import { chromium } from 'playwright';

const { outputFiles } = buildSync({
  entryPoints: ['src/ui/chat/virtual-message-list.ts'], bundle: true, write: false,
  format: 'iife', globalName: 'ChatList',
});
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE_PATH || undefined });
try {
  const page = await browser.newPage();
  await page.setContent('<div id="messages" class="messages" style="box-sizing:border-box;height:677px"></div>');
  await page.addStyleTag({ content: readFileSync('public/styles/05-chat-messages.css', 'utf8') });
  await page.addScriptTag({ content: outputFiles[0].text });
  const result = await page.evaluate(async () => {
    const container = document.getElementById('messages');
    const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const make = message => {
      const el = document.createElement('div');
      el.style.height = message.height + 'px';
      el.textContent = message.content;
      return el;
    };
    const list = new ChatList.VirtualMessageList({
      getScrollElement: () => container, buildMessageElement: make, gap: 10, overscan: 20,
    });
    const history = Array.from({ length: 14 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', messageId: 'm-' + i, content: '旧消息', height: i === 13 ? 536 : 540,
    }));
    const user = { role: 'user', clientMessageId: 'local-request', content: '字'.repeat(96), height: 100 };
    const answer = {
      role: 'assistant', messageId: 'server-answer', content: '文'.repeat(2246), height: 1537,
      segments: Array.from({ length: 44 }, () => ({ type: 'text' })),
    };
    const session = 'synthetic';
    const opts = { followOnAppend: false, scrollToEnd: false, reuseSession: true };
    list.setMessages(session, history, opts);
    await settle();
    list.appendLiveMessage(session, user, make(user));
    const live = make({ content: '正在生成', height: 35 });
    live.id = 'streaming-msg';
    list.appendLiveMessage(session, { role: 'assistant', status: 'streaming' }, live);
    const row = live.parentElement;
    live.dataset.assistantMessageId = answer.messageId;
    live.style.height = answer.height + 'px';
    await settle();
    container.scrollTop = 8298;
    await settle();
    const read = () => ({
      top: container.scrollTop, height: container.scrollHeight,
      distance: container.scrollHeight - container.clientHeight - container.scrollTop,
    });
    const before = read();
    const terminal = [...history, { ...user, messageId: 'server-request' }, answer];
    list.setMessages(session, terminal, opts);
    const immediate = read();
    await settle();
    const after = read();
    const sameRow = list.getElementByIndex(15)?.parentElement === row
      && list.getElementByIndex(15) === live && !document.getElementById('streaming-msg');
    list.setMessages(session, terminal.map(m => ({ ...m })), opts);
    await settle();
    const repeated = read();
    const count = list.getMessageCount();

    // 读者远离末尾时前插历史、追加指令并继续生成。离屏活气泡必须保持可写，完成后释放保活。
    const historyRows = (prefix, length) => Array.from({ length }, (_, i) => ({
      role: 'user', clientMessageId: prefix + i, content: '历史', height: 118,
    }));
    const other = 'offscreen';
    const previous = historyRows('previous-', 100);
    const older = historyRows('older-', 30);
    list.setMessages(other, previous, opts);
    await settle();
    const pending = make({ content: '开始', height: 50 });
    pending.id = 'streaming-msg';
    pending.dataset.assistantMessageId = answer.messageId;
    list.appendLiveMessage(other, user, make(user));
    list.appendLiveMessage(other, { role: 'assistant', status: 'streaming' }, pending);
    list.scrollToOffset(4500, { followBottom: false });
    await settle();
    const bookmark = () => list.getScrollAnchor(container);
    const anchors = [bookmark()];
    list.prependMessages(older);
    await settle();
    anchors.push(bookmark());
    const steer = { role: 'user', clientMessageId: 'steer', content: '补充', height: 118 };
    list.appendLiveMessage(other, steer, make(steer), { beforeStreaming: true, followBottom: false });
    pending.style.height = '3100px';
    await settle();
    anchors.push(bookmark());
    const held = list.getElementByIndex(list.getMessageCount() - 1) === pending && pending.isConnected;
    list.setMessages(other, [...older, ...previous, user, steer, { ...answer, height: 3100 }], opts);
    await settle();
    anchors.push(bookmark());
    return { before, immediate, after, sameRow, repeated, count, held, released: !pending.isConnected, anchors };
  });
  console.log(result);
  assert.deepEqual(result.before, { top: 8298, height: 9375, distance: 400 });
  for (const stage of ['immediate', 'after', 'repeated']) assert.deepEqual(result[stage], result.before, stage);
  assert.equal(result.sameRow, true);
  assert.equal(result.count, 16);
  assert.ok(result.held && result.released);
  assert.ok(result.anchors[0]);
  for (const anchor of result.anchors.slice(1)) assert.deepEqual(anchor, result.anchors[0]);
} finally {
  await browser.close();
}
