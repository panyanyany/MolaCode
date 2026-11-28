import assert from 'node:assert/strict';
import test from 'node:test';

import {
  normalizeReasoningEffort,
  setupSessionReasoningEffort,
} from '../../srv/session-reasoning-effort';
import { createSessionSnapshotBuilder } from '../../srv/session-snapshot-builder';

// 构造一个最小 WebSocket 会话处理器环境，只观察公开协议和持久化副作用。
function buildHarness(session: any, viewers: any[] = [], modelVariants: Record<string, string[]> = {}) {
  const sent: any[] = [];
  const saved: any[] = [];
  const ws = { readyState: 1 };
  const deps = {
    loadSession: () => session,
    saveSession: (next: any) => saved.push(next),
    getSessionAgent: (next: any) => next?.agent || 'codex',
    getAuthenticatedClients: () => viewers,
    wsSessionMap: new Map(viewers.map((viewer) => [viewer, session.id])),
    wsSend: (client: any, message: any) => sent.push({ client, message }),
    sendSessionList: () => sent.push({ client: ws, message: { type: 'session_list' } }),
    // OpenCode 只认实际声明的变体；测试直接注入投影结果，避免读真实用户配置。
    getOpencodeEffortVariants: (model: string | null) => modelVariants[String(model || '')] || [],
  };
  return { deps, handler: setupSessionReasoningEffort(deps).handleSetSessionReasoningEffort, sent, saved, ws };
}

test('Codex 会话可保存合法思考强度并广播回显', () => {
  const session = { id: 'session-1', agent: 'codex', reasoningEffort: null };
  const viewer = { readyState: 1 };
  const { handler, sent, saved, ws } = buildHarness(session, [viewer]);

  handler(ws, { sessionId: 'session-1', agent: 'codex', reasoningEffort: 'high' });

  assert.equal(session.reasoningEffort, 'high');
  assert.equal(saved.length, 1);
  // 回归：changedMessage 的第一个参数是会话对象；漏用 session.id 会把这个字段变成整个会话对象，
  // 前端 applyServerReasoningEffort 会因为 sessionId 不匹配而丢弃回显（该控件不做乐观更新 → 按钮点了不动）。
  assert.ok(sent.some(({ client, message }) => (
    client === ws
      && message.type === 'reasoning_effort_changed'
      && message.reasoningEffort === 'high'
      && message.sessionId === 'session-1'
  )));
  assert.equal(sent.some(({ message }) => typeof message.sessionId === 'object'), false);
  assert.ok(sent.some(({ client, message }) => client === viewer && message.type === 'reasoning_effort_changed'));
  assert.ok(sent.some(({ message }) => message.type === 'session_list'));
});

test('思考强度保存拒绝非法值且不改变会话', () => {
  const session = { id: 'session-1', agent: 'codex', reasoningEffort: 'low' };
  const { handler, sent, saved, ws } = buildHarness(session);

  handler(ws, { sessionId: 'session-1', agent: 'codex', reasoningEffort: 'maximum' });

  assert.equal(session.reasoningEffort, 'low');
  assert.equal(saved.length, 0);
  assert.ok(sent.some(({ message }) => message.type === 'error' && /思考强度/.test(message.message)));
});

test('思考强度保存拒绝 Agent 不匹配', () => {
  const session = { id: 'session-1', agent: 'codex', reasoningEffort: null };
  const { handler, sent, saved, ws } = buildHarness(session);

  handler(ws, { sessionId: 'session-1', agent: 'claude', reasoningEffort: 'low' });

  assert.equal(session.reasoningEffort, null);
  assert.equal(saved.length, 0);
  assert.ok(sent.some(({ message }) => message.type === 'error' && message.message === '会话 Agent 不匹配'));
});

test('快照和旧会话默认值使用 reasoningEffort=null', () => {
  const builder = createSessionSnapshotBuilder({
    normalizeSession: (session: any) => session,
    getAgent: () => 'codex',
    activeProcesses: new Map(),
    refreshAttachments: (messages: unknown) => messages,
    resolveDisplayModel: () => '',
  });

  assert.equal(normalizeReasoningEffort('HIGH'), 'high');
  assert.equal(normalizeReasoningEffort(''), null);
  const payload = builder.buildSessionInfoPayload({ id: 'session-1', agent: 'codex' });
  assert.equal(payload.reasoningEffort, null);
});

