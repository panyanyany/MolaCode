// pnpm dev 入口（替代旧 start-dev.sh）：
// 并行启动 dev:frontend（esbuild + tailwind watch）与 dev:server（tsx watch 后端），
// 任一退出即终止另一个，并以最先退出的退出码结束。
import { runUntilAnyExit } from './dev-process';

async function main(): Promise<void> {
  const code = await runUntilAnyExit(['pnpm dev:frontend', 'pnpm dev:server']);
  process.exitCode = code;
}

void main();
