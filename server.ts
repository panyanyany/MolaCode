// @ts-nocheck
import { describeDiagnosticFailure } from './src/shared/diagnostic-errors';

import http from 'node:http';
import { resumeAfterServerReady } from './srv/restart-resume-startup';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { handleClientProbe, setupWsHeartbeat, type HeartbeatSocket } from './srv/ws-heartbeat';
import { setupAuth } from './srv/auth';
import { setupHttpHandlers } from './srv/http-handlers';
import { createModelUsageRoutes } from './srv/model-usage-http';
import { createSessionHttpRoutes } from './srv/session-http-routes';
import { createClientDiagnosticsRuntime } from './srv/client-diagnostics-runtime';
import { setupFileHttpRoutes } from './srv/http-file-routes';
import { createGeneratedImageStore } from './srv/generated-images';
import { setupGeneratedImageHttpRoutes } from './srv/http-generated-image-routes';
import { setupModelConfig } from './srv/model-config';
import { setupNotify } from './srv/notify';
import { setupProjects } from './srv/projects';
import { detachSessionView } from './srv/session-view';
import { setupSessions } from './srv/sessions';
import { setupGitHandlers } from './srv/git-handlers';
import { setupImportHandlers } from './srv/import-handlers';
import { setupProcessRunner } from './srv/process-runner';
import { setupRuntimeServices } from './srv/runtime-services';
import { createCodexAppServerManager } from './srv/codex-app-server';
import { setupRuntimeState } from './srv/runtime-state';
import { setupSettingsHandlers } from './srv/settings-handlers';
import { setupBridgeRuntime } from './srv/bridge-runtime';
import { setupTunnel } from './srv/tunnel';
import { setupUpdate } from './srv/update';
import { importRelayReadHistory } from './srv/relay-session-history';
import { setupRelaySessionActions } from './srv/relay-session-actions';
import { createSkillMenu } from './srv/skill-menu-handler';
import { setupWsDispatch } from './srv/ws-dispatch';
import { readOpencodeProviderDirectory } from './srv/opencode-provider-directory';
import { getOpencodeEffortVariants, listOpencodeModelRefs } from './src/shared/opencode-directory';
import { resolveClaudeProviderProfileEnv } from './srv/claude-provider-profiles';
import { setupSessionModel } from './srv/session-model';
import { cleanupApplicationLogs } from './srv/log-cleanup';
import { createSessionDisplayModelResolver } from './srv/session-display-model';
import { createWebSocketServerOptions } from './srv/ws-server-options';
import { normalizeServerAgent } from './srv/agent-registry';
// 导入 Codex 会话级渠道解析函数，供 agent runtime 构建时注入。
import {
  codexRuntimeSourceSignature,
  resolveCodexSessionRuntimeSource,
} from './srv/codex-session-runtime';
import { getVersionedCssAssetVersion } from './srv/css-assets';
import { resolveRuntimeDirs } from './srv/runtime-paths';
import {
  jsonConfigCache,
  authAttemptByIp,
  activeTokens,
  activeProcesses,
  wsSessionMap,
  sessionListCache,
} from './srv/state';

const ROOT_DIR = __dirname;
loadDotEnv(path.join(ROOT_DIR, '.env'));

const PORT = parseInt(process.env.PORT || '8002', 10);
const HOST_ENV = process.env.HOST || '';
const HOST = HOST_ENV && HOST_ENV !== '127.0.0.1' && HOST_ENV !== 'localhost' ? HOST_ENV : '0.0.0.0';
// 外部目录配置在这里一次归一为绝对路径，避免相对路径被跨 cwd 的子进程按错误目录解析。
const { configDir: CONFIG_DIR, sessionsDir: SESSIONS_DIR, logsDir: LOGS_DIR, publicDir: PUBLIC_DIR } =
  resolveRuntimeDirs(ROOT_DIR, process.env);
// resolveRuntimeDirs 已保证 PUBLIC_DIR 为绝对路径，无需再次 path.resolve。
const PUBLIC_ROOT = PUBLIC_DIR;
const DEV_ASSET_RELOAD_ENABLED = process.env.CC_WEB_DEV_ASSET_RELOAD === '1';
const ATTACHMENTS_DIR = path.join(SESSIONS_DIR, '_attachments');
const AUTH_CONFIG_PATH = path.join(CONFIG_DIR, 'auth.json');
const PROJECTS_CONFIG_PATH = path.join(CONFIG_DIR, 'projects.json');
const MODEL_CONFIG_PATH = path.join(CONFIG_DIR, 'model.json');
const NOTIFY_CONFIG_PATH = path.join(CONFIG_DIR, 'notify.json');
const QUICK_MESSAGES_CONFIG_PATH = path.join(CONFIG_DIR, 'quick-messages.json');
const DEBUG_SETTINGS_CONFIG_PATH = path.join(CONFIG_DIR, 'debug-settings.json');
const AGY_OPTIONS_CACHE_PATH = path.join(CONFIG_DIR, 'agy-options-cache.json');
const LOG_FILE = path.join(LOGS_DIR, 'process.log');
const SESSION_EVENT_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const LOG_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const DEV_RELOAD_STYLE_ASSET = 'style.css';
const DEV_RELOAD_META_BAR_ASSET = 'msg-meta-bar.css';

const AUTH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const AUTH_LOCK_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MAX_FAILURES = 5;
const PASSWORD_HASH_BYTES = 64;
const PASSWORD_SALT_BYTES = 16;
const SESSION_LIST_CACHE_TTL_MS = 300;
const INITIAL_HISTORY_COUNT = 12;
const PRELOAD_PREVIEW_MESSAGE_COUNT = 3;
const HISTORY_CHUNK_SIZE = 24;
const HISTORY_CHUNK_BUFFER_LIMIT = 512 * 1024;
const HISTORY_CHUNK_RETRY_MS = 16;
const ATTACHMENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ATTACHMENT_SIZE = 50 * 1024 * 1024;
const MAX_MESSAGE_ATTACHMENTS = 8;
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'X-XSS-Protection': '0',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com; script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; font-src 'self' https://fonts.gstatic.com https://cdnjs.cloudflare.com; frame-ancestors 'none'; base-uri 'none'",
};
const CONTENT_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};

for (const dir of [CONFIG_DIR, SESSIONS_DIR, LOGS_DIR, ATTACHMENTS_DIR]) fs.mkdirSync(dir, { recursive: true });

