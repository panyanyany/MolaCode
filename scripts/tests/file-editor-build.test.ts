import assert from 'node:assert/strict';
import test from 'node:test';
import { buildFileEditorArgs } from '../dev-process';

test('编辑器独立构建为本地按需脚本，开发模式仍监听源文件', () => {
  const build = buildFileEditorArgs('/repo', 'build');
  assert.ok(build.includes('--global-name=WebcodingFileEditor'));
  assert.ok(build.includes('--outfile=/repo/public/vendor/file-editor.js'));
  assert.ok(build.includes('--minify'));
  const watch = buildFileEditorArgs('/repo', 'watch');
  assert.ok(watch.includes('--watch=forever'));
  assert.ok(!watch.includes('--minify'));
});
