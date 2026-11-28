// pnpm dev:frontend 入口（替代旧 scripts/dev-next.sh）：
// 并行 watch esbuild 与 tailwindcss，任一退出即全部退出。
import { buildEsbuildArgs, buildFileEditorArgs, buildTailwindArgs, ROOT_DIR, runUntilAnyExit, toShellCommand } from './dev-process';

import { prepareMermaidAsset } from './prepare-mermaid';

async function main(): Promise<void> {
  await prepareMermaidAsset();
  const code = await runUntilAnyExit([
    toShellCommand('pnpm', ['exec', 'esbuild', ...buildFileEditorArgs(ROOT_DIR, 'watch')]),
    toShellCommand('pnpm', ['exec', 'esbuild', ...buildEsbuildArgs(ROOT_DIR, 'watch')]),
    toShellCommand('pnpm', ['exec', 'tailwindcss', ...buildTailwindArgs(ROOT_DIR, 'watch')]),
  ]);
  process.exitCode = code;
}

void main();