const authApi = setupAuth({
  authConfigPath: AUTH_CONFIG_PATH,
  authAttemptByIp,
  activeTokens,
  authTokenTtlMs: AUTH_TOKEN_TTL_MS,
  authLockWindowMs: AUTH_LOCK_WINDOW_MS,
  authMaxFailures: AUTH_MAX_FAILURES,
  passwordHashBytes: PASSWORD_HASH_BYTES,
  passwordSaltBytes: PASSWORD_SALT_BYTES,
  readCachedJsonConfig,
  writeCachedJsonConfig,
  plog,
  sendConnectionDebug,
});

const {
  clearAuthFailures,
  getAuthLockState,
  handleAuthMessage,
  handleChangePassword: handlePasswordChangeViaAuth,
  hasActiveToken,
  hasConfiguredPassword,
  hashPassword,
  loadAuthConfig,
  recordAuthFailure,
  rememberActiveToken,
  saveAuthConfig,
  validatePasswordStrength,
  verifyConfiguredPassword,
} = authApi;

let authConfig = loadAuthConfig();
let PASSWORD_HASH = authConfig.passwordHash || '';

const projectApi = setupProjects({
  projectsConfigPath: PROJECTS_CONFIG_PATH,
  readCachedJsonConfig,
  writeCachedJsonConfig,
  broadcastProjectsConfig,
});

const notifyApi = setupNotify({
  notifyConfigPath: NOTIFY_CONFIG_PATH,
  readCachedJsonConfig,
  writeCachedJsonConfig,
  maskToken,
  plog,
});

const modelConfigApi = setupModelConfig({
  modelConfigPath: MODEL_CONFIG_PATH,
  readCachedJsonConfig,
  writeCachedJsonConfig,
  maskToken,
  plog,
  wsSend,
});

const { loadProjectsConfig, ensureProjectForPath, promoteProjectToFront, setProjectPinned } = projectApi;
const { getNotifyConfigMasked, loadNotifyConfig, saveNotifyConfig, sendNotification, shouldSendTaskCompletionNotification } = notifyApi;
const {
  getClaudeModelMenuEntries,
  getClaudeModelMenuLabel,
  getClaudeSelectedTemplate,
  getCodexModelMenuPayload,
  getModelList,
  getCodexProvidersPayload,
  getCodexNativeProviderDirectory,
  getModelConfigMasked,
  handleFetchModels: handleFetchModelsViaModelConfig,
  loadModelConfig,
  modelShortName,
  normalizeModelMode,
  normalizeCustomModels,
  normalizeCustomModelLabels,
  normalizeModelTemplates,
  resolveCodexNativeProviderEnv,
  resolveClaudeModelInput,
} = modelConfigApi;

const sessionDisplayModelApi = createSessionDisplayModelResolver({
  getModelList,
  normalizeAgent,
});
const { buildSessionModelMeta, resolveSessionDisplayModel } = sessionDisplayModelApi;

const gitApi = setupGitHandlers({
  loadSession: (id: string) => loadSession(id),
  loadProjectsConfig,
  plog,
  rootDir: ROOT_DIR,
  wsSend,
});
const { handleGitCommand, handleGetProjectsGitStatus } = gitApi;

const runtimeStateApi = setupRuntimeState({ normalizeAgent });
const bridgeRuntimeApi = setupBridgeRuntime({
  rootDir: ROOT_DIR,
  configDir: CONFIG_DIR,
  readCachedJsonConfig,
  writeCachedJsonConfig,
  loadModelConfig,
  getClaudeSelectedTemplate,
  plog,
});
// OpenCode 目录是只读投影（provider/模型名/variants 键名），不含密钥。
// 统一两个访问器：新增读取点不要再各自 readOpencodeProviderDirectory()，否则改读取策略要满仓搜。
const readOpencodeDirectory = () => readOpencodeProviderDirectory();
// 「实际生效模型」= 会话模型 ?? 配置默认模型，由 shared 层解析；服务端各处只调这一个。
const readOpencodeEffortVariants = (sessionModel: string | null | undefined) => getOpencodeEffortVariants(readOpencodeDirectory(), sessionModel);

const generatedImages = createGeneratedImageStore({ sessionsDir: SESSIONS_DIR,
  codexHome: process.env.CODEX_HOME || path.join(process.env.HOME || process.env.USERPROFILE || '', '.codex'),
  loadSession: (id) => loadSession(id), plog });
