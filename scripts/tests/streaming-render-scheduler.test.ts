import test from 'node:test';
import assert from 'node:assert/strict';

// 可控计时器：验证流式渲染调度器不会让旧 timer 压制新一轮文字渲染。
// 注意：advance() 只按“延迟 ≤ 步进”批量触发，不模拟真实到期顺序，
// 也没有虚拟时间随每个 timer 推进；新增链式或嵌套调度用例前必须先改成按到期时间逐个推进。
function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { delay: number; callback: () => void }>();

  return {
    clock: {
      now: () => now,
      setTimeout(callback: () => void, delay: number) {
        const id = nextId++;
        timers.set(id, { delay, callback });
        return id;
      },
      clearTimeout(id: ReturnType<typeof setTimeout>) {
        timers.delete(Number(id));
      },
    },
    pendingCount: () => timers.size,
    advance(ms: number) {
      now += ms;
      const due = [...timers.entries()].filter(([, timer]) => timer.delay <= ms);
      for (const [id, timer] of due) {
        timers.delete(id);
        timer.callback();
      }
    },
  };
}

test('流式渲染调度器在同一轮内只保留一个 timer', async () => {
  const { createStreamingRenderScheduler } = await import('../../src/ui/chat/streaming-render-scheduler');
  const fake = createFakeClock();
  const scheduler = createStreamingRenderScheduler(fake.clock);

  assert.equal(scheduler.schedule(100, () => {}), true);
  assert.equal(scheduler.schedule(120, () => {}), false);
  assert.equal(fake.pendingCount(), 1);
});

test('取消旧流式 timer 后，新一轮文字可以重新调度', async () => {
  const { createStreamingRenderScheduler } = await import('../../src/ui/chat/streaming-render-scheduler');
  const fake = createFakeClock();
  const scheduler = createStreamingRenderScheduler(fake.clock);
  let rendered = 0;

  assert.equal(scheduler.schedule(100, () => { rendered += 1; }), true);
  scheduler.cancel();
  assert.equal(fake.pendingCount(), 0);
  assert.equal(scheduler.schedule(120, () => { rendered += 2; }), true);

  fake.advance(120);
  assert.equal(rendered, 2);
});

test('流式渲染回调携带实际延迟并清理活动状态', async () => {
  const { createStreamingRenderScheduler } = await import('../../src/ui/chat/streaming-render-scheduler');
  const fake = createFakeClock();
  const scheduler = createStreamingRenderScheduler(fake.clock);
  const timings: Array<{ requestedDelayMs: number; actualDelayMs: number }> = [];

  assert.equal(scheduler.schedule(100, (timing) => timings.push(timing)), true);
  fake.advance(150);

  assert.deepEqual(timings, [{ requestedDelayMs: 100, actualDelayMs: 150 }]);
  assert.equal(scheduler.schedule(80, () => {}), true);
});
