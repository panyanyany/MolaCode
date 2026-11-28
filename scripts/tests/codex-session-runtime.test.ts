import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import {
  codexRuntimeSourceSignature,
  resolveCodexSessionRuntimeSource,
} from '../../srv/codex-session-runtime';
import { createCodexAppServerManager } from '../../srv/codex-app-server';
import { createAgentRuntime } from '../../lib/agent-runtime';

class FakeProcess extends EventEmitter {
  pid = 1234;
  exitCode = null;
  requests: any[] = [];
  turnCount = 0;
  killed = false;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = {
    write: (raw: string) => {
      const message = JSON.parse(raw);
      this.requests.push(message);
      queueMicrotask(() => this.respond(message));
      return true;
    },
  };

  respond(message: any) {
    if (message.method === 'config/read') {
      this.emitLine({ id: message.id, result: { config: { model: 'fixture-default-model' } } });
      return;
    }
    if (message.method === 'initialize') {
      this.emitLine({ jsonrpc: '2.0', id: message.id, result: { userAgent: 'fake' } });
      return;
    }
    if (message.method === 'thread/start') {
      const threadId = `thread-${this.turnCount + 1}`;
      this.emitLine({ jsonrpc: '2.0', id: message.id, result: { thread: { id: threadId } } });
      return;
    }
    if (message.method === 'turn/start') {
      this.turnCount += 1;
      const turnId = `turn-${this.turnCount}`;
      this.emitLine({ jsonrpc: '2.0', id: message.id, result: { turn: { id: turnId } } });
      this.emitLine({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: turnId } } });
    }
  }

  emitLine(message: any) {
    this.stdout.emit('data', `${JSON.stringify(message)}\n`);
  }

  kill() {
    this.killed = true;
    queueMicrotask(() => this.emit('close', 0, 'SIGTERM'));
  }
}

test('无会话覆盖时 Codex runtime source 固定为本机默认（local）', () => {
  const session = { id: 's1', agent: 'codex', codexProviderOverride: null };
  // 全局「Codex 渠道」已移除：不管目录里有什么，没有会话覆盖就是 local。
  assert.deepEqual(resolveCodexSessionRuntimeSource(session, { nativeProviders: ['A'] }), { mode: 'local' });
  assert.deepEqual(resolveCodexSessionRuntimeSource(session), { mode: 'local' });
});

test('会话覆盖将 runtime source 切到原生 Provider', () => {
  assert.deepEqual(resolveCodexSessionRuntimeSource({
    id: 's1',
    agent: 'codex',
    codexProviderOverride: ' B ',
  }, { nativeProviders: ['B'] }), {
    mode: 'native_provider',
    provider: 'B',
  });
});

test('会话覆盖的原生 Provider 缺失时返回显式错误', () => {
  const resolution = resolveCodexSessionRuntimeSource({
    id: 's1',
    agent: 'codex',
    codexProviderOverride: 'B',
  }, { nativeProviders: ['A'] });

  assert.deepEqual(resolution, { error: '原生 Provider 不存在: B' });
});

test('Codex runtime 缺失 Provider 目录依赖时显式失败', () => {
  const runtime = createAgentRuntime({
    resolveCodexSessionRuntimeSource,
  });

  assert.throws(
    () => runtime.buildCodexSpawnSpec({ id: 's1', agent: 'codex' }),
    /getProviderDirectory/,
  );
});