const runtimeServices = setupRuntimeServices({
  plog,
  agentRuntime: {
    plog,
    saveGeneratedImage: generatedImages.save,
    processEnv: process.env,
    CLAUDE_PATH: process.env.CLAUDE_PATH || 'claude',
    CODEX_PATH: process.env.CODEX_PATH || 'codex',
    MODEL_MAP: {
      opus: 'claude-opus-4-6',
      sonnet: 'claude-sonnet-4-6',
      haiku: 'claude-haiku-4-5',
    },
    loadModelConfig,
    applyCustomTemplateToSettings: bridgeRuntimeApi.applyCustomTemplateToSettings,
    getClaudeRuntimeFingerprint: bridgeRuntimeApi.getClaudeRuntimeFingerprint,
    // claude 会话级 Provider：直接读 ~/.claude/settings.<id>.json 档案的 env 块，
    // 由子进程 --settings 生效，只作用于本会话。
    resolveClaudeProviderEnv: (profileId: string) => resolveClaudeProviderProfileEnv(profileId),
    getCodexRuntimeFingerprint: bridgeRuntimeApi.getCodexRuntimeFingerprint,
    resolveCodexNativeProviderEnv,
    resolveCodexSessionRuntimeSource,
    codexRuntimeSourceSignature,
    getProviderDirectory: getCodexNativeProviderDirectory,
    wsSend,
    broadcastRelayHistory: (session:any)=>processRunnerApi.broadcastResetSnapshot(session),
    sanitizeToolInput: (_name: string, input: any) => input,
    loadSession: (id: string) => loadSession(id),
    saveSession: (session: any) => saveSession(session),
    getRuntimeSessionState: runtimeStateApi.getRuntimeSessionState,
    getFallbackRuntimeSessionState: runtimeStateApi.getFallbackRuntimeSessionState,
    setRuntimeSessionState: runtimeStateApi.setRuntimeSessionState,
    setRuntimeSessionId: runtimeStateApi.setRuntimeSessionId,
    getRuntimeSessionId: runtimeStateApi.getRuntimeSessionId,
    clearRuntimeSessionId: runtimeStateApi.clearRuntimeSessionId,
    runtimeFingerprintsCompatible: runtimeStateApi.runtimeFingerprintsCompatible,
  },
  codexRollouts: {
    codexSessionsDir: path.join(process.env.HOME || process.env.USERPROFILE || '', '.codex', 'sessions'),
    sessionsDir: SESSIONS_DIR,
    normalizeSession: (session: any) => session,
    broadcastRelayHistory: (session:any)=>processRunnerApi.broadcastResetSnapshot(session),
    sanitizeToolInput: (_name: string, input: any) => input,
  },
  opencodeRuntime: {
    processEnv: process.env,
    OPENCODE_PATH: process.env.OPENCODE_PATH || 'opencode',
    plog,
    wsSend,
    loadSession: (id: string) => loadSession(id),
    saveSession: (session: any) => saveSession(session),
    getRuntimeSessionState: runtimeStateApi.getRuntimeSessionState,
    getFallbackRuntimeSessionState: runtimeStateApi.getFallbackRuntimeSessionState,
    setRuntimeSessionState: runtimeStateApi.setRuntimeSessionState,
    getRuntimeSessionId: runtimeStateApi.getRuntimeSessionId,
    // spawn 前校验已选档位在当前模型上是否真的会生效（opencode 对未知变体静默忽略）。
    getOpencodeEffortVariants: readOpencodeEffortVariants,
  },
  genericAgentRuntime: {
    processEnv: process.env,
    GENERICAGENT_BRIDGE_PATH: process.env.GENERICAGENT_BRIDGE_PATH || './GenericAgent/frontends/genericagent_acp_bridge.py',
    GENERICAGENT_PYTHON: process.env.GENERICAGENT_PYTHON || 'python3',
    loadSession: (id: string) => loadSession(id),
    saveSession: (session: any) => saveSession(session),
    getRuntimeSessionState: runtimeStateApi.getRuntimeSessionState,
    setRuntimeSessionState: runtimeStateApi.setRuntimeSessionState,
    getRuntimeSessionId: runtimeStateApi.getRuntimeSessionId,
  },
  hermesRuntime: {
    processEnv: process.env,
    HERMES_AGENT_ROOT: process.env.HERMES_AGENT_ROOT || './hermes-agent',
    HERMES_PYTHON: process.env.HERMES_PYTHON || '',
    wsSend,
    loadSession: (id: string) => loadSession(id),
    saveSession: (session: any) => saveSession(session),
    getRuntimeSessionState: runtimeStateApi.getRuntimeSessionState,
    setRuntimeSessionState: runtimeStateApi.setRuntimeSessionState,
    getRuntimeSessionId: runtimeStateApi.getRuntimeSessionId,
  },
});
const codexAppServer = createCodexAppServerManager({
  codexPath: process.env.CODEX_PATH || 'codex',
  processEnv: process.env,
  plog,
});

const tunnelApi = setupTunnel({
  configDir: CONFIG_DIR,
  port: PORT,
  wsSend,
});

const updateApi = setupUpdate({
  rootDir: ROOT_DIR,
  wsSend,
});

// settingsApi 早于 sessionApi 创建；级联删除会话靠晚绑定注入，避免重排装配顺序。
let deleteSessionsByProjectImpl: (projectId: unknown) => unknown[] = () => [];

const settingsApi = setupSettingsHandlers({
  readCachedJsonConfig,
  loadNotifyConfig,
  loadProjectsConfig,
  getCodexProvidersPayload,
  getModelConfigMasked,
  getNotifyConfigMasked,
  handleFetchModelsImpl: handleFetchModelsViaModelConfig,
  getModelList,
  loadModelConfig,
  normalizeModelMode,
  normalizeCustomModels,
  normalizeCustomModelLabels,
  normalizeModelTemplates,
  normalizeProjectPathKey,
  promoteProjectToFront,
  setProjectPinned,
  deleteSessionsByProject: (projectId: unknown) => deleteSessionsByProjectImpl(projectId),
  saveNotifyConfig,
  sendNotification,
  writeCachedJsonConfig,
  quickMessagesConfigPath: QUICK_MESSAGES_CONFIG_PATH,
  notifyQuickMessagesClientUpgrade: (ws: any) => {
    wsSend(ws, { type: 'asset_version_changed', name: 'app.next.js', version: getPublicAssetVersion('app.next.js') });
  },
  debugSettingsConfigPath: DEBUG_SETTINGS_CONFIG_PATH,
  modelConfigPath: MODEL_CONFIG_PATH,
  projectsConfigPath: PROJECTS_CONFIG_PATH,
  handleCheckUpdateImpl: updateApi.handleCheckUpdate,
  handleGetTunnelStatusImpl: tunnelApi.handleGetTunnelStatus,
  handleInstallCloudflaredImpl: tunnelApi.handleInstallCloudflared,
  handleTunnelStartImpl: tunnelApi.handleTunnelStart,
  handleTunnelStopImpl: tunnelApi.handleTunnelStop,
  afterSaveModelConfig: (previousConfig: any, nextConfig: any) => {
    const previousTemplate = getClaudeSelectedTemplate(previousConfig);
    if (nextConfig?.mode === 'custom' && nextConfig?.activeTemplate) {
      const tpl = getClaudeSelectedTemplate(nextConfig);
      if (tpl) bridgeRuntimeApi.applyCustomTemplateToSettings(tpl);
    } else {
      bridgeRuntimeApi.restoreManagedClaudeSettings(previousTemplate);
    }
  },
  plog,
  wsSend,
  getAuthenticatedClients: () => Array.from(wss.clients).filter((client: any) => client?.readyState === 1 && client?.isAuthenticated === true),
});

const {
  handleBrowseDirectory,
  handleCheckUpdate,
  handleDeleteProject,
  handleFetchModels,
  handleGetDebugSettings,
  handleGetQuickMessages,
  handleGetModelList,
  handleGetTunnelStatus,
  handleInstallCloudflared,
  handleListCwdSuggestions,
  handleMoveProjectToFront,
  handleSetProjectPinned,
  handleRenameProject,
  handleSaveDebugSettings,
  handleSaveModelConfig,
  handleSaveNotifyConfig,
  handleSaveProject,
  handleSaveQuickMessages,
  handleTunnelStart,
  handleTunnelStop,
  handleTestNotify,
} = settingsApi;

