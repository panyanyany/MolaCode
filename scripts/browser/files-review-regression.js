// 用 Playwright browser_run_code 的 filename 执行；仅操作维护夹具的临时目录。
async (page) => {
  page = await page.context().newPage();
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  await page.setViewportSize({ width: 1440, height: 950 });
  await page.goto('http://127.0.0.1:8135');
  await page.waitForFunction(() => window.FilesMaintenance);
  const root = await page.evaluate(() => window.FilesMaintenance.projects[0].path);
  const linked = root + '/review-link/sub'; const target = root + '/review-target/sub/child.ts';
  const editor = page.locator('.cm-content');
  const deleteButton = page.getByTestId('file-tree-delete');
  const readDisk = path => page.evaluate(async path => {
    const response = await fetch('/api/files/read?' + new URLSearchParams({ projectId: 'one', path }), { headers: { Authorization: 'Bearer files-maintenance-test' } });
    return { status: response.status, body: await response.json() };
  }, path);
  await page.evaluate(async path => { await window.FilesMaintenance.panel.open(path, 'edit'); }, linked + '/child.ts');
  await editor.fill('unsaved child');
  await page.evaluate(() => {
    window.reviewDialogs = [];
    window.confirm = message => { window.reviewDialogs.push(message); return !message.includes('未保存草稿'); };
  });
  // REV-001：延迟定位元数据，身份未确认时必须禁止目录修改。
  let releaseNavigation; const navigationGate = new Promise(resolve => { releaseNavigation = resolve; });
  await page.route('**/api/files/list?**', async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('path') === linked) await navigationGate;
    await route.continue();
  });
  await page.evaluate(async path => { await window.FilesMaintenance.panel.open(path); }, linked);
  assert(await deleteButton.isDisabled(), '定位节点在身份确认前开放删除');
  releaseNavigation(); await page.unrouteAll({ behavior: 'wait' });
  await deleteButton.waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-testid="file-tree-delete"]').disabled);
  await deleteButton.click();
  await page.waitForFunction(() => window.reviewDialogs.some(message => message.includes('未保存草稿')));
  assert((await readDisk(target)).status === 200, '取消定位目录删除后文件仍被删除');
  assert((await editor.innerText()).includes('unsaved child'), '取消定位目录删除后草稿丢失');

  // REV-002：删除检查的目录列表在网络中等待，期间切项目，原项目草稿仍须拦截。
  let releaseDeletion; const deletionGate = new Promise(resolve => { releaseDeletion = resolve; });
  let checked; const checking = new Promise(resolve => { checked = resolve; });
  await page.route('**/api/files/list?**', async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('path') === linked && url.searchParams.get('hidden') === '1') { checked(); await deletionGate; }
    await route.continue();
  });
  await page.evaluate(() => { window.reviewDialogs = []; });
  await deleteButton.click(); await checking;
  await page.evaluate(() => window.FilesMaintenance.switchProject('two'));
  await page.waitForFunction(() => document.querySelector('.files-path').textContent === '');
  releaseDeletion();
  await page.waitForFunction(() => window.reviewDialogs.some(message => message.includes('未保存草稿')));
  await page.unrouteAll({ behavior: 'wait' });
  assert((await readDisk(target)).status === 200, '切项目后原项目草稿保护失效');
  await page.evaluate(() => window.FilesMaintenance.switchProject('one'));
  await page.waitForFunction(() => document.querySelector('.cm-content').textContent.includes('unsaved child'));

  // REV-005：特殊名称来自已有磁盘文件，界面改名与新建都应使用正确父目录。
  const oddDirectory = root + '/odd\\folder'; const oddFile = oddDirectory + '/old\\name.ts';
  await page.evaluate(async path => { await window.FilesMaintenance.panel.open(path); }, oddDirectory);
  const entry = page.locator('.file-tree-entry').filter({ hasText: 'old\\name.ts' });
  await entry.click();
  assert((await page.locator('.files-tabs').innerText()).includes('old\\name.ts'), '标签错误拆分 POSIX 名称');
  await page.evaluate(() => { window.prompt = () => 'renamed.ts'; });
  const renameResponse = page.waitForResponse(response => response.url().includes('/api/files/rename?'));
  await page.getByTestId('file-tree-rename').click(); assert((await renameResponse).status() === 200, '特殊名称重命名失败');
  await page.waitForFunction(path => document.querySelector('.files-path').textContent === path, oddDirectory + '/renamed.ts');
  assert((await readDisk(oddDirectory + '/renamed.ts')).status === 200, '重命名未使用真实父目录');
  // 管理操作会刷新并收起目录；重新定位后再选中子项。
  await page.evaluate(async path => { await window.FilesMaintenance.panel.open(path); }, oddDirectory);
  await page.locator('.file-tree-entry').filter({ hasText: 'renamed.ts' }).click();
  await page.evaluate(() => { window.prompt = () => 'created.ts'; });
  const createResponse = page.waitForResponse(response => response.url().includes('/api/files/create?'));
  await page.getByTestId('file-tree-new-file').click(); assert((await createResponse).status() === 200, '新建未使用真实父目录');
  assert((await readDisk(oddDirectory + '/created.ts')).status === 200, '特殊目录中的新文件位置错误');
  return { navigationIdentityGuard: true, projectSwitchDeleteGuard: true, posixNavigationRenameCreate: true };
}
