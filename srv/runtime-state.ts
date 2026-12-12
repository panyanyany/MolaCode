// @ts-nocheck

import crypto from 'node:crypto';
import { createEmptyRuntimeContexts, ensureRuntimeContextStores } from './runtime-contexts';

export function setupRuntimeState(deps) {
  const { normalizeAgent } = deps;

  function parseRuntimeFingerprint(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  function ensureRuntimeContextStore(session) {
    if (!session || typeof session !== 'object') return createEmptyRuntimeContexts();
    return ensureRuntimeContextStores(session);
  }

  function ensureAgentRuntimeContextStore(session, agent) {
    const contextStore = ensureRuntimeContextStore(session);
    const normalizedAgent = normalizeAgent(agent || session?.agent);
    if (!contextStore[normalizedAgent] || typeof contextStore[normalizedAgent] !== 'object' || Array.isArray(contextStore[normalizedAgent])) {
      contextStore[normalizedAgent] = {};
    }
    return contextStore[normalizedAgent];
  }

  function runtimeFingerprintsCompatible(agent, left, right) {
    const leftText = String(left || '').trim();
    const rightText = String(right || '').trim();
    if (!leftText || !rightText) return false;
    if (leftText === rightText) return true;
    if (normalizeAgent(agent) !== 'codex') return false;
    const leftParsed = parseRuntimeFingerprint(leftText);
    const rightParsed = parseRuntimeFingerprint(rightText);
    if (!leftParsed || !rightParsed) return false;
    const leftMode = String(leftParsed.mode || '').toLowerCase();
    const rightMode = String(rightParsed.mode || '').toLowerCase();
    if (leftMode !== rightMode) return false;
    return leftMode === 'remote' || leftMode === 'local';
  }

  function resolveChannelSource(agent, options = {}) {
    if (agent === 'codex') {
      // 全局「Codex 渠道」已移除：只有会话级原生 Provider 覆盖算 managed，其余均为本机默认。
      return options.codexConfig?.mode === 'native_provider' ? 'managed' : 'local';
    }
    if (agent === 'opencode' || agent === 'genericagent' || agent === 'hermes' || agent === 'relay' || agent === 'agy') return 'local';
    return options.modelConfig?.mode === 'custom' ? 'managed' : 'local';
  }

  function buildChannelDescriptor(session, agent, options = {}) {
    const normalizedAgent = normalizeAgent(agent || session?.agent);
    return {
      mode: resolveChannelSource(normalizedAgent, options),
      agent: normalizedAgent,
      // ACP 在同一原生会话内切换模型，模型选择不能改变原生身份的存储键。
      explicitModel: normalizedAgent === 'agy' ? '' : String(session?.model || ''),
      source: String(options.source || resolveChannelSource(normalizedAgent, options)),
    };
  }

  function buildChannelKey(agent, descriptor) {
    const digest = crypto.createHash('sha1').update(JSON.stringify(descriptor || {})).digest('hex');
    return `${normalizeAgent(agent)}:${digest}`;
  }

  function descriptorsCompatible(agent, currentDescriptor, fallbackDescriptor) {
    const normalizedAgent = normalizeAgent(agent);
    if (normalizedAgent !== 'opencode') return true;
    const currentExplicitModel = String(currentDescriptor?.explicitModel || '').trim();
    const fallbackExplicitModel = String(fallbackDescriptor?.explicitModel || '').trim();
    return currentExplicitModel === fallbackExplicitModel;
  }

  function getRuntimeSessionState(session, options = {}) {
    const agent = normalizeAgent(options.agent || session?.agent);
    if (!session) return { agent, key: null, descriptor: null, entry: null, store: null };
    const store = ensureAgentRuntimeContextStore(session, agent);
    const descriptor = options.channelDescriptor || buildChannelDescriptor(session, agent, options);
    const key = options.channelKey || buildChannelKey(agent, descriptor);
    let entry = store[key] || null;
    if (!entry && !options.create) {
      const legacyRuntimeId = agent === 'codex'
        ? session.codexThreadId
        : agent === 'claude'
          ? session.claudeSessionId
          : null;
      const legacyRuntimeFingerprint = agent === 'codex'
        ? session.codexRuntimeFingerprint
        : agent === 'claude'
          ? session.claudeRuntimeFingerprint
          : null;
      if ((agent === 'claude' || agent === 'codex') && (legacyRuntimeId || legacyRuntimeFingerprint)) {
        entry = {
          runtimeId: legacyRuntimeId ? String(legacyRuntimeId) : null,
          runtimeFingerprint: legacyRuntimeFingerprint ? String(legacyRuntimeFingerprint) : null,
          updatedAt: session.updated || session.created || new Date().toISOString(),
          descriptor: {
            ...descriptor,
            mode: 'legacy',
            source: 'legacy',
            runtimeFingerprintHint: legacyRuntimeFingerprint ? String(legacyRuntimeFingerprint) : '',
          },
        };
      }
    }
    if (!entry && options.create) {
      entry = {
        runtimeId: null,
        runtimeFingerprint: null,
        updatedAt: session.updated || session.created || new Date().toISOString(),
        descriptor,
      };
      store[key] = entry;
    }
    return { agent, key, descriptor, entry, store };
  }

  function setRuntimeSessionState(session, updates = {}, options = {}) {
    if (!session) return null;
    const state = getRuntimeSessionState(session, { ...options, create: true });
    const nextEntry = {
      ...(state.entry || {}),
      runtimeId: Object.prototype.hasOwnProperty.call(updates, 'runtimeId')
        ? (updates.runtimeId ? String(updates.runtimeId) : null)
        : (state.entry?.runtimeId || null),
      runtimeFingerprint: Object.prototype.hasOwnProperty.call(updates, 'runtimeFingerprint')
        ? (updates.runtimeFingerprint ? String(updates.runtimeFingerprint) : null)
        : (state.entry?.runtimeFingerprint || null),
      updatedAt: new Date().toISOString(),
      descriptor: updates.channelDescriptor || state.descriptor,
    };
    state.store[state.key] = nextEntry;
    if (state.agent === 'codex') {
      session.codexThreadId = nextEntry.runtimeId || null;
      session.codexRuntimeFingerprint = nextEntry.runtimeFingerprint || null;
    } else if (state.agent === 'claude') {
      session.claudeSessionId = nextEntry.runtimeId || null;
      session.claudeRuntimeFingerprint = nextEntry.runtimeFingerprint || null;
    }
    return nextEntry;
  }

  function getRuntimeSessionId(session, options = {}) {
    return getRuntimeSessionState(session, options)?.entry?.runtimeId || null;
  }

  function setRuntimeSessionId(session, runtimeId, options = {}) {
    return setRuntimeSessionState(session, { runtimeId }, options);
  }

  function clearRuntimeSessionId(session, options = {}) {
    if (!session) return;
    const agent = normalizeAgent(options.agent || session?.agent);
    const store = ensureAgentRuntimeContextStore(session, agent);
    if (options.currentOnly) {
      const state = getRuntimeSessionState(session, options);
      if (state?.key) delete store[state.key];
    } else {
      session.runtimeContexts[agent] = {};
    }
    // 原生选项只属于被清理的上下文。用户显式选择保留给下一次 session/new。
    if (agent === 'agy') {
      delete session.agyOptionsSnapshot;
      delete session.agyOptionsConfirmedAt;
    } else if (agent === 'codex') {
      session.codexThreadId = null;
      session.codexRuntimeFingerprint = null;
    } else if (agent === 'claude') {
      session.claudeSessionId = null;
      session.claudeRuntimeFingerprint = null;
    }
  }

  function getFallbackRuntimeSessionState(session, options = {}) {
    if (!session) return null;
    const agent = normalizeAgent(options.agent || session?.agent);
    const store = ensureAgentRuntimeContextStore(session, agent);
    const currentState = getRuntimeSessionState(session, options);
    const fallbackKey = Object.keys(store).find((key) => (
      key !== currentState.key
      && store[key]?.runtimeId
      && descriptorsCompatible(agent, currentState?.descriptor, store[key]?.descriptor)
    ));
    if (!fallbackKey) return null;
    return {
      agent,
      key: fallbackKey,
      descriptor: store[fallbackKey]?.descriptor || null,
      entry: store[fallbackKey],
    };
  }

  function getClaudeRuntimeFingerprint(_config = null) {
    return JSON.stringify({ mode: 'local', kind: 'claude' });
  }

  function getCodexRuntimeFingerprint(_config = null) {
    return JSON.stringify({ mode: 'local', kind: 'codex' });
  }

  function applyCustomTemplateToSettings(_tpl, _existingBridge) {
    return null;
  }

  return {
    applyCustomTemplateToSettings,
    clearRuntimeSessionId,
    getClaudeRuntimeFingerprint,
    getCodexRuntimeFingerprint,
    getFallbackRuntimeSessionState,
    getRuntimeSessionId,
    getRuntimeSessionState,
    runtimeFingerprintsCompatible,
    setRuntimeSessionId,
    setRuntimeSessionState,
  };
}
