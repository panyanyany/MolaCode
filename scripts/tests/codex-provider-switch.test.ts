import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAgentRuntime } from '../../lib/agent-runtime.js';
import {
  codexRuntimeSourceSignature,
  resolveCodexSessionRuntimeSource,
} from '../../srv/codex-session-runtime';
import {
  parseCodexNativeProviderConfig,
  readCodexNativeProviderConfig,
} from '../../srv/codex-native-provider';

test('codex native provider config keeps missing and unreadable states distinct', () => {
  const missing = readCodexNativeProviderConfig(join(tmpdir(), `missing-${Date.now()}.toml`));
  assert.equal(missing.exists, false);
  assert.equal(missing.readError, undefined);

  // 目录会触发 readFileSync 的 EISDIR，用作用户无法读取/文件异常的确定性替身。
  const directory = mkdtempSync(join(tmpdir(), 'codex-config-'));
  const unreadable = readCodexNativeProviderConfig(directory);
  assert.equal(unreadable.exists, false);
  assert.equal(unreadable.readError?.code, 'EISDIR');
  assert.match(unreadable.readError?.message || '', /EISDIR|illegal operation on a directory/);
});

test('codex native provider parser reads default and section names', () => {
  const parsed = parseCodexNativeProviderConfig(`
model_provider = "Oneleaf"

[model_providers.Oneleaf]
base_url = "https://oneleaf.example/v1"
env_key = "ONELEAF_API_KEY"

[model_providers."Xcode"]
base_url = "https://xcode.example/v1"
env_key = "XCODE_API_KEY"
`);
  assert.equal(parsed.defaultProvider, 'Oneleaf');
  assert.deepEqual(parsed.providers, ['Oneleaf', 'Xcode']);
  assert.deepEqual(parsed.providerEnvKeys, {
    Oneleaf: 'ONELEAF_API_KEY',
    Xcode: 'XCODE_API_KEY',
  });
});

test('codex native provider parser ignores commented env_key', () => {
  const parsed = parseCodexNativeProviderConfig(`
[model_providers.Oneleaf]
#env_key = "ONELEAF_API_KEY"
`);
  assert.deepEqual(parsed.providerEnvKeys, {});
});

// 全局「Codex 渠道」已移除：没有会话覆盖一律走本机默认，不再有 native_provider/template 全局来源。
test('codex runtime source is local without a session override', () => {
  const session = { id: 's1', agent: 'codex', codexProviderOverride: null };
  assert.deepEqual(resolveCodexSessionRuntimeSource(session, { nativeProviders: ['Xcode'] }), { mode: 'local' });
});

test('codex runtime source follows the session override', () => {
  assert.deepEqual(resolveCodexSessionRuntimeSource(
    { id: 's1', agent: 'codex', codexProviderOverride: 'Xcode' },
    { nativeProviders: ['Xcode'] },
  ), { mode: 'native_provider', provider: 'Xcode' });
});

test('codex native provider runtime only overrides model_provider for a session override', () => {
  const runtime = createAgentRuntime({
    processEnv: {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || '',
      XCODE_API_KEY: 'xcode-secret',
      ONELEAF_API_KEY: 'oneleaf-secret',
    },
    CLAUDE_PATH: 'claude',
    CODEX_PATH: 'codex',
    MODEL_MAP: {},
    loadModelConfig: () => ({}),
    applyCustomTemplateToSettings: () => null,
    getClaudeRuntimeFingerprint: () => '{}',
    getCodexRuntimeFingerprint: () => JSON.stringify({ mode: 'native_provider', provider: 'Xcode' }),
    resolveCodexNativeProviderEnv: () => ({ provider: 'Xcode', envKey: 'XCODE_API_KEY' }),
    resolveCodexSessionRuntimeSource,
    codexRuntimeSourceSignature,
    getProviderDirectory: () => ({ nativeProviders: ['Xcode'] }),
    getRuntimeSessionState: () => ({ entry: null, key: 'codex:test', descriptor: { mode: 'managed' } }),
    getFallbackRuntimeSessionState: () => null,
    getRuntimeSessionId: () => null,
    runtimeFingerprintsCompatible: () => false,
  });

  const spec = runtime.buildCodexSpawnSpec({
    id: 's1',
    agent: 'codex',
    cwd: '/tmp',
    permissionMode: 'default',
    codexProviderOverride: 'Xcode',
  });
  assert.deepEqual(spec.args.slice(0, 4), ['exec', '--json', '--skip-git-repo-check', '-c']);
  assert(spec.args.includes('model_provider="Xcode"'));
  assert(!spec.args.includes('model_providers.openai_compat.base_url=""'));
  assert.equal(spec.env.XCODE_API_KEY, 'xcode-secret');
  assert.equal(spec.env.ONELEAF_API_KEY, undefined);
  assert.deepEqual(spec.appServerArgs, [
    'app-server',
    '--listen',
    'stdio://',
    '-c',
    'model_provider="Xcode"',
  ]);
});

