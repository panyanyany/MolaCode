import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';
import { GeneratedImageCache, ImageExpiredError } from '../../src/ui/chat/generated-image-cache';
import { createImagePersistentCache } from '../../src/ui/chat/image-persistent-cache';

/** 显式记录请求、取消与 URL 回收；不依赖真实网络或浏览器进程。 */
function fixture(limits: { maxIdleEntries?: number; maxIdleBytes?: number } = {}) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const revoked: string[] = [];
  let sequence = 0;
  const cache = new GeneratedImageCache({ ...limits,
    request: async (url, init) => { calls.push({ url: String(url), init }); return new Response(new Blob(['png'], { type: 'image/png' })); },
    urls: { createObjectURL: () => `blob:${++sequence}`, revokeObjectURL: url => revoked.push(url) },
  });
  return { cache, calls, revoked };
}

test('重复视图共享请求，切回会话同步复用原 Blob URL 而非重新下载', async () => {
  const { cache, calls, revoked } = fixture();
  const first = cache.acquire('/image', 'token');
  const second = cache.acquire('/image', 'token');
  assert.equal(calls.length, 1);
  first.release(); assert.equal(calls[0].init?.signal?.aborted, false);
  const image = await second.ready; second.release();
  const returning = cache.acquire('/image', 'token');
  assert.equal(returning.image?.url, image.url);
  assert.equal(calls.length, 1); assert.deepEqual(revoked, []);
  returning.release(); returning.release();
});

test('认证身份改变不能命中上一身份的图片缓存', async () => {
  const { cache, calls } = fixture();
  const first = cache.acquire('/image', 'token-a'); await first.ready; first.release();
  const second = cache.acquire('/image', 'token-b'); await second.ready; second.release();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(call => call.init?.headers), [{ Authorization: 'Bearer token-a' }, { Authorization: 'Bearer token-b' }]);
});

test('闲置 LRU 淘汰回收 URL，正在展示的原图链接保持可用', async () => {
  const { cache, revoked } = fixture({ maxIdleEntries: 1 });
  const visible = cache.acquire('/visible', 'token'); const image = await visible.ready;
  const first = cache.acquire('/first', 'token'); const old = await first.ready; first.release();
  const recent = cache.acquire('/recent', 'token'); await recent.ready; recent.release();
  assert.deepEqual(revoked, [old.url]); assert.ok(!revoked.includes(image.url));
  visible.release(); assert.equal(revoked.length, 2);
});

test('闲置缓存字节预算独立于数量限制', async () => {
  const { cache, revoked } = fixture({ maxIdleEntries: 16, maxIdleBytes: 4 });
  const first = cache.acquire('/first', 'token'); const old = await first.ready; first.release();
  const second = cache.acquire('/second', 'token'); await second.ready; second.release();
  assert.deepEqual(revoked, [old.url]);
});

test('最后一个视图离开才取消请求，迟到响应不能创建未被持有的 Blob URL', async () => {
  let respond: (response: Response) => void = () => assert.fail('请求未启动');
  let signal: AbortSignal | null | undefined;
  const cache = new GeneratedImageCache({ request: (_url, init) => {
    signal = init?.signal; return new Promise(resolve => { respond = resolve; });
  }, urls: { createObjectURL: () => { assert.fail('已取消请求不应创建 URL'); }, revokeObjectURL() {} } });
  const first = cache.acquire('/image', 'token'); const second = cache.acquire('/image', 'token');
  first.release(); assert.equal(signal?.aborted, false);
  second.release(); assert.equal(signal?.aborted, true);
  respond(new Response(new Blob(['png'], { type: 'image/png' })));
  await assert.rejects(first.ready, { name: 'AbortError' });
});

test('失败不入缓存，下一次打开仍能重试', async () => {
  let count = 0;
  const cache = new GeneratedImageCache({ request: async () => { count++; return new Response('', { status: 503 }); } });
  const first = cache.acquire('/image', 'token'); await assert.rejects(first.ready, /503/); first.release();
  const second = cache.acquire('/image', 'token'); await assert.rejects(second.ready, /503/); second.release();
  assert.equal(count, 2);
});

test('HTTP 410 转为 ImageExpiredError 以便前端展示 7 天过期提示', async () => {
  const cache = new GeneratedImageCache({ request: async () => new Response('', { status: 410 }) });
  const lease = cache.acquire('/expired', 'token');
  await assert.rejects(lease.ready, (error) => error instanceof ImageExpiredError);
  lease.release();
});

