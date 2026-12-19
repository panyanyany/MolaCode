import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';

import { setupSessionHttpSnapshot } from '../../srv/session-http-snapshot';
import { createSessionSnapshotBuilder } from '../../srv/session-snapshot-builder';
import { createHttpApiResponder } from '../../srv/http-api-utils';

type Res = Record<string, any>;

function createDeps(activeProcesses = new Map(), overrides: Record<string, any> = {}) {
  const builder = createSessionSnapshotBuilder({
    normalizeSession: (session) => session,
    getAgent: (session) => String(session?.agent || 'claude'),
    activeProcesses,
    refreshAttachments: (messages) => messages,
    resolveDisplayModel: (session) => String(session?.model || ''),
  });
  return {
    builder,
    deps: {
      initialHistoryCount: 12,
      hasActiveToken: (token: string) => token === 'token-a',
      loadSession: overrides.loadSession ?? ((sessionId: string) => sessionId === 'session-a' ? {
        id: 'session-a',
        agent: 'claude',
        title: '测试',
        model: 'sonnet',
        updated: '2026-09-22T00:00:00.000Z',
        eventSequence: 7,
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'world' },
        ],
      } : null),
      buildSessionSnapshot: builder.buildSessionInfoPayload,
      buildSessionMessages: builder.buildSessionMessagesForClient,
      api: createApi(),
      plog: (_level: 'INFO' | 'WARN' | 'ERROR', _event: string, _payload?: Record<string, unknown>) => {},
    },
  };
}

function createRequest(headers: Record<string, unknown> = {}, path = '/api/sessions/session-a/snapshot') {
  return {
    headers,
    url: `http://localhost${path}?limit=1&reason=foreground_resync&loadRequestId=request-1`,
  } as any;
}

function createResponse() {
  const res: Res = { headers: {}, body: '' };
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

test('HTTP 会话快照执行认证、校验并返回权威尾部窗口', () => {
  const { deps } = createDeps();
  const api = setupSessionHttpSnapshot(deps as any);
  const res = createResponse();
  api.handleSessionSnapshotRequest(
    createRequest({ authorization: 'Bearer token-a' }),
    res,
    new URL((createRequest({}, '/api/sessions/session-a/snapshot') as any).url),
  );
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.snapshot.loadScope, 'in_session');
  assert.equal(payload.snapshot.transport, 'http');
  assert.equal(payload.snapshot.loadRequestId, 'request-1');
  assert.equal(payload.snapshot.messages.length, 1);
  assert.equal(payload.snapshot.historyTotal, 2);
  assert.equal(payload.snapshot.historyPending, true);
  assert.equal(res.headers['Cache-Control'], 'private, no-cache');
  assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8');
  assert.match(res.headers['Server-Timing'], /^snapshot;dur=\d+$/);
});

test('HTTP 会话快照拒绝未认证、非法 ID 和未知会话', () => {
  const { deps } = createDeps();
  const api = setupSessionHttpSnapshot(deps as any);
  for (const [headers, path, status] of [
    [{}, '/api/sessions/session-a/snapshot', 401],
    [{ authorization: 'Bearer token-a' }, '/api/sessions/../../secret/snapshot', 400],
    [{ authorization: 'Bearer token-a' }, '/api/sessions/missing/snapshot', 404],
  ] as const) {
    const res = createResponse();
    const request = createRequest(headers, path);
    api.handleSessionSnapshotRequest(request, res, new URL(request.url));
    assert.equal(res.status, status);
  }
});

test('阅读确认复用正文 ETag，新结果即使同时间戳也必须返回新窗口', () => {
  const session = { id: 'session-a', agent: 'claude', messages: [{ role: 'assistant', content: '结果' }],
    notificationVersion: 3, readVersion: 2 };
  const { deps } = createDeps(new Map(), { loadSession: () => session });
  const api = setupSessionHttpSnapshot(deps as any);
  const request = (etag?: string) => {
    const res = createResponse();
    const req = createRequest({ authorization: 'Bearer token-a', 'if-none-match': etag });
    api.handleSessionSnapshotRequest(req, res, new URL(req.url));
    return res;
  };
  const first = JSON.parse(request().body);
  assert.equal(first.snapshot.hasUnread, true);
  session.readVersion = 3;
  assert.equal(request(first.etag).status, 304);
  session.notificationVersion = 4;
  const next = request(first.etag);
  assert.equal(next.status, 200);
  assert.equal(JSON.parse(next.body).snapshot.notificationVersion, 4);
});

