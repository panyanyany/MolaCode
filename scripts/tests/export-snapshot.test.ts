import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setupSessions } from '../../srv/sessions';
import { fetchExportSnapshot } from '../../src/ui/export-snapshot';
import { createSessionHttpRoutes } from '../../srv/session-http-routes';

const version = { sessionId: 'other', updated: 'v1', eventSequence: 7 };
const tail = { snapshot: { ...version, messages: ['末尾'], historyTotal: 3, historyPending: true } };
const start = { ...version, messages: ['起始', '中间'], start: 0, end: 2 };

test('导出其他会话按历史页向前拼接，拒绝版本漂移、串会话、空页与身份失效', async t => {
  let owner = 'user', page = start;
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push(url);
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer user');
    return Response.json(url.includes('/snapshot?') ? tail : page);
  });
  const load = () => fetchExportSnapshot('other', () => owner);
  const session = await load();
  assert.deepEqual(session.messages, ['起始', '中间', '末尾']);
  assert.deepEqual(requests, ['/api/sessions/other/snapshot?reason=export', '/api/sessions/other/export-history?before=2']);
  assert.equal(session.historyPending, false);
  for (const invalid of [{ updated: 'v2' }, { sessionId: 'wrong' }, { start: 2 }, { eventSequence: 8 }, { messages: [] }]) {
    page = { ...start, ...invalid };
    await assert.rejects(load());
  }
  const previous = load();
  owner = 'next';
  await assert.rejects(previous);
});

test('历史导出接口校验身份和页边界，不允许请求任意长度', () => {
  const pages: unknown[] = [];
  const api = createSessionHttpRoutes({
    initialHistoryCount: 2, hasActiveToken: token => token === 'user', loadSession: () => null,
    buildSessionSnapshot: () => ({}), buildSessionMessagesForClient: () => ({ messages: [], totalCount: 0 }),
    resolveMessageForToolDetails: () => null, buildSessionPreview: () => null,
    loadExportHistory: (id, before) => { pages.push([id, before]); return start; },
    writeHeadWithSecurity(res, status) { res.status = status; },
  });
  function request(before: string, token = 'user') {
    const res = { status: 0, end() {} };
    api.handleSessionHttpRequest({ method: 'GET', headers: { authorization: 'Bearer ' + token } }, res,
      new URL('http://localhost/api/sessions/other/export-history?before=' + before));
    return res.status;
  }
  assert.equal(request('2', 'invalid'), 401);
  for (const n of ['0', '-2', '2.2', 'bad']) assert.equal(request(n), 400);
  assert.equal(request('2'), 200);
  assert.deepEqual(pages, [['other', 2]]);
});

test('真实 SQLite 尾窗和多页历史通过 HTTP 拼出同一版本的完整会话', async t => {
  const sessionsDir = mkdtempSync(path.join(tmpdir(), 'export-session-'));
  t.after(() => rmSync(sessionsDir, { recursive: true, force: true }));
  const messages = Array.from({ length: 87 }, (_, i) => ({ role: 'user', content: '消息' + i }));
  writeFileSync(path.join(sessionsDir, 'other.json'), JSON.stringify({
    id: 'other', title: '待导出', messages, updated: '2026-12-01T00:00:00.000Z', eventSequence: 7,
  }));
  const sessions = setupSessions({
    sessionsDir, attachmentsDir: sessionsDir, sessionListCache: { sessions: [], expiresAt: 0 },
    activeProcesses: new Map(), wsSessionMap: new Map(), initialHistoryCount: 12,
    loadProjectsConfig: () => ({ projects: [] }), normalizeAgent: () => 'codex',
    normalizeProjectPathKey: (s: unknown) => String(s ?? ''), promoteProjectToFront() {},
  });
  const api = createSessionHttpRoutes({
    ...sessions, initialHistoryCount: 12, hasActiveToken: token => token === 'user',
    writeHeadWithSecurity(res, status) { res.status = status; },
  });
  const offsets: number[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input, 'http://localhost');
    if (url.searchParams.has('before')) offsets.push(Number(url.searchParams.get('before')));
    const res = { status: 0, body: '', end(text: string) { this.body = text; } };
    const headers = { authorization: new Headers(init.headers).get('authorization') };
    assert.ok(api.handleSessionHttpRequest({ method: 'GET', headers }, res, url));
    return new Response(res.body, { status: res.status });
  });
  try {
    const snapshot = await fetchExportSnapshot('other', () => 'user');
    assert.deepEqual(offsets, [75, 43, 11]);
    assert.deepEqual(snapshot.messages.map(m => m.content), messages.map(m => m.content));
    assert.equal(snapshot.eventSequence, 7);
  } finally { sessions.sessionStore.close(); }
});
