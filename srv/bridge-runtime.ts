// @ts-nocheck

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export function setupBridgeRuntime(deps) {
  const {
    rootDir,
    configDir,
    readCachedJsonConfig,
    writeCachedJsonConfig,
    loadModelConfig,
    getClaudeSelectedTemplate,
    plog,
  } = deps;

  const BRIDGE_RUNTIME_PATH = path.join(configDir, 'bridge-runtime.json');
  const BRIDGE_STATE_PATH = path.join(configDir, 'bridge-state.json');
  const BRIDGE_SCRIPT_PATH = path.join(rootDir, 'lib', 'local-api-bridge.js');
  const CLAUDE_SETTINGS_BACKUP_PATH = path.join(configDir, 'claude-settings-backup.json');
  const BRIDGE_START_TIMEOUT_MS = 5000;
  const CLAUDE_SETTINGS_PATH = path.join(process.env.HOME || process.env.USERPROFILE || '', '.claude', 'settings.json');
  const CLAUDE_JSON_PATH = path.join(process.env.HOME || process.env.USERPROFILE || '', '.claude.json');
  const SETTINGS_API_KEYS = [
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_REASONING_MODEL',
  ];
  const LOCAL_CLAUDE_BRIDGE_BASE_RE = /^http:\/\/127\.0\.0\.1:\d+\/anthropic\/?$/i;

  function cloneJson(value) {
    if (value === undefined) return undefined;
    return JSON.parse(JSON.stringify(value));
  }

  function deleteCachedJsonConfig(filePath) {
    try { fs.unlinkSync(filePath); } catch {}
  }

  function writeJsonAtomic(filePath, value) {
    const tempPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tempPath, JSON.stringify(value, null, 2));
    fs.renameSync(tempPath, filePath);
  }

  function fileContentFingerprint(filePath) {
    try {
      if (!filePath || !fs.existsSync(filePath)) return 'missing';
      const content = fs.readFileSync(filePath);
      return crypto.createHash('sha256').update(content).digest('hex');
    } catch {
      return 'unreadable';
    }
  }

  function readClaudeSettings() {
    try {
      const parsed = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function readClaudeSettingsSnapshot() {
    return {
      exists: fs.existsSync(CLAUDE_SETTINGS_PATH),
      settings: readClaudeSettings(),
    };
  }

  function writeClaudeSettings(settings) {
    try {
      fs.mkdirSync(path.dirname(CLAUDE_SETTINGS_PATH), { recursive: true });
      writeJsonAtomic(CLAUDE_SETTINGS_PATH, settings && typeof settings === 'object' ? settings : {});
    } catch {}
  }

  function deleteClaudeSettingsFile() {
    try { fs.unlinkSync(CLAUDE_SETTINGS_PATH); } catch {}
  }

  function stripManagedClaudeSettingsEnv(env) {
    const cleaned = {};
    for (const [key, value] of Object.entries(env || {})) {
      if (!SETTINGS_API_KEYS.includes(key)) cleaned[key] = value;
    }
    return cleaned;
  }

  function extractManagedClaudeSettingsEnv(env) {
    const managed = {};
    for (const key of SETTINGS_API_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(env || {}, key)) continue;
      const value = env[key];
      if (value === undefined || value === null) continue;
      const normalized = String(value).trim();
      if (normalized) managed[key] = normalized;
    }
    return managed;
  }

  function normalizeBridgeRuntimeUpstream(upstream) {
    if (!upstream || typeof upstream !== 'object') return null;
    const apiKey = String(upstream.apiKey || '');
    const apiBase = String(upstream.apiBase || '').trim();
    if (!apiKey || !apiBase) return null;
    return {
      name: String(upstream.name || '').trim() || 'AI Provider',
      apiKey,
      apiBase,
      kind: upstream.kind === 'anthropic' ? 'anthropic' : 'openai',
      defaultModel: String(upstream.defaultModel || '').trim(),
    };
  }

  function normalizeBridgeRuntimeStore(raw) {
    const runtimes = {};
    const addEntry = (tokenValue, upstreamValue, updatedAtValue = null) => {
      const token = String(tokenValue || '').trim();
      const upstream = normalizeBridgeRuntimeUpstream(upstreamValue);
      if (!token || !upstream) return;
      runtimes[token] = {
        token,
        upstream,
        updatedAt: updatedAtValue ? String(updatedAtValue).trim() : null,
      };
    };

    if (raw && typeof raw === 'object' && raw.runtimes && typeof raw.runtimes === 'object' && !Array.isArray(raw.runtimes)) {
      for (const [token, value] of Object.entries(raw.runtimes)) {
        if (value && typeof value === 'object' && value.upstream) {
          addEntry(value.token || token, value.upstream, value.updatedAt || raw.updatedAt || null);
        } else {
          addEntry(token, value, raw.updatedAt || null);
        }
      }
    }
    if (!Object.keys(runtimes).length) {
      addEntry(raw?.token, raw?.upstream, raw?.updatedAt || null);
    }

    const preferredToken = String(raw?.token || '').trim();
    const token = preferredToken && runtimes[preferredToken] ? preferredToken : (Object.keys(runtimes)[0] || '');
    const current = token ? runtimes[token] : null;

    return {
      version: 2,
      token,
      upstream: current ? cloneJson(current.upstream) : null,
      updatedAt: current?.updatedAt || null,
      runtimes,
    };
  }

  function loadBridgeRuntimeStore() {
    return normalizeBridgeRuntimeStore(readCachedJsonConfig(BRIDGE_RUNTIME_PATH));
  }

  function saveBridgeRuntimeStore(store) {
    const normalized = normalizeBridgeRuntimeStore(store);
    writeCachedJsonConfig(BRIDGE_RUNTIME_PATH, {
      version: normalized.version,
      token: normalized.token || '',
      upstream: normalized.upstream ? cloneJson(normalized.upstream) : null,
      updatedAt: normalized.updatedAt || null,
      runtimes: normalized.runtimes,
    });
  }

  function listBridgeRuntimeTokens() {
    return Object.keys(loadBridgeRuntimeStore().runtimes);
  }

  function getBridgeScriptFingerprint() {
    try {
      const stat = fs.statSync(BRIDGE_SCRIPT_PATH);
      return `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    } catch {
      return '';
    }
  }

  function readBridgeState() {
    try {
      if (!fs.existsSync(BRIDGE_STATE_PATH)) return null;
      const parsed = JSON.parse(fs.readFileSync(BRIDGE_STATE_PATH, 'utf8'));
      if (!parsed || typeof parsed.port !== 'number' || parsed.port <= 0) return null;
      return {
        ...parsed,
        scriptFingerprint: String(parsed.scriptFingerprint || '').trim(),
      };
    } catch {
      return null;
    }
  }

  function isProcessRunning(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  function killProcess(pid, force = false) {
    try {
      process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
      return true;
    } catch {
      return false;
    }
  }

  function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }

  function canReuseBridgeState(state) {
    if (!state?.pid || !state.port || !isProcessRunning(state.pid)) return false;
    const currentFingerprint = getBridgeScriptFingerprint();
    if (!currentFingerprint) return true;
    return !!state.scriptFingerprint && state.scriptFingerprint === currentFingerprint;
  }

  function buildLocalBridgeBaseUrl(port, kind) {
    return `http://127.0.0.1:${port}/${kind}`;
  }

  function ensureLocalBridgeRunning() {
    const existing = readBridgeState();
    if (canReuseBridgeState(existing)) return existing;
    if (existing?.pid && isProcessRunning(existing.pid)) {
      killProcess(existing.pid, true);
      sleepSync(100);
    }
    const child = spawn(process.execPath, [BRIDGE_SCRIPT_PATH], {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        CC_WEB_BRIDGE_RUNTIME_PATH: BRIDGE_RUNTIME_PATH,
        CC_WEB_BRIDGE_STATE_PATH: BRIDGE_STATE_PATH,
      },
    });
    child.unref();
    const start = Date.now();
    while (Date.now() - start < BRIDGE_START_TIMEOUT_MS) {
      const state = readBridgeState();
      if (state?.pid && isProcessRunning(state.pid) && state.port) return state;
      sleepSync(50);
    }
    throw new Error('本地 API 桥接服务启动超时');
  }

  function ensureBridgeRuntimeForTemplate(tpl) {
    const defaultModel = String(tpl.defaultModel || '').trim();
    const upstreamType = tpl.upstreamType === 'anthropic' ? 'anthropic' : 'openai';
    const store = loadBridgeRuntimeStore();
    const existing = Object.values(store.runtimes).find((entry) => entry?.upstream?.name === String(tpl.name || '').trim()) || null;
    const token = existing?.token || crypto.randomBytes(24).toString('hex');
    const updatedAt = new Date().toISOString();
    store.runtimes[token] = {
      token,
      upstream: {
        name: String(tpl.name || '').trim() || 'AI Provider',
        apiKey: String(tpl.apiKey || ''),
        apiBase: String(tpl.apiBase || '').trim(),
        kind: upstreamType,
        defaultModel,
      },
      updatedAt,
    };
    store.token = token;
    store.upstream = cloneJson(store.runtimes[token].upstream);
    store.updatedAt = updatedAt;
    saveBridgeRuntimeStore(store);
    const state = ensureLocalBridgeRunning();
    return {
      token,
      defaultModel,
      anthropicBaseUrl: buildLocalBridgeBaseUrl(state.port, 'anthropic'),
      openaiBaseUrl: buildLocalBridgeBaseUrl(state.port, 'openai'),
    };
  }

  function readClaudeSettingsEnv() {
    const settings = readClaudeSettings();
    return settings?.env && typeof settings.env === 'object' ? settings.env : {};
  }

  function readClaudeSettingsCredentials() {
    const env = readClaudeSettingsEnv();
    const apiKey = String(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || '').trim();
    const apiBase = String(env.ANTHROPIC_BASE_URL || '').trim();
    if (!apiKey || !apiBase) return null;
    return {
      apiKey,
      apiBase,
      defaultModel: String(env.ANTHROPIC_MODEL || env.ANTHROPIC_DEFAULT_OPUS_MODEL || '').trim(),
    };
  }

  function loadClaudeSettingsBackup() {
    const raw = readCachedJsonConfig(CLAUDE_SETTINGS_BACKUP_PATH);
    if (!raw || typeof raw !== 'object') return null;
    if (Number(raw.version) !== 2) {
      clearClaudeSettingsBackup();
      return null;
    }
    return {
      version: 2,
      exists: raw.exists !== false,
      settings: raw.settings && typeof raw.settings === 'object' ? cloneJson(raw.settings) : null,
      capturedAt: String(raw.capturedAt || '').trim() || null,
    };
  }

  function saveClaudeSettingsBackup(snapshot) {
    writeCachedJsonConfig(CLAUDE_SETTINGS_BACKUP_PATH, {
      version: 2,
      exists: !!snapshot?.exists,
      settings: snapshot?.exists && snapshot?.settings && typeof snapshot.settings === 'object'
        ? cloneJson(snapshot.settings)
        : null,
      capturedAt: new Date().toISOString(),
    });
  }

  function clearClaudeSettingsBackup() {
    deleteCachedJsonConfig(CLAUDE_SETTINGS_BACKUP_PATH);
  }

  function buildManagedClaudeSettingsEnv(tpl, bridge) {
    const managedEnv = {};
    const defaultModel = String(tpl?.defaultModel || '').trim();
    const opusModel = String(tpl?.opusModel || defaultModel || '').trim();
    const sonnetModel = String(tpl?.sonnetModel || defaultModel || '').trim();
    const haikuModel = String(tpl?.haikuModel || defaultModel || '').trim();
    if (bridge?.token) managedEnv.ANTHROPIC_API_KEY = String(bridge.token).trim();
    else if (tpl?.apiKey) managedEnv.ANTHROPIC_API_KEY = String(tpl.apiKey).trim();
    if (bridge?.anthropicBaseUrl) managedEnv.ANTHROPIC_BASE_URL = String(bridge.anthropicBaseUrl).trim();
    else if (tpl?.apiBase) managedEnv.ANTHROPIC_BASE_URL = String(tpl.apiBase).trim();
    if (defaultModel) managedEnv.ANTHROPIC_MODEL = defaultModel;
    if (opusModel) managedEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = opusModel;
    if (sonnetModel) managedEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = sonnetModel;
    if (haikuModel) managedEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = haikuModel;
    return managedEnv;
  }

  function managedClaudeSettingsEnvEquals(left, right) {
    const normalizedLeft = extractManagedClaudeSettingsEnv(left);
    const normalizedRight = extractManagedClaudeSettingsEnv(right);
    const keys = new Set([...Object.keys(normalizedLeft), ...Object.keys(normalizedRight)]);
    for (const key of keys) {
      if (String(normalizedLeft[key] || '') !== String(normalizedRight[key] || '')) return false;
    }
    return true;
  }

  function looksLikeManagedClaudeBridgeEnv(env, bridgeTokens) {
    const managedEnv = extractManagedClaudeSettingsEnv(env);
    const tokenSet = new Set(
      Array.isArray(bridgeTokens)
        ? bridgeTokens.map((token) => String(token || '').trim()).filter(Boolean)
        : [String(bridgeTokens || '').trim()].filter(Boolean),
    );
    if (!tokenSet.size) return false;
    return tokenSet.has(String(managedEnv.ANTHROPIC_API_KEY || '').trim())
      && LOCAL_CLAUDE_BRIDGE_BASE_RE.test(String(managedEnv.ANTHROPIC_BASE_URL || ''));
  }

  function ensureClaudeSettingsBackupForCustom(currentSnapshot, nextManagedEnv, bridge) {
    if (loadClaudeSettingsBackup()) return;
    const settings = currentSnapshot?.settings || {};
    const currentManagedEnv = extractManagedClaudeSettingsEnv(settings?.env || {});
    const bridgeTokens = bridge?.token ? [bridge.token] : listBridgeRuntimeTokens();
    const alreadyManaged = managedClaudeSettingsEnvEquals(currentManagedEnv, nextManagedEnv)
      || looksLikeManagedClaudeBridgeEnv(currentManagedEnv, bridgeTokens);
    if (alreadyManaged) return;
    saveClaudeSettingsBackup({ exists: !!currentSnapshot?.exists, settings });
  }

  function applyCustomTemplateToSettings(tpl, existingBridge) {
    let bridge = existingBridge || null;
    if (!bridge) {
      try {
        bridge = ensureBridgeRuntimeForTemplate(tpl);
      } catch {
        bridge = null;
      }
    }
    const currentSnapshot = readClaudeSettingsSnapshot();
    const settings = cloneJson(currentSnapshot.settings) || {};
    const managedEnv = buildManagedClaudeSettingsEnv(tpl, bridge);
    ensureClaudeSettingsBackupForCustom(currentSnapshot, managedEnv, bridge);
    settings.env = {
      ...stripManagedClaudeSettingsEnv(settings.env),
      ...managedEnv,
    };
    writeClaudeSettings(settings);
  }

  function restoreManagedClaudeSettings(previousTemplate = null, options = {}) {
    const backup = loadClaudeSettingsBackup();
    if (!backup && options.onlyIfBackupExists) return false;

    const settings = readClaudeSettings();
    const cleanedEnv = stripManagedClaudeSettingsEnv(settings.env);

    const writeMergedClaudeSettings = (nextSettings) => {
      const normalized = nextSettings && typeof nextSettings === 'object' ? cloneJson(nextSettings) : {};
      const env = normalized?.env && typeof normalized.env === 'object'
        ? Object.fromEntries(Object.entries(normalized.env).filter(([, value]) => value !== undefined && value !== null && String(value).trim()))
        : null;
      if (env && Object.keys(env).length > 0) normalized.env = env;
      else delete normalized.env;
      if (Object.keys(normalized).length > 0) writeClaudeSettings(normalized);
      else deleteClaudeSettingsFile();
    };

    if (backup) {
      const previousManagedEnv = extractManagedClaudeSettingsEnv(backup.settings?.env || {});
      const nextSettings = settings && typeof settings === 'object' ? cloneJson(settings) : {};
      nextSettings.env = {
        ...cleanedEnv,
        ...previousManagedEnv,
      };
      writeMergedClaudeSettings(nextSettings);
      clearClaudeSettingsBackup();
      return true;
    }

    const currentManagedEnv = extractManagedClaudeSettingsEnv(settings.env);
    if (!Object.keys(currentManagedEnv).length || !previousTemplate) return false;
    const fallbackManagedEnv = buildManagedClaudeSettingsEnv(previousTemplate, null);
    const bridgeTokens = listBridgeRuntimeTokens();
    const shouldClear = managedClaudeSettingsEnvEquals(currentManagedEnv, fallbackManagedEnv)
      || looksLikeManagedClaudeBridgeEnv(currentManagedEnv, bridgeTokens);
    if (!shouldClear) return false;
    settings.env = cleanedEnv;
    writeMergedClaudeSettings(settings);
    return true;
  }

  function normalizeRuntimeApiBase(value) {
    return String(value || '').trim().replace(/\/+$/, '');
  }

  function getClaudeRuntimeFingerprint(config = null) {
    const modelConfig = config || loadModelConfig();
    const tpl = getClaudeSelectedTemplate(modelConfig);
    if (tpl) {
      return JSON.stringify({
        runtimeVersion: 3,
        mode: 'custom',
        templateName: String(tpl.name || '').trim(),
        apiBase: normalizeRuntimeApiBase(tpl.apiBase),
        upstreamType: String(tpl.upstreamType === 'anthropic' ? 'anthropic' : 'openai'),
      });
    }
    return JSON.stringify({
      runtimeVersion: 1,
      mode: 'local',
      settingsFingerprint: fileContentFingerprint(CLAUDE_SETTINGS_PATH),
      claudeJsonFingerprint: fileContentFingerprint(CLAUDE_JSON_PATH),
    });
  }

  /**
   * Codex runtime 指纹：只区分本机默认与「会话级原生 Provider 覆盖」。
   * `source` 为已解析的 runtime 来源（见 srv/codex-session-runtime.ts）；缺省按本机默认处理。
   * 全局「Codex 渠道」已移除，因此不再有 template/remote 分支。
   */
  function getCodexRuntimeFingerprint(source) {
    const codexLocalConfigPath = path.join(process.env.HOME || process.env.USERPROFILE || '', '.codex', 'config.toml');
    const codexLocalAuthPath = path.join(process.env.HOME || process.env.USERPROFILE || '', '.codex', 'auth.json');
    const resolved = source && typeof source === 'object' ? source : { mode: 'local' };
    if (resolved.mode === 'native_provider') {
      return JSON.stringify({
        runtimeVersion: 6,
        mode: 'native_provider',
        provider: String(resolved.provider || '').trim(),
        configFingerprint: fileContentFingerprint(codexLocalConfigPath),
        authFingerprint: fileContentFingerprint(codexLocalAuthPath),
      });
    }
    if (resolved.error) return `error:${resolved.error}`;
    return JSON.stringify({
      runtimeVersion: 5,
      mode: 'local',
      configFingerprint: fileContentFingerprint(codexLocalConfigPath),
      authFingerprint: fileContentFingerprint(codexLocalAuthPath),
    });
  }

  function getActiveUnifiedTemplate() {
    const tpl = getClaudeSelectedTemplate(loadModelConfig());
    if (!tpl || !tpl.apiKey || !tpl.apiBase) return null;
    return tpl;
  }

  function initializeBridgeRuntimeOnStartup() {
    try {
      const activeTemplate = getActiveUnifiedTemplate();
      if (activeTemplate) {
        const bridge = ensureBridgeRuntimeForTemplate(activeTemplate);
        applyCustomTemplateToSettings(activeTemplate, bridge);
      } else {
        restoreManagedClaudeSettings(null, { onlyIfBackupExists: true });
      }
    } catch (error) {
      plog('WARN', 'bridge_startup_init_failed', { error: error.message || String(error) });
    }
  }

  return {
    applyCustomTemplateToSettings,
    ensureBridgeRuntimeForTemplate,
    getClaudeRuntimeFingerprint,
    getCodexRuntimeFingerprint,
    initializeBridgeRuntimeOnStartup,
    restoreManagedClaudeSettings,
  };
}
