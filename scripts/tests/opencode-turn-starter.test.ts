import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { persistOpenCodeEvent } from '../../srv/opencode-turn-starter';
import { createCodexOutputReader } from '../../srv/codex-output-reader';

// 大输出及中文游标：实时投影不得重读历史，收尾仍使用同一字符偏移契约。
test('OpenCode 大输出直接投影，收尾与重启恢复不重不漏', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-output-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outputPath = path.join(root, 'output');
  fs.writeFileSync(outputPath, '');
  const entry = { sessionId: 'test', outputPath, outputOffset: 0, finalized: false };
  let reads = 0;
  const replay: unknown[] = [];
  const reader = createCodexOutputReader({
    fs: { existsSync: fs.existsSync, readFileSync: (...args) => { reads++; return fs.readFileSync(...args); } },
    processOutputLine: (_entry, line) => replay.push(JSON.parse(line)),
  });
  const live: unknown[] = [];
  for (let index = 0; index < 1000; index++) {
    persistOpenCodeEvent(entry, { type: 'text', text: '中文🙂'.repeat(100), index }, (current, event) => {
      live.push(event);
      // 最后一条投影同步触发收尾也不能重放本条。
      if (index === 999) reader.drainOutputFile(current);
    });
  }
  assert.equal(reads, 1);
  assert.equal(live.length, 1000);
  assert.deepEqual(replay, []);
  reader.drainOutputFile({ sessionId: 'recovered', outputPath });
  assert.deepEqual(replay, live);
  entry.finalized = true;
  persistOpenCodeEvent(entry, { type: 'late' }, () => assert.fail('收尾后不得投影'));
  assert.equal(fs.readFileSync(outputPath, 'utf8').length, entry.outputOffset);
});
