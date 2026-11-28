import assert from 'node:assert/strict';
import test from 'node:test';
import { GeneratedImageCache } from '../../src/ui/chat/generated-image-cache';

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
