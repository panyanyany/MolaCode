import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { cleanupApplicationLogs } from '../../srv/log-cleanup';

test('过大的 process.log 会轮转而不是继续增长', () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-log-cleanup-'));
  try {
    fs.writeFileSync(path.join(logsDir, 'process.log'), 'x'.repeat(20));
    assert.equal(cleanupApplicationLogs(logsDir, { maxBytes: 10, maxAgeMs: 60_000 }), 1);
    assert.equal(fs.statSync(path.join(logsDir, 'process.log')).size, 10);
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('只删除过期的 process.log 数字轮转文件', () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-log-cleanup-'));
  try {
    const unrelatedPath = path.join(logsDir, 'old-output.txt');
    const rotatedPath = path.join(logsDir, 'process.log.1');
    fs.writeFileSync(unrelatedPath, 'keep');
    fs.writeFileSync(rotatedPath, 'remove');
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(rotatedPath, oldTime, oldTime);

    assert.equal(cleanupApplicationLogs(logsDir, { maxAgeMs: 60_000 }), 1);
    assert.equal(fs.existsSync(unrelatedPath), true);
    assert.equal(fs.existsSync(rotatedPath), false);
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});
