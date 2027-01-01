// @ts-nocheck

import { createSessionSettingsReader, projectSessionSettings } from './session-settings';
import { createAgyPermissions } from './agy-permissions';
import { createAgyTurnStarter } from './agy-turn-starter';
import { AgyAcpClient } from './agy-acp';
import { agyCacheErrorChain } from './agy-options-cache';
import { createAgySettingsController } from './agy-settings-controller';
import type { AgySessionOptions } from '../src/shared/agy-session-options';
import { createOpenCodeTurnStarter } from './opencode-turn-starter';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSystemCommandPayload } from '../src/command-origin';
import {
  summarizeReplyHistoryMessages,
  summarizeRuntimeArgs,
  makeReplyHistoryServerLogger,
} from './reply-history-debug';
import { CODEX_ACTIVITY_MARKER, buildCodexActivityMarker } from './codex-interruption';
import { formatClaudeRuntimeError } from './claude-runtime-error';
import { formatCodexRuntimeError } from './codex-runtime-error';
import { formatOpencodeRuntimeError } from './opencode-runtime-error';
import {
  loadAttachmentMeta,
  isAttachmentAvailable,
  isImageAttachmentMeta,
  resolveAttachmentStoragePath,
  sanitizeAttachmentId,
} from './attachment-store';
import { partitionAttachmentsByKind } from './attachment-prompt';
import {
  buildCodexStreamingCheckpoint,
  removeCodexStreamingCheckpoint,
} from './codex-checkpoint';
import { broadcastPrebuiltSessionList } from './session-list-broadcast';

import { createSessionBroadcast } from './session-broadcast';
import { createCodexCheckpointStore } from './codex-checkpoint-store';
import { createCodexOutputReader } from './codex-output-reader';
import { buildCodexTurnAssistantMessages } from './codex-turn-projection';
import { messageTextForCarryover, stripToolDataForRetry } from './codex-carryover';
import { markPendingThreadCarryover } from './session-thread-carryover';
import { createProcessFinalizer } from './process-finalizer';
import { createProcessSlashCommands } from './process-slash-commands';
import { createSessionContextReset } from './session-context-reset';
import { createSessionClearer } from './session-clear';
import { createAgentHistoryDeleter } from './agent-history';
import { createNativeHistoryGc } from './native-history-gc';
import { createProcessMessageHandler } from './process-message-handler';
import { createSessionTurnCoordinator } from './session-turn-coordinator';
import { describeUnavailableEffort } from './session-effort-fallback';
import { createCodexTurnStarter } from './codex-turn-starter';
import { createRuntimeControls } from './process-runtime-controls';
import { createProcessRecovery } from './process-recovery';
import { resolveSessionModelMeta } from './session-model-meta';
import { createMessageId } from './message-identity';
import { maybeWarnOpencodeIdle } from './opencode-idle-watch';
import { createAssistantMessageCoordinator } from './assistant-message-coordinator';
import { createSessionUserInput } from './session-user-input';
import { userInputErrorDetails } from './user-input-errors';
import { formatFailedUserInputNotice } from './codex-user-input-failure';

