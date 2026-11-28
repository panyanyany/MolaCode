import assert from 'node:assert/strict';
import test from 'node:test';
import { toolSubtitle } from '../../src/ui/chat/tool-model';

test('toolSubtitle 优先使用 meta.subtitle，否则提取常见工具输入摘要', () => {
  assert.equal(
    toolSubtitle({ name: 'Read', input: { file_path: 'src/a.ts' }, meta: { subtitle: '自定义摘要' } }),
    '自定义摘要',
  );
  assert.equal(
    toolSubtitle({ name: 'Read', input: { file_path: 'src/session/cache.ts' } }),
    'src/session/cache.ts',
  );
  assert.equal(
    toolSubtitle({ name: 'Bash', input: { command: 'pnpm lint && pnpm test' } }),
    'pnpm lint && pnpm test',
  );
  assert.equal(
    toolSubtitle({ name: 'Grep', input: { pattern: 'buildSessionSnapshot' } }),
    'buildSessionSnapshot',
  );
  assert.equal(
    toolSubtitle({ name: 'Empty', input: {} }),
    '',
  );
});

test('toolSubtitle 压缩空白并截断超长摘要（含 command_execution 与纯空白 meta.subtitle 回退）', () => {
  const longCmd = `echo ${'x'.repeat(160)}`;
  const summary = toolSubtitle({ name: 'Bash', input: { command: `line1\n  ${longCmd}` } });
  assert.ok(summary.length <= 120);
  assert.ok(summary.endsWith('…'));
  assert.ok(!summary.includes('\n'));

  const codexCmd = toolSubtitle({
    name: 'Shell',
    kind: 'command_execution',
    input: { command: `git status\n  && ${longCmd}` },
  });
  assert.ok(codexCmd.length <= 120);
  assert.ok(codexCmd.endsWith('…'));
  assert.ok(!codexCmd.includes('\n'));

  assert.equal(
    toolSubtitle({ name: 'Read', input: { file_path: 'src/app.ts' }, meta: { subtitle: '   \n\t  ' } }),
    'src/app.ts',
  );
});
