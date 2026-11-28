// 用 Playwright browser_run_code 的 filename 执行；仅操作隔离站创建的临时文件。
async (page) => {
  // 使用新标签，避免上一轮未保存草稿的 beforeunload 影响隔离回归启动。
  page = await page.context().newPage();
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  await page.setViewportSize({ width: 1440, height: 950 });
  await page.goto('http://127.0.0.1:8135');
  await page.waitForFunction(() => window.FilesMaintenance);
  const config = await page.evaluate(() => window.FilesMaintenance.projects);
  const root = config[0].path; const alias = root + '/alias'; const real = root + '/real';
  const entry = path => page.locator(`.file-tree-entry[title=${JSON.stringify(path)}]`);
  const editor = page.locator('.cm-content');
  const readDisk = path => page.evaluate(async path => {
    const response = await fetch('/api/files/read?' + new URLSearchParams({ projectId: 'one', path }), { headers: { Authorization: 'Bearer files-maintenance-test' } });
    return { status: response.status, body: await response.json() };
  }, path);
  const geometry = [];
  for (const theme of ['default', 'localhost']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    const sizes = await page.locator('#file-panel-btn,#git-panel-btn').evaluateAll(nodes => nodes.map(node => ({
      id: node.id, width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height,
      svg: node.querySelector('svg').getBoundingClientRect().width, label: node.getAttribute('aria-label'),
    })));
    assert(sizes.every(size => size.width === 36 && size.height === 36 && size.svg === 16), '紧凑按钮尺寸不一致');
    assert(sizes[0].label === '文件' && sizes[1].label === 'Git', '按钮可访问名称变化');
    geometry.push({ theme, sizes });
  }
  assert(await page.locator('[data-file-path]').count() === 1, '引用代码块出现路径入口');
  let reads = 0;
  const countRead = request => { if (request.url().includes('/api/files/read?')) reads++; };
  page.on('request', countRead);
  await page.locator('[data-file-path]').hover();
  await page.locator('.file-path-toolbar').getByRole('button', { name: '编辑', exact: true }).click();
  await editor.waitFor();
  assert(reads === 1, '打开文件重复完整读取');
  page.off('request', countRead);
  await editor.click(); await page.keyboard.press('Control+End'); await page.keyboard.type('// draft');
  await page.waitForFunction(() => document.querySelector('.files-status').textContent.includes('未保存'));
  await entry(alias).click(); await entry(alias + '/note.ts').click();
  // 固定浏览器原生确认的选择，验收真实调用顺序及取消后的磁盘结果。
  await page.evaluate(() => {
    window.fixtureDialogs = [];
    window.confirm = message => { window.fixtureDialogs.push(message); return !message.includes('未保存草稿'); };
  });
  await page.locator('[data-testid="file-tree-delete"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="file-tree-delete"]').disabled);
  const cancelledDialogs = await page.evaluate(() => window.fixtureDialogs);
  assert(cancelledDialogs.some(message => message.includes('未保存草稿')), '符号链接子文件删除遗漏脏草稿确认');
  assert((await readDisk(real + '/note.ts')).status === 200, '取消删除仍改动磁盘');
  const name = 'renamed-' + Date.now() + '.ts';
  await page.evaluate(name => { window.prompt = () => name; }, name);
  await page.locator('[data-testid="file-tree-rename"]').click();
  await page.waitForFunction(path => document.querySelector('.files-path').textContent === path, real + '/' + name);
  // 文件树选中复用只读查看入口，重命名保留该模式；保存前显式切回编辑。
  if (await page.locator('[data-action="mode"]').innerText() === '编辑') await page.locator('[data-action="mode"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-action="save"]').disabled);
  assert((await editor.innerText()).includes('// draft'), '重命名清掉草稿');
  const saved = page.waitForResponse(response => response.url().includes('/api/files/save?'));
  await editor.click(); await page.keyboard.press('Control+s');
  assert((await saved).status() === 200, '重命名后的新版本保存失败');
  assert((await readDisk(real + '/' + name)).body.file.content.includes('// draft'), '保存未写入真实文件');
  await page.keyboard.press('Control+End'); await page.keyboard.type('// retained');
  await page.evaluate(() => window.FilesMaintenance.switchProject('two'));
  await page.waitForFunction(() => document.querySelector('.files-path').textContent === '');
  await page.evaluate(() => window.FilesMaintenance.switchProject('one'));
  await page.waitForFunction(() => document.querySelector('.cm-content').textContent.includes('// retained'));
  await entry(alias).click();
  await page.evaluate(() => {
    window.fixtureDialogs = [];
    window.confirm = message => { window.fixtureDialogs.push(message); return true; };
  });
  const removed = page.waitForResponse(response => response.url().includes('/api/files/delete?'));
  await page.locator('[data-testid="file-tree-delete"]').click(); assert((await removed).status() === 200, '删除链接失败');
  await page.waitForFunction(() => !document.querySelector('[data-testid="file-tree-new-file"]').disabled);
  const linkDialogs = await page.evaluate(() => window.fixtureDialogs);
  assert(linkDialogs.length === 1, '删除链接错误匹配了目标草稿');
  assert((await editor.innerText()).includes('// retained'), '删除链接清掉目标标签');
  assert((await readDisk(real + '/' + name)).status === 200, '删除链接删除了目标文件');
  await page.setViewportSize({ width: 390, height: 844 });
  await entry(real).click(); await entry(real + '/' + name).click();
  const mobile = await page.locator('#file-workspace').evaluate(panel => ({ width: panel.getBoundingClientRect().width, treeHidden: panel.classList.contains('tree-hidden') }));
  assert(mobile.width === 390 && mobile.treeHidden, '手机编辑布局失效');
  return { geometry, fullReadsOnOpen: reads, dirtyDeleteCancelled: true, renameSave: true, projectDraftIsolation: true, linkTargetRetained: true, mobile };
}
