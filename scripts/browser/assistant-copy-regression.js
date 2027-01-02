// 在真实气泡中点击两个复制入口，拦截剪贴板以核对源码、可读文本和工具隔离。
async page => {
  await page.goto('http://127.0.0.1:8127/?session=traffic-session');
  await page.waitForFunction(() => window.SessionTrafficSmoke?.inspect().loadedSessionId === 'traffic-session');
  const body = '## 标题\n\n- **游戏** [链接](https://example.org/game)\n- `路径`\n\n```js\n  const x = 1;\n```\n';
  const checklist = '\n7. 项目\n   - 嵌套\n8. 继续\n\n- [x] 完成\n- [ ] 待办';
  const prefix = '```python\n    first()\n    second()';
  await page.evaluate(({ text, prefix }) => {
    window.copies = [];
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => window.copies.push(value) } });
    const segments = [{ type: 'text', text: prefix },
      ...Array.from({ length: 8 }, (_, i) => ({ type: 'tool_call', name: 'Read', id: 'tool-' + i, done: true, result: '工具秘密' })),
      { type: 'text', text }];
    window.SessionTrafficSmoke.recoveryFrame({ type: 'session_info', sessionId: 'traffic-session',
      authoritative: true, replaceMessages: true, agent: 'codex', isRunning: false, eventSequence: 2000,
      updated: new Date().toISOString(), historyTotal: 1, historyBuffered: 1, historyPending: false,
      messages: [{ role: 'assistant', messageId: 'copy-test', timestamp: new Date().toISOString(),
        status: 'completed', segments, content: '不完整缓存' }] });
  }, { text: body + checklist, prefix });
  const bubble = page.locator('.msg-bubble').filter({ hasText: 'first()' }).last();
  for (const name of ['复制纯文本', '复制 Markdown']) {
    await bubble.locator('.msg-meta-menu-trigger').click({ timeout: 5000 });
    await bubble.getByRole('button', { name, exact: true }).click({ timeout: 5000 });
  }
  const [plain, markdown] = await page.evaluate(() => window.copies);
  if (markdown !== prefix + '\n\n' + body + checklist) throw new Error(JSON.stringify(markdown));
  if (!plain.includes('游戏 链接') || !plain.includes('const x = 1;') || !plain.startsWith('    first()\n    second()\n\n标题')
    || /Read|工具|Copy|不完整缓存|[*#`]|example.org/.test(plain)) throw new Error(JSON.stringify(plain));
  for (const expected of ['7. 项目', '• 嵌套', '8. 继续', '☑ 完成', '☐ 待办']) {
    if (!plain.includes(expected)) throw new Error(JSON.stringify(plain));
  }
  // 快速连续复制并模拟解析器抛错，仍只能复制正文。
  await page.evaluate(() => { window.marked.parse = () => { throw new Error('fixture'); }; });
  await bubble.locator('.msg-meta-menu-trigger').click();
  const item = bubble.getByRole('button', { name: '复制纯文本', exact: true });
  await item.click();
  await bubble.locator('.msg-meta-menu-trigger').click();
  await item.click();
  await bubble.locator('.msg-meta-menu-trigger').click();
  await bubble.getByText('复制纯文本', { exact: true }).waitFor({ timeout: 3000 });
  if (await page.evaluate(() => window.copies.at(-1)) !== markdown) throw new Error('异常回退丢失正文');
  return { plain, markdownLength: markdown.length };
}
