import assert from 'node:assert/strict';
import test from 'node:test';
import { FilesApi } from '../../src/ui/files/api';

/** 原生内容 URL 不含凭据，授权失败不能启动下载；清理按顺序跟在旧授权之后。 */
test('文件内容授权复用Bearer且URL不含token，清理Cookie不要求登录', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const api = new FilesApi(async (url, init) => {
    calls.push({ url: String(url), init }); return new Response('{"ok":true}');
  }, () => 'secret-token');
  const url = await api.contentUrl({ projectId: 'p', root: '/p' }, '/p/video.mp4', 'video');
  assert.equal(url.includes('secret-token'), false);
  assert.equal((calls[0].init!.headers as Record<string, string>).Authorization, 'Bearer secret-token');
  await api.clearContentAccess();
  assert.equal(calls[1].init!.method, 'DELETE');
  assert.equal(calls[1].init!.headers, undefined);
});

test('登出期间的迟到授权不交付URL，清理完成后新凭据才可授权', async () => {
  let finish!: (response: Response) => void;
  let token = 'old', calls = 0;
  const api = new FilesApi(async () => {
    calls++;
    if (calls === 1) return new Promise<Response>(resolve => { finish = resolve; });
    return new Response('{"ok":true}');
  }, () => token);
  const prepared = api.contentUrl({ projectId: 'p', root: '/p' }, '/p/video.mp4', 'video');
  await new Promise<void>(resolve => setImmediate(resolve));
  token = 'new';
  const cleared = api.clearContentAccess();
  assert.equal(calls, 1);
  finish(new Response('{"ok":true}'));
  await assert.rejects(prepared, /登录状态已变化/); await cleared;
  assert.equal(calls, 2);
  await api.contentUrl({ projectId: 'p', root: '/p' }, '/p/video.mp4', 'video');
  assert.equal(calls, 3);
});

test('授权超时和主动取消释放队列，清理超时不得报告成功', async () => {
  let calls = 0;
  const api = new FilesApi(async (_url, init) => {
    calls++;
    if (calls <= 2) return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
    return new Response('{"ok":true}');
  }, () => 'token', { accessTimeoutMs: 20 });
  await assert.rejects(api.contentUrl({ projectId: 'p', root: '/p' }, 'x', 'download'), /超时/);
  await assert.rejects(api.clearContentAccess(), /超时/);
  assert.match(await api.contentUrl({ projectId: 'p', root: '/p' }, 'x', 'download'), /download/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(api.contentUrl({ projectId: 'p', root: '/p' }, 'x', 'video', controller.signal), { name: 'AbortError' });
  assert.equal(calls, 3, '已取消操作不能发送授权');
});

test('在途授权主动取消后清理正常执行，正文读取也受超时限制', async () => {
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  let calls = 0;
  const api = new FilesApi(async (_url, init) => {
    calls++;
    if (calls === 1) { started(); return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }); }
    if (calls === 3) return new Response(new ReadableStream({ start(controller) {
      init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
    } }));
    return new Response('{"ok":true}');
  }, () => 'token', { accessTimeoutMs: 30 });
  const controller = new AbortController();
  const prepared = api.contentUrl({ projectId: 'p', root: '/p' }, 'x', 'video', controller.signal);
  await entered; controller.abort();
  await assert.rejects(prepared, { name: 'AbortError' });
  await api.clearContentAccess();
  await assert.rejects(api.contentUrl({ projectId: 'p', root: '/p' }, 'x', 'video'), /超时/);
  await api.clearContentAccess(); assert.equal(calls, 4);
});