test('OpenCode 会话使用自己的四档强度，且不泄漏 Codex 的 Medium', () => {
  const session = { id: 'session-oc', agent: 'opencode', model: 'deepseek/deepseek-flash', reasoningEffort: null };
  const { handler, sent, saved, ws } = buildHarness(session);

  handler(ws, { sessionId: 'session-oc', agent: 'opencode', reasoningEffort: 'high' });
  assert.equal(session.reasoningEffort, 'high');
  assert.equal(saved.length, 1);
  assert.ok(sent.some(({ message }) => message.type === 'reasoning_effort_changed' && message.reasoningEffort === 'high'));

  // Medium 是 Codex 档位；opencode 静默忽略未声明变体，所以必须在保存前报错。
  handler(ws, { sessionId: 'session-oc', agent: 'opencode', reasoningEffort: 'medium' });
  assert.equal(session.reasoningEffort, 'high');
  assert.ok(sent.some(({ message }) => message.type === 'error' && /仅支持/.test(message.message) && /Max/.test(message.message)));
});

test('OpenCode 的 Max 必须先在 opencode.json 声明 variants，否则报出可操作错误', () => {
  const session = { id: 'session-max', agent: 'opencode', model: 'deepseek/deepseek-flash', reasoningEffort: null };
  const undeclared = buildHarness(session);
  undeclared.handler(undeclared.ws, { sessionId: 'session-max', agent: 'opencode', reasoningEffort: 'max' });
  assert.equal(session.reasoningEffort, null);
  assert.ok(undeclared.sent.some(({ message }) => message.type === 'error' && /variants/.test(message.message) && /max/.test(message.message)));

  const declared = buildHarness(session, [], { 'deepseek/deepseek-flash': ['max'] });
  declared.handler(declared.ws, { sessionId: 'session-max', agent: 'opencode', reasoningEffort: 'max' });
  assert.equal(session.reasoningEffort, 'max');
  assert.equal(declared.saved.length, 1);
});

// RE-01：会话模型为 null（跟随 OpenCode 默认）时，可用性必须按「实际生效模型」判断。
// 错误示范：直接拿 session.model 查表，得到空 variants → 面板允许 Max、服务端却拒绝保存。
test('跟随默认模型时按实际生效模型校验，Max 不被误拒', () => {
  const session = { id: 'session-follow', agent: 'opencode', model: null, reasoningEffort: null };
  // 访问器在组合根已解析默认模型；这里用空键模拟「null 也会被正确解析」的契约。
  const { handler, saved, sent, ws } = buildHarness(session, [], { '': ['max'] });

  handler(ws, { sessionId: 'session-follow', agent: 'opencode', reasoningEffort: 'max' });

  assert.equal(session.reasoningEffort, 'max');
  assert.equal(saved.length, 1);
  assert.equal(sent.some(({ message }) => message.type === 'error'), false);
});

test('非法档位错误文案列出全部合法值，便于面板外排查', () => {
  const session = { id: 'session-hint', agent: 'opencode', reasoningEffort: null };
  const { handler, sent, saved, ws } = buildHarness(session);

  handler(ws, { sessionId: 'session-hint', agent: 'opencode', reasoningEffort: 'ultra' });

  assert.equal(saved.length, 0);
  const error = sent.find(({ message }) => message.type === 'error')?.message?.message || '';
  assert.match(error, /Default/);
  assert.match(error, /Low/);
  assert.match(error, /High/);
  assert.match(error, /Max/);
});

test('快照按会话 Agent 归一档位，Codex 不会把 Max 当成合法值', () => {
  const builder = createSessionSnapshotBuilder({
    normalizeSession: (session: any) => session,
    getAgent: (session: any) => session.agent,
    activeProcesses: new Map(),
    refreshAttachments: (messages: unknown) => messages,
    resolveDisplayModel: () => '',
  });

  const opencode = builder.buildSessionInfoPayload({ id: 's1', agent: 'opencode', reasoningEffort: 'max' });
  assert.equal(opencode.reasoningEffort, 'max');
  const codex = builder.buildSessionInfoPayload({ id: 's2', agent: 'codex', reasoningEffort: 'max' });
  assert.equal(codex.reasoningEffort, null);
  const medium = builder.buildSessionInfoPayload({ id: 's3', agent: 'opencode', reasoningEffort: 'medium' });
  assert.equal(medium.reasoningEffort, null);
});
