// 真正的文件路径菜单、浏览器下载和原生视频解码；仅连接隔离临时目录。
async (page) => {
  const assert = (value, message) => { if (!value) throw new Error(message); };
  const results = [];
  for (const viewport of [{ width: 1440, height: 950 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await page.goto('http://127.0.0.1:8135');
    await page.waitForFunction(() => window.FilesMaintenance);
    await page.evaluate(() => FilesMaintenance.addPaths());
    const root = await page.evaluate(() => FilesMaintenance.projects[0].path);
    const toolbar = page.locator('.file-path-toolbar');
    const openMenu = async path => {
      await page.locator(`[data-file-path=${JSON.stringify(path)}]`).click();
      await toolbar.waitFor({ state: 'visible' });
    };
    await openMenu('clip.mp4');
    assert(await toolbar.getByRole('button', { name: '下载', exact: true }).isEnabled(), '缺少下载入口');
    const downloaded = page.waitForEvent('download');
    await toolbar.getByRole('button', { name: '下载', exact: true }).click();
    const file = await downloaded;
    assert(file.suggestedFilename() === 'clip.mp4', '下载文件名错误');
    assert(await file.failure() === null, '下载未完成');
    const headers = await page.request.get(`http://127.0.0.1:8135/api/files/content/video?${new URLSearchParams({ projectId: 'one', path: `${root}/clip.mp4` })}`, { headers: { Range: 'bytes=0-31' } });
    assert(headers.status() === 206 && (await headers.body()).length === 32, 'Range未正确返回');
    const cookies = await page.context().cookies();
    const cookie = cookies.find(item => item.name === 'webcoding_file_access');
    assert(cookie?.httpOnly && cookie.sameSite === 'Strict' && cookie.path === '/api/files/content/', '播放凭据未限制范围');
    assert(!await page.evaluate(() => document.cookie.includes('files-maintenance-test')), '登录凭据暴露给JS Cookie');
    await openMenu('large-video.mp4');
    await toolbar.getByRole('button', { name: '查看', exact: true }).click();
    await page.waitForFunction(() => {
      const video = document.querySelector('video.files-video'); return video && video.readyState >= 1;
    });
    assert(await page.locator('video.files-video').evaluate(video => video.videoWidth === 320 && video.controls && !video.src.includes('token=')), '真实视频没有解码或URL泄漏token');
    await page.locator('video.files-video').evaluate(async video => { video.currentTime = 0.5; await video.play(); });
    await page.waitForFunction(() => document.querySelector('video.files-video').currentTime > 0.5);
    assert(await page.locator('.files-toolbar [data-action="mode"]').isDisabled(), '视频错误开放编辑');
    await page.evaluate(() => FilesMaintenance.panel.hide());
    assert(await page.locator('video.files-video').count() === 0, '关闭面板没有停止视频');
    await openMenu('large.txt');
    await toolbar.getByRole('button', { name: '查看', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.files-editor')?.textContent.includes('2 MiB'));
    assert(await page.locator('.cm-editor').count() === 0, '超限文本被加载进编辑器');
    await page.evaluate(() => FilesMaintenance.panel.hide());
    await openMenu('large.txt');
    const textDownload = page.waitForEvent('download');
    await toolbar.getByRole('button', { name: '下载', exact: true }).click();
    const textFile = await textDownload;
    assert(textFile.suggestedFilename() === 'large.txt' && await textFile.failure() === null, '超限文本不能下载');
    // 授权响应暂留时关闭，迟到响应不能重新挂载播放器。
    let release, entered;
    const held = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const accessRoute = async route => {
      const response = await route.fetch(); entered(); await gate;
      await route.fulfill({ response });
    };
    await page.route('**/api/files/access?**', accessRoute);
    try {
      await openMenu('clip.mp4'); await toolbar.getByRole('button', { name: '查看', exact: true }).click();
      await held;
      await page.evaluate(() => FilesMaintenance.panel.hide());
    } finally { release(); await page.unrouteAll({ behavior: 'wait' }); }
    assert(await page.locator('video.files-video').count() === 0, '迟到授权重新挂载视频');
    // 通过真实未完成响应验证关闭、切标签及认证变化均使浏览器断开传输。
    await page.route('**/api/files/content/video?**', route => route.continue({ url: route.request().url() + '&slow=1' }));
    for (const action of ['hide', 'tab', 'auth']) {
      await page.evaluate(() => FilesMaintenance.panel.hide());
      const before = await (await page.request.get('http://127.0.0.1:8135/fixture-media-evidence')).json();
      const response = page.waitForResponse(value => value.url().includes('/api/files/content/video'), { timeout: 15000 }).catch(error => ({ failed: error.message }));
      await openMenu('large-video.mp4'); await toolbar.getByRole('button', { name: '查看', exact: true }).click();
      const mediaResponse = await response;
      if (mediaResponse.failed) throw new Error(JSON.stringify({ action, error: mediaResponse.failed, state: await page.evaluate(() => ({ text: document.querySelector('#file-workspace')?.textContent, video: document.querySelector('video')?.outerHTML })) }));
      if (action === 'hide') await page.evaluate(() => FilesMaintenance.panel.hide());
      if (action === 'tab') await page.locator('.files-tabs [role="tab"]').filter({ hasText: 'large.txt' }).click();
      if (action === 'auth') await page.evaluate(() => FilesMaintenance.setToken('changed-token'));
      await page.waitForFunction(async closed => {
        const evidence = await (await fetch('/fixture-media-evidence')).json(); return evidence.closed > closed;
      }, before.closed);
      assert(await page.locator('video.files-video').count() === 0, `${action}没有撤下视频`);
      if (action === 'auth') await page.evaluate(() => FilesMaintenance.setToken('files-maintenance-test'));
    }
    await page.unrouteAll({ behavior: 'wait' });
    // 响应为不可播放内容时保留下载入口，且下载仍取真实文件。
    await page.route('**/api/files/content/video?**', route => route.fulfill({ status: 200, contentType: 'video/mp4', body: 'unsupported codec' }));
    await openMenu('clip.mp4'); await toolbar.getByRole('button', { name: '查看', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.files-video-help')?.textContent.includes('无法播放'));
    const fallback = page.waitForEvent('download');
    await page.getByRole('button', { name: '下载视频', exact: true }).click();
    assert(await (await fallback).failure() === null, '播放失败后的下载不可用');
    await page.evaluate(() => FilesMaintenance.panel.hide());
    await page.unrouteAll({ behavior: 'wait' });
    results.push({ width: viewport.width, download: true, largeVideoDecoded: true, seekAndPlay: true, hideStopsPlayback: true, textLimitPreserved: true, lateAuthorizationGuard: true, networkStoppedOnHideTabAuth: true, codecDownloadFallback: true });
  }
  return results;
}
