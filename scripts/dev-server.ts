// pnpm dev:server 入口（替代旧 bash 内联命令）：
// 设置 CC_WEB_DEV_ASSET_RELOAD 默认值后，用 tsx watch 监听 srv/**/* 并重启 TS 后端。
import { resolveAssetReloadFlag, runCommandToCompletion, toShellCommand } from './dev-process';

async function main(): Promise<void> {
  const env = {
    ...process.env,
    CC_WEB_DEV_ASSET_RELOAD: resolveAssetReloadFlag(process.env),
  };
  const command = toShellCommand('pnpm', ['exec', 'tsx', 'watch', '--include', './srv/**/*', 'server.ts']);
  const code = await runCommandToCompletion(command, { env });
  process.exitCode = code;
}

void main();