test('Codex spawn spec 使用会话覆盖的 provider 和 env', () => {
  const fingerprintConfig: any[] = [];
  const runtime = createAgentRuntime({
    processEnv: { PATH: '/bin', HOME: '/home/test', B_API_KEY: 'b-secret' },
    CLAUDE_PATH: 'claude',
    CODEX_PATH: 'codex',
    MODEL_MAP: {},
    loadModelConfig: () => ({}),
    applyCustomTemplateToSettings: () => null,
    getCodexRuntimeFingerprint: (source: any) => {
      fingerprintConfig.push(source);
      return JSON.stringify({ mode: 'native_provider', provider: source.provider });
    },
    resolveCodexNativeProviderEnv: (source: any) => ({
      provider: source.provider,
      envKey: `${String(source.provider).toUpperCase()}_API_KEY`,
    }),
    resolveCodexRuntimeSource: () => ({ mode: 'native_provider', provider: 'A' }),
    resolveCodexSessionRuntimeSource: () => ({ mode: 'native_provider', provider: 'B' }),
    codexRuntimeSourceSignature,
    getProviderDirectory: () => ({ nativeProviders: ['B'] }),
    getRuntimeSessionState: () => ({ entry: null, key: 'codex:test', descriptor: { mode: 'managed' } }),
    getFallbackRuntimeSessionState: () => null,
    getRuntimeSessionId: () => null,
    runtimeFingerprintsCompatible: () => false,
  });

  const spec = runtime.buildCodexSpawnSpec({
    id: 's1',
    agent: 'codex',
    cwd: '/tmp',
    permissionMode: 'yolo',
    codexProviderOverride: 'B',
  });

  assert.equal(spec.providerSignature, codexRuntimeSourceSignature({ mode: 'native_provider', provider: 'B' }));
  assert.ok(spec.args.includes('model_provider="B"'));
  assert.ok(spec.appServerArgs.includes('model_provider="B"'));
  assert.equal(spec.env.B_API_KEY, 'b-secret');
  assert.equal(fingerprintConfig.at(-1).provider, 'B');
});

test('会话覆盖的原生 Provider 消失时报错且不静默回退', () => {
  const runtime = createAgentRuntime({
    processEnv: { PATH: '/bin', HOME: '/home/test' },
    CLAUDE_PATH: 'claude',
    CODEX_PATH: 'codex',
    MODEL_MAP: {},
    loadModelConfig: () => ({}),
    applyCustomTemplateToSettings: () => null,
    getCodexRuntimeFingerprint: () => 'fingerprint',
    resolveCodexNativeProviderEnv: () => null,
    resolveCodexSessionRuntimeSource: () => ({ error: '原生 Provider 不存在: B' }),
    codexRuntimeSourceSignature,
    getProviderDirectory: () => ({ nativeProviders: ['A'] }),
    getProviderDirectory: () => ({ nativeProviders: ['A'] }),
    getRuntimeSessionState: () => ({ entry: null, key: 'codex:test', descriptor: { mode: 'managed' } }),
    getFallbackRuntimeSessionState: () => null,
    getRuntimeSessionId: () => null,
    runtimeFingerprintsCompatible: () => true,
  });

  const spec = runtime.buildCodexSpawnSpec({
    id: 's1',
    agent: 'codex',
    cwd: '/tmp',
    permissionMode: 'yolo',
    codexProviderOverride: 'B',
  });

  assert.match(spec.error, /原生 Provider 不存在/);
  assert.equal(spec.args, undefined);
  assert.equal(spec.appServerArgs, undefined);
});

test('会话覆盖在原生 Provider 配置不可读时报错且不静默回退', () => {
  const result = resolveCodexSessionRuntimeSource(
    { agent: 'codex', codexProviderOverride: 'B' },
    {
      nativeProviders: [],
      readError: { message: 'EACCES: permission denied' },
    },
  );

  assert.match((result as any).error, /配置不可读/);
  assert.match((result as any).error, /EACCES/);
});

test('Codex app-server 在空闲时因 Provider signature 重启', async () => {
  const oldProcess = new FakeProcess();
  const newProcess = new FakeProcess();
  const processes = [oldProcess, newProcess];
  const manager = createCodexAppServerManager({
    codexPath: 'codex',
    spawnProcess: () => processes.shift() || new FakeProviderProcess(),
  });
  const session = { id: 'session-provider', cwd: '/tmp', permissionMode: 'yolo' };

  await manager.startTurn(session, { providerSignature: 'A' }, 'one', 'm1');
  const before = manager.getState(session.id);
  before.turnState.finishTurn('completed');
  await manager.startTurn(session, { providerSignature: 'B' }, 'two', 'm2');

  assert.equal(oldProcess.killed, true);
  assert.equal(manager.getState(session.id).proc, newProcess);
  manager.close(session.id);
});

test('Codex app-server 运行中不因 Provider signature 关闭', async () => {
  const oldProcess = new FakeProcess();
  const manager = createCodexAppServerManager({
    codexPath: 'codex',
    spawnProcess: () => oldProcess,
  });
  const session = { id: 'session-provider-active', cwd: '/tmp', permissionMode: 'yolo' };

  await manager.startTurn(session, { providerSignature: 'A' }, 'one', 'm1');
  manager.startTurn(session, { providerSignature: 'B' }, 'two', 'm2').catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(oldProcess.killed, false);
  manager.close(session.id);
});