const sessionApi = setupSessions({
  attachmentsDir: ATTACHMENTS_DIR,
  sessionsDir: SESSIONS_DIR,
  rootDir: ROOT_DIR,
  activeProcesses,
  sessionListCache,
  wsSessionMap,
  loadProjectsConfig,
  sessionListCacheTtlMs: SESSION_LIST_CACHE_TTL_MS,
  initialHistoryCount: INITIAL_HISTORY_COUNT,
  preloadPreviewMessageCount: PRELOAD_PREVIEW_MESSAGE_COUNT,
  historyChunkSize: HISTORY_CHUNK_SIZE,
  historyChunkBufferLimit: HISTORY_CHUNK_BUFFER_LIMIT,
  historyChunkRetryMs: HISTORY_CHUNK_RETRY_MS,
  normalizeAgent,
  normalizeProjectPathKey,
  ensureProjectForPath,
  buildSessionModelMeta,
  resolveSessionDisplayModel,
  getCodexNativeProviderDirectory,
  // 思考强度校验需要 OpenCode 模型声明了哪些 variants。
  getOpencodeEffortVariants: readOpencodeEffortVariants,
  // 延迟绑定：sessions 先装配，收到请求时 runner 的统一重置服务已就绪。
  contextReset: { run: (...args) => processRunnerApi.contextReset.run(...args) },
  broadcastResetSnapshot: (session) => processRunnerApi.broadcastResetSnapshot(session),
  getAgySessionOptions: (session: any) => processRunnerApi.getCachedAgyOptions(session),
  getSessionFollowUpQueue: (sessionId: string) => processRunnerApi.getSessionFollowUpQueue(sessionId),
  onSessionDeleted: (sessionId: string) => processRunnerApi.clearSessionFollowUpQueue(sessionId),
  getAuthenticatedClients: () => Array.from(wss.clients).filter((client: any) => client?.readyState === 1 && client?.isAuthenticated === true),
  plog,
  writeJsonAtomic,
  wsSend,
  sendConnectionDebug,
  promoteProjectToFront,
});

const {
  buildSessionRuntimeMeta,
  getSessionAgent,
  handleDeleteSession,
  handleFocusSession,
  handleSessionRead,
  handleLoadSession,
  handlePreloadSession,
  handleRequestSessionHistory,
  handleReplaySessionEvents,
  handleTruncateSessionForEdit,
  handleNewSession,
  handleRenameSession,
  handleSetSessionFlagged,
  handleSetMode,
  handleSetSessionReasoningEffort,
  handleSetSessionProvider,
  invalidateSessionListCache,
  loadSession,
  loadSessionTailWindow,
  resolveSessionToolMessage,
  upsertCheckpointMessage,
  saveSession,
  sendSessionList,
  getSessionListSnapshot,
  buildSessionSnapshot,
  buildSessionMessagesForClient,
  resolveMessageForToolDetails,
  buildSessionPreview,
  sessionModelLabel,
  sessionEventStore,
  sessionStore,
} = sessionApi;

// 晚绑定：settingsApi 已用占位函数引用，这里接上真实实现。
deleteSessionsByProjectImpl = sessionApi.deleteSessionsByProject;

/** 读取事件清理所需的会话元数据（仅查 SQLite sessions 表，免全量反序列化消息体）。 */
function loadSessionsForEventCleanup(): any[] {
  return sessionStore.listSessionRuntimeRefs();
}

const sessionCleanupInterval = setInterval(() => {
  try {
    sessionEventStore.cleanup(loadSessionsForEventCleanup());
  } catch (error) {
    plog('ERROR', 'session_event_cleanup_failed', {
      message: error?.message || String(error),
      stack: error?.stack || null,
    });
  }
}, SESSION_EVENT_CLEANUP_INTERVAL_MS);
const logCleanupInterval = setInterval(() => {
  try { cleanupApplicationLogs(LOGS_DIR); } catch (error) {
    plog('ERROR', 'application_log_cleanup_failed', { message: error?.message || String(error) });
  }
}, LOG_CLEANUP_INTERVAL_MS);

// 启动时立即执行一次，避免历史大日志在首次定时器触发前继续阻塞磁盘。
try {
  sessionEventStore.cleanup(loadSessionsForEventCleanup());
  cleanupApplicationLogs(LOGS_DIR);
} catch (error) {
  plog('ERROR', 'startup_log_cleanup_failed', {
    message: error?.message || String(error),
    stack: error?.stack || null,
  });
}

const sessionModelApi = setupSessionModel({
  buildSessionRuntimeMeta,
  getAuthenticatedClients: () => Array.from(wss.clients).filter((client: any) => client?.readyState === 1 && client?.isAuthenticated === true),
  getSessionAgent,
  loadSession,
  saveSession,
  sendSessionList,
  wsSend,
  sessionEventStore,
  wsSessionMap,
  // 切换模型后要判断已选档位是否仍然有效，避免 opencode 静默忽略不存在的变体。
  getOpencodeEffortVariants: readOpencodeEffortVariants,
});
const { handleSetSessionModel } = sessionModelApi;

const importApi = setupImportHandlers({
  activeProcesses,
  // 回调在请求到达时执行，此时 processRunnerApi 已装配完成。
  isSessionClearing: (id: string) => processRunnerApi.isSessionClearing(id),
  claudeProjectsDir: path.join(process.env.HOME || process.env.USERPROFILE || '', '.claude', 'projects'),
  codexSessionsDir: path.join(process.env.HOME || process.env.USERPROFILE || '', '.codex', 'sessions'),
  sessionsDir: SESSIONS_DIR,
  codexRollouts: runtimeServices.codexRollouts,
  loadSession,
  listSessionRuntimeRefs: () => sessionStore.listSessionRuntimeRefs(),
  saveSession,
  sessionModelLabel,
  getSessionAgent,
  buildSessionRuntimeMeta,
  sendSessionList,
  wsSessionMap,
  wsSend,
  ensureProjectForPath,
});

const {
  handleImportNativeSession,
  handleListNativeSessions,
  handleListCodexSessions,
  handleImportCodexSession,
} = importApi;

