// @ts-nocheck

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { readCodexNativeProviderConfig } from './codex-native-provider';
import { readClaudeProviderProfiles } from './claude-provider-profiles';

export function setupModelConfig(deps) {
  const {
    codexConfigPath,
    modelConfigPath,
    readCachedJsonConfig,
    writeCachedJsonConfig,
    maskToken,
    plog,
    wsSend,
  } = deps;
  const HTTP_BODY_MAX_BYTES = 2 * 1024 * 1024;
  const DEFAULT_CLAUDE_MODEL_MAP = {
    opus: 'claude-opus-4-6',
    sonnet: 'claude-sonnet-4-6',
    haiku: 'claude-haiku-4-5',
  };
  const CLAUDE_MODEL_MENU_ENTRIES = [
    { alias: 'default', label: '默认（推荐）', desc: '使用默认模型（当前为 Sonnet 4.6）', pricing: '输入/输出 $3 / $15 / 百万 Token' },
    { alias: 'sonnet[1m]', label: 'Sonnet（1M 上下文）', desc: 'Sonnet 4.6，适合长上下文会话', pricing: '输入/输出 $3 / $15 / 百万 Token' },
    { alias: 'opus', label: 'Opus', desc: 'Opus 4.6，复杂任务能力最强', pricing: '输入/输出 $5 / $25 / 百万 Token' },
    { alias: 'opus[1m]', label: 'Opus（1M 上下文）', desc: 'Opus 4.6，支持 1M 上下文，适合复杂任务', pricing: '输入/输出 $5 / $25 / 百万 Token' },
    { alias: 'haiku', label: 'Haiku', desc: 'Haiku 4.5，响应最快，适合快速问答', pricing: '输入/输出 $1 / $5 / 百万 Token' },
  ];
  const currentClaudeSettingsPath = path.join(process.env.HOME || process.env.USERPROFILE || '', '.claude', 'settings.json');

  /**
   * Codex 会话 Provider 目录载荷：全局「Codex 渠道」已移除，这里只提供会话级 Provider 选择、
   * 以及 claude 会话 Provider 选项所需的只读目录（均来自 ~/.codex 与 ~/.claude）。
   */
  function getCodexProvidersPayload() {
    const nativeProviderConfig = readCodexNativeProviderConfig();
    const claudeProviders = readClaudeProviderProfiles(null, plog);
    return {
      nativeProviders: nativeProviderConfig.providers,
      nativeDefaultProvider: nativeProviderConfig.defaultProvider,
      nativeConfigExists: nativeProviderConfig.exists,
      nativeConfigReadError: nativeProviderConfig.readError || null,
      // claude 会话的 Provider 选项来自 ~/.claude/settings.<id>.json，与 codex 的原生目录无关。
      claudeProviders: claudeProviders.profiles.map((profile) => profile.id),
      claudeProvidersReadError: claudeProviders.readError || null,
    };
  }

  /** 只暴露 runtime 和会话校验需要的原生 Provider 目录，不泄漏模板/profile 配置。 */
  function getCodexNativeProviderDirectory() {
    const nativeProviderConfig = readCodexNativeProviderConfig();
    return {
      nativeProviders: nativeProviderConfig.providers,
      readError: nativeProviderConfig.readError || null,
    };
  }

  function loadModelConfig() {
    const cached = readCachedJsonConfig(modelConfigPath);
    if (cached) {
      return {
        ...cached,
        customModels: normalizeCustomModels(cached.customModels),
        customModelLabels: normalizeCustomModelLabels(cached.customModelLabels, cached.customModels),
      };
    }
    const defaults = { mode: 'local', templates: [], activeTemplate: '', customModels: [], customModelLabels: {} };
    writeCachedJsonConfig(modelConfigPath, defaults);
    return defaults;
  }

  function getModelConfigMasked() {
    const config = loadModelConfig();
    return {
      ...config,
      customModels: normalizeCustomModels(config.customModels),
      customModelLabels: normalizeCustomModelLabels(config.customModelLabels, config.customModels),
      templates: Array.isArray(config.templates)
        ? config.templates.map((template) => ({
            ...template,
            apiKey: maskToken(String(template?.apiKey || '')),
          }))
        : [],
    };
  }

  // 全局目录只保存可直接作为模型 ID 使用的字符串，避免脏数据污染所有会话的选择器。
  function normalizeCustomModels(models) {
    if (!Array.isArray(models)) return [];
    const seen = new Set();
    return models
      .filter((model) => typeof model === 'string')
      .map((model) => model.trim())
      .filter((model) => model && model.length <= 200 && !/[\s\u0000-\u001f\u007f]/.test(model))
      .filter((model) => {
        if (seen.has(model)) return false;
        seen.add(model);
        return true;
      });
  }

  // 标签与模型目录一起持久化，保证跨页面和跨设备显示一致。
  function normalizeCustomModelLabels(labels, models) {
    if (!labels || typeof labels !== 'object') return {};
    const validModels = new Set(normalizeCustomModels(models));
    return Object.fromEntries(Object.entries(labels)
      .filter(([modelId, label]) => validModels.has(modelId) && typeof label === 'string')
      .map(([modelId, label]) => [modelId, String(label).trim().slice(0, 100) || modelId]));
  }

  function normalizeModelTemplate(template) {
    const name = String(template?.name || '').trim();
    const apiBase = String(template?.apiBase || '').trim();
    const modelHints = [
      String(template?.defaultModel || '').trim(),
      String(template?.opusModel || '').trim(),
      String(template?.sonnetModel || '').trim(),
      String(template?.haikuModel || '').trim(),
    ].filter(Boolean);
    const combinedHints = `${name}\n${apiBase}\n${modelHints.join('\n')}`.toLowerCase();
    const looksLikeAnthropicProtocol = /(^|\b)claude-|anthropic|messages\b/.test(combinedHints);
    const looksLikeOpenAiProtocol = /(^|\b)(gpt-|o1|o3|o4|openai|responses\b|chat\/completions|\/v1\b)/.test(combinedHints);
    const upstreamType = template?.upstreamType === 'anthropic'
      ? (looksLikeOpenAiProtocol && !looksLikeAnthropicProtocol ? 'openai' : 'anthropic')
      : 'openai';
    return {
      name,
      apiKey: String(template?.apiKey || ''),
      apiBase,
      upstreamType,
      defaultModel: String(template?.defaultModel || '').trim(),
      opusModel: String(template?.opusModel || '').trim(),
      sonnetModel: String(template?.sonnetModel || '').trim(),
      haikuModel: String(template?.haikuModel || '').trim(),
    };
  }

  function normalizeModelTemplates(templates) {
    return Array.isArray(templates)
      ? templates.map(normalizeModelTemplate).filter((template) => template.name)
      : [];
  }

  function normalizeModelMode(mode) {
    return mode === 'custom' ? 'custom' : 'local';
  }

  function selectTemplateByName(templates, templateName) {
    const normalizedName = String(templateName || '').trim();
    if (!normalizedName) return null;
    return (Array.isArray(templates) ? templates : []).find((template) => template.name === normalizedName) || null;
  }

  function pickConfiguredTemplate(templates, preferredName, fallbackName = '') {
    return selectTemplateByName(templates, preferredName)
      || selectTemplateByName(templates, fallbackName)
      || (Array.isArray(templates) ? templates[0] || null : null);
  }

  function getClaudeSelectedTemplate(config = null) {
    const modelConfig = config || loadModelConfig();
    if (!modelConfig || normalizeModelMode(modelConfig.mode) !== 'custom') return null;
    return pickConfiguredTemplate(modelConfig.templates, modelConfig.activeTemplate);
  }

  function readClaudeSettingsEnv() {
    try {
      const parsed = JSON.parse(fs.readFileSync(currentClaudeSettingsPath, 'utf8'));
      return parsed?.env && typeof parsed.env === 'object' ? parsed.env : {};
    } catch {
      return {};
    }
  }

  /**
   * 解析 Codex 启动需要透传的原生 Provider env_key。
   * `source` 是已解析的 runtime 来源（{mode:'native_provider',provider} 或 {mode:'local'}）；
   * 未传时按本机默认 provider 处理。
   */
  function resolveCodexNativeProviderEnv(source = null) {
    const nativeProviderConfig = readCodexNativeProviderConfig();
    if (nativeProviderConfig.readError) {
      throw new Error(`Codex 原生 Provider 配置不可读: ${nativeProviderConfig.readError.message}`);
    }
    const provider = source?.mode === 'native_provider'
      ? source.provider
      : nativeProviderConfig.defaultProvider;
    const envKey = provider ? String(nativeProviderConfig.providerEnvKeys?.[provider] || '').trim() : '';
    return { provider: provider || '', envKey };
  }

  function extractClaudeModelMapFromEnv(env) {
    const map = {};
    if (env?.ANTHROPIC_DEFAULT_OPUS_MODEL) map.opus = String(env.ANTHROPIC_DEFAULT_OPUS_MODEL).trim();
    if (env?.ANTHROPIC_DEFAULT_SONNET_MODEL) map.sonnet = String(env.ANTHROPIC_DEFAULT_SONNET_MODEL).trim();
    if (env?.ANTHROPIC_DEFAULT_HAIKU_MODEL) map.haiku = String(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).trim();
    if (!map.opus && env?.ANTHROPIC_MODEL) map.opus = String(env.ANTHROPIC_MODEL).trim();
    return Object.keys(map).length > 0 ? map : null;
  }

  function loadClaudeLocalModelMap() {
    const settingsMap = extractClaudeModelMapFromEnv(readClaudeSettingsEnv());
    if (settingsMap) return settingsMap;
    try {
      const claudeJsonPath = path.join(process.env.HOME || process.env.USERPROFILE || '', '.claude.json');
      if (fs.existsSync(claudeJsonPath)) {
        const raw = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
        const claudeJsonMap = extractClaudeModelMapFromEnv(raw?.env || {});
        if (claudeJsonMap) return claudeJsonMap;
      }
    } catch {}
    return extractClaudeModelMapFromEnv(process.env || {});
  }

  function getResolvedClaudeModelMap(config = null) {
    const modelConfig = config || loadModelConfig();
    const modelMap = { ...DEFAULT_CLAUDE_MODEL_MAP };
    const tpl = getClaudeSelectedTemplate(modelConfig);
    if (tpl) {
      const defaultModel = String(tpl.defaultModel || '').trim();
      if (tpl.opusModel || defaultModel) modelMap.opus = tpl.opusModel || defaultModel;
      if (tpl.sonnetModel || defaultModel) modelMap.sonnet = tpl.sonnetModel || defaultModel;
      if (tpl.haikuModel || defaultModel) modelMap.haiku = tpl.haikuModel || defaultModel;
      return modelMap;
    }
    const localMap = loadClaudeLocalModelMap();
    if (localMap?.opus) modelMap.opus = localMap.opus;
    if (localMap?.sonnet) modelMap.sonnet = localMap.sonnet;
    if (localMap?.haiku) modelMap.haiku = localMap.haiku;
    return modelMap;
  }

  function normalizeClaudeModelAliasInput(modelInput) {
    const raw = String(modelInput || '').trim();
    const lower = raw.toLowerCase();
    if (lower === 'opus-1m' || lower === 'opus_1m') return 'opus[1m]';
    if (lower === 'sonnet-1m' || lower === 'sonnet_1m') return 'sonnet[1m]';
    return raw;
  }

  function modelShortName(fullModel) {
    if (!fullModel) return null;
    const modelMap = getResolvedClaudeModelMap();
    const normalized = normalizeClaudeModelAliasInput(fullModel);
    const lower = normalized.toLowerCase();
    if (lower === 'opus' || lower === 'sonnet' || lower === 'haiku' || lower === 'opus[1m]' || lower === 'sonnet[1m]') return lower;
    const isOneM = lower.endsWith('[1m]');
    const baseModel = isOneM ? normalized.slice(0, -4) : normalized;
    const baseLower = baseModel.toLowerCase();
    const entry = Object.entries(modelMap).find(([, value]) => String(value || '').toLowerCase() === baseLower);
    return entry ? (isOneM ? `${entry[0]}[1m]` : entry[0]) : null;
  }

  function getClaudeModelMenuLabel(modelOrAlias) {
    if (!modelOrAlias) return null;
    const normalized = normalizeClaudeModelAliasInput(modelOrAlias);
    const lower = normalized.toLowerCase();
    if (lower === 'default') {
      return CLAUDE_MODEL_MENU_ENTRIES.find((entry) => entry.alias === 'default')?.label || '默认';
    }
    const alias = modelShortName(normalized) || normalized;
    const entry = CLAUDE_MODEL_MENU_ENTRIES.find((item) => item.alias.toLowerCase() === String(alias).toLowerCase());
    return entry?.label || null;
  }

  function getClaudeModelMenuEntries() {
    const config = loadModelConfig();
    const modelMap = getResolvedClaudeModelMap(config);
    const useResolvedIds = config.mode === 'custom' && !!config.activeTemplate;
    return CLAUDE_MODEL_MENU_ENTRIES.map((entry) => {
      if (entry.alias === 'default') return { ...entry, value: 'default' };
      const isOneM = entry.alias.endsWith('[1m]');
      const baseAlias = isOneM ? entry.alias.slice(0, -4) : entry.alias;
      let value = entry.alias;
      if (useResolvedIds && modelMap[baseAlias]) {
        value = isOneM ? `${modelMap[baseAlias]}[1m]` : modelMap[baseAlias];
      }
      return { ...entry, value };
    });
  }

  function resolveClaudeModelInput(modelInput) {
    const raw = String(modelInput || '').trim();
    if (!raw) return null;
    const modelMap = getResolvedClaudeModelMap();
    const normalized = normalizeClaudeModelAliasInput(raw);
    const lower = normalized.toLowerCase();
    if (lower === 'default') return { resolvedModel: null, resolvedAlias: 'default' };
    if (lower.endsWith('[1m]')) {
      const baseAlias = lower.slice(0, -4);
      if (modelMap[baseAlias]) {
        return { resolvedModel: `${modelMap[baseAlias]}[1m]`, resolvedAlias: `${baseAlias}[1m]` };
      }
    }
    if (modelMap[lower]) return { resolvedModel: modelMap[lower], resolvedAlias: lower };
    const exactEntry = Object.entries(modelMap).find(([, value]) => String(value || '').toLowerCase() === lower);
    if (exactEntry) return { resolvedModel: exactEntry[1], resolvedAlias: exactEntry[0] };
    const oneMEntry = Object.entries(modelMap).find(([, value]) => `${String(value || '').toLowerCase()}[1m]` === lower);
    if (oneMEntry) return { resolvedModel: `${oneMEntry[1]}[1m]`, resolvedAlias: `${oneMEntry[0]}[1m]` };
    return { resolvedModel: normalized, resolvedAlias: modelShortName(normalized) || normalized };
  }

  // Codex 模型菜单只反映本机默认和当前会话，不能复用 Claude 的全局模板目录。
  async function getCodexModelMenuPayload(session) {
    const currentFull = session?.model || '';
    const entries = [{ value: 'default', label: '默认模型（Codex）', desc: '使用本机 Codex 默认模型' }];
    if (currentFull && currentFull !== 'default') {
      entries.push({ value: currentFull, label: currentFull, desc: '当前会话模型' });
    }
    return { type: 'model_list', agent: 'codex', entries, current: currentFull || 'default', currentFull, source: null };
  }

  function normalizeCodexModelEntries(rawModels) {
    const entries = [];
    for (const raw of Array.isArray(rawModels) ? rawModels : []) {
      const value = String(raw?.slug || raw?.id || raw?.name || raw || '').trim();
      if (!value) continue;
      const visibility = String(raw?.visibility || '').toLowerCase();
      if (visibility && visibility !== 'list') continue;
      const label = String(raw?.display_name || raw?.name || value).trim() || value;
      const desc = String(raw?.description || '').trim() || 'Codex 模型';
      entries.push({
        value,
        label,
        desc,
        priority: Number.isFinite(raw?.priority) ? raw.priority : 999,
      });
    }
    entries.sort((a, b) => (a.priority - b.priority) || a.label.localeCompare(b.label));
    const seen = new Set();
    const deduped = [];
    for (const entry of entries) {
      if (seen.has(entry.value)) continue;
      seen.add(entry.value);
      deduped.push({
        value: entry.value,
        label: entry.label,
        desc: entry.desc,
      });
    }
    return deduped;
  }

  function buildVersionedEndpointUrl(apiBase, endpoint) {
    const base = String(apiBase || '').trim().replace(/\/+$/, '');
    const normalizedEndpoint = String(endpoint || '').trim().replace(/^\/+/, '');
    if (!base) throw new Error('缺少 API Base URL');
    if (!normalizedEndpoint) throw new Error('缺少 API endpoint');
    if (base.toLowerCase().endsWith(`/${normalizedEndpoint.toLowerCase()}`)) return base;
    return /\/v\d+(?:\.\d+)?$/i.test(base) ? `${base}/${normalizedEndpoint}` : `${base}/v1/${normalizedEndpoint}`;
  }

  function buildModelsRequestSpec(apiBase, apiKey, upstreamType = 'openai') {
    const fullUrl = buildVersionedEndpointUrl(apiBase, 'models');
    const headers = upstreamType === 'anthropic'
      ? {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        }
      : {
          Authorization: `Bearer ${apiKey}`,
        };
    return { fullUrl, headers };
  }

  function isTlsHandshakeFailure(error) {
    const text = String(error?.message || error || '').toLowerCase();
    return /eproto|handshake failure|alert handshake failure|protocol version|ssl3_read_bytes|tlsv1 alert protocol version/.test(text);
  }

  function getClaudeFallbackModels() {
    return Array.from(new Set(Object.values(DEFAULT_CLAUDE_MODEL_MAP).filter(Boolean)));
  }

  function resolveMaskedApiKey(msg, agent, base) {
    const inputKey = String(msg?.apiKey || '');
    if (!inputKey.includes('****')) return inputKey;
    if (msg?.templateName) {
      const config = loadModelConfig();
      const saved = Array.isArray(config.templates) ? config.templates : [];
      const template = saved.find((item) => item.name === msg.templateName)
        || saved.find((item) => item.apiBase && String(item.apiBase).replace(/\/+$/, '') === base)
        || null;
      if (template?.apiKey && !String(template.apiKey).includes('****')) {
        return String(template.apiKey);
      }
      return '';
    }
    if (agent === 'codex') {
      // Codex 不再有全局 profile（渠道已移除），掩码密钥无法还原。
      return '';
    }
    const config = loadModelConfig();
    const saved = Array.isArray(config.templates) ? config.templates : [];
    const template = (msg?.templateName && saved.find((item) => item.name === msg.templateName))
      || saved.find((item) => item.apiBase && String(item.apiBase).replace(/\/+$/, '') === base)
      || null;
    if (template?.apiKey && !String(template.apiKey).includes('****')) {
      return String(template.apiKey);
    }
    return '';
  }

  function handleFetchModels(ws, msg) {
    const apiBase = String(msg?.apiBase || '').trim();
    const apiKey = String(msg?.apiKey || '').trim();
    if (!apiBase || !apiKey) {
      wsSend(ws, { type: 'fetch_models_result', success: false, message: '需要填写 API Base 和 API Key' });
      return;
    }
    const agent = msg?.agent === 'codex' ? 'codex' : 'claude';
    const upstreamType = msg?.upstreamType === 'anthropic' ? 'anthropic' : 'openai';
    const base = apiBase.replace(/\/+$/, '');
    let spec;
    try {
      spec = buildModelsRequestSpec(base, apiKey, upstreamType);
    } catch (error) {
      wsSend(ws, { type: 'fetch_models_result', success: false, message: error.message || '无效的 API Base URL' });
      return;
    }

    let parsed;
    try {
      parsed = new URL(spec.fullUrl);
    } catch {
      wsSend(ws, { type: 'fetch_models_result', success: false, message: `无效的 URL: ${spec.fullUrl}` });
      return;
    }

    const realKey = resolveMaskedApiKey(msg, agent, base);
    if (!realKey) {
      wsSend(ws, { type: 'fetch_models_result', success: false, message: 'API Key 已脱敏，请重新输入完整 Key' });
      return;
    }

    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request(parsed, {
      method: 'GET',
      headers: buildModelsRequestSpec(base, realKey, upstreamType).headers,
      timeout: 15000,
    }, (res) => {
      let body = '';
      let bodyBytes = 0;
      res.on('data', (chunk) => {
        bodyBytes += chunk.length;
        if (bodyBytes > HTTP_BODY_MAX_BYTES) {
          req.destroy(new Error('response too large'));
          return;
        }
        body += chunk;
      });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          wsSend(ws, { type: 'fetch_models_result', success: false, message: `HTTP ${res.statusCode}: ${body.slice(0, 200)}` });
          return;
        }
        try {
          const json = JSON.parse(body);
          const models = agent === 'codex'
            ? normalizeCodexModelEntries(json.data || json.models || []).map((entry) => entry.value)
            : (json.data || json.models || [])
              .map((item) => (typeof item === 'string' ? item : item?.id || item?.name || ''))
              .filter(Boolean)
              .sort();
          wsSend(ws, { type: 'fetch_models_result', success: true, models });
        } catch (error) {
          wsSend(ws, { type: 'fetch_models_result', success: false, message: `解析响应失败: ${error.message || String(error)}` });
        }
      });
    });

    req.on('error', (error) => {
      if (agent === 'claude' && upstreamType === 'anthropic' && isTlsHandshakeFailure(error)) {
        const fallbackModels = getClaudeFallbackModels();
        if (fallbackModels.length) {
          wsSend(ws, {
            type: 'fetch_models_result',
            success: true,
            models: fallbackModels,
            fallback: true,
            message: `上游拒绝了当前直连探测，已改用内置 Claude 模型列表（${fallbackModels.length} 个）。这类只面向官方 Claude Code CLI 的服务常会这样；你也可以直接手填模型 ID。`,
          });
          return;
        }
      }
      wsSend(ws, { type: 'fetch_models_result', success: false, message: `请求失败: ${error.message || String(error)}` });
    });
    req.on('timeout', () => {
      req.destroy();
      wsSend(ws, { type: 'fetch_models_result', success: false, message: '请求超时 (15s)' });
    });
    req.end();
  }

  function getModelList() {
    return getResolvedClaudeModelMap();
  }

  return {
    getClaudeModelMenuEntries,
    getClaudeModelMenuLabel,
    getClaudeSelectedTemplate,
    getCodexModelMenuPayload,
    getModelList,
    getCodexProvidersPayload,
    getCodexNativeProviderDirectory,
    getModelConfigMasked,
    handleFetchModels,
    loadModelConfig,
    normalizeCustomModels,
    normalizeCustomModelLabels,
    modelShortName,
    normalizeModelMode,
    normalizeModelTemplates,
    resolveCodexNativeProviderEnv,
    resolveClaudeModelInput,
  };
}
