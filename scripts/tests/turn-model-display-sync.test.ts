import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveSessionDisplayModel, resolveStreamingDisplayModel } from '../../src/shared/turn-model';

Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null }, configurable: true });
Object.defineProperty(globalThis, 'location', { value: { protocol: 'http:', host: 'localhost' }, configurable: true });

test('resolveSessionDisplayModel 与 resolveStreamingDisplayModel 优先使用权威 turnModel 与显式 model', () => {
  // 切模型后 snapshot.model 已更新但残留旧 displayModel / activeRuntime.displayModel 时，必须以 model 为真源。
  const switched = {
    model: 'gpt-6.3-astra',
    displayModel: 'gpt-6.2-sol',
    activeRuntime: {
      model: 'gpt-6.2-sol',
      displayModel: 'gpt-6.2-sol',
      defaultModel: 'gpt-6.1-base',
    },
  };
  assert.equal(resolveSessionDisplayModel(switched), 'gpt-6.3-astra');
  assert.equal(resolveStreamingDisplayModel(switched), 'gpt-6.3-astra');

  // 显式 model 为空（切回默认模型）时，按 defaultModel -> activeRuntime.displayModel -> displayModel 回退。
  const defaultMode = {
    model: '',
    displayModel: 'legacy-model',
    activeRuntime: {
      model: '',
      displayModel: 'runtime-display',
      defaultModel: 'claude-sonnet-4-6',
    },
  };
  assert.equal(resolveSessionDisplayModel(defaultMode), 'claude-sonnet-4-6');

  // 服务端权威 turnModel 到达后，流式气泡展示必须无条件以 turnModel 为准。
  const withTurnModel = {
    ...switched,
    turnModel: {
      model: 'gpt-6.3-astra',
      displayModel: 'gpt-6.3-astra（请求模型）',
      modelSource: 'requested' as const,
    },
  };
  assert.equal(resolveStreamingDisplayModel(withTurnModel), 'gpt-6.3-astra（请求模型）');
});

test('cacheSessionSettings 切换模型时同步派生 displayModel 并在空闲态清理旧 turnModel', async () => {
  const { sessionState } = await import('../../src/state');
  const { cacheSessionSettings, cacheSessionSnapshot, normalizeSessionSnapshot } = await import('../../src/session/cache');
  const sessionId = 'test-model-sync-settings';
  sessionState.sessionCache.delete(sessionId);
  try {
    cacheSessionSnapshot(normalizeSessionSnapshot({
      sessionId,
      agent: 'codex',
      model: 'gpt-6.2-sol',
      displayModel: 'gpt-6.2-sol',
      settingsRevision: 1,
      isRunning: false,
      turnModel: {
        model: 'gpt-6.2-sol',
        displayModel: 'gpt-6.2-sol（请求模型）',
        modelSource: 'requested',
      },
      activeRuntime: {
        agent: 'codex',
        model: 'gpt-6.2-sol',
        displayModel: 'gpt-6.2-sol',
        explicitModel: 'gpt-6.2-sol',
        defaultModel: '',
      },
      messages: [],
    }));

    // 模拟工具栏乐观切换为 gpt-6.3-astra（未带 runtime）。
    cacheSessionSettings({
      sessionId,
      agent: 'codex',
      settingsRevision: 2,
      mode: 'yolo',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'medium',
      codexProviderOverride: null,
      claudeProviderOverride: null,
    });

    const cached = sessionState.sessionCache.get(sessionId)?.snapshot;
    assert.ok(cached);
    assert.equal(cached.model, 'gpt-6.3-astra');
    assert.equal(cached.displayModel, 'gpt-6.3-astra');
    assert.equal(cached.activeRuntime?.displayModel, 'gpt-6.3-astra');
    assert.equal(cached.turnModel, undefined);
    assert.equal(resolveStreamingDisplayModel(cached), 'gpt-6.3-astra');
  } finally {
    sessionState.sessionCache.delete(sessionId);
  }
});

