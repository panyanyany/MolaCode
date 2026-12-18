// @ts-nocheck

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { QUICK_MESSAGE_LIMIT, normalizeQuickMessagesConfig } from './quick-messages';
import { QUICK_MESSAGE_SAVE_VERSION } from '../src/shared/quick-message-protocol';

const LEGACY_QUICK_MESSAGE_LIMIT = 24;

const DEFAULT_DEBUG_SETTINGS = {
  sessionReply: true,
  codexBubble: false,
  renderPerformance: false,
  composerFocus: false,
  sessionFlow: true,
  scroll: true,
};

export function setupSettingsHandlers(deps) {
  const {
    readCachedJsonConfig,
    loadNotifyConfig,
    loadProjectsConfig,
    getCodexProvidersPayload,
    getModelConfigMasked,
    getNotifyConfigMasked,
    handleFetchModelsImpl,
    getModelList,
    loadModelConfig,
    normalizeModelMode,
    normalizeCustomModels,
    normalizeCustomModelLabels,
    normalizeModelTemplates,
    normalizeProjectPathKey,
    promoteProjectToFront,
    setProjectPinned,
    saveNotifyConfig,
    sendNotification,
    writeCachedJsonConfig,
    quickMessagesConfigPath,
    notifyQuickMessagesClientUpgrade,
    debugSettingsConfigPath,
    modelConfigPath,
    projectsConfigPath,
    handleCheckUpdateImpl,
    handleGetTunnelStatusImpl,
    handleInstallCloudflaredImpl,
    handleTunnelStartImpl,
    handleTunnelStopImpl,
    afterSaveModelConfig,
    plog,
    wsSend,
    getAuthenticatedClients,
    deleteSessionsByProject,
  } = deps;
  function loadQuickMessages() {
    const cached = readCachedJsonConfig(quickMessagesConfigPath);
    if (cached && (Array.isArray(cached) || Array.isArray(cached.items))) {
      return normalizeQuickMessagesConfig(cached, QUICK_MESSAGE_LIMIT);
    }
    const defaults = { groups: [], items: [] };
    writeCachedJsonConfig(quickMessagesConfigPath, defaults);
    return defaults;
  }

  function validateFeishuWebhook(rawUrl) {
    try {
      const parsed = new URL(String(rawUrl || '').trim());
      if (parsed.protocol !== 'https:') {
        return { ok: false, error: '飞书 Webhook 必须使用 HTTPS' };
      }
      const host = parsed.hostname.toLowerCase();
      const hostAllowed = host === 'feishu.cn'
        || host.endsWith('.feishu.cn')
        || host === 'larksuite.com'
        || host.endsWith('.larksuite.com');
      if (!hostAllowed) {
        return { ok: false, error: '飞书 Webhook 域名不合法' };
      }
      return { ok: true };
    } catch {
      return { ok: false, error: '飞书 Webhook URL 无效' };
    }
  }

  function mergeSecretField(rawValue, oldValue) {
    const next = String(rawValue || '');
    return next.includes('****') ? String(oldValue || '') : next;
  }

  function handleSaveNotifyConfig(ws, config) {
    if (!config || !config.provider) {
      return wsSend(ws, { type: 'error', message: '无效的通知配置' });
    }
    if (config.provider === 'feishu') {
      const candidateWebhook = String(config.feishu?.webhook || '').trim();
      if (candidateWebhook && !candidateWebhook.includes('****')) {
        const validation = validateFeishuWebhook(candidateWebhook);
        if (!validation.ok) {
          return wsSend(ws, { type: 'error', message: validation.error });
        }
      }
    }
    const current = loadNotifyConfig();
    const next = {
      provider: String(config?.provider || 'off'),
      completionMode: config?.completionMode === 'always' ? 'always' : 'background',
      pushplus: { token: mergeSecretField(config?.pushplus?.token, current?.pushplus?.token) },
      telegram: {
        botToken: mergeSecretField(config?.telegram?.botToken, current?.telegram?.botToken),
        chatId: String(config?.telegram?.chatId || current?.telegram?.chatId || ''),
      },
      serverchan: { sendKey: mergeSecretField(config?.serverchan?.sendKey, current?.serverchan?.sendKey) },
      feishu: { webhook: mergeSecretField(config?.feishu?.webhook, current?.feishu?.webhook) },
      qqbot: { qmsgKey: mergeSecretField(config?.qqbot?.qmsgKey, current?.qqbot?.qmsgKey) },
    };
    saveNotifyConfig(next);
    plog?.('INFO', 'notify_config_saved', { provider: next.provider });
    wsSend(ws, { type: 'notify_config', config: getNotifyConfigMasked() });
    wsSend(ws, { type: 'system_message', message: '通知配置已保存' });
  }

  async function handleTestNotify(ws) {
    const config = loadNotifyConfig();
    const provider = config?.provider || 'off';
    if (provider === 'off') {
      return wsSend(ws, {
        type: 'notify_test_result',
        success: false,
        message: '通知已关闭，无法测试',
      });
    }
    const result = await sendNotification('webcoding 测试通知', '这是一条测试消息，如果你收到了说明通知配置正确。');
    wsSend(ws, {
      type: 'notify_test_result',
      success: !!result?.ok,
      message: result?.ok ? `测试消息已发送（当前 provider: ${provider}）` : `发送失败: ${result?.error || result?.body || '未知错误'}`,
    });
  }

  function handleGetQuickMessages(ws) {
    const config = loadQuickMessages();
    wsSend(ws, { type: 'quick_messages_config', groups: config.groups, items: config.items });
  }

  function handleSaveQuickMessages(ws, payload) {
    // 多保留一条用于判断溢出，避免将截断后的配置写回并广播。
    const next = normalizeQuickMessagesConfig(payload || {}, QUICK_MESSAGE_LIMIT + 1);
    if (next.items.length > QUICK_MESSAGE_LIMIT) {
      wsSend(ws, { type: 'quick_messages_save_error', message: `快捷消息最多保存 ${QUICK_MESSAGE_LIMIT} 条，本次保存未生效` });
      return;
    }
    // 旧页面会先截断收到的完整配置，再整份写回，必须在持久化前拦截。
    if (payload?.saveVersion !== QUICK_MESSAGE_SAVE_VERSION) {
      const current = readCachedJsonConfig(quickMessagesConfigPath);
      const legacyWindow = normalizeQuickMessagesConfig(current, LEGACY_QUICK_MESSAGE_LIMIT + 1);
      if (legacyWindow.items.length > LEGACY_QUICK_MESSAGE_LIMIT) {
        wsSend(ws, { type: 'quick_messages_save_error', message: '快捷消息配置已扩容，请刷新页面后再保存' });
        notifyQuickMessagesClientUpgrade?.(ws);
        return;
      }
    }
    writeCachedJsonConfig(quickMessagesConfigPath, next);
    plog?.('INFO', 'quick_messages_saved', { itemCount: next.items.length, groupCount: next.groups.length });
    const message = { type: 'quick_messages_config', groups: next.groups, items: next.items };
    const clients = typeof getAuthenticatedClients === 'function' ? getAuthenticatedClients() : [ws];
    const recipients = new Set(clients);
    recipients.add(ws);
    // 快捷消息是全局配置，保存后必须同步给所有已认证设备。
    for (const client of recipients) wsSend(client, message);
  }

  function loadDebugSettings() {
    const cached = readCachedJsonConfig(debugSettingsConfigPath);
    const source = cached && typeof cached === 'object' ? cached : {};
    return Object.fromEntries(Object.entries(DEFAULT_DEBUG_SETTINGS).map(([key, fallback]) => [
      key,
      typeof source[key] === 'boolean' ? source[key] : fallback,
    ]));
  }

  function handleGetDebugSettings(ws) {
    wsSend(ws, { type: 'debug_settings_config', settings: loadDebugSettings() });
  }

  function handleSaveDebugSettings(ws, payload) {
    const current = loadDebugSettings();
    const source = payload && typeof payload === 'object' ? payload : {};
    const next = Object.fromEntries(Object.entries(current).map(([key, fallback]) => [
      key,
      typeof source[key] === 'boolean' ? source[key] : fallback,
    ]));
    writeCachedJsonConfig(debugSettingsConfigPath, next);
    plog?.('INFO', 'debug_settings_saved', next);
    const message = { type: 'debug_settings_config', settings: next };
    const clients = typeof getAuthenticatedClients === 'function' ? getAuthenticatedClients() : [ws];
    const recipients = new Set(clients);
    recipients.add(ws);
    for (const client of recipients) wsSend(client, message);
  }

  function handleSaveModelConfig(ws, config) {
    const current = loadModelConfig();
    const currentTemplates = Array.isArray(current?.templates) ? current.templates : [];
    const submittedTemplates = Array.isArray(config?.templates) ? config.templates : currentTemplates;
    const nextTemplates = normalizeModelTemplates(submittedTemplates.map((template) => {
      const name = String(template?.name || '').trim();
      const old = currentTemplates.find((item) => String(item?.name || '').trim() === name) || null;
      return {
        name,
        apiKey: mergeSecretField(template?.apiKey, old?.apiKey),
        apiBase: template?.apiBase,
        upstreamType: template?.upstreamType,
        defaultModel: template?.defaultModel,
        opusModel: template?.opusModel,
        sonnetModel: template?.sonnetModel,
        haikuModel: template?.haikuModel,
      };
    }));
    const nextMode = config?.mode === undefined ? normalizeModelMode(current?.mode) : normalizeModelMode(config.mode);
    const nextActiveTemplateRaw = config?.activeTemplate === undefined
      ? String(current?.activeTemplate || '').trim()
      : String(config.activeTemplate || '').trim();
    const nextActiveTemplate = nextMode === 'custom' && nextTemplates.some((template) => template.name === nextActiveTemplateRaw)
      ? nextActiveTemplateRaw
      : '';
    const currentCustomModels = Array.isArray(current?.customModels) ? current.customModels : [];
    const requestedCustomModels = Array.isArray(config?.customModels)
      ? config.customModels
      : currentCustomModels;
    const requestedLabels = config?.customModelLabels === undefined
      ? (current?.customModelLabels || {})
      : config.customModelLabels;
    const next = {
      mode: nextMode,
      activeTemplate: nextActiveTemplate,
      templates: nextTemplates,
      customModels: normalizeCustomModels(requestedCustomModels),
      customModelLabels: normalizeCustomModelLabels(requestedLabels, requestedCustomModels),
    };
    writeCachedJsonConfig(modelConfigPath, next);
    afterSaveModelConfig?.(current, next);
    const message = { type: 'model_config', config: getModelConfigMasked() };
    const clients = typeof getAuthenticatedClients === 'function' ? getAuthenticatedClients() : [ws];
    const recipients = new Set(clients);
    recipients.add(ws);
    for (const client of recipients) wsSend(client, message);
  }

  function handleSaveProject(ws, msg) {
    const config = loadProjectsConfig();
    const projects = Array.isArray(config.projects) ? [...config.projects] : [];
    const projectId = msg?.id ? String(msg.id) : crypto.randomUUID();
    const projectPath = msg?.path ? normalizeProjectPathKey(msg.path) : '';
    const projectName = String(msg?.name || path.basename(projectPath) || projectPath || 'Project');
    if (!projectPath) {
      return wsSend(ws, { type: 'error', message: 'Project path is required' });
    }
    const nextProject = { id: projectId, name: projectName, path: projectPath };
    const existingIndex = projects.findIndex((project) => String(project.id) === projectId || normalizeProjectPathKey(project.path) === projectPath);
    if (existingIndex >= 0) projects[existingIndex] = { ...projects[existingIndex], ...nextProject };
    else projects.push(nextProject);
    writeCachedJsonConfig(projectsConfigPath, { projects });
    promoteProjectToFront(projectId, projects);
  }

  function handleDeleteProject(ws, msg) {
    const config = loadProjectsConfig();
    const projects = (Array.isArray(config.projects) ? config.projects : []).filter((project) => String(project.id) !== String(msg?.projectId || ''));
    writeCachedJsonConfig(projectsConfigPath, { projects });
    // 会话不得脱离项目存在：删除项目时级联删除其全部会话。
    deleteSessionsByProject?.(msg?.projectId);
    wsSend(ws, { type: 'projects_config', projects });
  }

  function handleRenameProject(ws, msg) {
    const config = loadProjectsConfig();
    const projects = Array.isArray(config.projects) ? [...config.projects] : [];
    const targetId = String(msg?.projectId || '');
    const nextName = String(msg?.name || '').trim();
    if (!targetId || !nextName) return;
    const index = projects.findIndex((project) => String(project.id) === targetId);
    if (index < 0) return;
    projects[index] = { ...projects[index], name: nextName };
    writeCachedJsonConfig(projectsConfigPath, { projects });
    wsSend(ws, { type: 'projects_config', projects });
  }

  function handleMoveProjectToFront(ws, msg) {
    const targetId = String(msg?.projectId || '');
    if (!targetId) return;
    promoteProjectToFront(targetId);
  }

  /** 处理项目置顶/取消置顶请求并同步到所有已认证客户端。 */
  function handleSetProjectPinned(ws, msg) {
    const targetId = String(msg?.projectId || '');
    if (!targetId || typeof msg?.pinned !== 'boolean') return;
    setProjectPinned(targetId, msg.pinned);
  }

  function handleListCwdSuggestions(ws) {
    const home = process.env.HOME || process.env.USERPROFILE || process.cwd();
    wsSend(ws, { type: 'cwd_suggestions', paths: [home, process.cwd()] });
  }

  function handleBrowseDirectory(ws, msg) {
    const targetPath = normalizeProjectPathKey(msg?.path || process.cwd());
    try {
      const dirs = fs.readdirSync(targetPath, { withFileTypes: true })
        .filter((entry) => Boolean(msg?.showHidden) || !entry.name.startsWith('.'))
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(targetPath, entry.name))
        .sort((a, b) => a.localeCompare(b));
      wsSend(ws, {
        type: 'directory_listing',
        path: targetPath,
        dirs,
        parent: path.dirname(targetPath),
      });
    } catch (error) {
      wsSend(ws, {
        type: 'directory_listing',
        path: targetPath,
        dirs: [],
        parent: path.dirname(targetPath),
        error: error?.message || String(error),
      });
    }
  }

  function handleGetTunnelStatus(ws) {
    handleGetTunnelStatusImpl(ws);
  }

  function handleCheckUpdate(ws) {
    handleCheckUpdateImpl(ws);
  }

  function handleInstallCloudflared(ws) {
    handleInstallCloudflaredImpl(ws);
  }

  function handleTunnelStart(ws) {
    handleTunnelStartImpl(ws);
  }

  function handleTunnelStop(ws) {
    handleTunnelStopImpl(ws);
  }

  function handleFetchModels(ws, msg) {
    handleFetchModelsImpl(ws, msg);
  }

  function handleGetModelList(ws) {
    wsSend(ws, {
      type: 'model_list',
      models: getModelList(),
    });
  }

  return {
    handleBrowseDirectory,
    handleCheckUpdate,
    handleDeleteProject,
    handleFetchModels,
    handleGetQuickMessages,
    handleGetDebugSettings,
    handleGetModelList,
    handleGetTunnelStatus,
    handleInstallCloudflared,
    handleListCwdSuggestions,
    handleMoveProjectToFront,
    handleSetProjectPinned,
    handleRenameProject,
    handleSaveModelConfig,
    handleSaveQuickMessages,
    handleSaveDebugSettings,
    handleSaveNotifyConfig,
    handleSaveProject,
    handleTunnelStart,
    handleTunnelStop,
    handleTestNotify,
  };
}