test('HTTP 会话快照 ETag 稳定且排除 loadRequestId', () => {
  const { deps } = createDeps();
  const api = setupSessionHttpSnapshot(deps as any);
  const first = createResponse();
  const firstUrl = new URL('http://localhost/api/sessions/session-a/snapshot?limit=2&loadRequestId=one');
  api.handleSessionSnapshotRequest(createRequest({ authorization: 'Bearer token-a' }), first, firstUrl);
  const firstPayload = JSON.parse(first.body);

  const second = createResponse();
  const secondUrl = new URL('http://localhost/api/sessions/session-a/snapshot?limit=2&loadRequestId=two');
  api.handleSessionSnapshotRequest(
    createRequest({ authorization: 'Bearer token-a', 'if-none-match': firstPayload.etag }),
    second,
    secondUrl,
  );
  assert.equal(second.status, 304);
  assert.equal(second.body, '');

  const running = createDeps(new Map([['session-a', { fullText: 'running' }]]));
  const runningApi = setupSessionHttpSnapshot(running.deps as any);
  const third = createResponse();
  runningApi.handleSessionSnapshotRequest(
    createRequest({ authorization: 'Bearer token-a' }),
    third,
    firstUrl,
  );
  const thirdPayload = JSON.parse(third.body);
  assert.notEqual(firstPayload.etag, thirdPayload.etag);
});

test('HTTP 会话快照安全解码非法 URL 编码', () => {
  const { deps } = createDeps();
  const api = setupSessionHttpSnapshot(deps as any);
  const res = createResponse();
  const path = '/api/sessions/%/snapshot';
  const request = createRequest({ authorization: 'Bearer token-a' }, path);
  api.handleSessionSnapshotRequest(request, res, new URL(`http://localhost${path}`));
  assert.equal(res.status, 400);
});

test('HTTP 会话快照读取异常返回 500 且保留服务端 stack', () => {
  const logged: any[] = [];
  const { deps } = createDeps(new Map(), {
    loadSession: () => {
      throw Object.assign(new Error('disk failure'), { stack: 'STACK' });
    },
  });
  deps.plog = (level: any, event: string, payload: any) => logged.push({ level, event, payload });
  const api = setupSessionHttpSnapshot(deps as any);
  const res = createResponse();
  api.handleSessionSnapshotRequest(
    createRequest({ authorization: 'Bearer token-a' }),
    res,
    new URL('http://localhost/api/sessions/session-a/snapshot?loadRequestId=request-1'),
  );
  assert.equal(res.status, 500);
  const payload = JSON.parse(res.body);
  assert.equal(payload.code, 'snapshot_internal_error');
  assert.match(payload.message, /快照加载失败/);
  assert.equal(payload.stack, undefined);
  assert.equal(logged.at(-1)?.level, 'ERROR');
  assert.equal(logged.at(-1)?.payload.loadRequestId, 'request-1');
  assert.equal(logged.at(-1)?.payload.stack, 'STACK');
});

test('快照日志区分准备完成、本机响应结束与提前断开，且不报告客户端已收到', () => {
  const logged: Array<{ event: string; payload: any }> = [];
  const { deps } = createDeps();
  deps.plog = (_level: any, event: string, payload: any) => { logged.push({ event, payload }); };
  const api = setupSessionHttpSnapshot(deps as any);
  for (const earlyClose of [false, true]) {
    const res = createResponse();
    const events = new EventEmitter();
    res.once = events.once.bind(events);
    api.handleSessionSnapshotRequest(createRequest({ authorization: 'Bearer token-a' }), res,
      new URL(createRequest().url));
    const prepared = logged.at(-1)!;
    assert.equal(prepared.event, 'http_session_snapshot_prepared');
    assert.equal(prepared.payload.responseBodyBytes, Buffer.byteLength(res.body));
    assert.equal(prepared.payload.loadRequestId, 'request-1');
    if (!earlyClose) events.emit('finish');
    events.emit('close');
    assert.equal(logged.at(-1)!.event, earlyClose ? 'http_session_snapshot_response_closed' : 'http_session_snapshot_response_finished');
    assert.equal(logged.at(-1)!.payload.completionScope, earlyClose ? 'closed_before_finish' : 'local_response_stream');
  }
  assert.equal(logged.filter(entry => entry.event === 'http_session_snapshot_response_closed').length, 1);
  assert.equal(logged.filter(entry => entry.event === 'http_session_snapshot_response_finished').length, 1);
});

/** 现场曾收到304但浏览器报网络失败，到达与写出必须能按同一身份对齐。 */
test('HTTP快照到达日志保留requestId，不记录认证与正文', () => {
  const { deps } = createDeps();
  const logs: unknown[] = [];
  deps.plog = (_level: any, event: string, payload: any) => { logs.push({ event, payload }); };
  const req = createRequest({ authorization: 'Bearer token-a' });
  setupSessionHttpSnapshot(deps as any).handleSessionSnapshotRequest(req, createResponse(), new URL(req.url));
  assert.ok(JSON.stringify(logs).includes('http_session_snapshot_received'));
  assert.ok(JSON.stringify(logs).includes('request-1'));
  assert.ok(!JSON.stringify(logs).includes('token-a'));
  assert.ok(!JSON.stringify(logs).includes('hello'));
});
