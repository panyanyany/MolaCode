// 由 Playwright browser_run_code 的 filename 执行，覆盖真实消息入口、渲染、预览尺寸与缓存复用。
async (page) => {
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  await page.setViewportSize({ width: 1280, height: 900 });
  const requests = [];
  page.on('request', request => { if (request.url().includes('/api/generated-images/')) requests.push(request); });
  await page.goto('http://127.0.0.1:8125');
  const ready = () => page.waitForFunction(() => document.querySelector('.generated-image img')?.naturalWidth > 0);
  await ready();
  const check = async () => {
    assert(await page.locator('.generated-image img').isVisible(), '图片未在气泡中直接可见');
    assert(await page.locator('.generated-image').evaluate(node => !node.closest('.tool-group')), '图片被折叠进工具分组');
    assert(await page.locator('details[data-tool-kind="imageGeneration"]').evaluate(node => node.open), '生图卡片未展开');
    assert(await page.locator('details[data-tool-kind="imageGeneration"]').evaluate(node => getComputedStyle(node).opacity === '1'), '图片卡片继承工具日志透明度，导致雾感');
    assert(await page.locator('.generated-image img').evaluate(node => node.src.startsWith('blob:') && !node.src.includes('token')), '图片地址泄露 token');
  };
  await check();
  const original = await page.locator('.generated-image img').evaluate(image => ({ width: image.naturalWidth, height: image.naturalHeight, url: image.src }));
  const desktop = await page.locator('.generated-image img').evaluate(image => {
    const rect = image.getBoundingClientRect(); return { width: rect.width, height: rect.height };
  });
  assert(desktop.width <= 640 && desktop.height <= 480, 'PC 图片预览超过 640×480');
  assert(Math.abs(desktop.width / desktop.height - original.width / original.height) < 0.02, '图片比例失真');
  assert(requests.some(request => request.url().includes('variant=thumb')), '气泡预览未请求缩略图规格');
  // 点击气泡图片打开页内全屏灯箱并按需加载原图
  await page.locator('.generated-image .chat-image-trigger').click();
  await page.waitForSelector('.image-lightbox[open]');
  await page.waitForFunction(() => document.querySelector('.image-lightbox-status')?.textContent === '原图');
  assert(requests.some(request => !request.url().includes('variant=thumb')), '打开灯箱未按需加载原图');
  await page.locator('.image-lightbox .image-lightbox-close').click();
  const requestsAfterLightbox = requests.length;
  const portrait = await page.locator('.generated-image img').evaluate(async image => {
    const canvas = document.createElement('canvas'); canvas.width = 1000; canvas.height = 2000;
    const source = image.src; image.src = canvas.toDataURL(); await image.decode();
    const rect = image.getBoundingClientRect(); image.src = source; await image.decode();
    return { width: rect.width, height: rect.height };
  });
  assert(portrait.height <= 480 && Math.abs(portrait.width / portrait.height - 0.5) < 0.01, '竖图超高或比例失真');
  assert(await page.locator('.tool-group').count() === 1, '历史普通工具分组发生变化');
  await page.evaluate(() => { const {sessionId,toolId}=window.imageFixture; GeneratedImageSmoke.stream(sessionId,toolId); });
  await ready(); await check();
  assert(await page.locator('.tool-group').count() === 2, '流式工具分组跨过图片');
  assert(await page.locator('.generated-image img').getAttribute('src') === original.url, '历史重绘未复用已解码的 Blob URL');
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.locator('.generated-image img').evaluate(node => node.getBoundingClientRect().width <= 390), '手机图片溢出');
  await page.evaluate(() => GeneratedImageSmoke.clear());
  const returning = await page.evaluate(() => {
    const {sessionId,toolId}=window.imageFixture; GeneratedImageSmoke.history(sessionId,toolId);
    return { image: !!document.querySelector('.generated-image img'), loading: document.querySelector('.generated-image').textContent.includes('正在加载') };
  });
  assert(returning.image && !returning.loading, '切回会话仍先显示加载状态');
  await ready();
  assert(requests.length === requestsAfterLightbox, '同一张图片切换会话时重复请求');
  assert(requests.every(request => request.headers().authorization === 'Bearer fixture-token'), '图片请求缺少认证');
  const unauthorized = await page.request.get(requests[0].url());
  assert(unauthorized.status() === 401, '匿名请求可读取图片');
  const requestsBeforeReload = requests.length;
  for (const source of ['segments', 'toolCalls']) {
    // 每次重载模拟独立重连，验证 IndexedDB 持久缓存跨刷新复用缩略图。
    await page.reload(); await ready();
    await page.evaluate(source => {
      const {sessionId,toolId}=window.imageFixture; GeneratedImageSmoke.resume(sessionId,toolId,source);
    }, source);
    await ready(); await check();
    assert(!await page.locator('.generated-image').textContent().then(text => text.includes('缺少图片所属会话或工具身份')), `${source} 恢复丢失图片身份`);
  }
  assert(requests.length === requestsBeforeReload, '刷新页面后缩略图未命中 IndexedDB 持久缓存');
  return { naturalWidth: original.width, naturalHeight: original.height, desktop, portrait, requestsBeforeReload, opacity: 1, history: 'passed', streaming: 'passed', resumeSegments: 'passed', resumeToolCalls: 'passed', cacheReuse: 'passed', authentication: 'passed' };
}
