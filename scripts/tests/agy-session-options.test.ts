import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeAgyPrompt, projectAgyOptions, updateAgyOption } from '../../srv/agy-session-options';

const model = { id: 'model', currentValue: 'gemini', options: [{ value: 'gemini', name: 'Gemini' }, { value: 'alternate', name: 'Alternate' }] };
const thought = { id: 'thought_level', currentValue: 'high', options: [{ value: 'high', name: 'High' }] };

test('Antigravity 菜单只映射当前原生会话的模型与思考强度', () => {
  assert.deepEqual(projectAgyOptions([model, thought, { id: 'mode', currentValue: 'default' }]), {
    model: { current: 'gemini', choices: [{ value: 'gemini', label: 'Gemini' }, { value: 'alternate', label: 'Alternate' }] },
    effort: { current: 'high', choices: [{ value: 'high', label: 'High' }] },
  });
});

test('原生确认的切换结果回显新模型及其思考强度，未知强度不发送', async () => {
  const initial = projectAgyOptions([model, thought]);
  const request = async (method: string, args: unknown): Promise<unknown> => {
    assert.equal(method, 'session/set_config_option');
    assert.deepEqual(args, { sessionId: 'native', configId: 'model', value: 'alternate' });
    return { configOptions: [{ ...model, currentValue: 'alternate' }, {
      ...thought, currentValue: 'low', options: [{ value: 'low', name: 'Low' }],
    }] };
  };
  const updated = await updateAgyOption(request, 'native', initial, 'model', 'alternate');
  assert.equal(updated.model?.current, 'alternate');
  assert.deepEqual(updated.effort?.choices, [{ value: 'low', label: 'Low' }]);
  await assert.rejects(updateAgyOption(request, 'native', updated, 'effort', 'high'), /不可用/);
});

test('图片附件以 ACP image 块交给原生进程，图片不能省略或替换成路径文本', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-image-'));
  try {
    const path = join(root, 'image.png');
    const data = Buffer.from([137, 80, 78, 71]);
    await writeFile(path, data);
    assert.deepEqual(await makeAgyPrompt('描述图片', [{ path, mime: 'image/png' }]), [
      { type: 'text', text: '描述图片' }, { type: 'image', data: data.toString('base64'), mimeType: 'image/png' },
    ]);
    assert.equal((await makeAgyPrompt('', [{ path, mime: 'image/png' }])).length, 1);
    await assert.rejects(makeAgyPrompt('', [{ path: join(root, 'missing.png'), mime: 'image/png' }]), /图片/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('新会话打开设置先绑定原生 ID，设置确认后持久化，后续进程按模型和强度顺序恢复', async () => {
  const { createAgySettingsController } = await import('../../srv/agy-settings-controller');
  const calls: string[] = [];
  const state = { id: 'web', agent: 'agy', nativeId: '' } as Record<string, unknown>;
  const optionsFor = (selected: string, effort: string) => [
    { ...model, currentValue: selected },
    selected === 'gemini' ? thought : {
      ...thought, currentValue: effort, options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }],
    },
  ];
  const controller = createAgySettingsController({
    loadSession: () => ({ ...state, id: 'web', agent: 'agy' }),
    saveSession: (session) => Object.assign(state, session),
    nativeId: (session) => session.nativeId || null,
    setNativeId: (session, id) => { session.nativeId = id; },
    cwd: () => '/project',
    isRunning: () => false,
    isResetting: () => false,
    createClient: () => {
      let effectiveModel = 'gemini';
      let effectiveEffort = 'high';
      return {
        initialize: async () => ({ protocolVersion: 1 }),
        request: async <T>(method: string, params?: unknown): Promise<T> => {
          const { configId, value, sessionId } = (params || {}) as Record<string, string>;
          calls.push(configId ? configId + '=' + value : method);
          if (method === 'session/resume') assert.equal(sessionId, 'native');
          if (configId === 'model') {
            effectiveModel = value;
            effectiveEffort = 'low';
          } else if (configId === 'thought_level') {
            assert.equal(effectiveModel, 'alternate');
            effectiveEffort = value;
          }
          return { sessionId: 'native', configOptions: optionsFor(effectiveModel, effectiveEffort) } as T;
        },
        close: async () => {},
      };
    },
  });
  const discovering = controller.open('web');
  const concurrentDiscovery = controller.open('web');
  const queuedModel = controller.open('web', { kind: 'model', value: 'alternate' });
  // 两个页面打开设置时共用发现结果，用户立即点击已有模型选项也会被应用。
  await controller.wait('web');
  assert.equal((await discovering).model?.current, 'gemini');
  assert.deepEqual(await concurrentDiscovery, await discovering);
  assert.equal(state.nativeId, 'native');
  assert.equal((await queuedModel).model?.current, 'alternate');
  await controller.open('web', { kind: 'effort', value: 'medium' });
  assert.deepEqual(state.agyOptionsSelection, { model: 'alternate', effort: 'medium' });
  calls.length = 0;
  assert.equal((await controller.open('web')).effort?.current, 'medium');
  assert.deepEqual(calls, ['session/resume', 'model=alternate', 'thought_level=medium', 'session/close']);
});
