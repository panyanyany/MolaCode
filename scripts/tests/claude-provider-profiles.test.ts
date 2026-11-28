import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createAgentRuntime } from '../../lib/agent-runtime.js';
import {
  listClaudeProviderProfileIds,
  readClaudeProviderProfiles,
  resolveClaudeProviderProfileEnv,
} from '../../srv/claude-provider-profiles';

/** 造一个「claude settings 目录」，只包含测试需要的档案文件。 */
function createSettingsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'claude-profiles-'));
  const write = (name: string, value: unknown) =>
    writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));

  write('settings.json', { env: { ANTHROPIC_BASE_URL: 'https://active.example' } });
  write('settings.necoapi.json', {
    env: {
      ANTHROPIC_AUTH_TOKEN: 'sk-neco',
      ANTHROPIC_BASE_URL: 'https://api.sbbbbbbbbb.xyz',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5',
    },
  });
  write('settings.xcode.json', { env: { ANTHROPIC_BASE_URL: 'https://api.xcode.best', ANTHROPIC_AUTH_TOKEN: 'sk-xc' } });
  // 非 provider 档案：项目级本地设置、没有 env 的档案、坏 JSON——都不该出现在菜单里。
  write('settings.local.json', { permissions: { allow: [] } });
  write('settings.noenv.json', { model: 'x' });
  write('settings.broken.json', '{ not json');
  write('settings.number.json', '123');
  write('notes.necoapi.json', { env: { ANTHROPIC_BASE_URL: 'https://ignored.example' } });
  return dir;
}

test('扫描 ~/.claude/settings.<id>.json，只列出真正带 ANTHROPIC_BASE_URL 的档案', () => {
  const dir = createSettingsDir();
  assert.deepEqual(listClaudeProviderProfileIds(dir), ['necoapi', 'xcode']);
  assert.deepEqual(readClaudeProviderProfiles(dir).profiles.map((profile) => profile.baseUrl), [
    'https://api.sbbbbbbbbb.xyz',
    'https://api.xcode.best',
  ]);
  // 活动档 settings.json 不是菜单项（「跟随 Claude 设置」代表它），local 也是保留名。
  assert.equal(listClaudeProviderProfileIds(dir).includes('local'), false);
});

test('目录不存在时返回空列表而不是报错', () => {
  const directory = readClaudeProviderProfiles(join(tmpdir(), 'claude-profiles-does-not-exist-xyz'));
  assert.deepEqual(directory, { profiles: [], readError: null, skipped: [] });
});

test('坏档案记进 skipped 并写出 WARN，不再静默从菜单消失', () => {
  const dir = createSettingsDir();
  const logs: Array<[string, string, any]> = [];
  const directory = readClaudeProviderProfiles(dir, (level, event, payload) => logs.push([level, event, payload]));

  assert.deepEqual(directory.profiles.map((profile) => profile.id), ['necoapi', 'xcode']);
  assert.deepEqual(
    directory.skipped.map((item) => item.file).sort(),
    ['settings.broken.json', 'settings.noenv.json', 'settings.number.json'],
  );
  // reason 是稳定码，detail 才是引擎原文（测试与监控只依赖前者）。
  assert.equal(directory.skipped.find((item) => item.file === 'settings.broken.json')?.reason, 'json_parse_failed');
  assert.match(String(directory.skipped.find((item) => item.file === 'settings.broken.json')?.detail), /JSON/);
  assert.equal(directory.skipped.find((item) => item.file === 'settings.number.json')?.reason, 'not_a_json_object');
  assert.equal(directory.skipped.find((item) => item.file === 'settings.noenv.json')?.reason, 'missing_anthropic_base_url');
  // 保留名（settings.local.json）不算坏档案，不产生噪音。
  assert.equal(directory.skipped.some((item) => item.file === 'settings.local.json'), false);
  assert.equal(logs.filter(([level, event]) => level === 'WARN' && event === 'claude_provider_profile_skipped').length, 3);
});

test('解析选中档案时原样返回 env 块，且不带入其它设置键', () => {
  const dir = createSettingsDir();
  const { env, error } = resolveClaudeProviderProfileEnv('necoapi', dir);

  assert.equal(error, null);
  assert.deepEqual(env, {
    ANTHROPIC_AUTH_TOKEN: 'sk-neco',
    ANTHROPIC_BASE_URL: 'https://api.sbbbbbbbbb.xyz',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5',
  });
  assert.equal(resolveClaudeProviderProfileEnv('', dir).error, null);
});