test('IndexedDB 持久缓存跨实例复用、按认证身份隔离且遵守 7 天过期', async () => {
  let currentNow = 1_000_000;
  const dbName = `image-cache-test-${Date.now()}-${Math.random()}`;
  const persistent = createImagePersistentCache({ dbName, ttlMs: 7 * 24 * 60 * 60 * 1000, now: () => currentNow });
  let fetchCount = 0;
  let seq = 0;
  const makeCache = () => new GeneratedImageCache({
    persistent,
    request: async () => { fetchCount++; return new Response(new Blob(['webp'], { type: 'image/webp' })); },
    urls: { createObjectURL: () => `blob:${++seq}`, revokeObjectURL() {} },
  });

  const firstCache = makeCache();
  const l1 = firstCache.acquire('/api/generated-images/s/t?variant=thumb', 'token-a', { variant: 'thumb' });
  await l1.ready;
  l1.release();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCount, 1);

  // 模拟页面刷新：新建内存缓存实例，应直接命中 IndexedDB，不发网络请求
  const reloadedCache = makeCache();
  const l2 = reloadedCache.acquire('/api/generated-images/s/t?variant=thumb', 'token-a', { variant: 'thumb' });
  await l2.ready;
  l2.release();
  assert.equal(fetchCount, 1);

  // 不同认证身份不能命中上一身份的 IndexedDB 缓存
  const otherAuth = reloadedCache.acquire('/api/generated-images/s/t?variant=thumb', 'token-b', { variant: 'thumb' });
  await otherAuth.ready;
  otherAuth.release();
  assert.equal(fetchCount, 2);

  // 超过 7 天 TTL 后自动失效并重新请求
  currentNow += 7 * 24 * 60 * 60 * 1000 + 1000;
  const expiredCache = makeCache();
  const l3 = expiredCache.acquire('/api/generated-images/s/t?variant=thumb', 'token-a', { variant: 'thumb' });
  await l3.ready;
  l3.release();
  assert.equal(fetchCount, 3);
});

test('并发限流控制同时在途请求数，排队期间取消不会发起网络请求', async () => {
  const pendingResolvers: Array<() => void> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let started = 0;
  const cache = new GeneratedImageCache({
    maxConcurrent: 2,
    request: async () => {
      started++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((resolve) => pendingResolvers.push(resolve));
      inFlight--;
      return new Response(new Blob(['png'], { type: 'image/png' }));
    },
    urls: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
  });

  const l1 = cache.acquire('/img-1', 'token');
  const l2 = cache.acquire('/img-2', 'token');
  const l3 = cache.acquire('/img-3', 'token');
  const l4 = cache.acquire('/img-4', 'token');
  // 立即取消排队中的第 3 张，不应发请求
  l3.release();
  await assert.rejects(l3.ready, { name: 'AbortError' });
  assert.equal(maxInFlight, 2);

  while (pendingResolvers.length) {
    pendingResolvers.shift()?.();
    await new Promise((r) => setTimeout(r, 5));
  }
  await Promise.all([l1.ready, l2.ready, l4.ready]);
  assert.equal(maxInFlight, 2);
  assert.equal(started, 3);
  l1.release(); l2.release(); l4.release();
});

test('clearAll 中止在途请求并阻止旧凭据回写 IndexedDB，invalidate 可清掉损坏缓存后重试', async () => {
  let currentNow = 2_000_000;
  const dbName = `image-cache-clear-test-${Date.now()}-${Math.random()}`;
  const persistent = createImagePersistentCache({ dbName, ttlMs: 7 * 24 * 60 * 60 * 1000, now: () => currentNow });
  let resolveSlow: ((res: Response) => void) | null = null;
  let calls = 0;
  const cache = new GeneratedImageCache({
    persistent,
    request: async (url) => {
      calls++;
      if (String(url).includes('slow')) {
        return await new Promise<Response>((resolve) => { resolveSlow = resolve; });
      }
      return new Response(new Blob(['webp'], { type: 'image/webp' }), {
        headers: { 'X-Image-Expires-At': String(currentNow + 60_000) },
      });
    },
    urls: { createObjectURL: () => `blob:${calls}`, revokeObjectURL() {} },
  });

  // 1. 发起在途请求后立即 clearAll（模拟登出），旧请求应中止且不得写入 IndexedDB
  const slowLease = cache.acquire('/api/generated-images/s/slow?variant=thumb', 'token-old', { variant: 'thumb' });
  await new Promise((r) => setTimeout(r, 10));
  cache.clearAll();
  resolveSlow?.(new Response(new Blob(['old'], { type: 'image/webp' })));
  await assert.rejects(slowLease.ready, { name: 'AbortError' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await persistent.get('/api/generated-images/s/slow?variant=thumb', 'token-old'), null);

  // 2. X-Image-Expires-At 生效（60 秒后过期）与 invalidate 清除损坏条目
  const okLease = cache.acquire('/api/generated-images/s/ok?variant=thumb', 'token-new', { variant: 'thumb' });
  await okLease.ready;
  okLease.release();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(await persistent.get('/api/generated-images/s/ok?variant=thumb', 'token-new'));

  cache.invalidate('/api/generated-images/s/ok?variant=thumb', 'token-new');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await persistent.get('/api/generated-images/s/ok?variant=thumb', 'token-new'), null);

  const reloaded = cache.acquire('/api/generated-images/s/ok?variant=thumb', 'token-new', { variant: 'thumb' });
  await reloaded.ready;
  reloaded.release();
  await new Promise((r) => setTimeout(r, 20));
  currentNow += 61_000;
  assert.equal(await persistent.get('/api/generated-images/s/ok?variant=thumb', 'token-new'), null);
});
