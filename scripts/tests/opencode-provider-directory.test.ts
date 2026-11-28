import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  defaultOpencodeConfigPath,
  readOpencodeProviderDirectory,
} from '../../srv/opencode-provider-directory';
import {
  formatOpencodeModelRef,
  getOpencodeEffortVariants,
  getOpencodeModelVariants,
  getOpencodeProviders,
  listOpencodeModelRefs,
  normalizeOpencodeModelRef,
  resolveOpencodeModelRef,
} from '../../src/shared/opencode-directory';

/** 写入临时 opencode 配置，避免测试依赖真实 ~/.config/opencode。 */
function writeTempConfig(content: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-opencode-'));
  const file = path.join(dir, 'opencode.json');
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return file;
}

test('opencode 配置路径优先 OPENCODE_CONFIG，其次 XDG_CONFIG_HOME', () => {
  assert.equal(
    defaultOpencodeConfigPath({ OPENCODE_CONFIG: '/tmp/custom.json' }, '/home/u'),
    '/tmp/custom.json',
  );
  assert.equal(
    defaultOpencodeConfigPath({ XDG_CONFIG_HOME: '/xdg' }, '/home/u'),
    path.join('/xdg', 'opencode', 'opencode.json'),
  );
  assert.equal(
    defaultOpencodeConfigPath({}, '/home/u'),
    path.join('/home/u', '.config', 'opencode', 'opencode.json'),
  );
});

test('provider 目录只暴露 id、显示名和模型声明顺序', () => {
  const file = writeTempConfig({
    model: 'zai/glm-5.3-flash',
    provider: {
      zai: {
        npm: '@ai-sdk/openai',
        name: 'Z.AI',
        options: { baseURL: 'https://open.bigmodel.cn/api/v1' },
        models: { 'glm-5.3': { name: 'GLM-5.3' }, 'glm-5.3-flash': {}, 'glm-5-turbo': {} },
      },
      deepseek: { name: 'DeepSeek', models: { 'deepseek-flash': {}, 'deepseek-v4-pro': {} } },
    },
  });

  const directory = readOpencodeProviderDirectory(file);
  assert.equal(directory.exists, true);
  assert.equal(directory.readError, null);
  assert.equal(directory.defaultModel, 'zai/glm-5.3-flash');
  assert.deepEqual(getOpencodeProviders(directory).map((provider) => provider.id), ['zai', 'deepseek']);
  assert.deepEqual(getOpencodeProviders(directory)[0].models, ['glm-5.3', 'glm-5.3-flash', 'glm-5-turbo']);
  assert.equal(JSON.stringify(directory).includes('baseURL'), false);
});

test('配置文件缺失按空目录处理，不报读取错误', () => {
  const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-opencode-')), 'nope.json');
  const directory = readOpencodeProviderDirectory(missing);
  assert.equal(directory.exists, false);
  assert.equal(directory.readError, null);
  assert.deepEqual(getOpencodeProviders(directory), []);
});

test('配置损坏时保留 readError，不静默当成空目录', () => {
  const directory = readOpencodeProviderDirectory(writeTempConfig('{ not json'));
  assert.equal(directory.readError !== null, true);
  assert.deepEqual(getOpencodeProviders(directory), []);
});

test('异常 provider 条目被丢弃而不是污染目录', () => {
  const file = writeTempConfig({
    model: '',
    provider: {
      'good-id': { name: 'Good', models: { 'a/b': {}, '': {} } },
      'bad id': { name: 'Bad', models: { ok: {} } },
      'no-models': { name: 'NoModels' },
      'zai': null,
    },
  });

  const providers = getOpencodeProviders(readOpencodeProviderDirectory(file));
  assert.deepEqual(providers.map((provider) => provider.id), ['good-id']);
  assert.deepEqual(providers[0].models, ['a/b']);
  assert.equal(providers[0].name, 'Good');
});