test('档案缺失 / 名非法 / 缺 base_url 都返回可见错误', () => {
  const dir = createSettingsDir();

  assert.match(String(resolveClaudeProviderProfileEnv('nothere', dir).error), /找不到 Claude Provider 档案/);
  // 路径穿越与非保留名必须被挡在文件名拼接之前。
  assert.match(String(resolveClaudeProviderProfileEnv('../../etc/passwd', dir).error), /档案名非法/);
  assert.match(String(resolveClaudeProviderProfileEnv('local', dir).error), /档案名非法/);
  assert.match(String(resolveClaudeProviderProfileEnv('noenv', dir).error), /里没有 env 配置/);
  assert.match(String(resolveClaudeProviderProfileEnv('broken', dir).error), /无法读取/);
});

/** 构造 claude spawn 所需的最小 runtime 依赖；记录全局模板是否被改写。 */
function createRuntimeForClaude(options: {
  resolveClaudeProviderEnv: (name: string) => { env: Record<string, string>; error: string | null };
}) {
  const appliedTemplates: string[] = [];
  const runtime = createAgentRuntime({
    processEnv: { PATH: process.env.PATH || '', HOME: process.env.HOME || '' },
    CLAUDE_PATH: 'claude',
    MODEL_MAP: {},
    loadModelConfig: () => ({
      mode: 'custom',
      activeTemplate: 'PackyApi',
      templates: [{ name: 'PackyApi', apiBase: 'https://www.packyapi.com', apiKey: 'sk-packy' }],
    }),
    applyCustomTemplateToSettings: (tpl: any) => appliedTemplates.push(String(tpl?.name || '')),
    getClaudeRuntimeFingerprint: () => '{}',
    resolveClaudeProviderEnv: (name: string) => options.resolveClaudeProviderEnv(name),
    getRuntimeSessionState: () => ({ entry: null, key: 'claude:test', descriptor: { mode: 'local' } }),
    getFallbackRuntimeSessionState: () => null,
    getRuntimeSessionId: () => null,
    runtimeFingerprintsCompatible: () => true,
  });
  return { runtime, appliedTemplates };
}

test('会话级档案通过 --settings 生效，且不改写全局 settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-provider-'));
  const settingsPath = join(dir, 'claude-provider-settings.json');
  // 故意传相对路径：claude 在会话 cwd 下运行，必须由运行时解析成绝对路径。
  const relativeSettingsPath = settingsPath.replace(`${process.cwd()}/`, '');
  const { runtime, appliedTemplates } = createRuntimeForClaude({
    resolveClaudeProviderEnv: () => ({
      env: {
        ANTHROPIC_BASE_URL: 'https://api.xcode.best',
        ANTHROPIC_AUTH_TOKEN: 'sk-x',
        ANTHROPIC_API_KEY: 'sk-x',
      },
      error: null,
    }),
  });

  const spec = runtime.buildClaudeSpawnSpec({
    id: 's1',
    agent: 'claude',
    cwd: '/tmp',
    permissionMode: 'default',
    claudeProviderOverride: 'xcode',
  }, { providerSettingsPath: relativeSettingsPath });

  assert.equal(spec.env.ANTHROPIC_BASE_URL, 'https://api.xcode.best');
  const settingsIndex = spec.args.indexOf('--settings');
  assert.equal(spec.args[settingsIndex + 1], settingsPath, '--settings 必须是绝对路径');
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, 'utf8')), {
    env: {
      ANTHROPIC_BASE_URL: 'https://api.xcode.best',
      ANTHROPIC_AUTH_TOKEN: 'sk-x',
      ANTHROPIC_API_KEY: 'sk-x',
    },
  });
  // 含 token 的文件必须 0600。
  assert.equal(statSync(settingsPath).mode & 0o777, 0o600);
  assert.deepEqual(appliedTemplates, [], '会话级档案生效时不应改写全局 ~/.claude/settings.json');
});

test('档案解析失败时返回可见错误，未设置时保持原行为', () => {
  const failed = createRuntimeForClaude({
    resolveClaudeProviderEnv: () => ({ env: {}, error: '找不到 Claude Provider 档案：settings.nothere.json' }),
  });
  const failedSpec = failed.runtime.buildClaudeSpawnSpec({
    id: 's1',
    agent: 'claude',
    cwd: '/tmp',
    permissionMode: 'default',
    claudeProviderOverride: 'nothere',
  });
  assert.match(String(failedSpec.error), /找不到 Claude Provider 档案/);

  const none = createRuntimeForClaude({
    resolveClaudeProviderEnv: () => {
      throw new Error('未设置覆盖时不应调用档案解析');
    },
  });
  const noneSpec = none.runtime.buildClaudeSpawnSpec(
    { id: 's1', agent: 'claude', cwd: '/tmp', permissionMode: 'default' },
    { providerSettingsPath: join(mkdtempSync(join(tmpdir(), 'claude-provider-none-')), 'x.json') },
  );
  assert.deepEqual(none.appliedTemplates, ['PackyApi']);
  assert.equal(noneSpec.args.includes('--settings'), false);
});
