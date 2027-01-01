import { settleUnconfirmedAgyTools } from './agy-runtime';
import { projectTurnModel } from './turn-model';
// 进程 finalizer：负责进程退出后的历史收敛、通知、广播和自动重放决策。

import crypto from 'node:crypto';
import { createMessageId } from './message-identity';
import { turnStartedAtIso } from './turn-timing';
import { collectClosingQuestionHistory, settleBlockingQuestionHistory } from './session-question-history';
import type { PlogFn, RuntimeEntryLike, SessionLike, ViewerLike, WsSendFn } from './process-runner-types';
import { advanceSessionNotification, getSessionReadState } from './session-read-state';
import type { MessageSubmissionResult } from './message-submission';
import type { SessionTurnCoordinator } from './session-turn-coordinator';

export type ProcessFinalizerDeps = {
  activeProcesses: Map<string, RuntimeEntryLike>;
  pendingSlashCommands: Map<string, Record<string, any>>;
  pendingCompactRetries: Map<string, Record<string, any>>;
  maxAutoCompactRetries: number;
  turnCoordinator?: Pick<SessionTurnCoordinator, 'hasPendingAutoDrain' | 'pause' | 'drainNext'>;
  loadSession: (sessionId: string) => SessionLike | null;
  saveSession: (session: SessionLike) => void;
  wsSend: WsSendFn;
  sendSessionList: (viewer: ViewerLike, options?: Record<string, any>) => void;
  getSessionListSnapshot?: (options: Record<string, any>) => any[] | null;
  getSessionAgent: (session: SessionLike) => string;
  getRuntimeSessionId: (session: SessionLike) => string | null;
  getAuthenticatedClients: () => Iterable<ViewerLike>;
  getProjects?: () => any[];
  sendNotification?: (title: string, body: string) => void;
  shouldSendTaskCompletionNotification?: (context: Record<string, any>) => boolean;
  plog?: PlogFn;
  broadcastSessionSnapshot: (session: SessionLike, entry: RuntimeEntryLike | null, overrides?: Record<string, unknown>, options?: { turnTerminal: boolean }) => boolean | void;
  broadcastPrebuiltSessionList: (input: Record<string, any>) => { uniqueClientCount: number };
  buildCodexTurnAssistantMessages: (entry: RuntimeEntryLike, now: string) => RuntimeEntryLike[];
  clearCodexRuntimeForCarryover: (session: SessionLike, reason: string, entry?: RuntimeEntryLike | null) => string | null;
  collectLiveSessionViewers: (sessionId: string, entry?: RuntimeEntryLike | null) => ViewerLike[];
  cleanupRunDir: (sessionId: string) => void;
  compactAutoResumeMessage: (agent: string) => string;
  compactAutoStartMessage: (agent: string) => string;
  compactDoneMessage: (agent: string) => string;
  drainOutputFile: (
    entry: RuntimeEntryLike,
    onLine?: (line: string) => void,
    options?: { flushRemainder?: boolean },
  ) => void;
  formatRuntimeError: (agent: string, raw: string, context?: Record<string, any>) => string;
  getPrimaryViewer: (entry: RuntimeEntryLike) => ViewerLike | null;
  hasLiveViewers: (entry: RuntimeEntryLike) => boolean;
  handleMessage: (
    viewer: ViewerLike,
    message: Record<string, any>,
    options?: Record<string, any>,
  ) => MessageSubmissionResult | void | Promise<MessageSubmissionResult | void>;
  isCodexCompactFailure: (agent: string, text: string) => boolean;
  isCodexCompactionLostPrompt: (entry: RuntimeEntryLike) => boolean;
  isContextLimitError: (text: string) => boolean;
  processRuntimeEvent: (
    entry: RuntimeEntryLike,
    event: any,
    sessionId: string,
    options?: { checkpoint?: boolean; replay?: boolean },
  ) => void;
  removeCodexActivityMarker: (sessionId: string) => void;
  removeCodexCheckpoint: (session: SessionLike, entry: RuntimeEntryLike) => void;
  stopOutputPolling: (entry: RuntimeEntryLike) => void;
};

