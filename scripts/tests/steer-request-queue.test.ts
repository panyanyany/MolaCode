import assert from 'node:assert/strict';
import test from 'node:test';

import { createSteerRequestQueue } from '../../srv/steer-request-queue';

test('steer request queue preserves order and isolates failures', async () => {
  const queue = createSteerRequestQueue();
  const events: string[] = [];
  const first = queue.enqueue(async () => {
    events.push('first:start');
    await new Promise((resolve) => setTimeout(resolve, 5));
    events.push('first:fail');
    throw new Error('first failed');
  });
  const second = queue.enqueue(async () => {
    events.push('second:start');
    return 'second:done';
  });

  await assert.rejects(first, /first failed/);
  assert.equal(await second, 'second:done');
  assert.deepEqual(events, ['first:start', 'first:fail', 'second:start']);
});
