// @ts-nocheck

import { projectSessionSettings } from './session-settings';
import { bindSessionView } from './session-view';
import { traceTerminalEventSend } from './session-terminal-delivery';
import { projectMessageToolDetails } from './session-tool-details';
import { clearSessionUnread, getSessionReadState, markSessionRead } from './session-read-state';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { summarizeReplyHistoryMessages } from './reply-history-debug';
import { createEmptyRuntimeContexts, ensureRuntimeContextStores } from './runtime-contexts';
import { markPendingTruncateEditCarryover, planTruncateSessionForEdit } from './session-truncate-edit';
import { createSessionEventStore, SessionReplayCursorExpired } from './session-events';
import { createSessionSqliteStore } from './session-sqlite-store';
import { bindSessionToProject } from './session-project-assignment';
import { createSessionSnapshotBuilder } from './session-snapshot-builder';
import { readClaudeProviderProfiles } from './claude-provider-profiles';
import { sessionProviderOverrideField } from '../src/shared/provider-directory';
import { buildResumeGeneratingPayload } from './running-assistant-projection';
import { projectSessionPreviewPayload } from './session-preview-payload';
import { setupSessionReasoningEffort } from './session-reasoning-effort';
import { agentSupportsReasoningEffort, normalizeReasoningEffort } from '../src/shared/reasoning-effort';
import { setupSessionProvider } from './session-provider';
import {
  attachmentMetaPath,
  attachmentThumbPath,
  isImageAttachmentMeta,
  loadAttachmentMeta,
  isAttachmentAvailable,
  resolveAttachmentStoragePath,
} from './attachment-store';

export function isValidSessionId(value: unknown): boolean {
  return /^[a-zA-Z0-9-]+$/.test(String(value || ''));
}

