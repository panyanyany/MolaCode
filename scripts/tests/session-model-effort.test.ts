import assert from 'node:assert/strict';
import test from 'node:test';

import { setupSessionModel } from '../../srv/session-model';

/** 最小会话模型环境：只观察档位回退与广播，不触碰真实磁盘。 */
function harness(session: any, modelVariants: Record<string, string[]> = {}) {
  const sent: any[] = [];
  const saved: any[] = [];
  const ws = { readyState: 1 };
  const deps = {
    buildSessionRuntimeMeta: () => ({}),
    getAuthenticatedClients: () => [],
    getSessionAgent: (item: any) => item?.agent || 'opencode',
    loadSession: () => session,
    saveSession: (next: any) => saved.push(next),
    sendSessionList: () => {},
    wsSend: (_client: any, message: any) => sent.push(message),
    wsSessionMap: new Map(),
    getOpencodeEffortVariants: (model: string | null) => modelVariants[String(model || '')] || [],
  };
  return { handler: setupSessionModel(deps).handleSetSessionModel, sent, saved, ws };
}

test('切换模型后失效的 OpenCode 档位退回 Default 并广播', () => {
  const session = { id: 's1', agent: 'opencode', model: 'deepseek/deepseek-flash', reasoningEffort: 'max' };
  const { handler, sent, saved, ws } = harness(session);

  // 切到没有声明 max 的模型：opencode 会静默忽略 --variant max，必须显式回退。
  handler(ws, { sessionId: 's1', agent: 'opencode', model: 'zai/glm-5.3' });
  assert.equal(session.model, 'zai/glm-5.3');
  assert.equal(session.reasoningEffort, null);
  assert.equal(saved.length, 1);
  assert.ok(sent.some((message) => message.type === 'reasoning_effort_changed' && message.reasoningEffort === null));
});

test('新模型仍声明该变体时保留档位', () => {
  const session = { id: 's2', agent: 'opencode', model: 'deepseek/deepseek-flash', reasoningEffort: 'max' };
  const { handler, sent, ws } = harness(session, { 'deepseek/deepseek-v4-pro': ['max'] });

  handler(ws, { sessionId: 's2', agent: 'opencode', model: 'deepseek/deepseek-v4-pro' });
  assert.equal(session.reasoningEffort, 'max');
  assert.equal(sent.some((message) => message.type === 'reasoning_effort_changed'), false);
});

test('Codex 的档位不受模型声明影响', () => {
  const session = { id: 's3', agent: 'codex', model: 'gpt-5', reasoningEffort: 'high' };
  const { handler, ws } = harness(session);
  handler(ws, { sessionId: 's3', agent: 'codex', model: 'gpt-5.2' });
  assert.equal(session.reasoningEffort, 'high');
});