const skillMenu = createSkillMenu({
  sessionsDir: SESSIONS_DIR, sessionStore, codexAppServer, wsSend,
  broadcastUsage(update) {
    for (const client of wss.clients) {
      if (client.readyState === 1 && client.isAuthenticated === true) wsSend(client, { type: 'skill_usage', ...update });
    }
  },
});
const processRunnerApi = setupProcessRunner({
  skillMenu,
  initialHistoryCount: INITIAL_HISTORY_COUNT,
  activeProcesses,
  rootDir: ROOT_DIR,
  agyOptionsCachePath: AGY_OPTIONS_CACHE_PATH,
  ensureProjectForPath,
  sessionsDir: SESSIONS_DIR,
  attachmentsDir: ATTACHMENTS_DIR,
  maxMessageAttachments: MAX_MESSAGE_ATTACHMENTS,
  wsSessionMap,
  loadSession,
  saveSession,
  sessionStore,
  upsertCheckpointMessage,
  sendSessionList,
  getSessionListSnapshot,
  getSessionAgent,
  sessionModelLabel,
  buildSessionRuntimeMeta,
  buildSessionModelMeta,
  resolveSessionDisplayModel,
  getAuthenticatedClients: () => Array.from(wss.clients).filter((client: any) => client?.readyState === 1 && client?.isAuthenticated === true),
  getProjects: () => projectApi.loadProjectsConfig().projects || [],
  clearRuntimeSessionId: runtimeStateApi.clearRuntimeSessionId,
  getClaudeModelMenuEntries,
  getClaudeModelMenuLabel,
  getCodexModelMenuPayload,
  // OpenCode 模型条目由这里注入，避免 slash 适配器自己读文件。
  getOpencodeModelRefs: () => listOpencodeModelRefs(readOpencodeDirectory()),
  // `/model` 换模型后按同一规则回退失效档位。
  getOpencodeEffortVariants: readOpencodeEffortVariants,
  getModelList,
  getRuntimeSessionId: runtimeStateApi.getRuntimeSessionId,
  setRuntimeSessionId: runtimeStateApi.setRuntimeSessionId,
  modelShortName,
  resolveClaudeModelInput,
  sendNotification,
  shouldSendTaskCompletionNotification,
  runtime: runtimeServices.runtime,
  codexAppServer,
  plog,
  wsSend,
  sessionEventStore,
});

const {
  addViewer,
  handleAbort,
  handleMessage,
  handleRetryFailedSession,
  handleSteer,
  handleCancelQueuedMessage,
  handleResumeQueuedMessages,
  handleClearQueuedMessages,
  recoverProcesses,
  startProcessMonitor,
} = processRunnerApi;

const httpApi = setupHttpHandlers({
  port: PORT,
  configDir: CONFIG_DIR,
  sessionsDir: SESSIONS_DIR,
  logsDir: LOGS_DIR,
  attachmentsDir: ATTACHMENTS_DIR,
  rootDir: ROOT_DIR,
  attachmentTtlMs: ATTACHMENT_TTL_MS,
  maxAttachmentSize: MAX_ATTACHMENT_SIZE,
  imageMimeTypes: IMAGE_MIME_TYPES,
  hasActiveToken,
  publicRoot: PUBLIC_ROOT,
  contentTypes: CONTENT_TYPES,
  writeHeadWithSecurity,
  plog,
});

const { cleanupExpiredAttachments, getPublicAssetVersion, handleHttpRequest } = httpApi;
// 会话 API 在 server 装配层分流；静态 HTTP handler 不需要理解 session 数据。
const sessionHttpApi = createSessionHttpRoutes({
  initialHistoryCount: INITIAL_HISTORY_COUNT,
  hasActiveToken,
  loadSession,
  loadSessionTailWindow,
  loadExportHistory: sessionApi.loadExportHistory,
  buildSessionSnapshot,
  buildSessionMessagesForClient,
  resolveMessageForToolDetails,
  resolveSessionToolMessage,
  buildSessionPreview,
  plog,
  writeHeadWithSecurity,
});

// 后台定期扫描网站关联的原生会话，页面请求只读汇总结果。
const modelUsageApi = createModelUsageRoutes({
  configDir: CONFIG_DIR, hasActiveToken, writeHeadWithSecurity, listRefs: () => sessionStore.listSessionRuntimeRefs(),
  reportFailure(stage, error) {
    // 仅记录阶段和错误类型，原生命令输出、文件路径与凭据不进入日志。
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const category = error instanceof Error ? error.name : 'UnknownError';
    plog('WARN', 'model_usage_background_failed', {
      stage, category: /^[a-zA-Z]{1,48}$/.test(category) ? category : 'Error',
      code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,47}$/.test(code) ? code : undefined,
    });
  },
  notifyUpdate(update) {
    // 沿用认证客户端列表与统一 wsSend；通知只含资源身份，不广播本地采集数据。
    for (const client of wss.clients) {
      if (client.isAuthenticated === true) wsSend(client, update);
    }
  },
});

// 文件操作复用现有登录与安全响应；文件状态不进入会话同步器。
const fileHttpApi = setupFileHttpRoutes({ hasActiveToken, getProjects: () => loadProjectsConfig().projects || [], writeHeadWithSecurity, plog });
const generatedImageHttpApi = setupGeneratedImageHttpRoutes({ hasActiveToken, read: generatedImages.read, writeHeadWithSecurity, plog });
// 每个服务仅装配一个诊断 broker/store，样本目录不在公开静态资源或会话目录中。
const diagnosticsRuntime = createClientDiagnosticsRuntime({
  directory: path.join(CONFIG_DIR, 'diagnostic-artifacts'), hasActiveToken, writeHeadWithSecurity,
  report: (context, error) => plog(['diagnostic_failed', 'artifact_cleanup_failed', 'target_action_failed', 'transport_failed'].includes(context.code) ? 'ERROR' : 'WARN', 'client_diagnostics_failure', { ...context, ...describeDiagnosticFailure(error) }),
});

function handleRootHttpRequest(req: any, res: any) {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (modelUsageApi.handle(req, res, url)) return;
  if (diagnosticsRuntime.handleHttpRequest(req, res, url)) return;
  if (generatedImageHttpApi.handle(req, res, url)) return;
  if (fileHttpApi.handleFileHttpRequest(req, res, url)) return;
  if (sessionHttpApi.handleSessionHttpRequest(req, res, url)) return;
  handleHttpRequest(req, res);
}