export function setupSessions(deps) {
  const {
    attachmentsDir,
    sessionsDir,
    rootDir,
    activeProcesses,
    sessionListCache,
    wsSessionMap,
    loadProjectsConfig,
    sessionListCacheTtlMs,
    initialHistoryCount,
    preloadPreviewMessageCount,
    historyChunkSize,
    historyChunkBufferLimit,
    historyChunkRetryMs,
    normalizeAgent,
    normalizeProjectPathKey,
    ensureProjectForPath,
    buildSessionModelMeta,
    resolveSessionDisplayModel,
    wsSend,
    sendConnectionDebug,
    promoteProjectToFront,
  } = deps;

  if (typeof promoteProjectToFront !== 'function') {
    throw new Error('setupSessions requires promoteProjectToFront');
  }

  // 会话持久化层：基于 Node 24 原生 node:sqlite（WAL 模式 + 旧 JSON 自动懒迁移），支撑列表/尾窗/分页/工具详情免全量读。
  const sessionStore = createSessionSqliteStore({ sessionsDir, plog: deps.plog });
  // 事件日志与 SQLite 并存，阶段一只补齐元数据，不改变旧快照协议。
  const sessionEventStore = createSessionEventStore({ sessionsDir });
  // 快照构建统一委托给独立模块，避免 WebSocket 与 HTTP 未来各写一份元数据组装。
  const snapshotBuilder = createSessionSnapshotBuilder({
    normalizeSession,
    getAgent: getSessionAgent,
    activeProcesses,
    refreshAttachments: refreshMessageAttachmentStates,
    resolveDisplayModel,
    getAgySessionOptions: deps.getAgySessionOptions,
    getSessionFollowUpQueue: deps.getSessionFollowUpQueue,
  });

  function sanitizeId(id) {
    return String(id || '').replace(/[^a-zA-Z0-9\-]/g, '');
  }

  function sqlQuote(value) {
    return `'${String(value || '').replace(/'/g, "''")}'`;
  }

  function runSqliteScript(dbPath, script) {
    const sqliteResult = spawnSync('sqlite3', [dbPath, script], { encoding: 'utf8' });
    if (sqliteResult.status === 0) return;
    spawnSync('python3', ['-c', `
import sqlite3, sys
db_path = sys.argv[1]
script = sys.argv[2]
conn = sqlite3.connect(db_path)
try:
    cur = conn.cursor()
    for statement in [part.strip() for part in script.split(';') if part.strip()]:
        cur.execute(statement)
    conn.commit()
finally:
    conn.close()
`, dbPath, script], { encoding: 'utf8' });
  }

  function deleteImportedCodexArtifacts(session) {
    const rolloutPath = session?.importedRolloutPath ? path.resolve(String(session.importedRolloutPath)) : '';
    if (rolloutPath) {
      try {
        if (fs.existsSync(rolloutPath)) fs.unlinkSync(rolloutPath);
      } catch {}
    }
    const threadIds = getAllRuntimeSessionIds(session, 'codex');
    if (threadIds.length === 0) return;
    const homeDir = process.env.HOME || process.env.USERPROFILE || '';
    const stateDb = path.join(homeDir, '.codex', 'state_5.sqlite');
    const logsDb = path.join(homeDir, '.codex', 'logs_1.sqlite');
    const stateSql = ['PRAGMA foreign_keys = ON;'];
    const logsSql = [];
    for (const threadId of threadIds) {
      const quotedThreadId = sqlQuote(threadId);
      stateSql.push(
        `DELETE FROM thread_dynamic_tools WHERE thread_id = ${quotedThreadId};`,
        `DELETE FROM stage1_outputs WHERE thread_id = ${quotedThreadId};`,
        `DELETE FROM logs WHERE thread_id = ${quotedThreadId};`,
        `DELETE FROM threads WHERE id = ${quotedThreadId};`,
      );
      logsSql.push(`DELETE FROM logs WHERE thread_id = ${quotedThreadId};`);
    }
    try {
      if (fs.existsSync(stateDb)) runSqliteScript(stateDb, stateSql.join(' '));
    } catch {}
    try {
      if (fs.existsSync(logsDb) && logsSql.length > 0) runSqliteScript(logsDb, logsSql.join(' '));
    } catch {}
  }

  function getAllRuntimeSessionIds(session, agent) {
    if (!session) return [];
    const normalizedAgent = normalizeAgent(agent || session?.agent);
    const ids = [];
    const store = session?.runtimeContexts?.[normalizedAgent];
    if (store && typeof store === 'object') {
      for (const value of Object.values(store)) {
        if (value?.runtimeId) ids.push(String(value.runtimeId));
      }
    }
    if (normalizedAgent === 'codex' && session?.codexThreadId) ids.push(String(session.codexThreadId));
    if (normalizedAgent === 'claude' && session?.claudeSessionId) ids.push(String(session.claudeSessionId));
    return Array.from(new Set(ids.filter(Boolean)));
  }

  function refreshMessageAttachmentStates(messages) {
    if (!Array.isArray(messages)) return messages;
    for (const message of messages) {
      if (!Array.isArray(message?.attachments)) continue;
      message.attachments = message.attachments.map((attachment) => {
        const id = sanitizeId(attachment?.id || '');
        if (!id) return attachment;
        const meta = loadAttachmentMeta(attachmentsDir, id);
        const available = isAttachmentAvailable(rootDir, meta);
        const isImage = isImageAttachmentMeta(meta || attachment);
        return {
          ...attachment,
          kind: isImage ? 'image' : 'file',
          filename: meta?.filename || attachment?.filename || (isImage ? 'image' : 'file'),
          mime: meta?.mime || attachment?.mime || (isImage ? 'image/png' : 'application/octet-stream'),
          size: meta?.size || attachment?.size || 0,
          createdAt: meta?.createdAt || attachment?.createdAt || null,
          expiresAt: meta?.expiresAt || attachment?.expiresAt || null,
          storageState: available ? 'available' : 'expired',
        };
      });
    }
    return messages;
  }

  function invalidateSessionListCache() {
    sessionListCache.expiresAt = 0;
  }

  function normalizeSession(session) {
    if (!session || typeof session !== 'object') return session;
    session.agent = normalizeAgent(session.agent);
    if (!Object.prototype.hasOwnProperty.call(session, 'claudeSessionId')) session.claudeSessionId = null;
    if (!Object.prototype.hasOwnProperty.call(session, 'claudeRuntimeFingerprint')) session.claudeRuntimeFingerprint = null;
    if (!Object.prototype.hasOwnProperty.call(session, 'codexThreadId')) session.codexThreadId = null;
    if (!Object.prototype.hasOwnProperty.call(session, 'codexRuntimeFingerprint')) session.codexRuntimeFingerprint = null;
    ensureRuntimeContextStores(session);
    if (!Object.prototype.hasOwnProperty.call(session, 'totalCost')) session.totalCost = 0;
    if (!Object.prototype.hasOwnProperty.call(session, 'projectId')) session.projectId = null;
    if (!Object.prototype.hasOwnProperty.call(session, 'cwd')) session.cwd = null;
    if (!Object.prototype.hasOwnProperty.call(session, 'messages') || !Array.isArray(session.messages)) session.messages = [];
    if (!Object.prototype.hasOwnProperty.call(session, 'totalUsage') || !session.totalUsage) {
      session.totalUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    }
    if (!Object.prototype.hasOwnProperty.call(session, 'permissionMode')) session.permissionMode = session.agent === 'agy' ? 'default' : 'yolo';
    // 旧 Codex/OpenCode 会话没有显式强度字段；读取时统一补齐为 Default，避免 runtime 判断分叉。
    // 错误示范：只补 codex——OpenCode 会话会退化成 undefined，快照与控件都拿不到权威值。
    if (agentSupportsReasoningEffort(normalizeAgent(session.agent))
      && !Object.prototype.hasOwnProperty.call(session, 'reasoningEffort')) {
      session.reasoningEffort = null;
    }
    // 会话级 Provider 覆盖：codex / claude 各有一个字段（见 shared/provider-directory），
    // 旧会话缺字段时补 null，保证新旧数据形状一致。字段名由 sessionProviderOverrideField 统一决定。
    const providerAgent = normalizeAgent(session.agent);
    if (providerAgent === 'codex' || providerAgent === 'claude') {
      const providerField = sessionProviderOverrideField(providerAgent);
      if (!Object.prototype.hasOwnProperty.call(session, providerField)) session[providerField] = null;
    }
    // 兼容先创建会话、后保存项目的历史数据，按规范化路径恢复项目分组。
    // 会话必绑定项目：无 projectId 且有 cwd 时，命中已有项目或自动建项目（精确路径）。
    bindSessionToProject(session, ensureProjectForPath, normalizeProjectPathKey);
    return session;
  }

  function getSessionAgent(session) {
    return normalizeAgent(session?.agent);
  }

  /** 规范化单条会话元数据，若按 cwd 补齐了缺失 projectId 则仅回写 sessions 元数据行（免碰 messages）。 */
  function normalizeAndPersistSessionMeta(sessionMeta) {
    if (!sessionMeta) return null;
    const previousProjectId = sessionMeta.projectId || null;
    normalizeSession(sessionMeta);
    if ((sessionMeta.projectId || null) !== previousProjectId) {
      sessionStore.updateSessionMeta(sessionMeta.id, (meta) => {
        meta.projectId = sessionMeta.projectId || null;
      });
    }
    return sessionMeta;
  }

  function loadSession(id) {
    const safeId = sanitizeId(id);
    if (!safeId) return null;
    try {
      const session = sessionStore.loadSession(safeId);
      if (!session) return null;
      return normalizeAndPersistSessionMeta(session);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      deps.plog?.('ERROR', 'session_load_failed', {
        sessionId: id,
        path: sessionStore.dbPath,
        message: error?.message || String(error),
        stack: error?.stack || null,
      });
      throw error;
    }
  }

  /** 仅读取会话元数据与最新 recentCount 条尾窗（SQLite LIMIT 查尾，避免打开/预览/快照反序列化全量历史）。 */
  function loadSessionTailWindow(id, recentCount = initialHistoryCount) {
    const safeId = sanitizeId(id);
    if (!safeId) return null;
    const fetchLimit = Number.isFinite(recentCount) ? Math.max(0, Math.floor(recentCount)) + 1 : Number.POSITIVE_INFINITY;
    const tail = sessionStore.getSessionTailWindow(safeId, fetchLimit);
    if (!tail) return null;
    const sessionMeta = normalizeAndPersistSessionMeta(tail.sessionMeta);
    const tailSession = { ...sessionMeta, messages: tail.messages };
    const clientWindow = buildSessionMessagesForClient(tailSession, recentCount);
    // 若运行中 assistant 被追加到尾窗末尾且未替代已有消息，总条数同步 +1，与全量加载口径一致。
    const extraRunningDelta = Math.max(0, clientWindow.totalCount - tail.messages.length);
    const totalCount = tail.totalCount + extraRunningDelta;
    return {
      session: tailSession,
      messages: clientWindow.messages,
      totalCount,
    };
  }

  /** 按 (sessionId, messageId) 单行索引直查工具详情来源（运行中优先查 activeProcesses，免全量反序列化）。 */
  function resolveSessionToolMessage(sessionId, messageId) {
    const safeId = sanitizeId(sessionId);
    if (!safeId) return { sessionExists: false, message: null };
    const meta = sessionStore.getSessionMeta(safeId);
    if (!meta) return { sessionExists: false, message: null };
    const activeEntry = activeProcesses.get(safeId);
    if (activeEntry && activeEntry.assistantMessageId === messageId) {
      const runtime = snapshotBuilder.resolveMessageForToolDetails({ id: safeId, messages: [] }, messageId);
      if (runtime) return { sessionExists: true, message: runtime };
    }
    const found = sessionStore.getSessionMessageById(safeId, messageId);
    return { sessionExists: true, message: found?.message || null };
  }

  /** 单行写入 Codex 流式 checkpoint，并失效列表缓存（免全量重写历史消息）。 */
  function upsertCheckpointMessage(sessionId, checkpointId, message, updatedIso) {
    const safeId = sanitizeId(sessionId);
    if (!safeId) return false;
    const ok = sessionStore.upsertCheckpointMessage(safeId, checkpointId, message, updatedIso);
    if (ok) invalidateSessionListCache();
    return ok;
  }

  function saveSession(session) {
    normalizeSession(session);
    sessionStore.saveSession(session);
    invalidateSessionListCache();
  }

  function sessionModelLabel(session) {
    return session?.model ? String(session.model) : null;
  }

  function resolveDisplayModel(session) {
    if (typeof buildSessionModelMeta === 'function') return buildSessionModelMeta(session).displayModel || '';
    if (typeof resolveSessionDisplayModel === 'function') return resolveSessionDisplayModel(session);
    return sessionModelLabel(session) || '';
  }

  function buildSessionRuntimeMeta(session) {
    return snapshotBuilder.buildSessionRuntimeMeta(session);
  }

  function buildSessionMessagesForClient(session, recentCount = Number.POSITIVE_INFINITY) {
    return snapshotBuilder.buildSessionMessagesForClient(session, recentCount);
  }

  function sendHistoryChunks(ws, sessionId, chunks, index = 0) {
    if (!ws || ws.readyState !== 1 || index >= chunks.length) return;
    wsSend(ws, {
      type: 'session_history_chunk',
      sessionId,
      messages: chunks[index],
      remaining: Math.max(0, chunks.length - index - 1),
    });
    if (index >= chunks.length - 1) return;
    const scheduleNext = () => sendHistoryChunks(ws, sessionId, chunks, index + 1);
    if (ws.bufferedAmount > historyChunkBufferLimit) setTimeout(scheduleNext, historyChunkRetryMs);
    else setImmediate(scheduleNext);
  }

  /** 侧边栏导出固定读取目标会话，独立向前翻页，不改变正在查看的会话。 */
  function loadExportHistory(id: string, before: number) {
    const chunk = sessionStore.getSessionHistoryChunk(id, { before, chunkSize: 32 });
    if (!chunk) return null;
    refreshMessageAttachmentStates(chunk.messages);
    return {
      sessionId: id, updated: chunk.sessionMeta.updated, eventSequence: chunk.sessionMeta.eventSequence || 0,
      start: chunk.start, end: chunk.end, messages: chunk.messages.map(message => projectMessageToolDetails(message, id)),
    };
  }

  function sendHistoryChunkForLoadedCount(ws, sessionId, loadedCount, requestSeq, requestContext = {}) {
    const startedAt = Date.now();
    // 分页偏移是状态机输入，非法值不能伪装成“从最新消息重新分页”。
    if (!Number.isInteger(loadedCount) || loadedCount < 0) {
      return wsSend(ws, { type: 'error', message: 'Invalid history loadedCount', sessionId });
    }
    const safeId = sanitizeId(sessionId);
    const chunk = safeId ? sessionStore.getSessionHistoryChunk(safeId, {
      loadedAnchor: requestContext.loadedAnchor,
      loadedCount,
      chunkSize: historyChunkSize,
    }) : null;
    if (!chunk) return wsSend(ws, { type: 'error', message: 'Session not found' });
    const total = chunk.totalCount;
    const normalizedLoadedCount = Math.min(total, loadedCount);
    const { start, end, anchorResolved } = chunk;
    const anchorIndex = anchorResolved ? end : null;
    // 仅刷新当前分页返回块内的附件状态，不再扫整段历史的附件磁盘状态。
    refreshMessageAttachmentStates(chunk.messages);
    const messages = chunk.messages.map(message => projectMessageToolDetails(message, sessionId));
    wsSend(ws, {
      type: 'session_history_chunk',
      sessionId,
      messages,
      remaining: Math.ceil(start / historyChunkSize),
      historyRemaining: start,
      historyBuffered: total - start,
      historyTotal: total,
      requestSeq: Number.isFinite(requestSeq) ? requestSeq : null,
      loadSource: requestContext.loadSource || 'unknown',
      loadKind: requestContext.loadKind || requestContext.loadSource || 'history_page',
      loadScope: requestContext.loadScope || 'unknown',
      requestedCount: start < end ? end - start : 0,
      requestedRange: { start, end },
      loadedCountBefore: normalizedLoadedCount,
      loadedRangeBefore: { start: Math.max(0, total - normalizedLoadedCount), end: total },
      loadedAnchor: typeof requestContext.loadedAnchor === 'string' ? requestContext.loadedAnchor : null,
      anchorResolved,
      anchorIndex,
    });
    sendConnectionDebug?.(ws, 'history-chunk-sent', {
      sessionId,
      requestSeq: Number.isFinite(requestSeq) ? requestSeq : null,
      loadSource: requestContext.loadSource || 'unknown',
      loadKind: requestContext.loadKind || requestContext.loadSource || 'history_page',
      loadScope: requestContext.loadScope || 'unknown',
      requestedCount: historyChunkSize,
      requestedRange: { start, end },
      loadedCount: normalizedLoadedCount,
      loadedRange: { start: Math.max(0, total - normalizedLoadedCount), end: total },
      messageCount: messages.length,
      returnedRange: { start, end },
      bufferedRangeAfter: { start, end: total },
      historyRemaining: start,
      historyBuffered: total - start,
      historyTotal: total,
      loadedAnchor: typeof requestContext.loadedAnchor === 'string' ? requestContext.loadedAnchor : null,
      anchorResolved,
      anchorIndex,
      durationMs: Date.now() - startedAt,
    });
  }

  function collectSessionListSnapshot(options = {}) {
    const startedAt = Date.now();
    // 仅查 SQLite sessions 元数据表（自动懒迁移遗留 JSON），完全跳过 session_messages 正文反序列化。
    const metas = sessionStore.listSessionMetas();
    const sessions = [];
    for (const meta of metas) {
      try {
        normalizeAndPersistSessionMeta(meta);
        const agent = getSessionAgent(meta);
        sessions.push({
          id: meta.id,
          title: meta.title || 'Untitled',
          updated: meta.updated,
          ...getSessionReadState(meta),
          flagged: !!meta.flagged,
          agent,
          ...(agent === 'agy' ? { mode: meta.permissionMode || 'default', permissionModeRevision: meta.permissionModeRevision ?? 0 } : {}),
          codexProviderOverride: meta.codexProviderOverride ?? null,
          claudeProviderOverride: meta.claudeProviderOverride ?? null,
          // 列表是轻量投影：只回显该 Agent 真正支持的档位，脏值按 Default 处理。
          reasoningEffort: normalizeReasoningEffort(meta.reasoningEffort, agent),
          projectId: meta.projectId || null,
          cwd: meta.cwd || null,
          importedFrom: meta.importedFrom || null,
          // isRunning 是内存态（活动进程），实时合并。
          isRunning: activeProcesses.has(meta.id),
        });
      } catch (error) {
        deps.plog?.('ERROR', 'session_list_entry_failed', {
          sessionId: meta?.id || null,
          message: error?.message || String(error),
          stack: error?.stack || null,
        });
      }
    }
    sessions.sort((a, b) => +new Date(b.updated || 0) - +new Date(a.updated || 0));
    deps.plog?.('INFO', 'session_list_build', {
      fileCount: metas.length,
      parsedCount: metas.length,
      reusedCount: 0,
      parsedBytes: 0,
      storage: 'sqlite',
      forceRefresh: !!options.forceRefresh,
      durationMs: Date.now() - startedAt,
    });
    return sessions;
  }

  function getSessionListSnapshot(options = {}) {
    const now = Date.now();
    if (!options.forceRefresh && sessionListCache.expiresAt > now) return sessionListCache.sessions;
    const sessions = collectSessionListSnapshot(options);
    sessionListCache.sessions = sessions;
    sessionListCache.expiresAt = now + sessionListCacheTtlMs;
    return sessions;
  }

  function sendSessionList(ws, options = {}) {
    // 错误示范：分发预构建列表时不要再传 forceRefresh；它只属于 getSessionListSnapshot 构建层。
    const startedAt = Date.now();
    const sessions = Array.isArray(options.sessions) ? options.sessions : getSessionListSnapshot(options);
    wsSend(ws, { type: 'session_list', sessions });
    sendConnectionDebug?.(ws, 'session-list-sent', {
      count: sessions.length,
      forceRefresh: !!options.forceRefresh,
      durationMs: Date.now() - startedAt,
    });
  }

  function buildSessionInfoPayload(session, overrides = {}) {
    return snapshotBuilder.buildSessionInfoPayload(session, overrides);
  }

  // 截断只声明历史策略；退出等待、并发互斥、身份清除与提交由公共服务处理。
  async function handleTruncateSessionForEdit(ws, msg) {
    const sessionId = String(msg?.sessionId || '').trim();
    try {
      const result = await deps.contextReset.run(sessionId, {
        prepare(session) {
          const plan = planTruncateSessionForEdit(session.messages, msg?.anchor);
          if (plan.error === 'missing_anchor') throw new Error('该消息缺少稳定锚点，无法截断编辑。');
          if (!plan.ok) throw new Error('找不到要截断编辑的消息，历史未修改。');
          return plan;
        },
        apply(session, plan) {
          session.messages = plan.messages;
          markPendingTruncateEditCarryover(session, plan.anchor);
          // 截断删除了提醒对应的后续结果，清掉当前通知版并留给 publish 广播。
          (plan as any).clearedUnread = getSessionReadState(session).hasUnread;
          clearSessionUnread(session);
        },
        publish(session, plan) {
          // 截断收尾只广播数据，不能抢回等待期间已切走的连接。
          // 权威事件同步到所有观看设备，输入框回填只发给执行截断的页面。
          const readState = getSessionReadState(session);
          const synchronized = deps.broadcastResetSnapshot(session);
          if ((plan as any).clearedUnread) {
            invalidateSessionListCache();
            const stateMessage = { type: 'session_read_state', sessionId, ...readState };
            for (const client of deps.getAuthenticatedClients?.() || []) wsSend(client, stateMessage);
          }
          sendSessionList(ws, { forceRefresh: true });
          wsSend(ws, { type: 'session_truncated_for_edit', sessionId, text: plan.editText, anchor: plan.anchor });
          return synchronized;
        },
      });
      if (!result.synchronized) wsSend(ws, { type: 'error', sessionId, message: '截断已保存，但实时同步失败，请重新载入会话。' });
    } catch (error) {
      wsSend(ws, { type: 'error', sessionId, message: error instanceof Error ? error.message : String(error) });
    }
  }

  function buildSessionPreviewPayload(sessionId, recentCount = preloadPreviewMessageCount) {
    // SQLite 尾窗直查：仅读取最新 recentCount+1 条，避免批量预览反序列化几十个完整会话。
    const previewWindow = loadSessionTailWindow(sessionId, recentCount);
    if (!previewWindow) return null;
    const { session, messages: recentMessages, totalCount } = previewWindow;
    return projectSessionPreviewPayload(buildSessionInfoPayload(session, {
      messages: recentMessages,
      historyTotal: totalCount,
      historyBuffered: recentMessages.length,
      historyPending: totalCount > recentMessages.length,
      preloadOnly: true,
    }));
  }

  /** 暴露给 HTTP 批量预览；WebSocket preload 仍保留为旧客户端降级路径。 */
  function buildSessionPreview(sessionId, limit = preloadPreviewMessageCount) {
    return buildSessionPreviewPayload(sessionId, limit);
  }

  /** 共享会话绑定只切换事件路由；未读状态必须由显式阅读确认推进。 */
  function bindConnectionToSession(ws, session) {
    const activeEntry = bindSessionView(wsSessionMap, activeProcesses, ws, session.id);
    const hadUnread = !!session.hasUnread;
    if (typeof deps.plog === 'function') {
      deps.plog('INFO', 'unread_debug_handle_load_session', {
        sessionId: session.id,
        hadUnread,
        currentStoredUnread: !!session.hasUnread,
      });
    }
    return { hadUnread, activeEntry };
  }

  /** 显式确认当前通知版本；只推进元数据，绝不写正文事件或更新时间。 */
  function handleSessionRead(ws, sessionId, notificationVersion) {
    const rawId = String(sessionId || '');
    const safeId = sanitizeId(rawId);
    if (!safeId || safeId !== rawId) return wsSend(ws, { type: 'error', message: 'Invalid session id', sessionId });
    let advanced = false;
    // updateSessionMeta 在单一 SQLite 事务中校验版本并返回事务内的当前元数据。
    const saved = sessionStore.updateSessionMeta(safeId, stored => {
      advanced = markSessionRead(stored, notificationVersion);
      return advanced;
    });
    if (!saved) return wsSend(ws, { type: 'error', message: 'Session not found', sessionId: safeId });
    const state = getSessionReadState(saved);
    if (advanced) {
      invalidateSessionListCache();
      deps.plog?.('INFO', 'session_read_advanced', {
        sessionId: safeId,
        wsId: ws?.wsId || null,
        notificationVersion: state.notificationVersion,
        readVersion: state.readVersion,
      });
      const payload = { type: 'session_read_state', sessionId: safeId, ...state };
      for (const client of deps.getAuthenticatedClients?.() || []) wsSend(client, payload);
    } else if (Number.isSafeInteger(notificationVersion) && notificationVersion <= state.notificationVersion) {
      // 重复或迟到回执仅回当前状态给请求端，兼容 ACK 丢失和会话切换期间的弱网重试。
      wsSend(ws, { type: 'session_read_state', sessionId: safeId, ...state });
    }
  }

  /** focus_session 只维护事件路由和轻量元数据，不读取 session_messages 表也不返回消息正文。 */
  function handleFocusSession(ws, sessionId, requestContext = {}) {
    const safeId = sanitizeId(sessionId);
    if (!safeId) return wsSend(ws, { type: 'error', message: 'Invalid session id', sessionId });
    const session = normalizeAndPersistSessionMeta(sessionStore.getSessionMeta(safeId));
    if (!session) return wsSend(ws, { type: 'error', message: 'Session not found', sessionId: safeId });
    const { hadUnread } = bindConnectionToSession(ws, session);
    wsSend(ws, {
      type: 'session_focused',
      sessionId: safeId,
      loadRequestId: typeof requestContext.loadRequestId === 'string' ? requestContext.loadRequestId : null,
      isRunning: activeProcesses.has(safeId),
      // 重连复用旧 HTTP 时用轻量版本证明是否需要再次校验，不把消息正文塞进 ack。
      updated: session.updated ?? null,
      eventSequence: session.eventSequence || 0,
      ...getSessionReadState(session),
      hadUnread,
    });
  }

  function handleNewSession(ws, msg) {
    const requestedProjectId = String(msg?.projectId || '').trim();
    const projects = loadProjectsConfig?.().projects || [];
    const matchedProject = requestedProjectId
      ? (Array.isArray(projects) ? projects.find((project) => String(project?.id || '') === requestedProjectId) : null)
      : null;
    const cwd = msg?.cwd
      ? normalizeProjectPathKey(msg.cwd)
      : (matchedProject?.path ? normalizeProjectPathKey(matchedProject.path) : (process.env.HOME || process.cwd()));
    // 会话必绑定项目：未显式指定项目时，按 cwd 命中已有项目或自动建项目（精确路径）。
    const ensuredProjectId = matchedProject?.id
      || ensureProjectForPath?.(cwd)?.project?.id
      || null;
    const agent = normalizeAgent(msg?.agent);
    // Antigravity 新建会话独立审批。只有对已有会话显式 set_mode 才可开启 YOLO。
    const requestedMode = agent === 'agy'
      ? (msg?.mode === 'plan' ? 'plan' : 'default')
      : (['default', 'plan', 'yolo'].includes(msg?.mode) ? msg.mode : 'yolo');
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const session = {
      id,
      title: 'New Chat',
      created: now,
      updated: now,
      agent,
      claudeSessionId: null,
      claudeRuntimeFingerprint: null,
      codexThreadId: null,
      codexRuntimeFingerprint: null,
      runtimeContexts: createEmptyRuntimeContexts(),
      model: null,
      // 只有支持会话级 Provider 的 Agent 才写入对应字段，其余保持与历史一致（不出现该键）。
      ...(agent === 'codex' || agent === 'claude'
        ? { [sessionProviderOverrideField(agent)]: null }
        : {}),
      // 支持思考强度的 Agent 新建即写入 Default(null)，其余保持历史形状（不出现该键）。
      reasoningEffort: agentSupportsReasoningEffort(agent) ? null : undefined,
      permissionMode: requestedMode,
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      cwd,
      projectId: ensuredProjectId,
    };
    saveSession(session);
    if (ensuredProjectId) promoteProjectToFront(ensuredProjectId);
    bindSessionView(wsSessionMap, activeProcesses, ws, id);
    wsSend(ws, buildSessionInfoPayload(session, {
      messages: [],
      historyPending: false,
    }));
    sendSessionList(ws);
    // 仅发起创建的页面切换视图，后台快照继续只更新缓存。
    wsSend(ws, { type: 'session_created', sessionId: id });
  }

  function handleLoadSession(ws, sessionId, requestContext = {}) {
    const startedAt = Date.now();
    const loadStartedAt = Date.now();
    // 权威加载仅从 SQLite 读取尾部窗口（默认 12+1 条），不再全量反序列化数百条历史消息。
    const clientWindow = loadSessionTailWindow(sessionId, initialHistoryCount);
    const parseDurationMs = Date.now() - loadStartedAt;
    // HTTP 恢复到 WS 后仍须回显请求归属，不能把读取失败当作无作用域的运行错误。
    if (!clientWindow) return wsSend(ws, { type: 'error', message: 'Session not found', sessionId,
      loadRequestId: typeof requestContext.loadRequestId === 'string' ? requestContext.loadRequestId : null,
      loadScope: 'in_session' });
    const { session, messages: recentMessages, totalCount: clientMessageCount } = clientWindow;
    const windowBuildDurationMs = 0;
    const historyPending = clientMessageCount > recentMessages.length;
    const activeProcess = activeProcesses.has(sessionId);
    let diagnosticsDurationMs = 0;
    if (typeof deps.plog === 'function' && (historyPending || activeProcess)) {
      const summaryStartedAt = Date.now();
      deps.plog('INFO', 'reply_history_server:payload_window', {
        sessionId: sessionId.slice(0, 8),
        fullSessionId: sessionId,
        source: 'load_session',
        loadSource: requestContext.loadSource || 'session_navigation',
        loadKind: requestContext.loadKind || requestContext.loadSource || 'session_navigation',
        activeProcess,
        historyTotal: clientMessageCount,
        historyBuffered: recentMessages.length,
        historyRemaining: Math.max(0, clientMessageCount - recentMessages.length),
        historyPending,
        recentSummary: summarizeReplyHistoryMessages(recentMessages),
        fullSummary: null,
      });
      diagnosticsDurationMs = Date.now() - summaryStartedAt;
    }
    const { hadUnread, activeEntry } = bindConnectionToSession(ws, session);
    wsSend(ws, buildSessionInfoPayload(session, {
      messages: recentMessages,
      ...getSessionReadState(session),
      hadUnread,
      historyTotal: clientMessageCount,
      historyBuffered: recentMessages.length,
      historyPending,
      loadSource: requestContext.loadSource || 'session_navigation',
      loadKind: requestContext.loadKind || requestContext.loadSource || 'session_navigation',
      loadScope: 'in_session',
      loadRequestId: typeof requestContext.loadRequestId === 'string' ? requestContext.loadRequestId : null,
      viewBound: true,
      // load_session 是用户当前会话的权威读取，不能被浏览器保留的旧缓存覆盖。
      authoritative: true,
    }));
    sendConnectionDebug?.(ws, 'session-load-sent', {
      sessionId,
      // wsSend 入队不代表浏览器已收到；客户端收到时再用同一 request ID 计算端到端耗时。
      completionScope: 'queued_to_websocket',
      loadSource: requestContext.loadSource || 'session_navigation',
      loadKind: requestContext.loadKind || requestContext.loadSource || 'session_navigation',
      loadScope: 'in_session',
      loadRequestId: typeof requestContext.loadRequestId === 'string' ? requestContext.loadRequestId : null,
      // load_session 返回的是最近窗口，不是完整历史；日志中的数量必须对应实际返回窗口。
      requestedCount: recentMessages.length,
      // 分段耗时直接进 plog，便于和客户端时间线对齐（parse / 构建窗口 / 诊断摘要）。
      requestedRange: { start: Math.max(0, clientMessageCount - recentMessages.length), end: clientMessageCount },
      returnedCount: recentMessages.length,
      returnedRange: { start: Math.max(0, clientMessageCount - recentMessages.length), end: clientMessageCount },
      loadedRange: { start: Math.max(0, clientMessageCount - recentMessages.length), end: clientMessageCount },
      messageCount: recentMessages.length,
      historyTotal: clientMessageCount,
      historyPending,
      parseDurationMs,
      windowBuildDurationMs,
      diagnosticsDurationMs,
      durationMs: Date.now() - startedAt,
    });
    deps.plog?.('INFO', 'session_load_handler_profile', {
      sessionId,
      fileBytes: sessionStore.getSessionPayloadBytes(sanitizeId(sessionId)),
      messageTotal: clientMessageCount,
      windowSize: recentMessages.length,
      historyPending,
      parseDurationMs,
      windowBuildDurationMs,
      diagnosticsDurationMs,
      durationMs: Date.now() - startedAt,
    });
    if (activeEntry) {
      wsSend(ws, buildResumeGeneratingPayload(sessionId, activeEntry));
    }
  }

  function handlePreloadSession(ws, sessionId, requestContext = {}) {
    // 新客户端按请求归属拒绝迟到响应；旧客户端不传 ID 时仍保留原协议。
    const identity = { sessionId, preloadOnly: true,
      loadRequestId: typeof requestContext.loadRequestId === 'string' ? requestContext.loadRequestId : null };
    const payload = buildSessionPreviewPayload(sessionId);
    if (!payload) return wsSend(ws, { type: 'error', message: 'Session not found', ...identity });
    if (typeof deps.plog === 'function') {
      deps.plog('INFO', 'session_payload_preload', {
        sessionId,
        loadSource: requestContext.loadSource || 'session_list_preload',
        loadKind: requestContext.loadKind || 'preload',
        loadScope: 'out_of_session',
        preloadOnly: !!payload.preloadOnly,
        messageCount: Array.isArray(payload.messages) ? payload.messages.length : 0,
        historyPending: !!payload.historyPending,
        historyBuffered: Number.isFinite(payload.historyBuffered) ? payload.historyBuffered : null,
      });
    }
    sendConnectionDebug?.(ws, 'history-load-context', {
      sessionId,
      loadSource: requestContext.loadSource || 'session_list_preload',
      loadKind: requestContext.loadKind || 'preload',
      loadScope: 'out_of_session',
      loadMode: 'session_snapshot',
      requestedCount: null,
      requestedRange: null,
      loadedCountBefore: null,
      loadedRangeBefore: null,
      returnedCount: Array.isArray(payload.messages) ? payload.messages.length : 0,
      returnedRange: Number.isFinite(payload.historyTotal)
        ? {
          start: Math.max(0, payload.historyTotal - (Array.isArray(payload.messages) ? payload.messages.length : 0)),
          end: payload.historyTotal,
        }
        : null,
      loadedCountAfter: Number.isFinite(payload.historyBuffered) ? payload.historyBuffered : null,
      loadedRangeAfter: Number.isFinite(payload.historyTotal) && Number.isFinite(payload.historyBuffered)
        ? {
          start: Math.max(0, payload.historyTotal - payload.historyBuffered),
          end: payload.historyTotal,
        }
        : null,
      remaining: Number.isFinite(payload.historyRemaining) ? payload.historyRemaining : null,
      preload: true,
    });
    wsSend(ws, { ...payload, ...identity });
  }

  function handleRequestSessionHistory(ws, sessionId, loadedCount, requestSeq, requestContext = {}) {
    sendHistoryChunkForLoadedCount(ws, sessionId, loadedCount, requestSeq, requestContext);
  }

  /** 重连后仅回放客户端尚未确认的连续事件，失败时要求快照校正。 */
  function handleReplaySessionEvents(ws, sessionId, afterSeq) {
    // 回放请求必须验证原始 ID，不能把非法输入清洗成另一个合法会话。
    const safeSessionId = isValidSessionId(sessionId) ? String(sessionId) : '';
    const sequence = Number(afterSeq);
    if (!safeSessionId || !Number.isInteger(sequence) || sequence < 0) {
      return wsSend(ws, { type: 'session_event_correction', sessionId: safeSessionId || sessionId, message: '无效的会话事件回放请求。' });
    }
    try {
      const events = sessionEventStore.read(safeSessionId, sequence);
      for (const event of events) {
        if (event.payload.turnTerminal === true) traceTerminalEventSend(ws, event, 'replay', deps.plog);
        wsSend(ws, { type: 'session_event', event });
      }
    } catch (error) {
      if (error instanceof SessionReplayCursorExpired) {
        deps.plog?.('INFO', 'session_event_replay_cursor_expired', {
          sessionId: safeSessionId, afterSeq: sequence, checkpointSeq: error.checkpointSequence,
        });
      } else {
        const cause = error?.cause;
        deps.plog?.('ERROR', 'session_event_replay_failed', {
          sessionId: safeSessionId,
          afterSeq: sequence,
          message: error?.message || String(error),
          stack: error?.stack || null,
          ...(cause instanceof Error ? { cause: { message: cause.message, stack: cause.stack } } : {}),
        });
      }
      wsSend(ws, { type: 'session_event_correction', sessionId: safeSessionId, message: '会话事件无法安全回放，请重新载入会话。' });
    }
  }

  // 删除单个会话及其附件/导入产物；不广播，供 handleDeleteSession 与级联删除复用。
  function deleteSessionById(sessionId) {
    const safeId = sanitizeId(sessionId);
    if (!safeId) return;
    // 未迁移旧 JSON 直接原地提取删除所需信息，不经迁移归档流程，避免已删会话在 _migrated-json/ 留下明文副本。
    const { meta, attachmentIds } = sessionStore.inspectSessionForDeletion(safeId);
    for (const rawAttachmentId of attachmentIds) {
      const attachmentId = sanitizeId(rawAttachmentId);
      if (!attachmentId) continue;
      const metaFile = loadAttachmentMeta(attachmentsDir, attachmentId);
      for (const target of [
        attachmentMetaPath(attachmentsDir, attachmentId),
        attachmentThumbPath(attachmentsDir, attachmentId),
        resolveAttachmentStoragePath(rootDir, metaFile),
      ].filter(Boolean)) {
        try {
          if (fs.existsSync(target)) fs.unlinkSync(target);
        } catch {}
      }
    }
    if (meta?.agent === 'codex') deleteImportedCodexArtifacts(meta);
    fs.rmSync(path.join(sessionsDir, '_generated-images', safeId), { recursive: true, force: true });
    deps.onSessionDeleted?.(safeId);
    sessionStore.deleteSession(safeId);
  }

  /**
   * 级联删除某项目下的全部会话（会话不得脱离项目单独存在）。
   * 错误示范：不要按「路径前缀」匹配会话删除——`/data/foo` 会误删 `/data/foo-bar` 的会话；
   * 归属一律以 `session.projectId` 精确相等为准（D5/D8）。
   * 删除是全局可见变更：向所有已认证客户端广播刷新后的会话列表，避免本端/多端残留幽灵会话。
   * 返回被删除的会话 id 列表。
   */
  function deleteSessionsByProject(projectId) {
    const target = String(projectId || '').trim();
    if (!target) return [];
    const matchedIds = sessionStore.listSessionIdsByProject(target);
    const deleted = [];
    for (const sessionId of matchedIds) {
      try {
        deleteSessionById(sessionId);
        deleted.push(sessionId);
      } catch {}
    }
    if (deleted.length > 0) {
      invalidateSessionListCache();
      // 广播而非单发：删除项目后，其他已认证客户端持有的旧会话列表同样必须失效。
      for (const client of deps.getAuthenticatedClients?.() || []) sendSessionList(client);
    }
    return deleted;
  }

  function handleDeleteSession(ws, sessionId) {
    try {
      deleteSessionById(sessionId);
      invalidateSessionListCache();
      sendSessionList(ws);
    } catch {
      wsSend(ws, { type: 'error', message: 'Failed to delete session' });
    }
  }

  function handleRenameSession(ws, sessionId, title) {
    const safeSessionId = sanitizeId(sessionId);
    if (!safeSessionId || !title) return;
    const nextTitle = String(title).slice(0, 100);
    // 重命名仅更新 sessions 元数据行，免读写历史消息体。
    const updated = sessionStore.updateSessionMeta(safeSessionId, (meta) => {
      meta.title = nextTitle;
    });
    if (!updated) return;
    invalidateSessionListCache();
    sendSessionList(ws);
    wsSend(ws, { type: 'session_renamed', sessionId: safeSessionId, title: nextTitle });
  }

  /** 设置或取消会话的视觉标记（仅更新元数据，不修改 updated 时间并向所有已认证客户端广播）。 */
  function handleSetSessionFlagged(ws, sessionId, flagged) {
    // 严格校验原始会话 ID，禁止把含非法字符的输入清洗成其他合法会话。
    if (typeof sessionId !== 'string' || !isValidSessionId(sessionId) || typeof flagged !== 'boolean') return;
    const updated = sessionStore.updateSessionMeta(sessionId, (meta) => {
      if (flagged) meta.flagged = true;
      else delete meta.flagged;
    });
    if (!updated) return;
    invalidateSessionListCache();
    const message = { type: 'session_flagged', sessionId, flagged };
    const clients = typeof deps.getAuthenticatedClients === 'function' ? deps.getAuthenticatedClients() : [];
    const recipients = new Set([...(Array.isArray(clients) ? clients : []), ws].filter(Boolean));
    for (const client of recipients) wsSend(client, message);
  }

  function handleSetMode(ws, sessionId, mode) {
    const validModes = ['default', 'plan', 'yolo'];
    if (!validModes.includes(mode)) return;
    if (sessionId) {
      const safeId = sanitizeId(sessionId);
      const meta = safeId ? normalizeAndPersistSessionMeta(sessionStore.getSessionMeta(safeId)) : null;
      if (!meta) return wsSend(ws, { type: 'mode_change_rejected', sessionId, message: '会话已不存在，权限模式未修改。' });
      const isAgy = getSessionAgent(meta) === 'agy';
      // Antigravity 的免审批授权必须来自正在查看该会话的已认证连接。
      if (isAgy && wsSessionMap.get(ws) !== meta.id) {
        return wsSend(ws, { type: 'mode_change_rejected', sessionId: meta.id,
          message: '当前连接尚未订阅此会话，请重新打开会话后再切换权限模式。' });
      }
      const nextRevision = isAgy ? (meta.permissionModeRevision ?? 0) + 1 : meta.permissionModeRevision;
      const nowIso = new Date().toISOString();
      const saved = sessionStore.updateSessionMeta(meta.id, (stored) => {
        if (isAgy) stored.permissionModeRevision = nextRevision;
        stored.permissionMode = mode;
        stored.updated = nowIso;
      });
      invalidateSessionListCache();
      if (saved) {
        const message = { type: 'mode_changed', mode, sessionId: meta.id, settings: projectSessionSettings(saved),
          ...(isAgy ? { permissionModeRevision: nextRevision } : {}) };
        wsSend(ws, message);
        for (const client of deps.getAuthenticatedClients?.() || []) {
          if (client !== ws && wsSessionMap.get(client) === meta.id) wsSend(client, message);
        }
        return;
      }
    }
    wsSend(ws, { type: 'mode_changed', mode });
  }

  // 思考强度保存复用会话层唯一的 load/save/广播边界，避免 UI 或 runtime 各写一份。
  const { handleSetSessionReasoningEffort } = setupSessionReasoningEffort({
    loadSession,
    saveSession,
    getSessionAgent,
    getAuthenticatedClients: deps.getAuthenticatedClients,
    wsSessionMap,
    wsSend,
    sendSessionList,
    // OpenCode 的档位取决于「实际生效模型」声明的 variants；由组合根统一解析，这里只透传。
    getOpencodeEffortVariants: deps.getOpencodeEffortVariants,
  });

  // Provider 覆盖复用会话层保存/广播边界；目录只包含 runtime 需要的原生 Provider 名称。
  const { handleSetSessionProvider } = setupSessionProvider({
    loadSession,
    saveSession,
    getSessionAgent,
    getProviderDirectory: deps.getCodexNativeProviderDirectory,
    // claude 的 Provider 档案与 codex 的原生目录相互独立：一个是 settings.<id>.json，一个是 config.toml。
    getClaudeProviderDirectory: () => {
      const claudeProfiles = readClaudeProviderProfiles(null, deps.plog);
      return {
        claudeProviders: claudeProfiles.profiles.map((profile) => profile.id),
        readError: claudeProfiles.readError,
      };
    },
    getAuthenticatedClients: deps.getAuthenticatedClients,
    wsSessionMap,
    wsSend,
    sendSessionList,
  });

  return {
    buildSessionRuntimeMeta,
    getSessionAgent,
    handleDeleteSession,
    deleteSessionsByProject,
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
    getSessionListSnapshot,
    invalidateSessionListCache,
    loadSession,
    loadSessionTailWindow,
    loadExportHistory,
    resolveSessionToolMessage,
    upsertCheckpointMessage,
    saveSession,
    sendSessionList,
    sessionModelLabel,
    buildSessionSnapshot: snapshotBuilder.buildSessionInfoPayload,
    buildSessionMessagesForClient,
    resolveMessageForToolDetails: snapshotBuilder.resolveMessageForToolDetails,
    buildSessionPreview,
    handleFocusSession,
    handleSessionRead,
    sessionEventStore,
    sessionStore,
  };
}
