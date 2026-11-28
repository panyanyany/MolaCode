// scripts/dev-process.ts 与 dev 入口脚本的单元测试：
// 覆盖 env 默认值、esbuild/tailwind 参数、shell 引号规则、进程树终止参数、
// daemon 动作解析，以及 runUntilAnyExit 的“任一退出全杀”集成语义。
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

import {
  buildDaemonManagedActionArgs,
  buildDaemonStartArgs,
  buildEsbuildArgs,
  buildKillArgs,
  buildPm2Command,
  buildTailwindArgs,
  normalizeDaemonAction,
  quoteArg,
  resolveAssetReloadFlag,
  ROOT_DIR,
  runUntilAnyExit,
  toShellCommand,
} from '../dev-process';

test('resolveAssetReloadFlag 未设置或为空时回落默认 1，显式值原样透传', () => {
  assert.equal(resolveAssetReloadFlag({}), '1');
  assert.equal(resolveAssetReloadFlag({ CC_WEB_DEV_ASSET_RELOAD: undefined }), '1');
  assert.equal(resolveAssetReloadFlag({ CC_WEB_DEV_ASSET_RELOAD: '' }), '1');
  assert.equal(resolveAssetReloadFlag({ CC_WEB_DEV_ASSET_RELOAD: '0' }), '0');
  assert.equal(resolveAssetReloadFlag({ CC_WEB_DEV_ASSET_RELOAD: '5' }), '5');
});

test('buildEsbuildArgs watch 带 sourcemap 与 watch=forever，build 改为 minify', () => {
  const watchArgs = buildEsbuildArgs('/repo', 'watch');
  assert.deepEqual(watchArgs, [
    '/repo/src/init.ts',
    '--bundle',
    '--sourcemap',
    '--outfile=/repo/public/app.next.js',
    '--watch=forever',
  ]);

  const buildArgs = buildEsbuildArgs('/repo', 'build');
  assert.deepEqual(buildArgs, [
    '/repo/src/init.ts',
    '--bundle',
    '--minify',
    '--outfile=/repo/public/app.next.js',
  ]);
});

test('buildTailwindArgs watch 用 watch=always，build 用 minify', () => {
  assert.deepEqual(buildTailwindArgs('/repo', 'watch'), [
    '-c', '/repo/tailwind.config.js',
    '-i', '/repo/src/tailwind.css',
    '-o', '/repo/public/tw.css',
    '--watch=always',
  ]);
  assert.deepEqual(buildTailwindArgs('/repo', 'build'), [
    '-c', '/repo/tailwind.config.js',
    '-i', '/repo/src/tailwind.css',
    '-o', '/repo/public/tw.css',
    '--minify',
  ]);
});

test('quoteArg 白名单外一律加双引号（空白、glob、shell 元字符、反斜杠）', () => {
  assert.equal(quoteArg('--bundle'), '--bundle');
  assert.equal(quoteArg('dev:frontend'), 'dev:frontend');
  assert.equal(quoteArg('--watch=forever'), '--watch=forever');
  assert.equal(quoteArg('./srv/**/*'), '"./srv/**/*"');
  assert.equal(quoteArg('C:\\Users\\a b\\repo'), '"C:\\Users\\a b\\repo"');
  assert.equal(quoteArg('a;b'), '"a;b"');
  assert.equal(quoteArg('a|b'), '"a|b"');
  assert.equal(quoteArg('a&b'), '"a&b"');
  assert.equal(quoteArg(''), '""');
});

test('toShellCommand 展开为带引号参数的命令字符串', () => {
  assert.equal(
    toShellCommand('pnpm', ['exec', 'tsx', 'watch', '--include', './srv/**/*', 'server.ts']),
    'pnpm exec tsx watch --include "./srv/**/*" server.ts',
  );
});

test('buildKillArgs 仅在 Windows 返回 taskkill 进程树终止参数', () => {
  assert.deepEqual(buildKillArgs('win32', 123), ['taskkill', '/pid', '123', '/T', '/F']);
  assert.equal(buildKillArgs('linux', 123), null);
  assert.equal(buildKillArgs('darwin', 123), null);
});

test('normalizeDaemonAction 缺省 start，合法动作透传，非法值返回用法错误', () => {
  assert.deepEqual(normalizeDaemonAction(undefined), { action: 'start' });
  assert.deepEqual(normalizeDaemonAction('logs'), { action: 'logs' });
  assert.deepEqual(normalizeDaemonAction('delete'), { action: 'delete' });

  const invalid = normalizeDaemonAction('foo');
  assert.ok(invalid.error);
  assert.ok(invalid.error.includes('usage: pnpm daemon'));
});

test('buildPm2Command 携带带引号的 --dir 根目录与动作参数', () => {
  const command = buildPm2Command(['restart', 'webcoding-server', '--update-env'], 'C:\\repo root');
  assert.equal(command, 'pnpm --dir "C:\\repo root" exec pm2 restart webcoding-server --update-env');
});

