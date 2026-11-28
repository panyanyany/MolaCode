import test from 'node:test';
import assert from 'node:assert/strict';

Object.defineProperty(globalThis, 'location', {
  value: { protocol: 'http:', host: 'localhost:8001' },
  configurable: true,
});

test('session model options include global custom models and deduplicate them', async () => {
  const { getSessionModelOptions } = await import('../../src/ui/model-picker');
  const options = getSessionModelOptions('codex', {
    currentModel: 'openai/gpt-5',
    currentSessionId: 'current',
    customModels: ['openai/gpt-5', 'anthropic/claude-sonnet'],
    sessions: [{ id: 'other', agent: 'codex', model: 'anthropic/claude-sonnet' }],
  });
  assert.deepEqual(options.map((option) => option.value), [
    'default',
    'openai/gpt-5',
    'anthropic/claude-sonnet',
    '__custom_model__',
  ]);
});

test('session model options preserve the existing default when the global catalog is absent', async () => {
  const { getSessionModelOptions } = await import('../../src/ui/model-picker');
  const options = getSessionModelOptions('opencode', { currentModel: '', sessions: [] }, null);
  assert.equal(options[0].value, 'default');
  assert.equal(options.at(-1)?.value, '__custom_model__');
});

test('custom model validation rejects empty, spaced, duplicate, and oversized IDs', async () => {
  const { validateCustomModelInput } = await import('../../src/ui/model-picker');
  const existing = ['openai/gpt-5'];

  assert.equal(validateCustomModelInput(' ', existing).error, '模型 ID 不能为空');
  assert.equal(validateCustomModelInput('model id', existing).error, '模型 ID 不能包含空白或控制字符');
  assert.equal(validateCustomModelInput('openai/gpt-5', existing).error, '该模型已存在');
  assert.equal(validateCustomModelInput('x'.repeat(201), existing).error, '模型 ID 不能超过 200 个字符');
  assert.deepEqual(validateCustomModelInput(' openai/gpt-5 ', existing, 'openai/gpt-5'), { modelId: 'openai/gpt-5' });
});

test('global custom models normalize the server-authoritative catalog', async () => {
  const { normalizeGlobalCustomModels } = await import('../../src/ui/model-picker');
  assert.deepEqual(normalizeGlobalCustomModels({
    customModels: [' openai/gpt-5 ', '', 'openai/gpt-5', 'anthropic/claude-sonnet'],
  }), ['openai/gpt-5', 'anthropic/claude-sonnet']);
});
