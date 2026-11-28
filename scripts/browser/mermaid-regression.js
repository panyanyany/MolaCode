// 交给 Playwright browser_run_code 的 filename 执行；失败直接抛出断言异常。
async (page) => {
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  await page.setViewportSize({ width: 2000, height: 950 });
  await page.goto('http://127.0.0.1:8123');
  await page.evaluate(() => {
    const tall = 'flowchart TD\n' + Array.from({ length: 17 }, (_, i) => `N${i}[节点${i}] --> N${i + 1}`).join('\n');
    const wide = 'flowchart LR\n' + Array.from({ length: 24 }, (_, i) => `W${i}[节点${i}] --> W${i + 1}`).join('\n');
    const fence = (lang, source) => `\n\n\`\`\`${lang}\n${source}\n\`\`\``;
    document.getElementById('messages').innerHTML = MermaidSmoke.renderMarkdown(
      fence('mermaid', tall) + fence('mermaid', wide) + fence('js', 'const x = 1;') + '\n\n```mermaid\nflowchart TD; X-->Y');
  });
  await page.waitForFunction(() => document.querySelectorAll('[data-mermaid-state="ready"]').length === 2);
  const desktop = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('[data-mermaid]')];
    return {
      cards: cards.map(card => card.getBoundingClientRect().width),
      svgHeights: cards.map(card => card.querySelector('.mermaid-display').shadowRoot.querySelector('svg').getBoundingClientRect().height),
      ordinary: document.querySelectorAll('.code-block-wrapper')[2].getBoundingClientRect().width,
      pending: document.querySelectorAll('.code-block-wrapper')[3].hasAttribute('data-mermaid'),
    };
  });
  assert(desktop.cards.every(width => width <= 640), '桌面卡片超宽');
  assert(desktop.svgHeights.every(height => height <= 480), '桌面 SVG 超高');
  assert(desktop.ordinary > 640 && !desktop.pending, '普通代码块或未闭合围栏行为改变');
  const first = page.locator('[data-mermaid]').first();
  await first.getByRole('button', { name: 'Source', exact: true }).click();
  assert(await first.locator('pre').isVisible(), '切换源码失败');
  await first.getByRole('button', { name: 'View', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await first.evaluate(card => card.getBoundingClientRect().width <= 358), '手机卡片溢出');
  await page.locator('[data-mermaid]').nth(1).getByRole('button', { name: '全屏查看 Mermaid 图表' }).click();
  const dialog = page.locator('dialog');
  assert(await dialog.evaluate(node => node.getBoundingClientRect().width === 390), '全屏继承缩略图宽度限制');
  await dialog.getByRole('button', { name: '适应宽度' }).click();
  const size = () => dialog.locator('.mermaid-fullscreen-canvas').evaluate(host => host.getBoundingClientRect().width);
  const fit = await size();
  assert(Math.abs(fit - 358) < 1, '超宽图表未适应手机宽度');
  await dialog.getByRole('button', { name: '放大图表' }).click();
  assert(Math.abs(await size() - fit * 1.25) < 1, '适应后放大比例不连续');
  await dialog.getByRole('button', { name: '缩小图表' }).click();
  assert(Math.abs(await size() - fit) < 1, '缩小未回到适应尺寸');
  await page.keyboard.press('Escape');
  assert(await page.locator('dialog').count() === 0, '关闭后未清理 dialog');
  return { desktop, mobileFullscreenFit: fit };
}