export function setupProcessRunner(deps) {
  const {
    initialHistoryCount,
    activeProcesses,
    rootDir,
    sessionsDir,
    attachmentsDir,
    maxMessageAttachments,
    wsSessionMap,
    loadSession,
    saveSession,
    sendSessionList,
    getSessionListSnapshot,
    getSessionAgent,
    sessionModelLabel,
    buildSessionRuntimeMeta,
    buildSessionModelMeta,
    resolveSessionDisplayModel,
    getAuthenticatedClients,
    getProjects,
    clearRuntimeSessionId,
    getClaudeModelMenuEntries,
    getClaudeModelMenuLabel,
    getCodexModelMenuPayload,
    getOpencodeModelRefs,
    // 换模型后档位回退与 UI 选择器同一规则；由组合根注入。
    getOpencodeEffortVariants,
    getModelList,
    getRuntimeSessionId,
    modelShortName,
    resolveClaudeModelInput,
    sendNotification,
    shouldSendTaskCompletionNotification,
    runtime,
    codexAppServer,
    plog,
    wsSend,
    sessionStore,
    sessionEventStore,
  } = deps;
  // 事件日志是会话广播的必需依赖，缺失时应在启动阶段直接暴露配置错误。
  if (!sessionEventStore || typeof sessionEventStore.appendAndCommit !== 'function') {
    throw new Error('setupProcessRunner requires sessionEventStore.appendAndCommit');
  }
  const pendingSlashCommands = new Map();
  const pendingCompactRetries = new Map();
  const codexCheckpointSaveQueues = new Map();
  const MAX_AUTO_COMPACT_RETRIES = 2;
  const assistantMessageCoordinator = createAssistantMessageCoordinator({
    createMessageId,
  });

  function condenseRuntimeError(raw) {
    const text = String(raw || '').trim();
    if (!text) return '';
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
    const usageIndex = lines.findIndex((line) => /^Usage:/i.test(line));
    if (usageIndex >= 0) return lines.slice(0, usageIndex).join(' ');
    return lines.slice(0, 3).join(' ');
  }

  const logReplyHistoryServer = makeReplyHistoryServerLogger(plog);
  // 会话广播依赖：ordered event 与旧式 session_info 共享同一份投影和 fallback 规则。
  const {
    broadcastSessionListForSession,
    broadcastSessionListToAuthenticatedClients,
    broadcastSessionSnapshot,
    broadcastRunningSessionStart,
    buildOrderedSessionSnapshot,
    collectLiveSessionViewers,
    sendSessionSnapshot,
  } = createSessionBroadcast({
    getAgySessionOptions: getCachedAgyOptions,
    getSessionFollowUpQueue: (sessionId: string) => turnCoordinator?.getSnapshot(sessionId) ?? { items: [], pausedReason: null },
    activeProcesses,
    initialHistoryCount,
    addViewer,
    buildSessionModelMeta,
    buildSessionRuntimeMeta,
    getAuthenticatedClients,
    getSessionListSnapshot,
    getSessionAgent,
    logCodexSteeringDebug,
    plog,
    resolveSessionDisplayModel,
    saveSession,
    sendSessionList,
    sessionEventStore,
    sessionModelLabel,
    wsSend,
    wsSessionMap,
  });

  // Runtime output 依赖：完整行交给 processRuntimeEvent，partial line 由 reader 缓存。
  const {
    drainOutputFile,
    startOutputPolling,
    stopOutputPolling,
  } = createCodexOutputReader({
    fs,
    plog,
    processOutputLine: (entry, line) => processRuntimeEvent(entry, JSON.parse(line), entry.sessionId),
  });

  // Checkpoint store 依赖：按会话串行持久化 Codex 延迟检查点。
  const {
    persistCodexCheckpoint,
    removeCodexCheckpoint,
    scheduleCodexCheckpoint,
  } = createCodexCheckpointStore({
    codexCheckpointSaveQueues,
    loadSession,
    saveSession,
    upsertCheckpointMessage: deps.upsertCheckpointMessage,
    buildCodexStreamingCheckpoint,
    removeCodexStreamingCheckpoint,
    plog,
  });

  // Codex 启动器只装配依赖，进程准备和绑定由 manager 的单一入口负责。
  const startCodexAppServerTurn = createCodexTurnStarter({
    manager: codexAppServer, activeProcesses, buildStreamingEntry,
    writeActivityMarker: writeCodexActivityMarker,
    broadcastRunningSessionStart,
    finalizeProcess: (...args) => finalizeProcess(...args), plog,
  });

  // 与 Codex 对等的启动装配边界，实时投影不再全量回读输出文件。
  const openCodeStarter = createOpenCodeTurnStarter({
    runDir, outputPath, pidPath, activeProcesses, buildStreamingEntry,
    collectLiveSessionViewers, broadcastRunningSessionStart, processRuntimeEvent,
    finalizeProcess: (...args) => finalizeProcess(...args), plog,
  });
  const startOpenCodeTurn = openCodeStarter.start;

  // 审批只发给正在关注该会话的已认证连接，恢复连接可重新查询活请求。
  const sendAgyPermissions = (ws, sessionId) => wsSend(ws, {
    type: 'agy_permission_state', sessionId, requests: agyPermissions.snapshot(sessionId),
  });
  const agyPermissions = createAgyPermissions(sessionId => {
    for (const ws of getAuthenticatedClients()) {
      if (wsSessionMap.get(ws) === sessionId) sendAgyPermissions(ws, sessionId);
    }
  });
  // 打开设置仅需元数据，避免加载整个会话历史。
  const readSettingsMeta = sessionStore?.getSessionMeta?.bind(sessionStore) ?? loadSession;
  const probeCwd = deps.agyOptionsCachePath ? path.join(path.dirname(deps.agyOptionsCachePath), 'agy-probe') : rootDir;
  // 缓存错误按阶段归类，不记录原生返回的消息或目录内容。
  const warnAgyCache = (stage: string, error: unknown, sessionId?: string) => {
    plog?.('WARN', 'agy_options_cache', { stage, sessionId, causes: agyCacheErrorChain(error) });
  };
  const agySettings = createAgySettingsController({
    warn: warnAgyCache,
    getSessionMeta: readSettingsMeta,
    loadSession,
    saveSession,
    updateSessionMeta: deps.sessionStore?.updateSessionMeta
      ? (id, mutate) => deps.sessionStore.updateSessionMeta(id, mutate)
      : undefined,
    nativeId: getRuntimeSessionId,
    setNativeId: deps.setRuntimeSessionId,
    cwd: (session) => path.resolve(session.cwd || rootDir),
    defaultCwd: probeCwd,
    defaultCachePath: deps.agyOptionsCachePath,
    isRunning: (id) => activeProcesses.has(id),
    isResetting: (id) => contextReset.isResetting(id),
    createClient: (cwd) => new AgyAcpClient({ cwd, command: process.env.WEBCODING_AGY_COMMAND || 'agy' }),
  });

  // 返回给发起方，并让其他正在查看该会话的设备同步原生确认结果。
  function publishSettings(sessionId: string, packet, requester?) {
    if (requester) wsSend(requester, packet);
    for (const client of getAuthenticatedClients()) {
      if (client !== requester && wsSessionMap.get(client) === sessionId) wsSend(client, packet);
    }
  }

  function publishAgyOptions(sessionId: string, options: AgySessionOptions, requester?) {
    const meta = readSettingsMeta(sessionId);
    if (meta?.agent !== 'agy') return;
    const settings = projectSessionSettings(meta, getCachedAgyOptions(meta) ?? options);
    publishSettings(sessionId, { type: 'agy_session_options', sessionId, options: settings.agyOptions, settings }, requester);
  }

  // ACP 适配器复用正在运行的回合，空闲时才按需核验。
  const readSettings = createSessionSettingsReader({
    readMeta: readSettingsMeta,
    adapters: {
      agy: {
        async refresh(id) {
          if (!activeProcesses.has(id)) await agySettings.resolveForView(id, fresh => publishAgyOptions(id, fresh));
        },
        project: meta => projectSessionSettings(meta, getCachedAgyOptions(meta)),
      },
    },
  });

  /** 查询只读取设置，不改变会话绑定。保留旧页面的 ACP 回执格式。 */
  async function handleSessionSettings(ws, message) {
    const { sessionId, requestId } = message;
    const legacy = message.type === 'get_agy_session_options';
    const reply = legacy ? { type: 'agy_session_options', sessionId } : { type: 'session_settings', sessionId, requestId };
    try {
      if (typeof sessionId !== 'string' || (!legacy && typeof requestId !== 'string')) throw new Error('设置查询参数无效');
      const settings = await readSettings(sessionId, legacy ? 'agy' : message.agent);
      wsSend(ws, { ...reply, settings, ...(legacy ? { options: settings.agyOptions } : {}) });
    } catch (error) {
      wsSend(ws, { ...reply, error: condenseRuntimeError(error instanceof Error ? error.message : error) });
    }
  }

  /** 供快照构建器同步读取反重力选项（运行中回合优先，其次会话/默认缓存）。 */
  function getCachedAgyOptions(session) {
    if (!session || session.agent !== 'agy') return null;
    const active = activeProcesses.get(session.id);
    if (active?.agent === 'agy' && active.agyOptions) return active.agyOptions;
    return agySettings.getCached(session)?.options ?? null;
  }

  async function handleAgySettings(ws, message) {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    try {
      if (message.type !== 'set_agy_session_option' || (message.kind !== 'model' && message.kind !== 'effort')
        || typeof message.value !== 'string') throw new Error('无效 Antigravity 会话设置。');
      const selection = { kind: message.kind, value: message.value };
      publishAgyOptions(sessionId, await agySettings.open(sessionId, selection), ws);
    } catch (error) {
      wsSend(ws, { type: 'agy_session_options', sessionId, error: condenseRuntimeError(error instanceof Error ? error.message : error) });
    }
  }

  const agyStarter = createAgyTurnStarter({
    plog,
    runDir, outputPath, activeProcesses, buildStreamingEntry, collectLiveSessionViewers,
    broadcastRunningSessionStart, loadSession, saveSession, getRuntimeSessionId,
    setRuntimeSessionId: deps.setRuntimeSessionId, processRuntimeEvent,
    waitForSettings: agySettings.wait,
    publishOptions: publishAgyOptions,
    rememberOptions: agySettings.remember,
    permissions: agyPermissions,
    publishTurnModel: (session, entry) => broadcastSessionSnapshot(session, entry, {}, { tailCount: initialHistoryCount }),
    finalizeProcess: (...args) => finalizeProcess(...args),
  });

  // 所有手动重置共享生命周期；CLI Agent 无常驻进程，活动任务由统一守卫拒绝。
  const contextReset = createSessionContextReset({
    activeProcesses, loadSession, saveSession, clearRuntimeSessionId,
    stopRuntime: async (session) => {
      await agySettings.cancel(session.id);
      await codexAppServer.closeAndWait(session.id);
    },
    onCommitted: (session) => {
      // 已提交的重置使旧上下文中尚未完成的技能校验、待发队列和压缩重试失效。
      cancelPendingSkillChecks(session.id);
      turnCoordinator.clear(session.id);
      pendingCompactRetries.delete(session.id);
      userInput.reset(session.id);
    },
    onPostCommitError: (sessionId, error, stage) => plog?.('ERROR', 'session_context_reset_post_commit_failed', {
      sessionId, stage, message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : null,
    }),
  });

  // 持久化 Outbox 回收队列：把原生记录删除与会话清空解耦，服务启动时自动恢复未完成回收。
  const deleteNativeHistory = createAgentHistoryDeleter({
    deleteCodexThreads: (session, ids) => codexAppServer.deleteThreads(session, ids),
  });
  const nativeHistoryGc = createNativeHistoryGc({
    sessionsDir,
    deleteNativeHistory,
    onError: (entry, error) => plog?.('WARN', 'native_history_gc_failed', {
      sessionId: entry.sessionId,
      agent: entry.agent,
      nativeId: entry.nativeId,
      attempts: entry.attempts,
      ...(entry.abandoned ? { abandoned: true } : {}),
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : null,
    }),
  });
  nativeHistoryGc.recoverPending();

  // 清空会话与原生删除解耦；本地重置与 Outbox 落盘持有会话互斥，结束后再发布空权威快照。
  const sessionClearer = createSessionClearer({
    contextReset, sessionsDir, attachmentsDir, rootDir, sessionStore, sessionEventStore,
    deleteNativeHistory,
    nativeHistoryGc,
    publish(session) {
      for (const client of getAuthenticatedClients()) {
        wsSend(client, { type: 'session_cleared', sessionId: session.id,
          notificationVersion: session.notificationVersion, readVersion: session.readVersion, hasUnread: session.hasUnread });
      }
      const synchronized = broadcastSessionSnapshot(session, null, { authoritative: true, replaceMessages: true });
      broadcastSessionListForSession(session.id);
      return synchronized;
    },
  });

  // Message handler 通过 late-bound callback 访问后续初始化的 slash command。
  const { handleMessage, submitMessage, handleCheckedMessage, cancelPendingSkillChecks } = createProcessMessageHandler({
    skillMenu: deps.skillMenu,
    activeProcesses,
    pendingSlashCommands,
    pendingCompactRetries,
    maxMessageAttachments,
    wsSessionMap,
    loadSession,
    saveSession,
    sendSessionList,
    getSessionAgent,
    sessionModelLabel,
    buildSessionRuntimeMeta,
    getRuntimeSessionId,
    plog,
    wsSend,
    resolveMessageAttachments,
    runDir,
    outputPath,
    errorPath,
    pidPath,
    addViewer,
    compactStartMessage,
    buildStreamingEntry,
    collectLiveSessionViewers,
    ensureProjectForPath: deps.ensureProjectForPath,
    broadcastSessionSnapshot,
    broadcastSessionListForSession,
    broadcastRunningSessionStart,
    handleSlashCommand: (...args) => slashCommands.handleSlashCommand(...args),
    isSessionClearing: contextReset.isResetting,
    buildSpawnSpecForAgent,
    // 落库前先拦住不可用的档位，避免留下无回复的用户消息。
    describeSpawnInputError: (agent, session) => describeUnavailableEffort(session, agent, getOpencodeEffortVariants),
    startCodexAppServerTurn,
    startOpenCodeTurn,
    startAgyTurn: agyStarter.start,
    runtimeConsumesPreparedInput,
    startOutputPolling,
    finalizeProcess: (...args) => finalizeProcess(...args),
    logReplyHistoryServer,
  });

  // Slash command adapter：处理 /clear、/rebuild、/model、/compact 等指令。
  const slashCommands = createProcessSlashCommands({
    plog,
    publishModel: (ws, session, packet) => publishSettings(session.id, packet, ws),
    activeProcesses,
    loadSession,
    getSessionAgent,
    wsSend,
    contextReset,
    clearSessionHistory: sessionClearer.clear,
    saveSession,
    sessionModelLabel,
    buildSessionRuntimeMeta,
    sendSessionList,
    logReplyHistoryServer,
    messageTextForCarryover,
    stripToolDataForRetry,
    resolveMessageAttachments,
    broadcastSessionSnapshot,
    broadcastSessionListForSession,
    handleMessage,
    getCodexModelMenuPayload,
    getOpencodeModelRefs,
    getOpencodeEffortVariants,
    getModelList,
    getClaudeModelMenuEntries,
    getClaudeModelMenuLabel,
    modelShortName,
    resolveClaudeModelInput,
  });

  // 统一复用技能校验分发闭环，避免在最终收尾与队列出队处各写一份三元判断。
  const dispatchSessionMessage = (viewer, msg, options) => (msg.skillBindings
    ? handleCheckedMessage(viewer, msg, options ?? {})
    : handleMessage(viewer, msg, options));

  // 会话级 Follow-up 待发队列（仅驻留内存，通过快照与广播跨端同步）。
  const turnCoordinator = createSessionTurnCoordinator({
    activeProcesses,
    wsSessionMap,
    getAuthenticatedClients,
    wsSend,
    isSessionClearing: contextReset.isResetting,
    loadSession,
    saveSession,
    broadcastSessionSnapshot,
    broadcastSessionListForSession,
    submitQueuedMessage: dispatchSessionMessage,
    plog,
  });

  // Finalizer 依赖：进程退出后统一处理持久化、失败消息、广播、通知和重放决策。
  const { finalizeProcess } = createProcessFinalizer({
    activeProcesses,
    pendingSlashCommands,
    pendingCompactRetries,
    maxAutoCompactRetries: MAX_AUTO_COMPACT_RETRIES,
    turnCoordinator,
    loadSession,
    saveSession,
    wsSend,
    sendSessionList,
    getSessionListSnapshot,
    getSessionAgent,
    getRuntimeSessionId,
    getAuthenticatedClients,
    getProjects,
    sendNotification,
    shouldSendTaskCompletionNotification,
    plog,
    collectLiveSessionViewers,
    broadcastSessionSnapshot,
    broadcastPrebuiltSessionList,
    buildCodexTurnAssistantMessages,
    clearCodexRuntimeForCarryover,
    cleanupRunDir,
    compactAutoResumeMessage,
    compactAutoStartMessage,
    compactDoneMessage,
    drainOutputFile,
    formatRuntimeError,
    getPrimaryViewer,
    hasLiveViewers,
    // 只有携带来源的重放需要重新查目录。自动 /compact 和其他内部消息仍走同步入口。
    handleMessage: dispatchSessionMessage,
    isCodexCompactFailure,
    isCodexCompactionLostPrompt,
    isContextLimitError,
    processRuntimeEvent,
    removeCodexActivityMarker,
    removeCodexCheckpoint,
    stopOutputPolling,
  });

  // Runtime controls：abort、retry、运行中 steer 及待发队列管理。
  const {
    handleAbort,
    handleRetryFailedSession,
    handleSteer,
    handleCancelQueuedMessage,
    handleResumeQueuedMessages,
    handleClearQueuedMessages,
  } = createRuntimeControls({
    hasUserMessage: sessionStore?.hasUserMessage?.bind(sessionStore),
    skillMenu: deps.skillMenu,
    cancelPendingSkillChecks,
    contextReset,
    turnCoordinator,
    maxMessageAttachments,
    activeProcesses,
    codexAppServer,
    wsSessionMap,
    wsSend,
    plog,
    loadSession,
    resolveMessageAttachments,
    saveSession,
    getSessionAgent,
    isProcessRunning,
    addViewer,
    logCodexSteeringDebug,
    logCodexSteeringDebugForSocket,
    sendSessionList,
    broadcastSessionSnapshot,
    broadcastSessionListForSession,
    handleMessage,
  });

  // Recovery：服务重启后恢复 marker、output 和仍在运行的进程。
  const {
    recoverCodexActivityMarkers,
    recoverProcesses,
  } = createProcessRecovery({
    activeProcesses,
    sessionsDir,
    fs,
    plog,
    codexActivityMarkerPath,
    pidPath,
    errorPath,
    cleanupRunDir,
    loadSession,
    saveSession,
    getSessionAgent,
    removeCodexActivityMarker,
    buildStreamingEntry,
    drainOutputFile,
    processRuntimeEvent,
    finalizeProcess,
    startOutputPolling,
    isProcessRunning,
  });

  // 保留 runtime event 编排入口，checkpoint 调度由独立 store 处理。
  function processRuntimeEvent(entry, event, sessionId, options = {}) {
    // 记录最近一次事件时间：空闲看门狗据此区分「在跑」与「卡住」。
    if (entry) entry.lastRuntimeEventAtMs = Date.now();
    // options.replay：恢复/收尾时的历史事件重放，运行时据此跳过只该对实时事件生效的副作用。
    runtime.processRuntimeEvent(entry, event, sessionId, options);
    if (options.checkpoint !== false) scheduleCodexCheckpoint(entry);
  }

  function formatRuntimeError(agent, raw, context = {}) {
    const condensed = condenseRuntimeError(raw);
    const exitInfo = typeof context.exitCode === 'number' ? `（退出码 ${context.exitCode}）` : '';
    if (!condensed) {
      if (agent === 'agy') return `Antigravity 任务异常结束${exitInfo}，请检查服务日志。`;
      if (agent === 'relay') return `中转沙箱任务异常结束${exitInfo}，请检查开发 Agent 配置与会话后台诊断。`;
      if (agent === 'codex') return `Codex 任务异常结束${exitInfo}，但 CLI 没有返回更多错误信息。`;
      if (agent === 'opencode') return `OpenCode 任务异常结束${exitInfo}，但 CLI 没有返回更多错误信息。`;
      if (agent === 'genericagent') return `GenericAgent 任务异常结束${exitInfo}，但 bridge 没有返回更多错误信息。`;
      return `Claude 任务异常结束${exitInfo}，但 CLI 没有返回更多错误信息。`;
    }

    if (agent === 'agy') return `Antigravity 任务失败${exitInfo}：${condensed}`;
    if (agent === 'relay') return `中转沙箱任务失败${exitInfo}：${condensed}`;
    if (agent === 'codex') return formatCodexRuntimeError(condensed, exitInfo, raw);

    if (agent === 'opencode') {
      return formatOpencodeRuntimeError(condensed, exitInfo);
    }

    if (agent === 'genericagent') {
      if (/mykey\.py|mykey\.json|mykey_template/i.test(raw || condensed)) {
        return 'GenericAgent 配置缺失：未找到 `./GenericAgent/mykey.py` 或 `mykey.json`。请先按 GenericAgent 的 `mykey_template` 创建模型配置。';
      }
      if (/ENOENT|not found|No such file/i.test(condensed)) {
        return '找不到 GenericAgent bridge。请检查 `GENERICAGENT_BRIDGE_PATH` 或 `GENERICAGENT_PYTHON`。';
      }
      return `GenericAgent 任务失败${exitInfo}：${condensed}`;
    }

    return formatClaudeRuntimeError(condensed, exitInfo);
  }

  // 将 Codex 追加消息的关键状态发送到当前会话的调试面板。
  function logCodexSteeringDebug(entry, event, payload = {}) {
    if (!entry?.ws) return;
    wsSend(entry.ws, {
      type: 'session_debug',
      group: 'codex-steering',
      event: `server:${event}`,
      payload: { sessionId: entry.sessionId, ...payload },
    });
  }

  // 追加请求可能在前端仍显示运行时到达，记录服务端最终判定原因。
  function logCodexSteeringDebugForSocket(ws, sessionId, event, payload = {}) {
    wsSend(ws, {
      type: 'session_debug',
      group: 'codex-steering',
      event: `server:${event}`,
      payload: { sessionId, ...payload },
    });
  }

  function runDir(sessionId) {
    return path.join(sessionsDir, `${sessionId}-run`);
  }

  function outputPath(sessionId) {
    return path.join(runDir(sessionId), 'output.jsonl');
  }

  function errorPath(sessionId) {
    return path.join(runDir(sessionId), 'error.log');
  }



  function codexActivityMarkerPath(sessionId) {
    return path.join(runDir(sessionId), CODEX_ACTIVITY_MARKER);
  }

  function writeCodexActivityMarker(sessionId, clientMessageId) {
    const startedAt = new Date().toISOString();
    fs.mkdirSync(runDir(sessionId), { recursive: true });
    fs.writeFileSync(codexActivityMarkerPath(sessionId), buildCodexActivityMarker(sessionId, startedAt, clientMessageId), 'utf8');
  }

  function removeCodexActivityMarker(sessionId) {
    try { fs.rmSync(codexActivityMarkerPath(sessionId), { force: true }); } catch (error) {
      plog?.('ERROR', 'codex_activity_marker_cleanup_failed', { sessionId, message: error?.message || String(error), stack: error?.stack || null });
    }
  }

  function pidPath(sessionId) {
    return path.join(runDir(sessionId), 'pid');
  }

  function isProcessRunning(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  function cleanupRunDir(sessionId) {
    try {
      fs.rmSync(runDir(sessionId), { recursive: true, force: true });
    } catch (error) {
      plog?.('WARN', 'process_run_dir_cleanup_failed', {
        sessionId,
        message: error?.message || String(error),
      });
    }
  }

  // 附件投影：读取 meta 一次，经 attachment-store 统一归一存储路径并按可用性判定。
  // 发送和续接共用解析结果，网站历史仅持久化公开元数据。
  function projectMessageAttachment(attachment) {
    const id = sanitizeAttachmentId(attachment?.id);
    if (!id) return null;
    const meta = loadAttachmentMeta(attachmentsDir, id, { strict: true });
    const isImage = isImageAttachmentMeta(meta || attachment);
    const kind = isImage ? 'image' : 'file';
    return {
      id,
      kind,
      filename: meta?.filename || attachment?.filename || (isImage ? 'image' : 'file'),
      mime: meta?.mime || attachment?.mime || (isImage ? 'image/png' : 'application/octet-stream'),
      size: meta?.size || attachment?.size || 0,
      createdAt: meta?.createdAt || attachment?.createdAt || null,
      expiresAt: meta?.expiresAt || attachment?.expiresAt || null,
      storageState: isAttachmentAvailable(rootDir, meta, Date.now(), { strict: true }) ? 'available' : 'expired',
      storagePath: resolveAttachmentStoragePath(rootDir, meta),
    };
  }

  function resolveMessageAttachments(attachments) {
    if (!Array.isArray(attachments) || attachments.length === 0) return [];
    const resolved = [];
    for (const attachment of attachments.slice(0, maxMessageAttachments)) {
      const projected = projectMessageAttachment(attachment);
      if (!projected || projected.storageState !== 'available' || !projected.storagePath) continue;
      const { storagePath, ...rest } = projected;
      resolved.push({ ...rest, path: storagePath });
    }
    return resolved;
  }

  function flushBufferedLines(buffer, callback) {
    let rest = buffer;
    let idx = rest.indexOf('\n');
    while (idx >= 0) {
      const line = rest.slice(0, idx).trim();
      if (line) callback(line);
      rest = rest.slice(idx + 1);
      idx = rest.indexOf('\n');
    }
    return rest;
  }

  function buildStreamingEntry(ws, session, spawnSpec, proc) {
    const modelMeta = resolveSessionModelMeta(session, { buildSessionModelMeta, resolveSessionDisplayModel });
    const entry = {
      ws: null,
      proc,
      pid: proc?.pid || null,
      sessionId: session.id,
      startedAtMs: Date.now(),
      runtimeId: crypto.randomUUID(),
      // 运行态单调流式游标：每条增量事件和无增量原地更新递增 1，供快照/恢复对账去重。
      streamSeq: 0,
      agent: getSessionAgent(session),
      cwd: spawnSpec.cwd,
      runtimeChannelKey: spawnSpec.channelKey || null,
      runtimeChannelDescriptor: spawnSpec.channelDescriptor || null,
      model: modelMeta.model || '',
      displayModel: modelMeta.displayModel || '',
      modelSource: modelMeta.model ? 'requested' : 'unknown',
      claudeRuntimeFingerprint: session.agent === 'claude' ? (spawnSpec.runtimeFingerprint || null) : null,
      codexRuntimeFingerprint: session.agent === 'codex' ? (spawnSpec.runtimeFingerprint || null) : null,
      opencodeRuntimeFingerprint: session.agent === 'opencode' ? (spawnSpec.runtimeFingerprint || null) : null,
      genericAgentRuntimeFingerprint: session.agent === 'genericagent' ? (spawnSpec.runtimeFingerprint || null) : null,
      hermesRuntimeFingerprint: session.agent === 'hermes' ? (spawnSpec.runtimeFingerprint || null) : null,
      fullText: '',
      toolCalls: [],
      segments: [],
      firstResponseAt: null,
      lastAppendedAt: null,
      lastCost: null,
      lastUsage: null,
      lastError: null,
      codexTurnCount: 0,
      outputOffset: 0,
      outputRemainder: '',
      outputPoller: null,
      outputPath: outputPath(session.id),
      errorPath: errorPath(session.id),
      codexTurnSegmentStarts: [0],
      clientMessageId: null,
      codexTurnId: null,
      codexTurnGeneration: 0,
      codexCheckpointId: session.agent === 'codex' ? crypto.randomUUID() : null,
      codexCheckpointTimer: null,
      finalized: false,
    };
    entry.viewers = new Set();
    entry.broadcast = {
      readyState: 1,
      send(raw) {
        for (const viewer of entry.viewers) {
          if (!viewer || viewer.readyState !== 1) continue;
          try {
            viewer.send(raw);
          } catch (error) {
            // 单个 viewer 发送失败不能阻断广播，但必须留下定位信息。
            plog?.('WARN', 'process_viewer_send_failed', {
              sessionId: entry.sessionId,
              message: error?.message || String(error),
            });
          }
        }
      },
    };
    if (ws) {
    entry.viewers.add(ws);
    entry.ws = entry.broadcast;
    }
    // assistant 身份必须在第一个 delta 前建立，后续 runtime 事件统一由 sendRuntimeMessage 补 ID。
    const assistantStarted = assistantMessageCoordinator.beginAssistant({
      sessionId: entry.sessionId,
      assistantItemId: `${entry.runtimeId}:assistant`,
      replyToClientMessageId: entry.clientMessageId || null,
    });
    entry.assistantMessageId = assistantStarted.messageId;
    entry.assistantItemId = `${entry.runtimeId}:assistant`;
    // 所有绕过增量发送的原地更新（如工具中间输出、问题历史插入）也通过同一入口推进游标。
    entry.bumpStreamSeq = () => {
      entry.streamSeq = (Number.isFinite(entry.streamSeq) ? entry.streamSeq : 0) + 1;
      return entry.streamSeq;
    };
    const streamSeqEventTypes = new Set(['text_delta', 'tool_start', 'tool_end', 'runtime_activity']);
    // 身份与流式游标补齐只在此处实现；runtime-message-sender.ts 和各 runtime 模块仅路由到此 helper。
    entry.sendRuntimeMessage = (message: any) => {
      const nextStreamSeq = streamSeqEventTypes.has(message?.type) ? entry.bumpStreamSeq() : undefined;
      return wsSend(entry.ws, {
        ...message,
        messageId: entry.assistantMessageId,
        assistantItemId: entry.assistantItemId,
        turnId: entry.codexTurnId || null,
        runtimeId: entry.runtimeId,
        ...(nextStreamSeq !== undefined ? { streamSeq: nextStreamSeq } : {}),
      });
    };
    if (assistantStarted.startedEvent) wsSend(entry.ws, assistantStarted.startedEvent);
    entry.addViewer = (viewer) => addViewer(entry, viewer);
    entry.removeViewer = (viewer) => removeViewer(entry, viewer);
    return entry;
  }

  function addViewer(entry, ws) {
    if (!entry || !ws) return;
    if (!(entry.viewers instanceof Set)) entry.viewers = new Set();
    entry.viewers.add(ws);
    entry.ws = entry.broadcast || ws;
  }

  function removeViewer(entry, ws) {
    if (!entry || !ws || !(entry.viewers instanceof Set)) return;
    entry.viewers.delete(ws);
    if (entry.viewers.size === 0) {
      entry.ws = entry.broadcast || null;
    }
  }

  function hasLiveViewers(entry) {
    if (!entry?.viewers || !(entry.viewers instanceof Set)) return false;
    for (const viewer of entry.viewers) {
      if (viewer?.readyState === 1) return true;
    }
    return false;
  }

  function getPrimaryViewer(entry) {
    if (!entry?.viewers || !(entry.viewers instanceof Set)) return null;
    for (const viewer of entry.viewers) {
      if (viewer?.readyState === 1) return viewer;
    }
    return null;
  }

  function compactStartMessage(agent) {
    return agent === 'codex'
      ? '正在执行 Codex /compact 压缩上下文，请稍候…'
      : '正在执行 Claude 原生 /compact 压缩上下文，请稍候…';
  }

  function compactDoneMessage(agent) {
    return agent === 'codex'
      ? '上下文压缩完成。已执行 Codex /compact，下次继续在同一会话发送即可。'
      : '上下文压缩完成。已按 Claude Code 原生策略执行 /compact，下次继续在同一会话发送即可。';
  }

  function compactAutoStartMessage(agent) {
    return agent === 'codex'
      ? '检测到上下文达到上限，正在按 Codex /compact 自动压缩，然后继续当前任务…'
      : '检测到上下文达到上限，正在按 Claude Code 原版策略自动执行 /compact，然后继续当前任务…';
  }

  function compactAutoResumeMessage(agent) {
    return agent === 'codex'
      ? '已执行 Codex /compact，正在按 Codex 压缩计划继续执行刚才的任务…'
      : '自动 /compact 完成，正在继续刚才的任务…';
  }

  // 清理持久化上下文和内存中的 Codex app-server，确保下一次请求建立新线程。
  function resetCodexRuntime(session, options = {}) {
    if (getSessionAgent(session) === 'codex') codexAppServer?.close?.(session.id);
    clearRuntimeSessionId(session, options);
  }

  function isContextLimitError(text) {
    return /context\s+(window|length)|maximum context length|context limit|token limit|too many tokens|input.*too long|prompt.*too long|request too large|please use\s*\/compact|use\s*\/compact|reduce (the )?(input|prompt|message)|exceed(?:ed|s).*(token|context)/i.test(String(text || ''));
  }

  function isCodexCompactFailure(agent, text) {
    return agent === 'codex' && /remote compact|compact_remote|pre-sampling compact|Failed to run pre-sampling compact|remote compaction failed/i.test(String(text || ''));
  }

  function isCodexCompactionLostPrompt(entry) {
    if ((entry?.agent || '') !== 'codex' || !entry?.codexContextCompacted) return false;
    const text = String(entry?.fullText || '').trim();
    return /^how can i help(?: with this repo)?\??$/i.test(text);
  }

  function clearCodexRuntimeForCarryover(session, reason, entry = null) {
    if (!session) return;
    const previousRuntimeId = getRuntimeSessionId(session, { agent: 'codex' }) || getRuntimeSessionId(session) || null;
    // 两种压缩丢提示终态共用受支持的原因，确保无 viewer 或重放失败时下次普通输入可续接。
    if (reason === 'context_compacted_lost_prompt' || reason === 'context_compacted_lost_prompt_no_retry') {
      markPendingThreadCarryover(session, reason, { previousRuntimeId });
    }
    resetCodexRuntime(session, { agent: 'codex' });
    session.updated = new Date().toISOString();
    saveSession(session);
    plog?.('WARN', 'codex_runtime_cleared_for_carryover', {
      sessionId: session.id,
      reason,
      previousRuntimeId,
      compacted: !!entry?.codexContextCompacted,
    });
    return previousRuntimeId;
  }

  function buildSpawnSpecForAgent(agent, session, inputText, attachments) {
    const { images } = partitionAttachmentsByKind(attachments || []);
    if (agent === 'claude') {
      return runtime.buildClaudeSpawnSpec(session, {
        attachments: images,
        // 会话级 Provider 的 settings 文件落在本会话 run 目录，随 cleanupRunDir 一起清理。
        providerSettingsPath: path.join(runDir(session.id), 'claude-provider-settings.json'),
      });
    }
    if (agent === 'codex') return runtime.buildCodexSpawnSpec(session, { attachments: images });
    if (agent === 'genericagent') return runtime.buildGenericAgentSpawnSpec(session, { attachments, inputText });
    if (agent === 'relay') return runtime.buildRelaySpawnSpec(session, { attachments, inputText });
    if (agent === 'hermes') return runtime.buildHermesSpawnSpec(session, { attachments, inputText });
    if (agent === 'agy') {
      return {
        cwd: path.resolve(session.cwd || rootDir),
        mode: session.permissionMode || 'default',
        command: process.env.WEBCODING_AGY_COMMAND || 'agy',
        resume: !!getRuntimeSessionId(session),
      };
    }
    return runtime.buildOpenCodeSpawnSpec(session, { attachments: images, inputText });
  }

  function runtimeConsumesPreparedInput(agent) {
    return agent === 'opencode' || agent === 'genericagent' || agent === 'hermes' || agent === 'relay';
  }

  function startProcessMonitor() {
    return setInterval(() => {
      for (const [sessionId, entry] of activeProcesses) {
        // 进程仍然活着但长时间零事件：区分「在等子代理」与「可能卡在权限 ask」。
        // 判定与提示的副作用都在 srv/opencode-idle-watch.ts，这里只触发一次。
        maybeWarnOpencodeIdle(entry, sessionId, { plog, wsSend });
        if (entry.openCodeService || !entry?.pid || isProcessRunning(entry.pid)) continue;
        let stderrText = '';
        try {
          stderrText = fs.readFileSync(entry.errorPath, 'utf8');
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            plog?.('WARN', 'process_monitor_stderr_read_failed', {
              sessionId,
              code: error?.code || null,
              message: error?.message || String(error),
            });
          }
        }
        finalizeProcess(entry, null, 'detected-exit', stderrText);
      }
    }, 2000);
  }

  const userInput = createSessionUserInput({
    manager: codexAppServer, loadSession, saveSession, wsSessionMap, wsSend,
    getRuntimeEntry: sessionId => activeProcesses.get(sessionId),
    onQuestionHistoryChanged(session, entry) {
      if (activeProcesses.get(session.id) === entry) {
        scheduleCodexCheckpoint(entry);
        broadcastSessionSnapshot(session, entry, {}, { tailCount: initialHistoryCount });
      }
    },
    diagnose: (event, details) => plog?.('INFO', event, details),
    onInternalError: (sessionId, stage, error) => plog?.('ERROR', 'session_user_input_failed', {
      sessionId, stage, ...userInputErrorDetails(error),
    }),
    viewers: (sessionId) => collectLiveSessionViewers(sessionId, activeProcesses.get(sessionId)),
  });
  codexAppServer?.setHandlers?.({
    onUserInputChanged: (state, requests) => userInput.changed(state.sessionId, requests, state.entry),
    onRuntimeEvent: (state, event) => {
      if (!state?.entry) return;
      processRuntimeEvent(state.entry, event, state.sessionId);
    },
    onSteerEvent: (state, event, payload) => {
      logCodexSteeringDebug(state?.entry, event, payload);
    },
    onTurnCompleted: (state, event) => {
      if (!state?.entry || activeProcesses.get(state.sessionId) !== state.entry) return;
      const activeTurn = state.turnState.snapshot;
      if (state.entry.codexTurnId !== event?.turn_id
        || state.entry.codexTurnGeneration !== activeTurn.generation) {
        plog?.('WARN', 'codex_app_server_completion_ignored_identity_mismatch', {
          sessionId: state.sessionId,
          eventTurnId: event?.turn_id || null,
          entryTurnId: state.entry.codexTurnId || null,
          entryTurnGeneration: state.entry.codexTurnGeneration,
          activeTurnGeneration: activeTurn.generation,
        });
        return;
      }
      const failed = event?.status === 'failed' || !!event?.error;
      const errorMessage = event?.error?.message || (typeof event?.error === 'string' ? event.error : '');
      if (errorMessage) state.entry.lastError = errorMessage;
      finalizeProcess(state.entry, failed ? 1 : 0, event?.status === 'interrupted' ? 'SIGTERM' : null, errorMessage);
    },
    onUserInputFailure: (state, error, failure) => {
      // 错误示范：只判断 session 存在，会把旧进程的失败广播给已开始的新任务。
      if (!state?.entry || activeProcesses.get(state.sessionId) !== state.entry) return;
      plog?.('ERROR', 'codex_user_input_stop_failed', { sessionId: state.sessionId,
        stage: failure.stage, ...userInputErrorDetails(error) });
      for (const viewer of collectLiveSessionViewers(state.sessionId, state.entry)) {
        wsSend(viewer, { type: 'system_message', sessionId: state.sessionId,
          message: failure.batches ? formatFailedUserInputNotice(failure, false) : failure.message,
          ...(failure.batches ? { format: 'user-input-failure' } : {}),
          timestamp: new Date().toISOString() });
      }
      // 尚未确认停止：不设置 lastError、不 finalize，也不广播 done。
    },
    onProcessError: (state, error, inputFailure) => {
      if (!state?.entry || activeProcesses.get(state.sessionId) !== state.entry) return;
      // 错误示范：停机前宣称已停止，或只留通用错误，都会误导用户。真实退出后才追加只读问题。
      if (inputFailure) {
        try {
          processRuntimeEvent(state.entry, { type: 'item.completed', turn_id: state.entry.codexTurnId, separateTextSegment: true,
            item: { id: `website-input-failure:${state.entry.runtimeId}`, type: 'agent_message',
              text: formatFailedUserInputNotice(inputFailure, true) } }, state.sessionId, { checkpoint: false });
        } catch (publishError) {
          // 问题展示故障不能阻止原任务完成退出收尾；保留原堆栈供定位。
          plog?.('ERROR', 'codex_user_input_notice_failed', { sessionId: state.sessionId,
            ...userInputErrorDetails(publishError) });
        }
      }
      state.entry.lastError = error?.message || String(error);
      const exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : 1;
      const signal = error?.signal || 'app-server';
      plog?.('ERROR', 'codex_app_server_process_error', {
        sessionId: state.sessionId,
        exitCode,
        signal,
        message: state.entry.lastError,
        stack: error?.stack || null,
      });
      finalizeProcess(state.entry, exitCode, signal, state.entry.lastError);
    },
  });

  return {
    handleGetAgyPermissions(ws, { sessionId }) {
      if (typeof sessionId === 'string' && wsSessionMap.get(ws) === sessionId) sendAgyPermissions(ws, sessionId);
    },
    handleAnswerAgyPermission(ws, { sessionId, requestId, optionId }) {
      if (typeof sessionId !== 'string') return;
      const focused = wsSessionMap.get(ws) === sessionId;
      if (focused && typeof requestId === 'string' && typeof optionId === 'string'
        && agyPermissions.answer(sessionId, requestId, optionId)) return;
      if (focused) sendAgyPermissions(ws, sessionId);
      wsSend(ws, { type: 'agy_permission_rejected', sessionId });
    },
    handleGetUserInput: userInput.handleGetUserInput,
    handleAnswerUserInput: userInput.handleAnswerUserInput,
    handleStopUserInput: userInput.handleStopUserInput,
    contextReset,
    closeOpenCodeServices: () => openCodeStarter.closeAll(),
    closeAgyServices: () => Promise.all([agyStarter.closeAll(), agySettings.closeAll()]),
    closeNativeHistoryGc: () => nativeHistoryGc.close(),
    getCachedAgyOptions,
    warmupAgyOptions: () => {
      if (deps.agyOptionsCachePath) {
        try { fs.mkdirSync(probeCwd, { recursive: true }); }
        catch (error) { return warnAgyCache('probe_directory', error); }
      }
      return agySettings.warmupDefaults();
    },
    handleAgySettings,
    handleSessionSettings,
    broadcastResetSnapshot: (session) => broadcastSessionSnapshot(session, null, { authoritative: true, replaceMessages: true }),
    addViewer,
    isSessionClearing: contextReset.isResetting,
    handleAbort,
    handleMessage: handleCheckedMessage,
    submitMessage,
    handleSteer,
    handleCancelQueuedMessage,
    handleResumeQueuedMessages,
    handleClearQueuedMessages,
    getSessionFollowUpQueue: (sessionId: string) => turnCoordinator.getSnapshot(sessionId),
    clearSessionFollowUpQueue: (sessionId: string) => turnCoordinator.clear(sessionId),
    handleRetryFailedSession,
    recoverProcesses,
    removeViewer,
    startProcessMonitor,
  };
}