/** 重放只接受落盘时绑定的原消息身份，绝不按“最近一条用户消息”猜测。 */
function findRetrySource(session: SessionLike, retry: Record<string, any>) {
  const sourceMessageId = typeof retry.sourceMessageId === 'string' ? retry.sourceMessageId : '';
  if (!sourceMessageId || !Array.isArray(session.messages)) return null;
  const index = session.messages.findIndex((message: any) => message?.messageId === sourceMessageId && message?.role === 'user');
  if (index < 0) return null;
  return { message: session.messages[index], history: session.messages.slice(0, index) };
}

export function createProcessFinalizer(deps: ProcessFinalizerDeps) {
  const {
    activeProcesses,
    pendingSlashCommands,
    pendingCompactRetries,
    maxAutoCompactRetries,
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
    broadcastSessionSnapshot,
    broadcastPrebuiltSessionList,
    buildCodexTurnAssistantMessages,
    clearCodexRuntimeForCarryover,
    collectLiveSessionViewers,
    cleanupRunDir,
    compactAutoResumeMessage,
    compactAutoStartMessage,
    compactDoneMessage,
    drainOutputFile,
    formatRuntimeError,
    getPrimaryViewer,
    hasLiveViewers,
    handleMessage,
    isCodexCompactFailure,
    isCodexCompactionLostPrompt,
    isContextLimitError,
    processRuntimeEvent,
    removeCodexActivityMarker,
    removeCodexCheckpoint,
    stopOutputPolling,
  } = deps;

  /** 仅原自动提交仍拥有重试记录时补发失败，避免迟到的拒绝影响新任务。 */
  function reportAutomaticSubmissionFailure(
    entry: RuntimeEntryLike,
    expectedRetry: Record<string, any> | null,
    expectedSlash: Record<string, any> | null,
    rawError: unknown,
  ) {
    const sessionId = entry.sessionId;
    if (entry.userAbortRequested || activeProcesses.has(sessionId)
      || (expectedRetry && pendingCompactRetries.get(sessionId) !== expectedRetry)
      || (expectedSlash && pendingSlashCommands.get(sessionId) !== expectedSlash)) return;
    if (expectedRetry) pendingCompactRetries.delete(sessionId);
    if (expectedSlash) pendingSlashCommands.delete(sessionId);
    if (rawError && typeof rawError === 'object' && 'cancelled' in rawError && rawError.cancelled === true) return;
    const message = rawError instanceof Error ? rawError.message : String(rawError ?? '自动重试未受理');
    plog?.('ERROR', 'process_automatic_retry_rejected', { sessionId, message, stack: rawError instanceof Error ? rawError.stack : null });
    const session = loadSession(sessionId);
    if (!session || session.id !== sessionId) return;
    const content = `自动重试未能启动：${message || '提交未获受理'}。请手动重试。`;
    const now = new Date().toISOString();
    if (pushSystemMessageOnce(session, entry, { content, timestamp: now })) {
      advanceSessionNotification(session);
      saveSession(session);
      broadcastSessionSnapshot(session, null, {}, { turnTerminal: true });
      const snapshot = typeof getSessionListSnapshot === 'function' ? getSessionListSnapshot({ forceRefresh: true }) : null;
      broadcastPrebuiltSessionList({
        targetViewers: collectLiveSessionViewers(sessionId, entry),
        authenticatedClients: Array.from(getAuthenticatedClients()),
        sessions: snapshot,
        sendSessionList,
      });
    }
  }

  /** 普通提交同步返回，带技能的重放还需等待目录校验。 */
  function submitAutomaticRetry(entry: RuntimeEntryLike, viewer: ViewerLike, message: Record<string, any>, options: Record<string, any>, retry: Record<string, any> | null, slash: Record<string, any> | null) {
    const reportFailure = (error: unknown) => {
      try {
        reportAutomaticSubmissionFailure(entry, retry, slash, error);
      } catch (reportError) {
        plog?.('ERROR', 'process_automatic_retry_failure_report_failed', {
          sessionId: entry.sessionId,
          message: reportError instanceof Error ? reportError.message : String(reportError),
          stack: reportError instanceof Error ? reportError.stack : null,
        });
        wsSend(entry.ws, { type: 'error', sessionId: entry.sessionId, message: '自动重试失败提示未能保存，请检查服务日志。' });
      }
    };
    const settle = (result: MessageSubmissionResult | void) => {
      if (result && typeof result === 'object' && result.accepted === false) reportFailure(result.cancelled ? result : result.reason);
    };
    try {
      const result = handleMessage(viewer, message, options);
      if (result instanceof Promise) {
        result.then(settle, reportFailure);
      } else settle(result);
    } catch (error) {
      reportFailure(error);
    }
  }

  /**
   * 追加一条系统消息并广播；若最后一条已是同文案的 system 消息则不重复追加。
   * 失败收尾与新加的「正常退出但没有输出」兜底共用，避免两处去重口径分叉。
   * extra 用于保留各调用点原有的附加字段形状（例如失败分支固定写 retryAction: null）。
   */
  function pushSystemMessageOnce(
    session: SessionLike,
    entry: RuntimeEntryLike,
    options: { content: string; timestamp: string; extra?: Record<string, unknown> },
  ): boolean {
    const { content, timestamp, extra = {} } = options;
    const messages = Array.isArray(session.messages) ? session.messages : [];
    const lastStored = messages.length > 0 ? messages[messages.length - 1] : null;
    if (lastStored?.role === 'system' && String(lastStored.content || '') === content) return false;
    messages.push({
      messageId: createMessageId(),
      role: 'system',
      content,
      timestamp,
      ...extra,
    });
    wsSend(entry.ws, {
      type: 'system_message',
      sessionId: entry.sessionId,
      message: content,
      timestamp,
      ...extra,
    });
    return true;
  }

  function finalizeProcess(entry: RuntimeEntryLike, exitCode: number | null, signal: string | null, stderrText = '') {
    if (!entry || entry.finalized) return;
    entry.finalized = true;
    const { sessionId } = entry;
    stopOutputPolling(entry);
    if (entry.codexCheckpointTimer) {
      clearTimeout(entry.codexCheckpointTimer);
      entry.codexCheckpointTimer = null;
    }
    if (entry.agent === 'codex' && entry.codexAppServer) removeCodexActivityMarker(sessionId);
    drainOutputFile(entry, (line) => {
      try {
        // replay：收尾时补读的输出是历史事件，同样不能触发运行时看门狗的终止副作用。
        processRuntimeEvent(entry, JSON.parse(line), sessionId, { checkpoint: false, replay: true });
      } catch (error: unknown) {
        entry.lastError = entry.lastError || (error instanceof Error ? error.message : String(error));
        plog?.('ERROR', 'runtime_event_finalize_failed', {
          sessionId,
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : null,
          line: String(line).slice(0, 500),
        });
      }
    }, { flushRemainder: true });
    if (entry.agent === 'agy') {
      // 必须先补读最终工具事件，避免把已收到退出结果的命令标记为未确认。
      const unconfirmedToolCount = settleUnconfirmedAgyTools(entry);
      plog?.(unconfirmedToolCount ? 'WARN' : 'INFO', 'agy_turn_settled', {
        sessionId, messageId: entry.assistantMessageId ?? null,
        stopReason: entry.agyStopReason ?? null, unconfirmedToolCount,
        nativeClose: entry.agyNativeClose ?? 'not_attempted', exitCode, signal,
      });
    }
    activeProcesses.delete(sessionId);

    const session = loadSession(sessionId);
    if (!session) {
      wsSend(entry.ws, { type: 'done', sessionId });
      sendSessionList(entry.ws, { forceRefresh: true });
      cleanupRunDir(sessionId);
      return;
    }

    const hasNonZeroExit = typeof exitCode === 'number' && exitCode !== 0;
    const rawCompletionError = entry.lastError || (hasNonZeroExit ? String(stderrText || '').trim() || null : null);
    const loggedCompletionError = rawCompletionError || (hasNonZeroExit ? `process exited with non-zero status ${exitCode} but returned no stderr` : null);
    const completionError = rawCompletionError
      ? formatRuntimeError(entry.agent || 'claude', rawCompletionError, { exitCode, signal })
      : hasNonZeroExit
        ? formatRuntimeError(entry.agent || 'claude', '', { exitCode, signal })
        : null;
    const runtimeFailed = !!completionError;
    const pendingSlash = pendingSlashCommands.get(sessionId) || null;
    if (pendingSlash) pendingSlashCommands.delete(sessionId);
    const pendingRetry = pendingCompactRetries.get(sessionId) || null;
    const contextLimitExceeded = isContextLimitError(`${entry.lastError || ''}\n${stderrText || ''}\n${entry.fullText || ''}`);
    const now = new Date().toISOString();
    const codexCompactionLostPrompt = isCodexCompactionLostPrompt(entry);
    const hasBlockingQuestions = entry.agent === 'codex'
      && settleBlockingQuestionHistory(entry, exitCode === 0 && !!signal && !runtimeFailed);
    const closingQuestions = entry.agent === 'codex' && exitCode === 0 && !signal && !runtimeFailed
      ? collectClosingQuestionHistory(entry) : [];
    const assistantHasContent = !codexCompactionLostPrompt
      && !!(String(entry.fullText || '').trim() || (Array.isArray(entry.toolCalls) && entry.toolCalls.length > 0)
        || hasBlockingQuestions || closingQuestions.length);
    if (typeof plog === 'function') {
      plog('INFO', '[session-persist] session_finalize_start', {
        sessionId,
        exitCode,
        signal,
        assistantHasContent,
        fullTextLength: String(entry.fullText || '').length,
        segmentCount: Array.isArray(entry.segments) ? entry.segments.length : 0,
        toolCallCount: Array.isArray(entry.toolCalls) ? entry.toolCalls.length : 0,
        storedMessageCountBefore: Array.isArray(session?.messages) ? session.messages.length : 0,
        codexContextCompacted: !!entry.codexContextCompacted,
        codexCompactionLostPrompt,
      });
    }
    if (entry.agent === 'codex') removeCodexCheckpoint(session, entry);
    // assistant 生命周期只发送一次最终事件；ID 与 UI/持久化消息保持一致。
    if (entry.assistantMessageId) {
      wsSend(entry.ws, {
        type: runtimeFailed ? 'assistant_failed' : 'assistant_completed',
        sessionId,
        messageId: entry.assistantMessageId,
      });
    }
    if (assistantHasContent) {
      const assistantMessages = entry.agent === 'codex'
        ? buildCodexTurnAssistantMessages(entry, now)
        : [{
          role: 'assistant',
          content: entry.fullText || '',
          toolCalls: entry.toolCalls,
          segments: entry.segments,
          ...projectTurnModel(entry),
          timestamp: entry.firstResponseAt || entry.lastAppendedAt || now,
          firstResponseAt: entry.firstResponseAt || null,
          lastAppendedAt: entry.lastAppendedAt || entry.firstResponseAt || null,
          turnStartedAt: turnStartedAtIso(entry),
        }];
      // 收尾题属于整个回合的最终气泡，不能插入到早先的流式段落。
      const lastAssistant = assistantMessages[assistantMessages.length - 1];
      // 分段回合只在最后一段记录实际结束时间，保留最后输出时间用于诊断。
      if (lastAssistant) Object.assign(lastAssistant, { completedAt: now });
      if (closingQuestions.length && lastAssistant) {
        lastAssistant.segments = [...(lastAssistant.segments ?? []), ...closingQuestions];
      }
      // 单条 runtime assistant 复用 streaming 期间的身份；拆分后的多条 assistant 各自生成新 ID。
      const canReuseStreamingId = Boolean(entry.assistantMessageId) && assistantMessages.length === 1;
      assistantMessages.forEach((message, index) => {
        message.messageId = canReuseStreamingId
          ? entry.assistantMessageId
          : createMessageId();
        message.assistantItemId = `${entry.runtimeId || sessionId}:assistant:${index}`;
        message.status = 'completed';
      });
      session.messages.push(...assistantMessages);
      plog?.('INFO', 'debug-codex-turn:history-split', {
        sessionId,
        assistantMessageCount: assistantMessages.length,
        turnSegmentStarts: entry.codexTurnSegmentStarts || [],
      });
    }
    if (runtimeFailed) {
      const failureMessage = completionError || `运行失败，退出码 ${exitCode}${signal ? `，信号 ${signal}` : ''}`;
      const canManualRetry = isCodexCompactFailure(entry.agent || getSessionAgent(session), `${rawCompletionError || ''}\n${stderrText || ''}`);
      pushSystemMessageOnce(session, entry, {
        content: failureMessage,
        timestamp: now,
        extra: {
          // 失败分支历史消息固定带 retryAction（可为 null），保持既有消息形状不变。
          retryAction: canManualRetry ? {
            id: crypto.randomUUID(),
            type: 'codex_compact_retry',
            label: '清线程并携带历史重试',
            used: false,
            createdAt: now,
            ...(pendingRetry?.sourceMessageId ? { sourceMessageId: pendingRetry.sourceMessageId } : {}),
          } : null,
        },
      });
    }
    // 正常退出但既没有助手内容、也没有错误：给用户一条可见提示。
    // 错误示范：直接静默收尾——用户只会看到「发了消息没有回复」，无从判断是额度、鉴权还是权限问题。
    if (!runtimeFailed && !assistantHasContent && !signal && exitCode === 0) {
      const emptyReplyMessage = entry.opencodeStepError
        || `${entry.agent === 'opencode' ? 'OpenCode' : entry.agent === 'codex' ? 'Codex' : '本次运行'}没有产生任何回复（进程正常退出但没有输出）。`;
      if (pushSystemMessageOnce(session, entry, { content: emptyReplyMessage, timestamp: now })) {
        plog?.('WARN', 'process_finalize_empty_reply', {
          sessionId,
          agent: entry.agent || null,
          opencodeStepError: !!entry.opencodeStepError,
        });
      }
    }
    if (entry.agent === 'opencode') {
      if (entry.pendingOpenCodeUsage) {
        session.totalUsage = {
          inputTokens: Number(session.totalUsage?.inputTokens || 0) + Number(entry.pendingOpenCodeUsage.inputTokens || 0),
          cachedInputTokens: Number(session.totalUsage?.cachedInputTokens || 0) + Number(entry.pendingOpenCodeUsage.cachedInputTokens || 0),
          outputTokens: Number(session.totalUsage?.outputTokens || 0) + Number(entry.pendingOpenCodeUsage.outputTokens || 0),
        };
      }
      if (typeof entry.pendingOpenCodeCost === 'number' && Number.isFinite(entry.pendingOpenCodeCost)) {
        session.totalCost = Number(session.totalCost || 0) + entry.pendingOpenCodeCost;
      }
    }
    session.updated = now;
    // 非 codex 会话不应存在 streaming checkpoint（那是 codex 专属机制）。早期「推广到所有 agent」
    // 的实验中止/被替换的回合会留下孤儿 checkpoint，回放成重复 assistant 气泡；收敛时清掉，
    // 让受影响的会话在下次收尾时自愈（codex 的清理仍走上面的 removeCodexCheckpoint）。
    if (entry.agent !== 'codex' && Array.isArray(session.messages)) {
      const pruned = session.messages.filter((message: any) => !message?.meta?.streamingCheckpointId);
      if (pruned.length !== session.messages.length) session.messages = pruned;
    }
    plog?.(hasNonZeroExit ? 'WARN' : 'INFO', 'process_complete', {
      sessionId: sessionId.slice(0, 8),
      pid: entry.pid || null,
      agent: entry.agent || 'claude',
      exitCode,
      signal,
      responseLen: String(entry.fullText || '').length,
      toolCallCount: Array.isArray(entry.toolCalls) ? entry.toolCalls.length : 0,
      cost: entry.lastCost,
      usage: entry.lastUsage || null,
      error: loggedCompletionError,
      stderr: String(stderrText || '').trim() || null,
      requestTooLarge: contextLimitExceeded,
    });
    const primaryViewer = getPrimaryViewer(entry);
    const shouldReplayWithCarryover = !!(!entry.userAbortRequested && codexCompactionLostPrompt && pendingRetry?.sourceMessageId
      && !pendingRetry.lostPromptReplayed);
    const shouldReplayPrevious = !!(!entry.userAbortRequested && !codexCompactionLostPrompt && pendingSlash?.kind === 'compact'
      && pendingRetry?.sourceMessageId && pendingRetry.reason === 'auto' && (!runtimeFailed || !contextLimitExceeded));
    const nextRetryCount = Number(pendingRetry?.autoRetryCount || 0) + 1;
    const needsCompact = !entry.userAbortRequested && !codexCompactionLostPrompt && runtimeFailed && pendingSlash?.kind !== 'compact'
      && contextLimitExceeded && !!getRuntimeSessionId(session);
    const shouldAutoCompact = needsCompact && nextRetryCount <= maxAutoCompactRetries;
    // 只有实际重放才扫描原消息。找不到来源时仍须发送失败提示，并给用户保留未读。
    const wantsReplay = shouldReplayWithCarryover || shouldReplayPrevious;
    const retrySource = wantsReplay && primaryViewer && pendingRetry ? findRetrySource(session, pendingRetry) : null;
    const willResume = !!primaryViewer && (!!retrySource || shouldAutoCompact);
    const willDrainQueue = !entry.userAbortRequested && !runtimeFailed && !willResume
      && !!deps.turnCoordinator?.hasPendingAutoDrain(sessionId);
    if (!entry.userAbortRequested && !willResume && !willDrainQueue) advanceSessionNotification(session);
    saveSession(session);
    if (entry.userAbortRequested) {
      deps.turnCoordinator?.pause(sessionId, 'user_abort');
    } else if (runtimeFailed && !willResume) {
      deps.turnCoordinator?.pause(sessionId, 'turn_failed');
    }
    if (typeof plog === 'function') {
      const lastMessage = Array.isArray(session.messages) && session.messages.length > 0
        ? session.messages[session.messages.length - 1] : null;
      plog('INFO', '[session-persist] session_finalize_persisted', {
        sessionId, storedMessageCountAfter: session.messages?.length || 0, hasUnread: !!session.hasUnread,
        lastMessageRole: lastMessage?.role || null,
        lastAssistantContentLength: lastMessage?.role === 'assistant' ? String(lastMessage.content || '').length : null,
        lastAssistantSegmentCount: lastMessage?.role === 'assistant' && Array.isArray(lastMessage.segments) ? lastMessage.segments.length : null,
        lastAssistantToolCallCount: lastMessage?.role === 'assistant' && Array.isArray(lastMessage.toolCalls) ? lastMessage.toolCalls.length : null,
      });
    }
    const terminalBroadcastOk = broadcastSessionSnapshot(session, entry, {}, { turnTerminal: true });
    const terminalEventSequence = terminalBroadcastOk !== false && Number.isSafeInteger(session.eventSequence) && session.eventSequence > 0
      ? session.eventSequence : null;

    if (codexCompactionLostPrompt) {
      if (shouldReplayWithCarryover) {
        deps.clearCodexRuntimeForCarryover(session, 'context_compacted_lost_prompt', entry);
        wsSend(entry.ws, { type: 'system_message', sessionId, message: 'Codex 自动压缩后没有继续执行本次请求，已清空原生线程并携带历史重放上一条输入…' });
      } else {
        deps.clearCodexRuntimeForCarryover(session, 'context_compacted_lost_prompt_no_retry', entry);
        wsSend(entry.ws, { type: 'system_message', sessionId, message: 'Codex 自动压缩后没有继续执行本次请求，已清空原生线程；请重新发送上一条输入。' });
      }
    } else if (runtimeFailed) {
      const message = completionError || `运行失败，退出码 ${exitCode}${signal ? `，信号 ${signal}` : ''}`;
      if (pendingSlash?.kind === 'compact') {
        if (shouldReplayPrevious) {
          wsSend(entry.ws, { type: 'system_message', sessionId, message: compactDoneMessage(entry.agent || 'claude') });
          wsSend(entry.ws, { type: 'system_message', sessionId, message: compactAutoResumeMessage(entry.agent || 'claude') });
        } else if (contextLimitExceeded) {
          pendingCompactRetries.delete(sessionId);
          wsSend(entry.ws, { type: 'system_message', sessionId, message: '已尝试执行 /compact，但仍未成功解除上下文超限。请手动缩小输入范围后重试。' });
        } else {
          wsSend(entry.ws, { type: 'system_message', sessionId, message: compactDoneMessage(entry.agent || 'claude') });
        }
      } else if (needsCompact) {
        if (!shouldAutoCompact) {
          pendingCompactRetries.delete(sessionId);
          wsSend(entry.ws, { type: 'system_message', sessionId, message: '自动 /compact 重试已达到上限，请手动缩短输入内容后再试。' });
        } else {
          pendingCompactRetries.set(sessionId, {
            ...(pendingRetry?.skillBindings ? { skillBindings: pendingRetry.skillBindings } : {}),
            ...(pendingRetry?.sourceMessageId ? { sourceMessageId: pendingRetry.sourceMessageId } : {}),
            ...(pendingRetry?.lostPromptReplayed ? { lostPromptReplayed: true } : {}),
            mode: pendingRetry?.mode || session.permissionMode || 'yolo',
            reason: 'auto',
            autoRetryCount: nextRetryCount,
          });
          wsSend(entry.ws, { type: 'system_message', sessionId, message: compactAutoStartMessage(entry.agent || 'claude') });
        }
      } else {
        wsSend(entry.ws, { type: 'error', message, sessionId });
      }
    } else if (pendingSlash?.kind === 'compact') {
      wsSend(entry.ws, { type: 'system_message', sessionId, message: compactDoneMessage(entry.agent || 'claude') });
      if (shouldReplayPrevious) {
        wsSend(entry.ws, { type: 'system_message', sessionId, message: compactAutoResumeMessage(entry.agent || 'claude') });
      }
    }

    wsSend(entry.ws, {
      type: 'done',
      sessionId,
      totalCost: session.totalCost || 0,
      totalUsage: session.totalUsage || null,
      ...(terminalEventSequence !== null ? { eventSequence: terminalEventSequence } : {}),
    });
    // 会话列表只构建一次再分发给所有人：forceRefresh 会绕过 TTL 缓存，按客户端逐个重建会成倍占用事件循环。
    const listBuildStartedAt = Date.now();
    const prebuiltSessionList = typeof getSessionListSnapshot === 'function'
      ? getSessionListSnapshot({ forceRefresh: true })
      : null;
    const listBuildDurationMs = Date.now() - listBuildStartedAt;
    const { uniqueClientCount } = broadcastPrebuiltSessionList({
      targetViewers: collectLiveSessionViewers(sessionId, entry),
      authenticatedClients: Array.from(getAuthenticatedClients()),
      sessions: prebuiltSessionList,
      sendSessionList,
    });
    plog?.('INFO', 'session_list_broadcast', {
      sessionId,
      trigger: 'turn_finalize',
      uniqueClientCount,
      refreshedClientCount: uniqueClientCount,
      prebuilt: Array.isArray(prebuiltSessionList),
      listBuildDurationMs,
    });
    plog?.('INFO', 'unread_debug_finalize_broadcast', {
      sessionId,
      ...getSessionReadState(session),
      liveViewerCount: entry?.viewers instanceof Set ? Array.from(entry.viewers).filter((viewer) => viewer?.readyState === 1).length : 0,
      // 沿用日志字段名，计数取自本次去重广播结果。
      refreshedClientCount: uniqueClientCount,
    });
    if (shouldSendTaskCompletionNotification?.({ hasLiveViewers: hasLiveViewers(entry), sessionId, session, entry }) && !willDrainQueue) {
      const title = session?.title || 'Untitled';
      const project = (getProjects?.() || []).find((item: any) => String(item?.id || '') === String(session?.projectId || ''));
      const projectName = project?.name || '未分组';
      const elapsedMs = Math.max(0, Date.now() - Number(entry.startedAtMs || Date.now()));
      const durationMinutes = Math.max(0, Math.round(elapsedMs / 60000));
      const notificationStatus = runtimeFailed ? 'failed' : 'completed';
      for (const client of getAuthenticatedClients()) {
        wsSend(client, {
          type: 'background_done',
          sessionId,
          title,
          projectId: session.projectId || null,
          durationMs: Math.max(0, Date.now() - Number(entry.startedAtMs || Date.now())),
          status: notificationStatus,
          error: completionError || null,
          costUsd: entry.lastCost ?? null,
          responseLen: String(entry.fullText || '').length,
          ...(terminalEventSequence !== null ? { eventSequence: terminalEventSequence } : {}),
        });
      }
      const notifyTitle = runtimeFailed ? 'webcoding 任务失败' : 'webcoding 任务完成';
      const notifyBody = runtimeFailed
        ? `任务失败：${projectName} > ${title || '未命名会话'} (${durationMinutes}分钟)\n错误：${(completionError || '任务异常结束').slice(0, 300)}`
        : `任务完成：${projectName} > ${title || '未命名会话'} (${durationMinutes}分钟)`;
      void sendNotification?.(notifyTitle, notifyBody);
    }
    cleanupRunDir(sessionId);
    if (wantsReplay && primaryViewer && session && pendingRetry) {
      const source = retrySource;
      if (!source) {
        pendingCompactRetries.delete(sessionId);
        plog?.('WARN', 'process_retry_source_message_missing', {
          sessionId, sourceMessageId: pendingRetry.sourceMessageId || null,
        });
        wsSend(entry.ws, { type: 'system_message', sessionId, message: '压缩后无法定位原始输入，未自动重放。请重新发送本次消息。' });
      } else {
        // 新线程丢提示的恢复只做一次。普通压缩续接保留计数，下一次超限必须受原重试上限约束。
        // 重放沿用原待重试对象身份，异步旧结果不能覆盖后续任务的记录。
        pendingRetry.reason = 'resumed';
        if (shouldReplayWithCarryover) pendingRetry.lostPromptReplayed = true;
        pendingCompactRetries.set(sessionId, pendingRetry);
        submitAutomaticRetry(entry, primaryViewer, {
          text: typeof source.message.content === 'string' ? source.message.content : '',
          attachments: Array.isArray(source.message.attachments) ? source.message.attachments : [],
          sessionId, mode: pendingRetry.mode || session.permissionMode || 'yolo',
          ...(pendingRetry.skillBindings ? { skillBindings: pendingRetry.skillBindings } : {}),
        }, {
          requireExistingSession: true,
          hideInHistory: true,
          replaySourceMessageId: pendingRetry.sourceMessageId,
          retryState: pendingRetry,
          stoppedQuestionHistoryMessages: source.history,
          ...(shouldReplayWithCarryover ? {
            forceThreadCarryover: true,
            threadResetReason: 'context_compacted_lost_prompt',
            carryoverHistoryMessages: source.history,
          } : {}),
        }, pendingRetry, null);
      }
    } else if (shouldAutoCompact && primaryViewer && session) {
      const compactRetry = pendingCompactRetries.get(sessionId) || null;
      const compactSlash = { kind: 'compact' };
      pendingSlashCommands.set(sessionId, compactSlash);
      submitAutomaticRetry(entry, primaryViewer, { text: '/compact', command: true, sessionId, mode: session.permissionMode || 'yolo' }, { hideInHistory: true }, compactRetry, compactSlash);
    } else if (pendingRetry && pendingCompactRetries.get(sessionId) === pendingRetry) {
      pendingCompactRetries.delete(sessionId);
    }
    if (willDrainQueue && deps.turnCoordinator) {
      deps.turnCoordinator.drainNext(sessionId, { preferredViewer: primaryViewer });
    }
  }

  return { finalizeProcess };
}
