// dev / build / daemon 脚本共用的进程编排工具。
// 目标：让 package.json 的 scripts 不再依赖 bash 语法（env 前缀、./x.sh、wait -n、trap），
// 在 Windows(pnpm 默认 cmd.exe) 与 POSIX 上行为一致。
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** 仓库根目录（本文件位于 scripts/ 下，取上一级） */
export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 构建模式：watch 为开发态持续监听，build 为一次性产物构建 */
export type DevBuildMode = 'watch' | 'build';

/**
 * 解析 CC_WEB_DEV_ASSET_RELOAD：尊重用户显式设置的非空值，否则回落到默认 '1'。
 * 等价于 bash 的 ${CC_WEB_DEV_ASSET_RELOAD:-1}。
 */
export function resolveAssetReloadFlag(env: Record<string, string | undefined>): string {
  const raw = env.CC_WEB_DEV_ASSET_RELOAD;
  return raw !== undefined && raw !== '' ? raw : '1';
}

/**
 * 判断参数是否可安全裸写：白名单字符之外（空白、引号、glob、shell 元字符、反斜杠等）
 * 一律加引号，防止 sh 展开/切分与 cmd 误解析。
 */
function needsQuote(arg: string): boolean {
  return arg === '' || !/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg);
}

/** 按需给参数加双引号（白名单外一律加引号），避免 sh 展开 glob、cmd 切分含空格路径 */
export function quoteArg(arg: string): string {
  return needsQuote(arg) ? `"${arg}"` : arg;
}

/** 组装一条跨平台 shell 命令字符串（配合 spawnCommand 的 shell: true 使用） */
export function toShellCommand(bin: string, args: string[]): string {
  return [bin, ...args.map(quoteArg)].join(' ');
}

/**
 * esbuild 参数，逐项对应旧 dev-next.sh / build-next.sh：
 * watch 模式带 sourcemap 且 --watch=forever；build 模式改为 --minify 一次性产出。
 */
export function buildEsbuildArgs(rootDir: string, mode: DevBuildMode): string[] {
  const args = [`${rootDir}/src/init.ts`, '--bundle'];
  if (mode === 'watch') {
    args.push('--sourcemap', `--outfile=${rootDir}/public/app.next.js`, '--watch=forever');
  } else {
    args.push('--minify', `--outfile=${rootDir}/public/app.next.js`);
  }
  return args;
}

/** 单独发布编辑器，主聊天 bundle 不静态引入 CodeMirror，首次打开文件时才下载。 */
export function buildFileEditorArgs(rootDir: string, mode: DevBuildMode): string[] {
  return [
    `${rootDir}/src/ui/files/editor-entry.ts`, '--bundle', '--format=iife',
    '--global-name=WebcodingFileEditor', `--outfile=${rootDir}/public/vendor/file-editor.js`,
    ...(mode === 'watch' ? ['--sourcemap', '--watch=forever'] : ['--minify']),
  ];
}

/** tailwindcss 参数：watch 模式 --watch=always，build 模式 --minify */
export function buildTailwindArgs(rootDir: string, mode: DevBuildMode): string[] {
  const args = [
    '-c', `${rootDir}/tailwind.config.js`,
    '-i', `${rootDir}/src/tailwind.css`,
    '-o', `${rootDir}/public/tw.css`,
  ];
  args.push(mode === 'watch' ? '--watch=always' : '--minify');
  return args;
}

/**
 * 平台相关的整树终止命令：
 * Windows 上 shell 子进程是 cmd.exe，kill 它不会连带孙进程，必须用 taskkill /T；
 * POSIX 返回 null，调用方直接 child.kill() 即可。
 */
export function buildKillArgs(platform: NodeJS.Platform, pid: number): string[] | null {
  return platform === 'win32' ? ['taskkill', '/pid', String(pid), '/T', '/F'] : null;
}

/** 终止子进程及其全部后代，避免 dev watcher 留下孤儿进程 */
export function killProcessTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  const killArgs = buildKillArgs(process.platform, child.pid);
  if (killArgs) {
    // taskkill 是真实 exe，无需 shell；stdio ignore 避免噪声输出
    spawn(killArgs[0], killArgs.slice(1), { stdio: 'ignore' });
  } else {
    // POSIX：spawnCommand 以 detached 启动，子进程是独立进程组长；
    // 负数 pid 对整组发信号，连 sh -c 包装下的孙进程一起终止。
    // 错误示范：直接 child.kill() 只能杀掉 sh 包装，孙进程会被孤儿化
    // 并攥住继承的 stdio 管道，曾导致 node:test 整套挂死（见 .devguide/cross-platform-scripts.md）。
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      // 进程组已不存在（全部退出）时忽略；再直杀一次以防竞争窗口
      child.kill('SIGTERM');
    }
  }
}

/** 存活子进程登记表：信号转发与全杀逻辑共用 */
const liveChildren = new Set<ChildProcess>();

let signalForwardingInstalled = false;

/**
 * 把 SIGINT/SIGTERM 转发给全部存活子进程后按约定码退出（SIGINT=130，SIGTERM=143）。
 * POSIX 上子进程 detached 后不再属于终端前台组，Ctrl+C 不会自动送达，
 * 由 spawnCommand 首次调用自动安装（幂等），入口脚本无需手动调用。
 */
export function installSignalForwarding(): void {
  if (signalForwardingInstalled) return;
  signalForwardingInstalled = true;
  const terminate = (exitCode: number) => {
    for (const child of liveChildren) killProcessTree(child);
    process.exit(exitCode);
  };
  process.on('SIGINT', () => terminate(130));
  process.on('SIGTERM', () => terminate(143));
}

