import assert from 'node:assert/strict';
import test from 'node:test';
import { extractFileLocation, resolveClientFileLocation } from '../../src/ui/files/paths';
import { decorateFilePaths, renderPlaintextFilePaths } from '../../src/ui/files/path-markup';

test('paths parse file locators without including them in copy identity', () => {
  assert.deepEqual(extractFileLocation('src/app.ts:12:3'), { path: 'src/app.ts', line: 12, column: 3 });
  assert.deepEqual(extractFileLocation('/etc/hosts#L8'), { path: '/etc/hosts', line: 8 });
  assert.deepEqual(extractFileLocation('AGENTS.md'), { path: 'AGENTS.md' });
  assert.deepEqual(extractFileLocation('C:\\work\\app.ts:2:4'), { path: 'C:\\work\\app.ts', line: 2, column: 4 });
  assert.equal(extractFileLocation('https://site.test/src/app.ts'), null);
  assert.equal(extractFileLocation('user@example.org'), null);
  assert.equal(extractFileLocation('/api/sessions/current'), null);
  assert.equal(extractFileLocation('//example.org/file.ts'), null);
  assert.equal(extractFileLocation('javascript:alert(1)'), null);
});

test('resolution is lexical and depends only on the supplied project root', () => {
  assert.deepEqual(resolveClientFileLocation('./src/../app.ts:7', '/projects/one'), { path: '/projects/one/app.ts', line: 7 });
  assert.deepEqual(resolveClientFileLocation('../other.ts', '/projects/one'), { path: '/projects/other.ts' });
  assert.deepEqual(resolveClientFileLocation('/etc/hosts', ''), { path: '/etc/hosts' });
  assert.deepEqual(resolveClientFileLocation('src/app.ts', 'C:\\work\\one'), { path: 'C:\\work\\one\\src\\app.ts' });
  assert.throws(() => resolveClientFileLocation('src/app.ts', ''), /项目/);
  assert.throws(() => resolveClientFileLocation('https://example.org', '/project'), /路径/);
});

test('markup decorates prose and inline filenames while preserving excluded content', () => {
  const html = '<p>查看 src/app.ts:3。<code>AGENTS.md</code> plain.md https://x.test/a.ts /api/status</p>';
  const result = decorateFilePaths(html);
  assert.match(result, /data-file-path="src\/app.ts:3" tabindex="0">src\/app.ts:3<\/span>。/);
  assert.match(result, /<code><span class="file-path" data-file-path="AGENTS.md" tabindex="0">AGENTS.md<\/span><\/code>/);
  assert.match(result, / plain.md https:\/\/x.test\/a.ts \/api\/status/);
  for (const excluded of [
    '<pre><code>src/app.ts</code></pre>', '<a href="https://x.test">src/app.ts</a>',
    '<a class="local-file-link" data-path="src/app.ts">source</a>',
    '<div class="tool-call"><div>src/app.ts</div></div>',
    '<script>src/app.ts</script>', '<style>src/app.ts</style>',
  ]) assert.equal(decorateFilePaths(excluded), excluded);
  assert.equal(decorateFilePaths(result), result);
});

test('attributes are escaped, inline spaces work, and plaintext stays plaintext', () => {
  assert.equal(decorateFilePaths('<code>/tmp/a&amp;b.ts</code>'), '<code><span class="file-path" data-file-path="/tmp/a&amp;b.ts" tabindex="0">/tmp/a&amp;b.ts</span></code>');
  assert.match(decorateFilePaths('<code>/tmp/my file.ts</code>'), /data-file-path="\/tmp\/my file.ts"/);
  const result = renderPlaintextFilePaths('<img src=x onerror=alert(1)>\n`AGENTS.md` src/app.ts\n```ts\nsrc/hidden.ts\n```');
  assert.ok(result.startsWith('&lt;img src=x onerror=alert(1)&gt;'));
  assert.match(result, /`<span class="file-path" data-file-path="AGENTS.md"/);
  assert.ok(result.endsWith('```ts\nsrc/hidden.ts\n```'));
  assert.ok(!result.includes('<code>'));
});


test('plaintext fences retain nesting length and unclosed content without decorating paths', () => {
  const source = '````md\n```\nsrc/hidden.ts\n```\n````\nsrc/visible.ts\n~~~\nsrc/also-hidden.ts';
  const result = renderPlaintextFilePaths(source);
  assert.ok(!result.includes('data-file-path="src/hidden.ts"'));
  assert.ok(!result.includes('data-file-path="src/also-hidden.ts"'));
  assert.ok(result.includes('data-file-path="src/visible.ts"'));
});

test('extractFileLocation 解包 sandbox:/ 本机路径并拒绝远端主机与查询串', () => {
  assert.deepEqual(extractFileLocation('sandbox:/mnt/data/pvuv-ns.xlsx'), { path: '/mnt/data/pvuv-ns.xlsx' });
  assert.deepEqual(extractFileLocation('SANDBOX:///mnt/data/my%20report.tsv#L12'), { path: '/mnt/data/my report.tsv', line: 12 });
  assert.deepEqual(extractFileLocation('sandbox:/C:/Users/demo/a.xlsx'), { path: 'C:/Users/demo/a.xlsx' });
  assert.equal(extractFileLocation('sandbox://remote-host/mnt/data/a.xlsx'), null);
  assert.equal(extractFileLocation('sandbox:////remote-host/share/a.xlsx'), null);
  assert.equal(extractFileLocation('sandbox:/mnt/data/a.xlsx?token=1'), null);
});
