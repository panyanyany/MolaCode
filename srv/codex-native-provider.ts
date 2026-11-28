// @ts-nocheck

import fs from 'node:fs';
import path from 'node:path';

function defaultCodexConfigPath() {
  return path.join(process.env.HOME || process.env.USERPROFILE || '', '.codex', 'config.toml');
}

function stripTomlComment(line) {
  let quote = '';
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if ((char === '"' || char === "'") && line[index - 1] !== '\\') {
      quote = quote === char ? '' : (quote || char);
      continue;
    }
    if (char === '#' && !quote) return line.slice(0, index);
  }
  return line;
}

function parseTomlStringValue(value) {
  const raw = stripTomlComment(String(value || '')).trim();
  const quoted = raw.match(/^["']([^"']+)["']/);
  if (quoted) return quoted[1].trim();
  const bare = raw.match(/^([^\s,\]}]+)/);
  return bare ? bare[1].trim() : '';
}

function parseProviderSectionName(rawName) {
  const trimmed = String(rawName || '').trim();
  const quoted = trimmed.match(/^["']([^"']+)["']$/);
  if (quoted) return quoted[1].trim();
  return /^[A-Za-z0-9_-]+$/.test(trimmed) ? trimmed : '';
}

function emptyNativeProviderConfig(configPath) {
  return { configPath, exists: false, defaultProvider: '', providers: [], providerEnvKeys: {} };
}

function normalizeReadError(error) {
  return {
    code: error?.code || null,
    message: error?.message || String(error),
    stack: error?.stack || null,
  };
}

export function parseCodexNativeProviderConfig(tomlText = '') {
  const providers = [];
  const providerEnvKeys = {};
  let defaultProvider = '';
  let currentProvider = '';
  for (const line of String(tomlText || '').split(/\r?\n/)) {
    const assignment = line.match(/^\s*model_provider\s*=\s*(.+)$/);
    if (assignment && !defaultProvider) {
      defaultProvider = parseTomlStringValue(assignment[1]);
      continue;
    }

    // 只做名称级解析和 env_key 定向透传；错误示范：不要把 #env_key 当有效配置，也不要复制 Codex 完整 TOML schema。
    const section = line.match(/^\s*\[\s*model_providers\.([^\]]+)\s*\]\s*(?:#.*)?$/);
    if (section) {
      const name = parseProviderSectionName(section[1]);
      currentProvider = name;
      if (name && !providers.includes(name)) providers.push(name);
      continue;
    }

    if (!currentProvider) continue;
    const envKeyAssignment = line.match(/^\s*env_key\s*=\s*(.+)$/);
    if (!envKeyAssignment) continue;
    const envKey = parseTomlStringValue(envKeyAssignment[1]);
    if (envKey) providerEnvKeys[currentProvider] = envKey;
  }
  return { defaultProvider, providers, providerEnvKeys };
}

/**
 * 文件不存在是预期内的“本机没有原生配置”；权限、编码、I/O 等错误必须保留诊断信息。
 * 错误示范：不要把所有 readFileSync 异常都折叠成 exists:false，否则会误导成 Provider 缺失。
 */
export function readCodexNativeProviderConfig(configPath = defaultCodexConfigPath()) {
  try {
    const tomlText = fs.readFileSync(configPath, 'utf8');
    return {
      configPath,
      exists: true,
      ...parseCodexNativeProviderConfig(tomlText),
    };
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return emptyNativeProviderConfig(configPath);
    }
    return {
      ...emptyNativeProviderConfig(configPath),
      readError: normalizeReadError(error),
    };
  }
}

export function listCodexNativeProviders(configPath) {
  const config = readCodexNativeProviderConfig(configPath);
  if (config.readError) throw new Error(`Codex 原生 Provider 配置不可读: ${config.readError.message}`);
  return config.providers;
}

export function readCodexNativeDefaultProvider(configPath) {
  const config = readCodexNativeProviderConfig(configPath);
  if (config.readError) throw new Error(`Codex 原生 Provider 配置不可读: ${config.readError.message}`);
  return config.defaultProvider;
}

export function hasCodexNativeProvider(name, configPath) {
  const wanted = String(name || '').trim();
  if (!wanted) return false;
  return listCodexNativeProviders(configPath).includes(wanted);
}
