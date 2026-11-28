// pnpm build 入口（替代旧 build-next.sh）：
// 顺序执行 esbuild 与 tailwindcss 的一次性压缩构建，任一失败即停止并透传退出码。
import { buildEsbuildArgs, buildFileEditorArgs, buildTailwindArgs, ROOT_DIR, runCommandsSequentially, toShellCommand } from './dev-process';

import { prepareMermaidAsset } from './prepare-mermaid';

async function main(): Promise<void> {
  await prepareMermaidAsset();
  const code = await runCommandsSequentially([
    toShellCommand('pnpm', ['exec', 'esbuild', ...buildFileEditorArgs(ROOT_DIR, 'build')]),
    toShellCommand('pnpm', ['exec', 'esbuild', ...buildEsbuildArgs(ROOT_DIR, 'build')]),
    toShellCommand('pnpm', ['exec', 'tailwindcss', ...buildTailwindArgs(ROOT_DIR, 'build')]),
  ]);
  process.exitCode = code;
}

void main();
