import test from 'node:test';
import assert from 'node:assert/strict';
import { setupModelConfig } from '../../srv/model-config';
import { setupSettingsHandlers } from '../../srv/settings-handlers';

function createConfigHarness(initial: any = null) {
  let stored = initial;
  const writes: any[] = [];
  const api = setupModelConfig({
    codexConfigPath: '/tmp/codex.json',
    modelConfigPath: '/tmp/model.json',
    readCachedJsonConfig: () => stored,
    writeCachedJsonConfig: (_path: string, value: any) => { stored = value; writes.push(value); },
    maskToken: (value: string) => value,
    wsSend: () => {},
  });
  return { api, writes, getStored: () => stored };
}

test('model config normalizes and deduplicates the global custom model catalog', () => {
  const { api } = createConfigHarness();
  assert.deepEqual(api.normalizeCustomModels([
    ' openai/gpt-5 ',
    'openai/gpt-5',
    '',
    'bad model',
    'control\nvalue',
    42,
  ]), ['openai/gpt-5']);
});

test('legacy model config loads with an empty global custom model catalog', () => {
  const { api } = createConfigHarness({ mode: 'local', templates: [], activeTemplate: '' });
  assert.deepEqual(api.loadModelConfig().customModels, []);
  assert.deepEqual(api.loadModelConfig().customModelLabels, {});
});

test('model labels are normalized and limited to the current custom model catalog', () => {
  const { api } = createConfigHarness({
    customModels: ['model-a'],
    customModelLabels: { 'model-a': '  Model A  ', 'removed': 'Removed', 'empty': '' },
  });
  assert.deepEqual(api.loadModelConfig().customModelLabels, { 'model-a': 'Model A' });
});

test('saving only the global catalog preserves templates and broadcasts to authenticated clients', () => {
  let stored = {
    mode: 'custom',
    activeTemplate: 'primary',
    templates: [{ name: 'primary', apiKey: 'secret', apiBase: 'https://example.test' }],
    customModels: [],
    customModelLabels: {},
  };
  const sent: any[] = [];
  const ws = { id: 'requester' };
  const otherClient = { id: 'other' };
  const modelApi = setupModelConfig({
    codexConfigPath: '/tmp/codex.json',
    modelConfigPath: '/tmp/model.json',
    readCachedJsonConfig: () => stored,
    writeCachedJsonConfig: (_path: string, value: any) => { stored = value; },
    maskToken: (value: string) => value,
    wsSend: () => {},
  });
  const settingsApi = setupSettingsHandlers({
    loadModelConfig: modelApi.loadModelConfig,
    getModelConfigMasked: modelApi.getModelConfigMasked,
    normalizeModelMode: modelApi.normalizeModelMode,
    normalizeCustomModels: modelApi.normalizeCustomModels,
    normalizeCustomModelLabels: modelApi.normalizeCustomModelLabels,
    normalizeModelTemplates: modelApi.normalizeModelTemplates,
    writeCachedJsonConfig: (_path: string, value: any) => { stored = value; },
    modelConfigPath: '/tmp/model.json',
    afterSaveModelConfig: () => {},
    wsSend: (client: any, message: any) => sent.push({ client, message }),
    getAuthenticatedClients: () => [otherClient],
  });

  settingsApi.handleSaveModelConfig(ws, {
    customModels: [' new-model ', 'new-model'],
    customModelLabels: { 'new-model': 'New Model' },
  });

  assert.equal(stored.activeTemplate, 'primary');
  assert.equal(stored.templates[0].name, 'primary');
  assert.deepEqual(stored.customModels, ['new-model']);
  assert.deepEqual(stored.customModelLabels, { 'new-model': 'New Model' });
  assert.deepEqual(sent.map((entry) => entry.client), [otherClient, ws]);
});

// Codex 菜单不能从 Claude 全局模板读取模型，也不能向模板渠道查询模型。
test('Codex model menu is independent of the global provider template', async () => {
  const { api } = createConfigHarness({ mode: 'custom', activeTemplate: 'other', templates: [
    { name: 'other', apiBase: 'http://127.0.0.1:1', apiKey: 'secret', defaultModel: 'claude-only' },
  ] });
  assert.deepEqual(await api.getCodexModelMenuPayload({ model: 'codex-current' }), {
    type: 'model_list', agent: 'codex', current: 'codex-current', currentFull: 'codex-current', source: null,
    entries: [
      { value: 'default', label: '默认模型（Codex）', desc: '使用本机 Codex 默认模型' },
      { value: 'codex-current', label: 'codex-current', desc: '当前会话模型' },
    ],
  });
});