export interface SpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: 'inherit' | 'ignore';
}

/** 以 shell 方式启动命令并继承 stdio；默认 cwd 为仓库根目录 */
export function spawnCommand(command: string, options: SpawnOptions = {}): ChildProcess {
  // 信号转发在此自动安装（幂等），规则单点表达；
  // 错误示范：依赖每个入口 main 手动调用，新增入口忘记即孤儿回归。
  installSignalForwarding();
  // POSIX 上 detached 让子进程成为独立进程组长，killProcessTree 才能用
  // process.kill(-pid) 整组终止；Windows 保持默认，进程树终止走 taskkill /T。
  const child = spawn(command, {
    shell: true,
    detached: process.platform !== 'win32',
    stdio: options.stdio ?? 'inherit',
    cwd: options.cwd ?? ROOT_DIR,
    env: options.env,
  });
  liveChildren.add(child);
  child.on('exit', () => liveChildren.delete(child));
  return child;
}

/** 运行单条命令并等待退出，返回退出码；启动失败（如命令不存在）按 1 处理 */
export function runCommandToCompletion(command: string, options: SpawnOptions = {}): Promise<number> {
  return new Promise((resolve) => {
    const child = spawnCommand(command, options);
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', (error) => {
      console.error(`[dev-process] 命令启动失败: ${command}`, error);
      resolve(1);
    });
  });
}

/**
 * 并行运行多条命令，复刻旧 start-dev.sh 的 `wait -n` 语义：
 * 任一子进程退出（无论成败）即终止其余进程树，并以最先退出的退出码结束。
 */
export async function runUntilAnyExit(commands: string[], options: SpawnOptions = {}): Promise<number> {
  // 命令字符串与子进程配对保存：shell: true 下 child.spawnfile 只是 cmd/sh 路径，
  // 失败日志必须打原命令才能定位（错误示范：打 child.spawnfile 只能看到 cmd.exe）。
  const pairs = commands.map((command) => ({ command, child: spawnCommand(command, options) }));
  return await new Promise<number>((resolve) => {
    let settled = false;
    for (const { command, child } of pairs) {
      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        // 先终止其余 watcher，避免留下孤儿进程
        for (const other of pairs) {
          if (other.child !== child) killProcessTree(other.child);
        }
        resolve(code);
      };
      child.on('exit', (code) => finish(code ?? 1));
      child.on('error', (error) => {
        console.error(`[dev-process] 命令启动失败: ${command}`, error);
        finish(1);
      });
    }
  });
}

/** 顺序执行命令，任一失败立即返回其退出码；全部成功返回 0 */
export async function runCommandsSequentially(commands: string[], options: SpawnOptions = {}): Promise<number> {
  for (const command of commands) {
    const code = await runCommandToCompletion(command, options);
    if (code !== 0) return code;
  }
  return 0;
}

/** PM2 生产常驻应用名，与 ecosystem.config.cjs 保持一致 */
export const PM2_APP_NAME = 'webcoding-server';

/** daemon 支持的 PM2 管理动作 */
export type DaemonAction = 'start' | 'stop' | 'restart' | 'status' | 'logs' | 'save' | 'delete';

const DAEMON_ACTIONS: readonly DaemonAction[] = ['start', 'stop', 'restart', 'status', 'logs', 'save', 'delete'];

/**
 * 解析 daemon 动作参数：缺省为 start（与旧 start-daemon.sh 一致），
 * 非法值返回 error，由调用方以退出码 2 提示用法。
 */
export function normalizeDaemonAction(
  input: string | undefined,
): { action: DaemonAction; error?: undefined } | { action?: undefined; error: string } {
  if (input === undefined) return { action: 'start' };
  if ((DAEMON_ACTIONS as readonly string[]).includes(input)) {
    return { action: input as DaemonAction };
  }
  return { error: `usage: pnpm daemon {${DAEMON_ACTIONS.join('|')}}` };
}

/**
 * 组装 daemon start 的 pm2 参数：应用已存在则 restart --update-env，
 * 否则从 ecosystem.config.cjs 启动（与旧 start-daemon.sh 一致）。
 */
export function buildDaemonStartArgs(exists: boolean): string[] {
  return exists
    ? ['restart', PM2_APP_NAME, '--update-env']
    : ['start', `${ROOT_DIR}/ecosystem.config.cjs`, '--only', PM2_APP_NAME];
}

/**
 * 组装 start 以外管理动作的 pm2 参数。
 * restart/stop/delete 在 pm2 里必须带目标应用名，裸调用会报 missing required argument；
 * status/logs/save 无参数语义可用，保持透传。
 */
export function buildDaemonManagedActionArgs(action: Exclude<DaemonAction, 'start'>): string[] {
  return action === 'restart' || action === 'stop' || action === 'delete'
    ? [action, PM2_APP_NAME]
    : [action];
}

/** 组装 pm2 调用命令（与旧脚本一致：pnpm --dir <root> exec pm2 ...），引号统一走 toShellCommand */
export function buildPm2Command(args: string[], rootDir: string): string {
  return toShellCommand('pnpm', ['--dir', rootDir, 'exec', 'pm2', ...args]);
}

/** 探测 PM2 应用是否已存在（pm2 describe 退出码 0 视为存在） */
export function pm2AppExists(rootDir: string): boolean {
  const probe = spawnSync(buildPm2Command(['describe', PM2_APP_NAME], rootDir), {
    shell: true,
    stdio: 'ignore',
    cwd: rootDir,
  });
  return probe.status === 0;
}
