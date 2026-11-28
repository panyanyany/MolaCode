import assert from 'node:assert/strict';
import test from 'node:test';

import { createCodexOutputReader } from '../../srv/codex-output-reader';

function createFs(content: string, failRead = false) {
  return {
    existsSync: () => true,
    readFileSync: () => {
      if (failRead) throw new Error('EACCES');
      return content;
    },
  };
}

test('output reader buffers partial lines until a terminator arrives', () => {
  const entry: any = { sessionId: 's1', outputPath: '/tmp/output', outputOffset: 0 };
  const lines: string[] = [];
  let content = '{"partial":';
  const reader = createCodexOutputReader({
    fs: createFs(content),
    processOutputLine: (_entry, line) => lines.push(line),
  });

  reader.drainOutputFile(entry);
  assert.equal(lines.length, 0);
  assert.equal(entry.outputRemainder, '{"partial":');

  const nextContent = 'true}\n';
  const secondReader = createCodexOutputReader({
    fs: createFs(nextContent),
    processOutputLine: (_entry, line) => lines.push(line),
  });
  entry.outputOffset = 0;
  entry.outputRemainder = '{"partial":';
  secondReader.drainOutputFile(entry);
  assert.deepEqual(lines, ['{"partial":true}']);
  assert.equal(entry.outputRemainder, '');
});

test('flushRemainder emits the final partial line and clears it', () => {
  const entry: any = { sessionId: 's1', outputPath: '/tmp/output' };
  const lines: string[] = [];
  const reader = createCodexOutputReader({
    fs: createFs('final tail'),
    processOutputLine: (_entry, line) => lines.push(line),
  });

  reader.drainOutputFile(entry, undefined, { flushRemainder: true });
  assert.deepEqual(lines, ['final tail']);
  assert.equal(entry.outputRemainder, '');
});

test('invalid JSON lines are observable without stopping polling', () => {
  const entry: any = { sessionId: 's1', outputPath: '/tmp/output' };
  const logs: any[] = [];
  const reader = createCodexOutputReader({
    fs: createFs('not-json\n'),
    plog: (level, event, payload) => logs.push({ level, event, payload }),
    processOutputLine: (_entry, line) => JSON.parse(line),
  });

  reader.drainOutputFile(entry);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, 'WARN');
  assert.equal(logs[0].event, 'codex_output_line_failed');
  assert.equal(logs[0].payload.lineLength, 8);
});

test('temporary read failure is observable', () => {
  const logs: any[] = [];
  const reader = createCodexOutputReader({
    fs: createFs('', true),
    plog: (level, event, payload) => logs.push({ level, event, payload }),
    processOutputLine: () => {},
  });

  reader.drainOutputFile({ sessionId: 's1', outputPath: '/tmp/output' });
  assert.equal(logs[0].event, 'codex_output_read_failed');
});
