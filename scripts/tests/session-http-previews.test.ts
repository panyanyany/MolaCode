import assert from 'node:assert/strict';
import test from 'node:test';

import { setupSessionHttpPreviews } from '../../srv/session-http-previews';
import { createHttpApiResponder } from '../../srv/http-api-utils';

function createRequest(headers: Record<string, unknown>, query = '') {
  return {
    headers,
    url: new URL(`http://localhost/api/sessions/previews${query}`),
  } as any;
}

function createResponse() {
  const res: any = { headers: {} };
  res.setHeader = (name: string, value: unknown) => { res.headers[name] = value; };
  res.writeHead = (status: number, headers: Record<string, unknown> = {}) => {
    res.status = status;
    res.headers = { ...res.headers, ...headers };
  };
  res.end = (body?: string) => { res.body = body || ''; };
  return res;
}

function createApi() {
  return createHttpApiResponder({
    writeHeadWithSecurity: (res: any, status: number, headers: Record<string, unknown> = {}) => {
      res.writeHead(status, headers);
    },
  });
}

test('HTTP 批量预览返回轻量尾部、容忍缺失并支持 304', async () => {
  const previews = new Map([
    ['session-a', { sessionId: 'session-a', preloadOnly: true, messages: [{ role: 'user', content: 'a' }] }],
  ]);
  const api = setupSessionHttpPreviews({
    hasActiveToken: (token) => token === 'token-a',
    buildSessionPreview: (id) => previews.get(id) || null,
    api: createApi(),
    plog: () => {},
  });
  const first = createResponse();
  api.handleSessionPreviewsRequest(
    createRequest({ authorization: 'Bearer token-a' }, '?ids=session-a,missing&limit=9'),
    first,
    new URL('http://localhost/api/sessions/previews?ids=session-a,missing&limit=9'),
  );
  assert.equal(first.status, 200);
  const payload = JSON.parse(first.body);
  assert.deepEqual(payload.previews.map((item: any) => item.sessionId), ['session-a']);
  assert.deepEqual(payload.missing, ['missing']);
  assert.equal(first.headers['Content-Type'], 'application/json; charset=utf-8');

  const second = createResponse();
  api.handleSessionPreviewsRequest(
    createRequest({ authorization: 'Bearer token-a', 'if-none-match': first.headers.ETag }, '?ids=session-a,missing&limit=9'),
    second,
    new URL('http://localhost/api/sessions/previews?ids=session-a,missing&limit=9'),
  );
  assert.equal(second.status, 304);
});

test('HTTP 批量预览拒绝超批和非法 ID', async () => {
  const api = setupSessionHttpPreviews({
    hasActiveToken: () => true,
    buildSessionPreview: () => null,
    api: createApi(),
  });
  const res = createResponse();
  api.handleSessionPreviewsRequest(
    createRequest({ authorization: 'Bearer token' }, `?ids=${Array.from({ length: 51 }, (_, i) => `s${i}`).join(',')}`),
    res,
    new URL(`http://localhost/api/sessions/previews?ids=${Array.from({ length: 51 }, (_, i) => `s${i}`).join(',')}`),
  );
  assert.equal(res.status, 400);
});

test('HTTP 批量预览隔离单个损坏会话', () => {
  const api = setupSessionHttpPreviews({
    hasActiveToken: () => true,
    buildSessionPreview: (id) => {
      if (id === 'broken') throw new Error('disk error');
      return { sessionId: id, preloadOnly: true, messages: [] };
    },
    plog: () => {},
    api: createApi(),
  });
  const res = createResponse();
  api.handleSessionPreviewsRequest(
    createRequest({ authorization: 'Bearer token' }, '?ids=ok,broken'),
    res,
    new URL('http://localhost/api/sessions/previews?ids=ok,broken'),
  );
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.body);
  assert.deepEqual(payload.previews.map((item: any) => item.sessionId), ['ok']);
  assert.deepEqual(payload.failures, [{ sessionId: 'broken', reason: 'error' }]);
});