test('运行中切换设置不改写当前回合 turnModel，但更新会话级 model 与 displayModel', async () => {
  const { sessionState } = await import('../../src/state');
  const { cacheSessionSettings, cacheSessionSnapshot, normalizeSessionSnapshot } = await import('../../src/session/cache');
  const sessionId = 'test-model-sync-running';
  sessionState.sessionCache.delete(sessionId);
  try {
    cacheSessionSnapshot(normalizeSessionSnapshot({
      sessionId,
      agent: 'codex',
      model: 'gpt-6.2-sol',
      displayModel: 'gpt-6.2-sol',
      settingsRevision: 1,
      isRunning: true,
      turnModel: {
        model: 'gpt-6.2-sol',
        displayModel: 'gpt-6.2-sol（请求模型）',
        modelSource: 'requested',
      },
      messages: [],
    }));

    cacheSessionSettings({
      sessionId,
      agent: 'codex',
      settingsRevision: 2,
      mode: 'yolo',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'medium',
      codexProviderOverride: null,
      claudeProviderOverride: null,
    });

    const cached = sessionState.sessionCache.get(sessionId)?.snapshot;
    assert.ok(cached);
    assert.equal(cached.model, 'gpt-6.3-astra');
    assert.equal(cached.displayModel, 'gpt-6.3-astra');
    assert.equal(cached.turnModel?.model, 'gpt-6.2-sol');
    assert.equal(resolveStreamingDisplayModel(cached), 'gpt-6.2-sol（请求模型）');
  } finally {
    sessionState.sessionCache.delete(sessionId);
  }
});

test('cacheSessionModelChange 切回默认模型时不残留旧显式 displayModel', async () => {
  const { sessionState } = await import('../../src/state');
  const { cacheSessionModelChange, cacheSessionSnapshot, normalizeSessionSnapshot } = await import('../../src/session/cache');
  const sessionId = 'test-model-sync-default';
  sessionState.sessionCache.delete(sessionId);
  try {
    cacheSessionSnapshot(normalizeSessionSnapshot({
      sessionId,
      agent: 'codex',
      model: 'gpt-6.2-sol',
      displayModel: 'gpt-6.2-sol',
      settingsRevision: 1,
      isRunning: false,
      messages: [],
    }));

    cacheSessionModelChange(sessionId, '', {
      activeRuntime: null,
      activeChannelKey: null,
      runtimeCount: 0,
    });

    const cached = sessionState.sessionCache.get(sessionId)?.snapshot;
    assert.ok(cached);
    assert.equal(cached.model, '');
    assert.equal(cached.displayModel, '');
  } finally {
    sessionState.sessionCache.delete(sessionId);
  }
});

test('cacheSessionSnapshot 保留高版本设置时通过统一归约同步 displayModel 与 activeRuntime', async () => {
  const { sessionState } = await import('../../src/state');
  const { cacheSessionSettings, cacheSessionSnapshot, normalizeSessionSnapshot } = await import('../../src/session/cache');
  const sessionId = 'test-model-sync-stale-snapshot';
  sessionState.sessionCache.delete(sessionId);
  try {
    cacheSessionSnapshot(normalizeSessionSnapshot({
      sessionId,
      agent: 'codex',
      model: 'gpt-6.2-sol',
      displayModel: 'gpt-6.2-sol',
      settingsRevision: 1,
      isRunning: false,
      messages: [],
    }));

    // 先通过高版本设置切换到 gpt-6.3-astra。
    cacheSessionSettings({
      sessionId,
      agent: 'codex',
      settingsRevision: 3,
      mode: 'yolo',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'medium',
      codexProviderOverride: null,
      claudeProviderOverride: null,
    });

    // 随后到达一份旧 settingsRevision=1 的快照（仍携带 gpt-6.2-sol 与旧 activeRuntime）。
    cacheSessionSnapshot(normalizeSessionSnapshot({
      sessionId,
      agent: 'codex',
      model: 'gpt-6.2-sol',
      displayModel: 'gpt-6.2-sol',
      settingsRevision: 1,
      isRunning: false,
      turnModel: {
        model: 'gpt-6.2-sol',
        displayModel: 'gpt-6.2-sol（请求模型）',
        modelSource: 'requested',
      },
      activeRuntime: {
        agent: 'codex',
        model: 'gpt-6.2-sol',
        displayModel: 'gpt-6.2-sol',
        explicitModel: 'gpt-6.2-sol',
        defaultModel: '',
      },
      messages: [],
    }));

    const cached = sessionState.sessionCache.get(sessionId)?.snapshot;
    assert.ok(cached);
    assert.equal(cached.settingsRevision, 3);
    assert.equal(cached.model, 'gpt-6.3-astra');
    assert.equal(cached.displayModel, 'gpt-6.3-astra');
    assert.equal(cached.activeRuntime?.displayModel, 'gpt-6.3-astra');
    assert.equal(cached.turnModel, undefined);
  } finally {
    sessionState.sessionCache.delete(sessionId);
  }
});
