import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../../', import.meta.url));
const suites = {
  'model-usage-regression.js': ['session-traffic-fixture.ts', 8127],
  'quota-recovery-regression.js': ['session-traffic-fixture.ts', 8127],
  'session-tool-details-export-regression.js': ['session-traffic-fixture.ts', 8127],
  'skill-composer-regression.js': ['session-traffic-fixture.ts', 8127],
  'search-shortcuts-regression.js': ['session-traffic-fixture.ts', 8127],
  'files-media-regression.js': ['files-maintenance-fixture.ts', 8135],
  'files-maintenance-regression.js': ['files-maintenance-fixture.ts', 8135],
  'files-review-regression.js': ['files-maintenance-fixture.ts', 8135],
  'session-question-mount-regression.js': ['session-traffic-fixture.ts', 8127],
  'session-question-order-regression.js': ['session-traffic-fixture.ts', 8127],
  'assistant-copy-regression.js': ['session-traffic-fixture.ts', 8127],
  'project-git-sync-regression.js': ['session-traffic-fixture.ts', 8127],
  'theme-preferences-regression.js': ['session-traffic-fixture.ts', 8127],
  'session-completion-scroll-regression.js': ['session-traffic-fixture.ts', 8127],
  'session-local-image-row-height-regression.js': ['session-traffic-fixture.ts', 8127],
  'session-history-position-regression.js': ['session-traffic-fixture.ts', 8127],
  'session-streaming-recovery-regression.js': ['session-traffic-fixture.ts', 8127],
  'session-streaming-virtual-scroll-regression.js': ['session-traffic-fixture.ts', 8127],
  'session-ready-window-regression.js': ['session-traffic-fixture.ts', 8127],
  'session-loading-regression.js': ['session-loading-fixture.ts', 8126],
  'session-network-recovery-regression.js': ['session-traffic-fixture.ts', 8127],
  'session-read-state-regression.js': ['session-traffic-fixture.ts', 8127],
  'session-read-terminal-regression.js': ['session-traffic-fixture.ts', 8127],
  'session-large-cache-regression.js': ['session-loading-fixture.ts', 8126],
  'user-input-regression.js': ['user-input-fixture.ts', 8136],
  'user-input-presentation-regression.js': ['user-input-fixture.ts', 8136],
  'session-rename-regression.js': ['interaction-fixture.ts', 8124, '/sidebar'],
  'sidebar-more-regression.js': ['interaction-fixture.ts', 8124, '/sidebar'],
};

/** 拒绝复用未知进程，避免把检查发送到别人的夹具或关闭其服务。 */
async function assertPortFree(port) {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', resolve);
  });
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
}

/** 每份脚本使用新夹具；等待真实 HTTP 就绪，失败时保留启动输出与原始异常。 */
async function startFixture(filename, port, readyPath = '/') {
  await assertPortFree(port);
  const child = spawn(process.execPath, ['--import', 'tsx', `scripts/browser/${filename}`], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '', stopped = false, spawnError;
  const capture = chunk => { output = (output + chunk).slice(-12000); };
  child.stdout.on('data', capture); child.stderr.on('data', capture);
  child.once('error', error => { spawnError = error; });
  const exited = new Promise(resolve => {
    child.once('exit', () => { stopped = true; resolve(); });
    child.once('error', () => { stopped = true; resolve(); });
  });
  const stop = async () => {
    if (stopped) return;
    child.kill('SIGTERM');
    const deadline = setTimeout(() => child.kill('SIGKILL'), 10000);
    try { await exited; } finally { clearTimeout(deadline); }
  };
  try {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (stopped) throw new Error(`夹具提前退出：${filename}`);
      let response;
      try { response = await fetch(`http://127.0.0.1:${port}${readyPath}`, { signal: AbortSignal.timeout(1000) }); }
      catch { await delay(100); continue; } // 仅启动期间允许端口尚未监听。
      await response.body?.cancel();
      if (!response.ok) throw new Error(`夹具就绪检查返回 HTTP ${response.status}`);
      return stop;
    }
    throw new Error(`夹具启动超过 60 秒：${filename}`);
  } catch (error) {
    await stop();
    console.error(output);
    throw error;
  }
}

/** 保留原 browser_run_code 函数协议，只装配隔离上下文、时限与资源清理。 */
async function main() {
  const filenames = process.argv.slice(2);
  if (!filenames.length) filenames.push(...Object.keys(suites));
  for (const filename of filenames) {
    if (!Object.hasOwn(suites, filename)) throw new Error(`未知浏览器脚本：${filename}`);
  }
  const browser = await chromium.launch({ headless: true,
    ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}),
  });
  try {
    for (const filename of filenames) {
      const stop = await startFixture(...suites[filename]);
      let context, timer;
      const logs = [];
      try {
        context = await browser.newContext();
        const page = await context.newPage();
        page.on('console', message => { logs.push(message.text()); if (logs.length > 100) logs.shift(); });
        const run = vm.runInThisContext(`(${await readFile(path.join(root, 'scripts/browser', filename), 'utf8')})`, { filename });
        const result = await Promise.race([run(page), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`浏览器验收超过 120 秒：${filename}`)), 120000);
        })]);
        console.log(JSON.stringify({ filename, result }));
      } catch (error) {
        console.error(logs.slice(-18).join('\n'));
        throw error;
      } finally {
        clearTimeout(timer);
        try { await context?.close(); } finally { await stop(); }
      }
    }
  } finally { await browser.close(); }
}

await main().catch(error => { console.error(error); process.exitCode = 1; });