test('listOpencodeModelRefs 输出列表消费端共用的 value/model/desc 投影', () => {
  const file = writeTempConfig({
    model: 'zai/glm-5.3',
    provider: {
      zai: { name: 'Z.AI', models: { 'glm-5.3': {}, 'glm-5.3-flash': {} } },
      'bad id': { name: 'Bad', models: { ok: {} } },
    },
  });

  assert.deepEqual(listOpencodeModelRefs(readOpencodeProviderDirectory(file)), [
    { value: 'zai/glm-5.3', model: 'glm-5.3', providerName: 'Z.AI', desc: 'Z.AI · Provider 模型' },
    { value: 'zai/glm-5.3-flash', model: 'glm-5.3-flash', providerName: 'Z.AI', desc: 'Z.AI · Provider 模型' },
  ]);
});

test('模型引用按第一个斜杠拆分并保留模型内的斜杠', () => {
  assert.deepEqual(normalizeOpencodeModelRef('zai/glm-5.3-flash'), { provider: 'zai', model: 'glm-5.3-flash' });
  assert.deepEqual(normalizeOpencodeModelRef(' openrouter/anthropic/claude '), {
    provider: 'openrouter',
    model: 'anthropic/claude',
  });
  assert.equal(normalizeOpencodeModelRef('glm-5.3-flash'), null);
  assert.equal(normalizeOpencodeModelRef('/glm-5.3'), null);
  assert.equal(normalizeOpencodeModelRef('zai/'), null);
  assert.equal(formatOpencodeModelRef('zai', 'glm-5.3-flash'), 'zai/glm-5.3-flash');
  assert.equal(formatOpencodeModelRef('zai', ''), null);
});

// 思考强度需要知道「该模型声明了哪些 variants」，因此目录投影只保留键名，不暴露 reasoningEffort 等参数值。
test('目录投影收集模型 variants 键名，未声明时为空', () => {
  const file = writeTempConfig({
    model: 'deepseek/deepseek-flash',
    provider: {
      deepseek: {
        name: 'DeepSeek',
        models: {
          'deepseek-flash': {
            name: 'DeepSeek Flash',
            variants: { max: { reasoningEffort: 'max' }, ultra: { reasoningEffort: 'max' } },
          },
          'deepseek-v4-pro': { name: 'DeepSeek V4 Pro' },
        },
      },
    },
  });
  const directory = readOpencodeProviderDirectory(file);
  assert.deepEqual(directory.modelVariants, { 'deepseek/deepseek-flash': ['max', 'ultra'] });
  assert.deepEqual(getOpencodeModelVariants(directory, 'deepseek/deepseek-flash'), ['max', 'ultra']);
  assert.deepEqual(getOpencodeModelVariants(directory, 'deepseek/deepseek-v4-pro'), []);
  assert.deepEqual(getOpencodeModelVariants(directory, 'deepseek/missing'), []);
  // 未指定会话模型时回落到配置默认模型，保证「跟随默认」也能正确判断档位。
  assert.deepEqual(resolveOpencodeModelRef(null, directory), { provider: 'deepseek', model: 'deepseek-flash' });
});

// 回归：variants 的键必须与查询侧同一套清洗规则（非法 provider id 会被丢弃），
// 否则会下发永远匹配不上的键，或泄漏被过滤掉 provider 的配置。
test('非法 provider id 的 variants 不进入投影', () => {
  const file = writeTempConfig({
    provider: {
      'bad id': {
        name: 'Bad',
        models: { 'some-model': { variants: { max: { reasoningEffort: 'max' } } } },
      },
      good: {
        name: 'Good',
        models: { 'ok-model': { variants: { max: { reasoningEffort: 'max' } } } },
      },
    },
  });
  const directory = readOpencodeProviderDirectory(file);
  assert.deepEqual(directory.modelVariants, { 'good/ok-model': ['max'] });
  assert.deepEqual(getOpencodeEffortVariants(directory, 'good/ok-model'), ['max']);
  assert.deepEqual(getOpencodeEffortVariants(directory, 'bad id/some-model'), []);
});