test('codex runtime without override does not inject model_provider', () => {
  const runtime = createAgentRuntime({
    processEnv: { PATH: process.env.PATH || '', HOME: process.env.HOME || '' },
    CLAUDE_PATH: 'claude',
    CODEX_PATH: 'codex',
    MODEL_MAP: {},
    loadModelConfig: () => ({}),
    applyCustomTemplateToSettings: () => null,
    getClaudeRuntimeFingerprint: () => '{}',
    getCodexRuntimeFingerprint: () => JSON.stringify({ mode: 'local' }),
    resolveCodexNativeProviderEnv: () => ({ provider: '', envKey: '' }),
    resolveCodexSessionRuntimeSource,
    codexRuntimeSourceSignature,
    getProviderDirectory: () => ({ nativeProviders: ['Xcode'] }),
    getRuntimeSessionState: () => ({ entry: null, key: 'codex:test', descriptor: { mode: 'local' } }),
    getFallbackRuntimeSessionState: () => null,
    getRuntimeSessionId: () => null,
    runtimeFingerprintsCompatible: () => false,
  });

  const spec = runtime.buildCodexSpawnSpec({ id: 's1', agent: 'codex', cwd: '/tmp', permissionMode: 'default' });
  assert(!spec.args.includes('-c'));
  assert.deepEqual(spec.appServerArgs, ['app-server', '--listen', 'stdio://']);
});

test('codex native provider runtime does not inject missing provider env', () => {
  const missingEvents: any[] = [];
  const runtime = createAgentRuntime({
    plog: (_level, event, data) => missingEvents.push({ event, data }),
    processEnv: { PATH: process.env.PATH || '', HOME: process.env.HOME || '' },
    CLAUDE_PATH: 'claude',
    CODEX_PATH: 'codex',
    MODEL_MAP: {},
    loadModelConfig: () => ({}),
    applyCustomTemplateToSettings: () => null,
    getClaudeRuntimeFingerprint: () => '{}',
    getCodexRuntimeFingerprint: () => JSON.stringify({ mode: 'native_provider', provider: 'Oneleaf' }),
    resolveCodexNativeProviderEnv: () => ({ provider: 'Oneleaf', envKey: 'ONELEAF_API_KEY' }),
    resolveCodexSessionRuntimeSource,
    codexRuntimeSourceSignature,
    getProviderDirectory: () => ({ nativeProviders: ['Oneleaf'] }),
    getRuntimeSessionState: () => ({ entry: null, key: 'codex:test', descriptor: { mode: 'managed' } }),
    getFallbackRuntimeSessionState: () => null,
    getRuntimeSessionId: () => null,
    runtimeFingerprintsCompatible: () => false,
  });

  const spec = runtime.buildCodexSpawnSpec({
    id: 's1',
    agent: 'codex',
    cwd: '/tmp',
    permissionMode: 'default',
    codexProviderOverride: 'Oneleaf',
  });
  assert.equal(spec.env.ONELEAF_API_KEY, undefined);
  assert.deepEqual(missingEvents, [{
    event: 'codex_native_provider_env_missing',
    data: { provider: 'Oneleaf', envKey: 'ONELEAF_API_KEY' },
  }]);
});

test('codex runtime emits a boundary for every turn after the first', () => {
  const messages: any[] = [];
  const runtime = createAgentRuntime({
    wsSend: (_ws, message) => messages.push(message),
  });
  const entry: any = { codexTurnCount: 0, ws: {} };

  runtime.processCodexEvent(entry, { type: 'turn.started', turn_id: 'turn-1' }, 'session-1');
  runtime.processCodexEvent(entry, { type: 'turn.started', turn_id: 'turn-2' }, 'session-1');
  runtime.processCodexEvent(entry, { type: 'turn.started', turn_id: 'turn-3' }, 'session-1');

  assert.equal(entry.codexTurnCount, 3);
  assert.deepEqual(messages, [
    { type: 'codex_turn_boundary', sessionId: 'session-1' },
    { type: 'codex_turn_boundary', sessionId: 'session-1' },
  ]);
});