bridgeRuntimeApi.initializeBridgeRuntimeOnStartup();
// 启动即暴露四个运行目录的实际绝对路径，便于线上确认配置是否按预期解析。
plog('INFO', 'runtime_dirs_resolved', {
  configDir: CONFIG_DIR,
  sessionsDir: SESSIONS_DIR,
  logsDir: LOGS_DIR,
  publicDir: PUBLIC_ROOT,
  attachmentsDir: ATTACHMENTS_DIR,
});
cleanupExpiredAttachments();
generatedImages.cleanupExpired();
// 统一按 7 天 TTL 定时清理过期的用户附件与 AI 生成图片，.unref() 避免阻塞优雅退出。
const IMAGE_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
setInterval(() => {
  cleanupExpiredAttachments();
  generatedImages.cleanupExpired();
}, IMAGE_CLEANUP_INTERVAL_MS).unref();

function loadDotEnv(envPath: string): void {
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^([^#=]+)=(.*)$/);
    if (!match) continue;
    const key = match[1].trim();
    let value = String(match[2] || '').trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('\'') && value.endsWith('\''))) {
      value = value.slice(1, -1);
    }
    if (key && !process.env[key]) process.env[key] = value;
  }
}

function cloneJson(value: any): any {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function plog(level: string, event: string, data: any = {}): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...data }) + '\n';
  try {
    fs.appendFileSync(LOG_FILE, line);
  } catch {}
}

function readCachedJsonConfig(filePath: string): any {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    const cached = jsonConfigCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cloneJson(cached.value);
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    jsonConfigCache.set(filePath, { mtimeMs: stat.mtimeMs, value: cloneJson(parsed) });
    return cloneJson(parsed);
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath: string, value: any): void {
  const tempPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tempPath, JSON.stringify(value, null, 2));
  fs.renameSync(tempPath, filePath);
}

function writeCachedJsonConfig(filePath: string, value: any): void {
  writeJsonAtomic(filePath, value);
  try {
    const stat = fs.statSync(filePath);
    jsonConfigCache.set(filePath, { mtimeMs: stat.mtimeMs, value: cloneJson(value) });
  } catch {
    jsonConfigCache.set(filePath, { mtimeMs: null, value: cloneJson(value) });
  }
}

function writeHeadWithSecurity(res: http.ServerResponse, statusCode: number, headers: any = {}): void {
  res.writeHead(statusCode, { ...SECURITY_HEADERS, ...headers });
}

function maskToken(value: string): string {
  if (!value || value.length <= 8) return value ? '****' : '';
  return `${value.slice(0, 4)}****${value.slice(-4)}`;
}

function getWsClientIp(req: http.IncomingMessage): string {
  const forwarded = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req?.socket?.remoteAddress || 'unknown';
}

function sanitizeId(id: string): string {
  return String(id || '').replace(/[^a-zA-Z0-9\-]/g, '');
}

function normalizeAgent(agent: string): string {
  return normalizeServerAgent(agent);
}

function normalizeProjectPathKey(rawPath: string): string {
  return path.resolve(String(rawPath || '').trim());
}

function wsSend(ws: any, data: any): void {
  if (!ws || ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify(data));
  } catch (error: any) {
    plog('WARN', 'ws_send_failed', { type: data?.type || null, error: error?.message || String(error) });
  }
}

function sendConnectionDebug(ws: any, event: string, payload: Record<string, unknown> = {}): void {
  // 服务端只发送结构化调试消息，不依赖浏览器面板实现。
  wsSend(ws, {
    type: 'session_debug',
    group: 'connection-efficiency',
    event: `server:${event}`,
    payload,
  });
}

function getBroadcastAssetVersion(name: string): string {
  if (name === DEV_RELOAD_STYLE_ASSET) return getVersionedCssAssetVersion(path.join(PUBLIC_ROOT, DEV_RELOAD_STYLE_ASSET), PUBLIC_ROOT);
  return getPublicAssetVersion(name);
}

function broadcastPublicAssetVersion(name: string): void {
  const version = getBroadcastAssetVersion(name);
  for (const client of wss.clients) {
    if (client.readyState !== 1 || client.isAuthenticated !== true) continue;
    wsSend(client, { type: 'asset_version_changed', name, version });
  }
}

function broadcastProjectsConfig(projects: any[]): void {
  for (const client of wss.clients) {
    if (client.readyState !== 1 || client.isAuthenticated !== true) continue;
    wsSend(client, { type: 'projects_config', projects });
  }
}

