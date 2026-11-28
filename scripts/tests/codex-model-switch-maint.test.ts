import assert from 'node:assert/strict';
import test from 'node:test';
import { assertModelRejection, runModelSmokeWithCleanup } from '../codex-model-switch-smoke-support';
import { resolveCodexTurnModel } from '../../srv/codex-turn-model';

// 清理失败必须影响最终退出；两类堆栈都要可追溯。
test('原生负例结束后清理失败必须抛出；主失败与清理失败同时保留', async () => {
  const cleanupError = new Error('cleanup failure'), mainError = new Error('main failure');
  await assert.rejects(runModelSmokeWithCleanup(async () => { return; }, async () => { throw cleanupError; }), error => error === cleanupError);
  await assert.rejects(runModelSmokeWithCleanup(async () => { throw mainError; }, async () => { throw cleanupError; }), error =>
    error instanceof AggregateError && error.errors[0] === mainError && error.errors[1] === cleanupError);
});

test('型号拒绝只认结构化 model_not_found，网络/认证/自然语言失败不能冒充通过', () => {
  assertModelRejection({ status: 'failed', error: { message: JSON.stringify({ error: { code: 'model_not_found' } }) } });
  assertModelRejection({ status: 'failed', error: { code: 'model_not_found' } });
  for (const code of ['network_error', 'authentication_error']) {
    assert.throws(() => assertModelRejection({ status: 'failed', error: { message: JSON.stringify({ error: { code } }) } }), /model_not_found/);
  }
  assert.throws(() => assertModelRejection({ status: 'failed', error: { message: 'model_not_found' } }), /model_not_found/);
  assert.throws(() => assertModelRejection({ status: 'completed', error: { code: 'model_not_found' } }));
});

test('默认模型响应结构错误按方法定位，不降级成无配置或泛化TypeError', async () => {
  for (const result of [{}, { config: null }, { config: { model: 123 } }]) {
    await assert.rejects(resolveCodexTurnModel(null, '/tmp', async () => result), /config\/read.*响应结构/);
  }
  for (const page of [{}, { data: {} }, { data: [null] }, { data: [{ model: 'x', isDefault: 'yes' }] }, { data: [], nextCursor: 123 }]) {
    await assert.rejects(resolveCodexTurnModel(null, '/tmp', async method => method === 'config/read' ? { config: { model: null } } : page), /model\/list.*响应结构/);
  }
});