test('buildDaemonStartArgs 已存在则 restart --update-env，否则从 ecosystem.config.cjs 启动', () => {
  assert.deepEqual(buildDaemonStartArgs(true), ['restart', 'webcoding-server', '--update-env']);
  assert.deepEqual(buildDaemonStartArgs(false), [
    'start', `${ROOT_DIR}/ecosystem.config.cjs`, '--only', 'webcoding-server',
  ]);
});

test('restart/stop/delete 补目标应用名，status/logs/save 保持透传', () => {
  assert.deepEqual(buildDaemonManagedActionArgs('restart'), ['restart', 'webcoding-server']);
  assert.deepEqual(buildDaemonManagedActionArgs('stop'), ['stop', 'webcoding-server']);
  assert.deepEqual(buildDaemonManagedActionArgs('delete'), ['delete', 'webcoding-server']);
  assert.deepEqual(buildDaemonManagedActionArgs('status'), ['status']);
  assert.deepEqual(buildDaemonManagedActionArgs('logs'), ['logs']);
  assert.deepEqual(buildDaemonManagedActionArgs('save'), ['save']);
});

test('runUntilAnyExit 任一子进程退出时返回其退出码并终止其余进程', async () => {
  const code = await runUntilAnyExit([
    'node -e "setTimeout(() => process.exit(7), 50)"',
    'node -e "setInterval(() => {}, 1000)"',
  ], { cwd: ROOT_DIR });
  assert.equal(code, 7);
});

test('runUntilAnyExit 命令不存在时快速以非零码退出，不挂起', async () => {
  const code = await runUntilAnyExit(['no-such-command-xyz-12345'], { cwd: ROOT_DIR });
  assert.notEqual(code, 0);
});

test('runUntilAnyExit 终止孙进程不留孤儿（POSIX 进程组）', { skip: process.platform === 'win32' }, async () => {
  // marker 注入命令行，供 pgrep 精确匹配孙进程；旧实现只杀 sh 包装时会在这里留下孤儿
  const marker = `orphan-guard-${Date.now()}`;
  const code = await runUntilAnyExit([
    'node -e "setTimeout(() => process.exit(7), 50)"',
    `node -e "/* ${marker} */ setInterval(() => {}, 1000)"`,
  ], { cwd: ROOT_DIR });
  assert.equal(code, 7);

  // 轮询最多 3 秒确认整组（含孙进程）已终止；pgrep 退出码 1 表示无匹配进程
  for (let i = 0; i < 30; i++) {
    if (spawnSync('pgrep', ['-f', marker]).status !== 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail('孙进程未被终止，存在孤儿 watcher');
});

test('installSignalForwarding 收到 SIGINT 杀整组并以 130 退出（POSIX）', { skip: process.platform === 'win32' }, async () => {
  const marker = `signal-forward-${Date.now()}`;
  const fixture = spawn(
    process.execPath,
    [path.join(ROOT_DIR, 'node_modules/tsx/dist/cli.mjs'), 'scripts/tests/fixtures/signal-fixture.ts', marker],
    { cwd: ROOT_DIR, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  // tsx cli 是 wrapper，真实脚本进程是它的子进程；夹具第一行 stdout 就是脚本进程 pid，
  // SIGINT 必须发给脚本进程本身（wrapper 没有信号处理器，发过去测不到转发逻辑）
  const scriptPid: number = await new Promise((resolve, reject) => {
    let buffered = '';
    const timer = setTimeout(() => reject(new Error('夹具 10 秒未上报 pid')), 10000);
    fixture.stdout!.on('data', (chunk: Buffer) => {
      buffered += String(chunk);
      const line = buffered.split('\n')[0];
      if (line) {
        clearTimeout(timer);
        resolve(Number(line.trim()));
      }
    });
    fixture.on('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`夹具提前退出 code=${code} signal=${signal}`));
    });
  });

  // 轮询等夹具的子进程就位（最多 3 秒），避免 SIGINT 早于子进程注册导致测试空转
  let childUp = false;
  for (let i = 0; i < 30 && !childUp; i++) {
    childUp = spawnSync('pgrep', ['-f', marker]).status === 0;
    if (!childUp) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(childUp, '夹具子进程未启动');

  process.kill(scriptPid, 'SIGINT');
  const exitInfo = await Promise.race([
    new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      fixture.on('exit', (code, signal) => resolve({ code, signal }));
    }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('夹具 10 秒未退出')), 10000)),
  ]);
  // 130 = 夹具的信号处理器主动 process.exit(130)；
  // 若转发失效，进程会以默认方式死于 SIGINT（code=null, signal='SIGINT'），在此暴露
  assert.equal(exitInfo.signal, null);
  assert.equal(exitInfo.code, 130);

  // 被转发的子进程应已整组终止；轮询等待 SIGTERM 生效
  for (let i = 0; i < 30; i++) {
    if (spawnSync('pgrep', ['-f', marker]).status !== 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // 兜底清理：失败路径也要杀掉 marker 进程，不给套件留孤儿
  spawnSync('pkill', ['-f', marker]);
  assert.fail('夹具子进程未被信号转发终止');
});