function isAllowedWsOrigin(origin: string, req: http.IncomingMessage): boolean {
  if (!origin) return true;
  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }
  if (!/^https?:$/i.test(parsedOrigin.protocol)) return false;
  const reqHost = String(req?.headers?.host || '').toLowerCase();
  const originHost = String(parsedOrigin.host || '').toLowerCase();
  if (reqHost && originHost === reqHost) return true;
  const allowedHosts = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`]);
  if (HOST && HOST !== '0.0.0.0' && HOST !== '::') allowedHosts.add(`${HOST}:${PORT}`);
  return allowedHosts.has(originHost);
}

function issueToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

function handleChangePassword(ws: any, msg: any): void {
  const next = handlePasswordChangeViaAuth(ws, msg, {
    authConfig,
    passwordHash: PASSWORD_HASH,
    issueToken,
    wsSend,
  });
  authConfig = next.authConfig;
  PASSWORD_HASH = next.passwordHash;
  diagnosticsRuntime.refreshAuthorization();
}

const server = http.createServer((req, res) => handleRootHttpRequest(req, res));

const wss = new WebSocketServer({
  ...createWebSocketServerOptions(
    server,
    (info) => isAllowedWsOrigin(info.origin || info.req?.headers?.origin || '', info.req),
  ),
});
const stopWsHeartbeat = setupWsHeartbeat(wss, plog);

const watchedNextAssetPath = path.join(PUBLIC_ROOT, 'app.next.js');
let watchedNextAssetVersion = getPublicAssetVersion('app.next.js');
const handleNextAssetChange = () => {
  const nextVersion = getPublicAssetVersion('app.next.js');
  if (nextVersion === watchedNextAssetVersion) return;
  watchedNextAssetVersion = nextVersion;
  plog('INFO', 'asset_version_changed', { name: 'app.next.js', version: nextVersion });
  broadcastPublicAssetVersion('app.next.js');
};
fs.watchFile(watchedNextAssetPath, { interval: 1000 }, handleNextAssetChange);

const watchedTailwindAssetPath = path.join(PUBLIC_ROOT, 'tw.css');
let watchedTailwindAssetVersion = getPublicAssetVersion('tw.css');
const handleTailwindAssetChange = () => {
  const nextVersion = getPublicAssetVersion('tw.css');
  if (nextVersion === watchedTailwindAssetVersion) return;
  watchedTailwindAssetVersion = nextVersion;
  plog('INFO', 'asset_version_changed', { name: 'tw.css', version: nextVersion });
  broadcastPublicAssetVersion('tw.css');
};
fs.watchFile(watchedTailwindAssetPath, { interval: 1000 }, handleTailwindAssetChange);

let watchedStyleAssetInterval: ReturnType<typeof setInterval> | null = null;
let watchedMetaBarAssetVersion = getPublicAssetVersion(DEV_RELOAD_META_BAR_ASSET);
const watchedMetaBarAssetPath = path.join(PUBLIC_ROOT, DEV_RELOAD_META_BAR_ASSET);
const handleMetaBarAssetChange = () => {
  const nextVersion = getPublicAssetVersion(DEV_RELOAD_META_BAR_ASSET);
  if (nextVersion === watchedMetaBarAssetVersion) return;
  watchedMetaBarAssetVersion = nextVersion;
  plog('INFO', 'asset_version_changed', { name: DEV_RELOAD_META_BAR_ASSET, version: nextVersion });
  broadcastPublicAssetVersion(DEV_RELOAD_META_BAR_ASSET);
};

if (DEV_ASSET_RELOAD_ENABLED) {
  let watchedStyleAssetVersion = getBroadcastAssetVersion(DEV_RELOAD_STYLE_ASSET);
  watchedStyleAssetInterval = setInterval(() => {
    const nextVersion = getBroadcastAssetVersion(DEV_RELOAD_STYLE_ASSET);
    if (nextVersion === watchedStyleAssetVersion) return;
    watchedStyleAssetVersion = nextVersion;
    plog('INFO', 'asset_version_changed', { name: DEV_RELOAD_STYLE_ASSET, version: nextVersion });
    broadcastPublicAssetVersion(DEV_RELOAD_STYLE_ASSET);
  }, 1000);
  fs.watchFile(watchedMetaBarAssetPath, { interval: 1000 }, handleMetaBarAssetChange);
}

const relaySessionActions = setupRelaySessionActions({loadSession,saveSession,wsSend,getRuntimeSessionState:runtimeStateApi.getRuntimeSessionState,setRuntimeSessionState:runtimeStateApi.setRuntimeSessionState,
  importHistory:(session:any,id:string,events:any[])=>{const changed=importRelayReadHistory(session,id,events,(entry:any,event:any)=>runtimeServices.runtime.processCodexEvent(entry,event,session.id),{live:activeProcesses.has(session.id)});saveSession(session);if(changed)processRunnerApi.broadcastResetSnapshot(session);},
  activeProcesses,isSessionClearing:processRunnerApi.isSessionClearing});
const dispatchWsMessage = setupWsDispatch({
  skillMenu,
  handleDiagnosticMessage: diagnosticsRuntime.handleDiagnosticMessage,
  handleDiagnosticDisconnect: diagnosticsRuntime.handleDiagnosticDisconnect,
  handleRelaySessionAction:relaySessionActions.handleRelaySessionAction,
  isSessionClearing: processRunnerApi.isSessionClearing,
  isProjectClearing: (projectId: string) => sessionStore.listSessionIdsByProject(String(projectId || ''))
    .some((id) => processRunnerApi.isSessionClearing(id)),
  getCodexProvidersPayload,
  // OpenCode 目录是只读投影，不含密钥，可以直接下发。
  getOpencodeProviderDirectory: readOpencodeDirectory,
  getModelConfigMasked,
  getNotifyConfigMasked,
  handleBrowseDirectory,
  handleChangePassword,
  handleCheckUpdate,
  handleDeleteProject,
  handleDeleteSession,
  handleFetchModels,
  handleGetDebugSettings,
  handleGetQuickMessages,
  handleGetModelList,
  handleGetTunnelStatus,
  handleInstallCloudflared,
  handleGetProjectsGitStatus,
  handleGitCommand,
  handleFocusSession,
  handleSessionRead,
  handleImportCodexSession,
  handleImportNativeSession,
  handleListCodexSessions,
  handleListCwdSuggestions,
  handleListNativeSessions,
  handleLoadSession,
  handlePreloadSession,
  handleMessage,
  handleSteer,
  handleCancelQueuedMessage,
  handleResumeQueuedMessages,
  handleClearQueuedMessages,
  handleMoveProjectToFront,
  handleSetProjectPinned,
  handleGetAgyPermissions: processRunnerApi.handleGetAgyPermissions,
  handleAnswerAgyPermission: processRunnerApi.handleAnswerAgyPermission,
  handleGetUserInput: processRunnerApi.handleGetUserInput,
  handleAgySettings: processRunnerApi.handleAgySettings,
  handleSessionSettings: processRunnerApi.handleSessionSettings,
  handleAnswerUserInput: processRunnerApi.handleAnswerUserInput,
  handleStopUserInput: processRunnerApi.handleStopUserInput,
  handleRetryFailedSession,
  handleRequestSessionHistory,
  handleReplaySessionEvents,
  handleTruncateSessionForEdit,
  handleAbort,
  handleNewSession,
  handleRenameProject,
  handleRenameSession,
  handleSetSessionFlagged,
  handleSaveDebugSettings,
  handleSaveModelConfig,
  handleSaveNotifyConfig,
  handleSaveProject,
  handleSaveQuickMessages,
  handleSetSessionModel,
  handleSetSessionReasoningEffort,
  handleSetSessionProvider,
  handleTunnelStart,
  handleTunnelStop,
  handleSetMode,
  handleTestNotify,
  activeProcesses,
  loadProjectsConfig,
  plog,
  sendSessionList,
  wsSend,
  wsSessionMap,
});

wss.on('connection', (ws: HeartbeatSocket, req) => {
  ws.isAuthenticated = false;
  ws.authToken = null;
  // 每个 WebSocket 独立保存权威事件确认状态；重连后要重新获得 ack，首帧仍保留兼容回退。
  ws.sessionEventAcks = new Map();
  const wsId = crypto.randomBytes(4).toString('hex');
  ws.wsId = wsId;
  const clientIp = getWsClientIp(req);
  // 代理连接号只接收有界数字，与专用访问日志关联；不记录握手查询串或认证值。
  const proxyConnection = /^\d{1,20}$/.test(String(req.headers['x-webcoding-connection'] || ''))
    ? String(req.headers['x-webcoding-connection']) : null;
  plog('INFO', 'ws_connect', { wsId, ip: clientIp, proxyConnection });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return wsSend(ws, { type: 'error', message: 'Invalid JSON' });
    }

    // 传输层探活必须在认证门禁之前：未登录连接也要能回 pong，否则客户端会一直判「连不通」。
    if (handleClientProbe(ws, msg)) return;

    if (msg.type === 'auth') {
      diagnosticsRuntime.handleDiagnosticDisconnect(ws);
      const authStartedAt = Date.now();
      plog('INFO', 'ws_auth_received', { wsId });
      const next = handleAuthMessage(ws, msg, {
        authConfig,
        clientIp,
        passwordHash: PASSWORD_HASH,
        issueToken,
        wsSend,
      });
      authConfig = next.authConfig;
      PASSWORD_HASH = next.passwordHash;
      if (next.authenticated) {
        plog('INFO', 'ws_authenticated', { wsId, durationMs: Date.now() - authStartedAt });
        sendConnectionDebug(ws, 'auth-success', { wsId, durationMs: Date.now() - authStartedAt });
        sendSessionList(ws);
      }
      return;
    }

    if (!ws.isAuthenticated) return wsSend(ws, { type: 'error', message: 'Not authenticated' });
    dispatchWsMessage(ws, msg);
  });

  ws.on('close', () => {
    // 关闭连接时同步释放尚未执行的侧边栏预加载。
    dispatchWsMessage.dispose(ws);
    detachSessionView(wsSessionMap, activeProcesses, ws);
    plog('INFO', 'ws_disconnect', { wsId, heartbeatTimedOut: ws.heartbeatTimedOut === true });
  });
});

recoverProcesses();
const processMonitor = startProcessMonitor();

let isShuttingDown = false;

// 响应 PM2 或系统停止信号，先释放业务子进程和连接，再让进程退出。
function shutdown(signal: string): void {
  if (isShuttingDown) return;
  isShuttingDown = true;
  plog('INFO', 'server_shutdown_start', { signal });
  diagnosticsRuntime.dispose();
  clearInterval(processMonitor);
  codexAppServer.closeAll();
  processRunnerApi.closeNativeHistoryGc();
  // HTTP 排空前停掉定时采集，等待在途额度子进程退出后再结束网站进程。
  const runtimesClosed = Promise.all([
    modelUsageApi.close(), processRunnerApi.closeOpenCodeServices(), processRunnerApi.closeAgyServices(),
  ]);
  // 立即接住拒绝，避免等待 HTTP close 时触发 unhandled；最终结果在下方统一记录并决定退出码。
  void runtimesClosed.catch(() => {});
  for (const client of wss.clients) {
    client.close(1001, 'Server shutting down');
  }
  server.close(() => {
    void runtimesClosed.then(() => {
      plog('INFO', 'server_shutdown_complete', { signal });
      process.exit(0);
    }, (error: unknown) => {
      plog('ERROR', 'server_shutdown_failed', { signal, message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : null });
      process.exit(1);
    });
  });
  setTimeout(() => {
    plog('ERROR', 'server_shutdown_timeout', { signal });
    process.exit(1);
  }, 15000).unref();
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

server.on('close', () => {
  if (!isShuttingDown) void modelUsageApi.close();
  diagnosticsRuntime.dispose();
  stopWsHeartbeat();
  fs.unwatchFile(watchedNextAssetPath, handleNextAssetChange);
  fs.unwatchFile(watchedTailwindAssetPath, handleTailwindAssetChange);
  fs.unwatchFile(watchedMetaBarAssetPath, handleMetaBarAssetChange);
  if (watchedStyleAssetInterval) clearInterval(watchedStyleAssetInterval);
  clearInterval(sessionCleanupInterval);
  clearInterval(logCleanupInterval);
  skillMenu.close();
  sessionStore.close();
});

// 收集启动日志中的监听地址：显式指定地址时原样返回；
// 通配监听（0.0.0.0/::）时补充 localhost 与内网 IPv4，替代浏览器无法直接访问的 0.0.0.0。
function collectListenUrls(host: string, port: number): string[] {
  if (host !== '0.0.0.0' && host !== '::') {
    return [`http://${host}:${port}`];
  }
  const urls = [`http://localhost:${port}`];
  // 只取非回环的 IPv4 作为内网入口；IPv6 链路本地地址（fe80）对局域网访问没有意义，跳过。
  const seen = new Set<string>();
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family !== 'IPv4' || addr.internal) {
        continue;
      }
      const url = `http://${addr.address}:${port}`;
      // 多网卡可能配置相同地址，去重避免重复打印。
      if (!seen.has(url)) {
        seen.add(url);
        urls.push(url);
      }
    }
  }
  return urls;
}

server.listen(PORT, HOST, async () => {
  // 监听成功后再开始额度 CLI 与原生用量后台预热，避免未就绪时启动本机采集。
  modelUsageApi.start();
  await resumeAfterServerReady({
    configDir: CONFIG_DIR, host: HOST, port: PORT, loadSession, saveSession,
    isBusy: (id) => isShuttingDown || activeProcesses.has(id),
    submitMessage: processRunnerApi.submitMessage,
    log: plog,
  });
  // 非阻塞预热 Antigravity 默认模型/思考强度目录，消除首个新建/进入会话的冷启动等待。
  void processRunnerApi.warmupAgyOptions();
  for (const url of collectListenUrls(HOST, PORT)) {
    console.log(`[webcoding-ts] listening on ${url}`);
  }
  console.log(`[webcoding-ts] config=${CONFIG_DIR}`);
  console.log(`[webcoding-ts] sessions=${SESSIONS_DIR}`);
  console.log(`[webcoding-ts] logs=${LOGS_DIR}`);
});
