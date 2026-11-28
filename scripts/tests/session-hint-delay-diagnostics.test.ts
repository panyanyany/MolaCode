import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeHintDelay } from '../../src/session/session-hint-delay-diagnostics';

test('提示明显迟到时只汇总同一单调时钟窗口内的长任务与页面事件', () => {
  const lifecycle = [
    { event: 'visibilitychange', atMs: 1000, visibility: 'hidden' as const },
    { event: 'resume', atMs: 4400, visibility: 'visible' as const },
  ];
  const tasks = [{ startTime: 500, duration: 100 }, { startTime: 1850, duration: 3000 }, { startTime: 5200, duration: 100 }];
  assert.equal(summarizeHintDelay(5000, 999, lifecycle, tasks, true, 'visible'), null);
  assert.deepEqual(summarizeHintDelay(5000, 3000, lifecycle, tasks, true, 'visible'), {
    visibility: 'visible',
    visibilityAtDue: 'hidden',
    lifecycle: [{ event: 'resume', visibility: 'visible', afterDueMs: 2400 }],
    longTaskSupported: true,
    sampledLongTaskCount: 1,
    maxLongTaskMs: 3000,
  });
  const unsupported = summarizeHintDelay(5000, 3000, [], [], false, 'visible');
  assert.equal(unsupported?.longTaskSupported, false);
  assert.equal(unsupported?.maxLongTaskMs, null);
});
