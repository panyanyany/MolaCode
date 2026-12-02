// @ts-nocheck

import { bindSessionView } from './session-view';
import { traceTerminalEventSend } from './session-terminal-delivery';
import { projectMessageToolDetails } from './session-tool-details';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { summarizeReplyHistoryMessages } from './reply-history-debug';
import { createEmptyRuntimeContexts, ensureRuntimeContextStores } from './runtime-contexts';
import { markPendingTruncateEditCarryover, planTruncateSessionForEdit } from './session-truncate-edit';
import { resolveHistoryChunkRange } from './session-message-window';
import { createSessionEventStore, SessionReplayCursorExpired } from './session-events';
import { bindSessionToProject } from './session-project-assignment';
import { createSessionSnapshotBuilder } from './session-snapshot-builder';
import { readClaudeProviderProfiles } from './claude-provider-profiles';
import { sessionProviderOverrideField } from '../src/shared/provider-directory';
import { turnStartedAtIso } from './turn-timing';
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
    writeJsonAtomic,
    wsSend,
    sendConnectionDebug,
    promoteProjectToFront,
  } = deps;

  if (typeof promoteProjectToFront !== 'function') {
    throw new Error('setupSessions requires promoteProjectToFront');
  }

  // 事件日志与会话 JSON 并存，阶段一只补齐元数据，不改变旧快照协议。
  const sessionEventStore = createSessionEventStore({ sessionsDir });
  // 快照构建统一委托给独立模块，避免 WebSocket 与 HTTP 未来各写一份元数据组装。
  const snapshotBuilder = createSessionSnapshotBuilder({
    normalizeSession,
    getAgent: getSessionAgent,
    activeProcesses,
    refreshAttachments: refreshMessageAttachmentStates,
    resolveDisplayModel,
  });

  function sanitizeId(id) {
    return String(id || '').replace(/[^a-zA-Z0-9\-]/g, '');
  }

  function sessionPath(id) {
    return path.join(sessionsDir, `${sanitizeId(id)}.json`);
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

  function collectSessionAttachmentIds(session) {
    const ids = new Set();
    for (const message of Array.isArray(session?.messages) ? session.messages : []) {
      for (const attachment of Array.isArray(message?.attachments) ? message.attachments : []) {
        const id = sanitizeId(attachment?.id || '');
        if (id) ids.add(id);
      }
    }
    return Array.from(ids);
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

  function refreshSessionAttachmentStates(session) {
    refreshMessageAttachmentStates(session?.messages);
    return session;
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

  function loadSession(id) {
    try {
      const session = JSON.parse(fs.readFileSync(sessionPath(id), 'utf8'));
      const previousProjectId = session.projectId || null;
      normalizeSession(session);
      // 在读取时持久化一次迁移，避免后续重启再次把已恢复会话作为虚拟项目显示。
      if ((session.projectId || null) !== previousProjectId) writeJsonAtomic(sessionPath(session.id), session);
      return session;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      deps.plog?.('ERROR', 'session_load_failed', {
        sessionId: id,
        path: sessionPath(id),
        message: error?.message || String(error),
        stack: error?.stack || null,
      });
      throw error;
    }
  }

  function saveSession(session) {
    normalizeSession(session);
    writeJsonAtomic(sessionPath(session.id), session);
    // mtime+size 只能覆盖外部修改；本进程保存后精确失效，排除同尺寸同毫秒写入的极端漏判。
    invalidateSessionListEntry(session.id);
    invalidateSessionListCache();
  }

  function invalidateSessionListEntry(sessionId) {
    // key 生成必须只由列表缓存模块维护；调用方不要手写文件名。
    sessionListEntryCache.delete(`${sanitizeId(sessionId)}.json`);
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

  function sendHistoryChunkForLoadedCount(ws, sessionId, loadedCount, requestSeq, requestContext = {}) {
    const startedAt = Date.now();
    // 分页偏移是状态机输入，非法值不能伪装成“从最新消息重新分页”。
    if (!Number.isInteger(loadedCount) || loadedCount < 0) {
      return wsSend(ws, { type: 'error', message: 'Invalid history loadedCount', sessionId });
    }
    const session = loadSession(sessionId);
    if (!session) return wsSend(ws, { type: 'error', message: 'Session not found' });
    refreshSessionAttachmentStates(session);
    const total = Array.isArray(session.messages) ? session.messages.length : 0;
    const normalizedLoadedCount = Math.min(total, loadedCount);
    // 客户端上报的 loadedCount 可能落后于真实渲染窗口（快照只同步元数据时）；
    // 带上画面最旧一条消息的身份时以它为边界切块，避免返回的历史块与画面之间留下空洞。
    const range = resolveHistoryChunkRange({
      messages: session.messages,
      loadedCount: normalizedLoadedCount,
      loadedAnchor: requestContext.loadedAnchor,
      chunkSize: historyChunkSize,
    });
    const { start, end } = range;
    const messages = session.messages.slice(start, end).map(message => projectMessageToolDetails(message, sessionId));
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
      anchorResolved: range.anchorIndex !== null,
      anchorIndex: range.anchorIndex,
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
      anchorResolved: range.anchorIndex !== null,
      anchorIndex: range.anchorIndex,
      durationMs: Date.now() - startedAt,
    });
  }

  // 列表只需要元数据，但会话文件 88% 的字节是 messages；按 mtime+size 缓存每个文件的解析结果，
  // 避免每次重建都把 70MB+ 的消息体重新解析一遍。
  const sessionListEntryCache = new Map();

  function collectSessionListSnapshot(options = {}) {
    const startedAt = Date.now();
    const files = fs.readdirSync(sessionsDir).filter((file) => file.endsWith('.json'));
    const liveFiles = new Set(files);
    for (const cachedFile of Array.from(sessionListEntryCache.keys())) {
      if (!liveFiles.has(cachedFile)) sessionListEntryCache.delete(cachedFile);
    }
    const sessions = [];
    let reusedCount = 0;
    let parsedCount = 0;
    let parsedBytes = 0;
    for (const file of files) {
      const filePath = path.join(sessionsDir, file);
      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch (error) {
        sessionListEntryCache.delete(file);
        if (error?.code !== 'ENOENT') {
          deps.plog?.('ERROR', 'session_list_stat_failed', {
            path: filePath,
            message: error?.message || String(error),
            stack: error?.stack || null,
          });
        }
        continue;
      }
      const cached = sessionListEntryCache.get(file);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        // isRunning 是内存态（活动进程），不能跟着文件缓存一起复用。
        sessions.push({ ...cached.entry, isRunning: activeProcesses.has(cached.entry.id) });
        reusedCount += 1;
        continue;
      }
      try {
        const session = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        parsedCount += 1;
        parsedBytes += stat.size;
        const previousProjectId = session.projectId || null;
        normalizeSession(session);
        // 首次会话列表即可完成迁移，避免用户必须打开该会话才会恢复持久化归属。
        if ((session.projectId || null) !== previousProjectId) {
          writeJsonAtomic(filePath, session);
          // 迁移回写会推进 mtime，重新取一次，避免下一次重建白白重解析。
          try {
            stat = fs.statSync(filePath);
          } catch (error) {
            // 回写成功后 stat 失败是异常路径；保留旧 stat 继续列表，但必须留下堆栈定位。
            deps.plog?.('ERROR', 'session_list_stat_after_write_failed', {
              path: filePath,
              message: error?.message || String(error),
              stack: error?.stack || null,
            });
          }
        }
        const entry = {
          id: session.id,
          title: session.title || 'Untitled',
          updated: session.updated,
          hasUnread: !!session.hasUnread,
          agent: getSessionAgent(session),
          codexProviderOverride: session.codexProviderOverride ?? null,
          claudeProviderOverride: session.claudeProviderOverride ?? null,
          // 列表是轻量投影：只回显该 Agent 真正支持的档位，脏值按 Default 处理。
          reasoningEffort: normalizeReasoningEffort(session.reasoningEffort, getSessionAgent(session)),
          projectId: session.projectId || null,
          cwd: session.cwd || null,
          importedFrom: session.importedFrom || null,
        };
        sessionListEntryCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, entry });
        sessions.push({ ...entry, isRunning: activeProcesses.has(entry.id) });
      } catch (error) {
        deps.plog?.('ERROR', 'session_list_entry_failed', {
          path: filePath,
          message: error?.message || String(error),
          stack: error?.stack || null,
        });
      }
    }
    sessions.sort((a, b) => +new Date(b.updated || 0) - +new Date(a.updated || 0));
    deps.plog?.('INFO', 'session_list_build', {
      fileCount: files.length,
      parsedCount,
      reusedCount,
      parsedBytes,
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
        },
        publish(session, plan) {
          // 截断收尾只广播数据，不能抢回等待期间已切走的连接。
          // 权威事件同步到所有观看设备，输入框回填只发给执行截断的页面。
          const synchronized = deps.broadcastResetSnapshot(session);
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
    const session = loadSession(sessionId);
    if (!session) return null;
    // 预览只构建尾部 3 条；全量附件刷新和全量深拷贝会阻塞用户权威加载。
    const previewWindow = buildSessionMessagesForClient(session, recentCount);
    const recentMessages = previewWindow.messages;
    // 批量预览是低优先级投影；服务端先裁掉 tool result/reasoning 原文，
    // 再交给 HTTP/WS transport，防止 24 个会话的“3 条预览”变成数 MB 响应。
    return projectSessionPreviewPayload(buildSessionInfoPayload(session, {
      messages: recentMessages,
      hasUnread: !!session.hasUnread,
      historyTotal: previewWindow.totalCount,
      historyBuffered: recentMessages.length,
      historyPending: previewWindow.totalCount > recentMessages.length,
      preloadOnly: true,
    }));
  }

  /** 暴露给 HTTP 批量预览；WebSocket preload 仍保留为旧客户端降级路径。 */
  function buildSessionPreview(sessionId, limit = preloadPreviewMessageCount) {
    return buildSessionPreviewPayload(sessionId, limit);
  }

  /** 共享会话绑定：load_session 与 focus_session 必须保持同一条路由/未读语义。 */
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
    if (session.hasUnread) {
      session.hasUnread = false;
      saveSession(session);
      if (typeof deps.plog === 'function') {
        deps.plog('INFO', 'unread_debug_cleared_on_load', {
          sessionId: session.id,
          nextStoredUnread: !!session.hasUnread,
          forceRefresh: true,
        });
      }
      sendSessionList(ws, { forceRefresh: true });
    }
    return { hadUnread, activeEntry };
  }

  /** focus_session 只维护事件路由和轻量元数据，不返回消息正文。 */
  function handleFocusSession(ws, sessionId, requestContext = {}) {
    const safeId = sanitizeId(sessionId);
    if (!safeId) return wsSend(ws, { type: 'error', message: 'Invalid session id', sessionId });
    const session = loadSession(safeId);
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
      hasUnread: false,
      historyPending: false,
    }));
    sendSessionList(ws);
    // 仅发起创建的页面切换视图，后台快照继续只更新缓存。
    wsSend(ws, { type: 'session_created', sessionId: id });
  }

  function handleLoadSession(ws, sessionId, requestContext = {}) {
    const startedAt = Date.now();
    const loadStartedAt = Date.now();
    const session = loadSession(sessionId);
    const parseDurationMs = Date.now() - loadStartedAt;
    // HTTP 恢复到 WS 后仍须回显请求归属，不能把读取失败当作无作用域的运行错误。
    if (!session) return wsSend(ws, { type: 'error', message: 'Session not found', sessionId,
      loadRequestId: typeof requestContext.loadRequestId === 'string' ? requestContext.loadRequestId : null,
      loadScope: 'in_session' });
    const windowBuildStartedAt = Date.now();
    const clientWindow = buildSessionMessagesForClient(session, initialHistoryCount);
    const windowBuildDurationMs = Date.now() - windowBuildStartedAt;
    const recentMessages = clientWindow.messages;
    const clientMessageCount = clientWindow.totalCount;
    const historyPending = clientMessageCount > recentMessages.length;
    const activeProcess = activeProcesses.has(sessionId);
    let diagnosticsDurationMs = 0;
    if (typeof deps.plog === 'function' && (historyPending || activeProcess)) {
      // 全量摘要属于诊断开销，单独计时，便于判断 load 耗时是否花在日志本身。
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
        fullSummary: summarizeReplyHistoryMessages(session.messages),
      });
      diagnosticsDurationMs = Date.now() - summaryStartedAt;
    }
    const { hadUnread, activeEntry } = bindConnectionToSession(ws, session);
    wsSend(ws, buildSessionInfoPayload(session, {
      messages: recentMessages,
      hasUnread: hadUnread,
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
      fileBytes: (() => {
        try {
          return fs.statSync(sessionPath(sessionId)).size;
        } catch {
          return null;
        }
      })(),
      messageTotal: clientMessageCount,
      windowSize: recentMessages.length,
      historyPending,
      parseDurationMs,
      windowBuildDurationMs,
      diagnosticsDurationMs,
      durationMs: Date.now() - startedAt,
    });
    if (activeEntry) {
      wsSend(ws, {
        type: 'resume_generating',
        sessionId,
        messageId: activeEntry.assistantMessageId || null,
        assistantItemId: activeEntry.assistantItemId || null,
        turnId: activeEntry.codexTurnId || null,
        runtimeId: activeEntry.runtimeId || null,
        text: activeEntry.fullText || '',
        toolCalls: Array.isArray(activeEntry.toolCalls) ? activeEntry.toolCalls : [],
        segments: Array.isArray(activeEntry.segments) ? activeEntry.segments : [],
        status: 'streaming',
        timestamp: activeEntry.firstResponseAt || activeEntry.lastAppendedAt || null,
        firstResponseAt: activeEntry.firstResponseAt || null,
        lastAppendedAt: activeEntry.lastAppendedAt || null,
        turnStartedAt: turnStartedAtIso(activeEntry),
      });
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
    const filePath = sessionPath(sessionId);
    const session = loadSession(sessionId);
    for (const attachmentId of collectSessionAttachmentIds(session)) {
      const meta = loadAttachmentMeta(attachmentsDir, attachmentId);
      for (const target of [
        attachmentMetaPath(attachmentsDir, attachmentId),
        attachmentThumbPath(attachmentsDir, attachmentId),
        resolveAttachmentStoragePath(rootDir, meta),
      ].filter(Boolean)) {
        try {
          if (fs.existsSync(target)) fs.unlinkSync(target);
        } catch {}
      }
    }
    if (session?.agent === 'codex') deleteImportedCodexArtifacts(session);
    if (sanitizeId(sessionId)) fs.rmSync(path.join(sessionsDir, '_generated-images', sanitizeId(sessionId)), { recursive: true, force: true });
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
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
    let files = [];
    try {
      files = fs.readdirSync(sessionsDir).filter((file) => file.endsWith('.json') && !file.endsWith('.events.ndjson'));
    } catch {
      return [];
    }
    const deleted = [];
    for (const file of files) {
      const sessionId = file.replace(/\.json$/, '');
      if (!isValidSessionId(sessionId)) continue;
      const session = loadSession(sessionId);
      if (!session || String(session.projectId || '') !== target) continue;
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
    const session = loadSession(safeSessionId);
    if (!session) return;
    session.title = String(title).slice(0, 100);
    saveSession(session);
    sendSessionList(ws);
    wsSend(ws, { type: 'session_renamed', sessionId: safeSessionId, title: session.title });
  }

  function handleSetMode(ws, sessionId, mode) {
    const validModes = ['default', 'plan', 'yolo'];
    if (!validModes.includes(mode)) return;
    if (sessionId) {
      const session = loadSession(sessionId);
      if (!session) return wsSend(ws, { type: 'mode_change_rejected', sessionId, message: '会话已不存在，权限模式未修改。' });
      const isAgy = getSessionAgent(session) === 'agy';
      // Antigravity 的免审批授权必须来自正在查看该会话的已认证连接。
      if (isAgy && wsSessionMap.get(ws) !== session.id) {
        return wsSend(ws, { type: 'mode_change_rejected', sessionId: session.id,
          message: '当前连接尚未订阅此会话，请重新打开会话后再切换权限模式。' });
      }
      if (isAgy) session.permissionModeRevision = (session.permissionModeRevision ?? 0) + 1;
      session.permissionMode = mode;
      session.updated = new Date().toISOString();
      saveSession(session);
      if (isAgy) {
        const message = { type: 'mode_changed', mode, sessionId: session.id, permissionModeRevision: session.permissionModeRevision };
        wsSend(ws, message);
        for (const client of deps.getAuthenticatedClients?.() || []) {
          if (client !== ws && wsSessionMap.get(client) === session.id) wsSend(client, message);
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
    handleSetMode,
    handleSetSessionReasoningEffort,
    handleSetSessionProvider,
    getSessionListSnapshot,
    invalidateSessionListCache,
    loadSession,
    saveSession,
    sendSessionList,
    sessionModelLabel,
    buildSessionSnapshot: snapshotBuilder.buildSessionInfoPayload,
    buildSessionMessagesForClient,
    resolveMessageForToolDetails: snapshotBuilder.resolveMessageForToolDetails,
    buildSessionPreview,
    handleFocusSession,
    sessionEventStore,
  };
}
