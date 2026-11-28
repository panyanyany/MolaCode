import assert from 'node:assert/strict';
import test from 'node:test';

import {
  setupSessionProvider,
} from '../../srv/session-provider';
import { normalizeSessionProvider } from '../../src/shared/provider-directory';
import { createSessionSnapshotBuilder } from '../../srv/session-snapshot-builder';

test('Codex 会话 Provider 空值表示跟随系统', () => {
  assert.equal(normalizeSessionProvider(null), null);
  assert.equal(normalizeSessionProvider(''), null);
  assert.equal(normalizeSessionProvider('follow'), 'follow');
  assert.equal(normalizeSessionProvider('  Oneleaf  '), 'Oneleaf');
});

test('会话快照权威回显 Provider 覆盖', () => {
  const builder = createSessionSnapshotBuilder({
    normalizeSession: (session: any) => session,
    getAgent: () => 'codex',
    activeProcesses: new Map(),
    refreshAttachments: (messages: unknown) => messages,
    resolveDisplayModel: () => '',
  });

  assert.equal(builder.buildSessionInfoPayload({
    id: 'session-1',
    agent: 'codex',
  }).codexProviderOverride, null);
  assert.equal(builder.buildSessionInfoPayload({
    id: 'session-1',
    agent: 'codex',
    codexProviderOverride: 'Oneleaf',
  }).codexProviderOverride, 'Oneleaf');
  // claude 用独立字段承载同一份原生 provider 目录，两个 Agent 互不串台。
  assert.equal(builder.buildSessionInfoPayload({
    id: 'session-2',
    agent: 'claude',
  }).claudeProviderOverride, null);
  assert.equal(builder.buildSessionInfoPayload({
    id: 'session-2',
    agent: 'claude',
    claudeProviderOverride: 'Xcode',
  }).claudeProviderOverride, 'Xcode');
});

test('set_session_provider 支持 claude 会话并写入独立字段', () => {
  const session: any = { id: 'session-claude', agent: 'claude', claudeProviderOverride: null };
  const viewer = { readyState: 1 };
  const sent: any[] = [];
  const saved: any[] = [];
  const ws = { readyState: 1 };
  const handler = setupSessionProvider({
    loadSession: () => session,
    saveSession: (next: any) => saved.push(next),
    getSessionAgent: (next: any) => next.agent,
    getProviderDirectory: () => ({ nativeProviders: ['Oneleaf', 'Xcode'] }),
    getClaudeProviderDirectory: () => ({ claudeProviders: ['necoapi', 'xcode'] }),
    getAuthenticatedClients: () => [viewer],
    wsSessionMap: new Map([[viewer, session.id]]),
    wsSend: (client: any, message: any) => sent.push({ client, message }),
    sendSessionList: () => sent.push({ client: ws, message: { type: 'session_list' } }),
  }).handleSetSessionProvider;

  handler(ws, { sessionId: session.id, agent: 'claude', provider: 'xcode' });

  assert.equal(session.claudeProviderOverride, 'xcode');
  assert.equal(session.codexProviderOverride, undefined);
  assert.equal(saved.length, 1);
  assert.ok(sent.some(({ client, message }) => (
    client === ws && message.type === 'claude_provider_changed' && message.claudeProviderOverride === 'xcode'
  )));
});

test('set_session_provider 保存合法原生 Provider', () => {
  const session = { id: 'session-1', agent: 'codex', codexProviderOverride: null };
  const viewer = { readyState: 1 };
  const sent: any[] = [];
  const saved: any[] = [];
  const ws = { readyState: 1 };
  const handler = setupSessionProvider({
    loadSession: () => session,
    saveSession: (next: any) => saved.push(next),
    getSessionAgent: (next: any) => next.agent,
    getProviderDirectory: () => ({ nativeProviders: ['Oneleaf', 'Xcode'] }),
    getClaudeProviderDirectory: () => ({ claudeProviders: ['necoapi'] }),
    getAuthenticatedClients: () => [viewer],
    wsSessionMap: new Map([[viewer, session.id]]),
    wsSend: (client: any, message: any) => sent.push({ client, message }),
    sendSessionList: () => sent.push({ client: ws, message: { type: 'session_list' } }),
  }).handleSetSessionProvider;

  handler(ws, { sessionId: session.id, agent: 'codex', provider: ' Oneleaf ' });

  assert.equal(session.codexProviderOverride, 'Oneleaf');
  assert.equal(saved.length, 1);
  assert.ok(sent.some(({ client, message }) => (
    client === ws && message.type === 'codex_provider_changed' && message.codexProviderOverride === 'Oneleaf'
  )));
  assert.ok(sent.some(({ client, message }) => (
    client === viewer && message.type === 'codex_provider_changed'
  )));
  assert.ok(sent.some(({ message }) => message.type === 'session_list'));
});

test('set_session_provider 拒绝缺失或无效 Provider 且不改会话', () => {
  const session = { id: 'session-1', agent: 'codex', codexProviderOverride: 'Oneleaf' };
  const sent: any[] = [];
  const saved: any[] = [];
  const ws = { readyState: 1 };
  const handler = setupSessionProvider({
    loadSession: () => session,
    saveSession: (next: any) => saved.push(next),
    getSessionAgent: (next: any) => next.agent,
    getProviderDirectory: () => ({ nativeProviders: ['Xcode'] }),
    getClaudeProviderDirectory: () => ({ claudeProviders: ['necoapi'] }),
    getAuthenticatedClients: () => [],
    wsSessionMap: new Map(),
    wsSend: (_client: any, message: any) => sent.push(message),
    sendSessionList: () => {},
  }).handleSetSessionProvider;

  handler(ws, { sessionId: session.id, agent: 'codex', provider: 'Oneleaf' });
  handler(ws, { sessionId: session.id, agent: 'claude', provider: null });

  assert.equal(session.codexProviderOverride, 'Oneleaf');
  assert.equal(saved.length, 0);
  assert.equal(sent.filter((message) => message.type === 'error').length, 2);
});

test('set_session_provider 在配置读取失败时显式报错', () => {
  const session = { id: 'session-1', agent: 'codex', codexProviderOverride: null };
  const sent: any[] = [];
  const saved: any[] = [];
  const ws = { readyState: 1 };
  const handler = setupSessionProvider({
    loadSession: () => session,
    saveSession: (next: any) => saved.push(next),
    getSessionAgent: (next: any) => next.agent,
    getProviderDirectory: () => ({
      nativeProviders: [],
      readError: { message: 'EACCES: permission denied' },
    }),
    getClaudeProviderDirectory: () => ({ claudeProviders: [] }),
    getAuthenticatedClients: () => [],
    wsSessionMap: new Map(),
    wsSend: (_client: any, message: any) => sent.push(message),
    sendSessionList: () => {},
  }).handleSetSessionProvider;

  handler(ws, { sessionId: session.id, agent: 'codex', provider: 'Oneleaf' });

  assert.equal(session.codexProviderOverride, null);
  assert.equal(saved.length, 0);
  const error = sent.find((message) => message.type === 'error');
  assert.match(error.message, /配置不可读/);
  assert.match(error.message, /EACCES/);
});
