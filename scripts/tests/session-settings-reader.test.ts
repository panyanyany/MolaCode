import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionSettingsReader, projectSessionSettings } from '../../srv/session-settings';

test('普通设置查询只读一次元数据，不携带消息或原生身份，Agent 不匹配时拒绝', async () => {
  let reads = 0;
  const read = createSessionSettingsReader({
    readMeta: () => {
      reads++;
      return { id: 'one', agent: 'codex', codexProviderOverride: 'local', settingsRevision: 4,
        messages: ['hidden'], codexThreadId: 'private' };
    },
    adapters: {},
  });
  const settings = await read('one', 'codex');
  assert.equal(reads, 1);
  assert.equal(settings.settingsRevision, 4);
  assert.equal(settings.codexProviderOverride, 'local');
  assert.equal('messages' in settings || 'codexThreadId' in settings, false);
  await assert.rejects(read('one', 'agy'), /Agent/);
});

test('原生探测进行中修改设置时，读取完成后使用同一版本的内容', async () => {
  const state = { id: 'one', agent: 'agy', permissionMode: 'default', settingsRevision: 0 };
  const read = createSessionSettingsReader({
    readMeta: () => ({ ...state }),
    adapters: {
      agy: {
        async refresh() {
          state.settingsRevision++;
          state.permissionMode = 'plan';
        },
        project: projectSessionSettings,
      },
    },
  });
  const next = await read('one', 'agy');
  assert.equal(next.settingsRevision, 1);
  assert.equal(next.mode, 'plan');
});

test('缺少 Agent 的历史会话沿用 Claude 默认值，并拒绝不匹配的读取请求', async () => {
  const read = createSessionSettingsReader({ readMeta: () => ({ id: 'legacy' }), adapters: {} });
  assert.equal((await read('legacy', 'claude')).agent, 'claude');
  await assert.rejects(read('legacy', 'codex'), /Agent/);
  await assert.rejects(read('legacy', 'unknown'), /Agent/);
});
