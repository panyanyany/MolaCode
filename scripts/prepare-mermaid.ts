import { copyFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ROOT_DIR } from './dev-process';

/** 发布锁定版本的官方 bundle；构建与开发共用，浏览器无需访问第三方 CDN。 */
export async function prepareMermaidAsset(): Promise<void> {
  const require = createRequire(import.meta.url);
  const { version } = require('mermaid/package.json');
  const targetDir = path.join(ROOT_DIR, 'public/vendor');
  await mkdir(targetDir, { recursive: true });
  await copyFile(require.resolve('mermaid/dist/mermaid.min.js'), path.join(targetDir, `mermaid-${version}.min.js`));
}
