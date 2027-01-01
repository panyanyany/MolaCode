// Runtime controls：处理停止任务与失败重试，并将追加/待发队列控制委派给 srv/process-steer-controls.ts。

import { stopRelayDevelopment } from './relay-session-actions';
import { markPendingThreadCarryover } from './session-thread-carryover';
import type { SessionContextReset } from './session-context-reset';
import {
  buildThreadCarryoverNotice, buildThreadCarryoverPayload, CarryoverAttachmentResolutionError,
  messageTextForCarryover, resolveCarryoverAttachments, stripToolDataForRetry,
} from './codex-carryover';
import { userInputErrorDetails } from './user-input-errors';
import { collectStoppedQuestionContext } from './session-question-context';
import { requestProcessStop } from './process-stop';
import { markUserAbort } from './process-user-abort';
import { createSkillCheckQueue, type SkillMenuService } from './skill-menu-handler';
import type { MessageSubmissionResult } from './message-submission';
import type { SessionTurnCoordinator } from './session-turn-coordinator';
import { createProcessSteerControls } from './process-steer-controls';
import type { PlogFn, RuntimeEntryLike, SessionLike, ViewerLike, WsSendFn } from './process-runner-types';

type RuntimeControlsDeps = {
  skillMenu?: SkillMenuService;
  cancelPendingSkillChecks?: (sessionId: string) => void;
  stopRelaySession?: (session: SessionLike, id?: string) => Promise<unknown>;
  contextReset: SessionContextReset;
  turnCoordinator?: SessionTurnCoordinator;
  maxMessageAttachments?: number;
  activeProcesses: Map<string, RuntimeEntryLike>;
  codexAppServer: Record<string, any>;
  wsSessionMap: Map<ViewerLike, string>;
  wsSend: WsSendFn;
  plog?: PlogFn;
  hasUserMessage?: (sessionId: string, clientMessageId: string) => boolean;
  loadSession: (sessionId: string) => SessionLike | null;
  resolveMessageAttachments: (attachments: any[]) => any[];
  saveSession: (session: SessionLike) => void;
  getSessionAgent: (session: SessionLike) => string;
  isProcessRunning: (pid: number) => boolean;
  addViewer: (entry: RuntimeEntryLike, viewer: ViewerLike) => void;
  logCodexSteeringDebug: (entry: RuntimeEntryLike, event: string, payload?: Record<string, any>) => void;
  logCodexSteeringDebugForSocket: (viewer: ViewerLike, sessionId: string | null, event: string, payload?: Record<string, any>) => void;
  sendSessionList: (viewer: ViewerLike, options?: Record<string, any>) => MessageSubmissionResult | void;
  broadcastSessionSnapshot: (session: SessionLike, entry: RuntimeEntryLike | null, overrides?: Record<string, any>) => boolean | void;
  broadcastSessionListForSession: (sessionId: string, entry?: RuntimeEntryLike | null, options?: Record<string, any>) => MessageSubmissionResult | void;
  handleMessage: (viewer: ViewerLike, message: Record<string, any>, options?: Record<string, any>) => MessageSubmissionResult | void;
};

export function createRuntimeControls(deps: RuntimeControlsDeps) {
  const {
    activeProcesses,
    codexAppServer,
    wsSessionMap,
    wsSend,
    plog,
    loadSession,
    resolveMessageAttachments,
    getSessionAgent,
    isProcessRunning,
    addViewer,
    logCodexSteeringDebug,
    logCodexSteeringDebugForSocket,
    sendSessionList,
    broadcastSessionSnapshot,
    broadcastSessionListForSession,
    handleMessage,
    saveSession,
  } = deps;

  const checks = createSkillCheckQueue<RuntimeEntryLike | string>(deps.skillMenu);
  const steerControls = createProcessSteerControls({
    hasUserMessage: deps.hasUserMessage,
    checks,
    turnCoordinator: deps.turnCoordinator,
    maxMessageAttachments: deps.maxMessageAttachments,
    activeProcesses,
    codexAppServer,
    wsSessionMap,
    wsSend,
    plog,
    loadSession,
    resolveMessageAttachments,
    saveSession,
    getSessionAgent,
    addViewer,
    logCodexSteeringDebug,
    logCodexSteeringDebugForSocket,
    broadcastSessionSnapshot,
    broadcastSessionListForSession,
  });

  function handleAbort(ws: ViewerLike, msg: Record<string, any>) {
    const sessionId = String(msg?.sessionId || wsSessionMap.get(ws) || '').trim();
    if (!sessionId) return wsSend(ws, { type: 'error', message: 'Session not selected' });
    // 目录校验阶段尚无进程，也要阻止用户停止后再启动。
    deps.cancelPendingSkillChecks?.(sessionId);
    const entry = activeProcesses.get(sessionId);
    checks.cancel(entry ?? sessionId);
    plog?.('INFO', 'process_abort_request', {
      sessionId,
      hasEntry: !!entry,
      pid: entry?.pid || null,
      hasProc: !!entry?.proc,
      wsAttached: !!entry?.ws,
      agent: entry?.agent || null,
    });
    const session = loadSession(sessionId);
    if (entry?.agent === 'relay' || session?.agent === 'relay') {
      if (!session) return wsSend(ws, { type: 'error', sessionId, message: 'Session not found' });
      if (entry && (!entry.relaySessionId || entry.agent !== 'relay')) {
        return wsSend(ws, { type: 'error', sessionId, message: '无法确认当前中转沙箱运行身份，请刷新后重试。' });
      }
      const rollbackAbort = entry ? markUserAbort(entry, () => activeProcesses.get(sessionId) === entry) : () => {};
      return (deps.stopRelaySession ?? stopRelayDevelopment)(session, entry?.relaySessionId).then(
        () => wsSend(ws, { type: 'done', sessionId }),
        (error: unknown) => { rollbackAbort(); wsSend(ws, { type: 'error', sessionId, message: error instanceof Error ? error.message : String(error) }); },
      );
    }
    // 等待进程退出或初始化期间也必须允许取消，不能报告 done 后继续执行。
    if (entry?.stopAgy) {
      const rollbackAbort = markUserAbort(entry, () => activeProcesses.get(sessionId) === entry);
      addViewer(entry, ws);
      void entry.stopAgy().catch((error: unknown) => {
        rollbackAbort();
        plog?.('ERROR', 'agy_interrupt_failed', { sessionId, message: error instanceof Error ? error.message : String(error) });
        wsSend(ws, { type: 'error', sessionId, message: '停止 Antigravity 任务失败，请检查服务日志。' });
      });
      return;
    }
    if (entry?.stopOpenCode) {
      const rollbackAbort = markUserAbort(entry, () => activeProcesses.get(sessionId) === entry);
      void entry.stopOpenCode().catch((error: unknown) => {
        rollbackAbort();
        plog?.('ERROR', 'opencode_interrupt_failed', { sessionId, message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : null });
        wsSend(ws, { type: 'error', sessionId, message: '停止 OpenCode 任务失败，请检查服务日志。' });
      });
      return;
    }
    if (entry?.codexStarting) {
      markUserAbort(entry, () => activeProcesses.get(sessionId) === entry);
      entry.cancelCodexStart?.();
      return;
    }
    if (!entry?.pid && !entry?.proc) {
      plog?.('INFO', 'process_abort_no_active_process', { sessionId });
      return wsSend(ws, { type: 'done', sessionId });
    }
    addViewer(entry, ws);
    if (entry.codexAppServer) {
      const rollbackAbort = markUserAbort(entry, () => activeProcesses.get(sessionId) === entry);
      codexAppServer.interrupt(sessionId).catch((error: unknown) => {
        rollbackAbort();
        plog?.('ERROR', 'codex_app_server_interrupt_failed', {
          sessionId,
          message: error instanceof Error ? error.message : String(error),
        });
        wsSend(ws, { type: 'error', message: (error instanceof Error ? error.message : undefined) || '停止 Codex 任务失败', sessionId });
      });
      return;
    }
    const rollbackAbort = markUserAbort(entry, () => activeProcesses.get(sessionId) === entry);
    try {
      // SIGTERM/升级 SIGKILL 的策略与运行时看门狗共用 srv/process-stop.ts，避免两份实现漂移。
      requestProcessStop(entry, {
        sessionId,
        reason: 'user_abort',
        graceMs: 1200,
        isProcessRunning,
        plog,
        logEventPrefix: 'process_abort',
        // 升级 SIGKILL 前确认这一轮仍是进程表里的当前实例，避免 pid 被复用后误杀无关进程。
        isStillCurrent: () => activeProcesses.get(sessionId) === entry,
      });
    } catch (error: unknown) {
      rollbackAbort();
      plog?.('ERROR', 'process_abort_failed', {
        sessionId,
        pid: entry.pid || null,
        hasProc: !!entry.proc,
        message: error instanceof Error ? error.message : String(error || 'unknown error'),
      });
      wsSend(ws, { type: 'error', message: (error instanceof Error ? error.message : undefined) || '停止任务失败', sessionId });
    }
  }

  function handleRetryFailedSession(ws: ViewerLike, msg: Record<string, any>) {
    const sessionId = String(msg?.sessionId || '').trim();
    const retryActionId = String(msg?.retryActionId || '').trim();
    if (!sessionId || !retryActionId) return wsSend(ws, { type: 'error', message: '缺少重试参数', sessionId });
    if (activeProcesses.has(sessionId)) return wsSend(ws, { type: 'error', message: '当前会话正在处理中，请先等待完成或停止。', sessionId });
    const session = loadSession(sessionId);
    if (!session) return wsSend(ws, { type: 'error', message: 'Session not found', sessionId });
    if (getSessionAgent(session) !== 'codex') return wsSend(ws, { type: 'error', message: '当前重试仅支持 Codex 会话。', sessionId });
    const messages = Array.isArray(session.messages) ? session.messages : [];
    const actionMessage = messages.find((message: any) => message?.retryAction?.id === retryActionId);
    const action = actionMessage?.retryAction || null;
    if (action?.type !== 'codex_compact_retry') return wsSend(ws, { type: 'error', message: '重试入口已失效。', sessionId });
    if (action.used) return wsSend(ws, { type: 'error', message: '这次失败已经重试过一次。', sessionId });

    return deps.contextReset.run(sessionId, {
      prepare(current) {
        const currentMessages = Array.isArray(current.messages) ? current.messages : [];
        const actionIndex = currentMessages.findIndex((message: any) => message?.retryAction?.id === retryActionId);
        const target = actionIndex >= 0 ? currentMessages[actionIndex]?.retryAction : null;
        if (target?.type !== 'codex_compact_retry' || target.used) throw new Error('重试入口已失效或已使用。');
        let sourceIndex = -1;
        if (typeof target.sourceMessageId === 'string') {
          sourceIndex = currentMessages.findIndex((message: any) => message?.messageId === target.sourceMessageId && message?.role === 'user');
          if (sourceIndex < 0 || sourceIndex >= actionIndex) throw new Error('重试入口绑定的原始输入已失效，未执行重试。');
        } else {
          // 旧版重试动作没有稳定身份，只能沿用失败消息之前最近一条用户输入。
          for (let index = actionIndex - 1; index >= 0; index -= 1) {
            if (currentMessages[index]?.role === 'user') { sourceIndex = index; break; }
          }
        }
        if (sourceIndex < 0) throw new Error('找不到这次失败对应的原始用户输入，未执行重试。');
        const source = currentMessages[sourceIndex];
        const input = stripToolDataForRetry(source);
        const text = messageTextForCarryover(input);
        const rawAttachments = Array.isArray(source.attachments) ? source.attachments : [];
        const resolvedAttachments = resolveCarryoverAttachments(rawAttachments, resolveMessageAttachments);
        if (!text && (!resolvedAttachments.length || resolvedAttachments.length !== rawAttachments.length)) throw new Error('原始输入没有可用文本或附件已失效，未执行重试。');
        const history = currentMessages.slice(0, sourceIndex)
          .map((message: any) => stripToolDataForRetry(message))
          .filter(Boolean);
        const questionContext = collectStoppedQuestionContext(currentMessages.slice(0, sourceIndex));
        if (!questionContext.available) throw new Error('未能读取上一轮题目，无法连同回复交给 Codex。');
        const carryoverPayload = buildThreadCarryoverPayload(
          current, text, resolvedAttachments, history,
          { agent: 'codex', reason: 'manual_retry', previousRuntimeId: null },
          questionContext.questions, { resolveMessageAttachments },
        );
        return { text, rawAttachments, history, sourceMessageId: source.messageId, carryoverPayload, unavailable: rawAttachments.length - resolvedAttachments.length };
      },
      apply(current, plan) {
        const target = current.messages.find((message: any) => message?.retryAction?.id === retryActionId)!.retryAction;
        markPendingThreadCarryover(current, 'manual_retry');
        target.used = true;
        target.usedAt = new Date().toISOString();
        const notice = buildThreadCarryoverNotice(plan.carryoverPayload, plan.unavailable);
        current.messages.push({ role: 'system', content: `正在新线程中重试原始输入。${notice}`, timestamp: target.usedAt });
      },
      publish(current) {
        const synchronized = broadcastSessionSnapshot(current, null, { authoritative: true, replaceMessages: true });
        sendSessionList(ws, { forceRefresh: true });
        wsSend(ws, { type: 'system_message', message: current.messages[current.messages.length - 1]?.content, sessionId });
        return synchronized;
      },
      resume(current, plan) {
        // 等待退出时页面可能已离开，内部重试仍可运行，输出交给目标会话的 viewer。
        const viewer = wsSessionMap.get(ws) === sessionId ? ws : { sessionEventAcks: new Map() };
        const result = handleMessage(viewer, {
          type: 'message',
          sessionId,
          text: plan.text,
          attachments: plan.rawAttachments,
          mode: current.permissionMode || 'yolo',
        }, {
          hideInHistory: true,
          requireExistingSession: true,
          subscribeToSession: viewer === ws,
          forceThreadCarryover: true,
          threadResetReason: 'manual_retry',
          carryoverHistoryMessages: plan.history,
          carryoverPayload: plan.carryoverPayload,
          allowExpiredAttachmentsWithText: true,
          replaySourceMessageId: plan.sourceMessageId,
          suppressCarryoverNotice: true,
        });
        if (viewer !== ws && result && result.accepted === false) {
          wsSend(ws, { type: 'error', sessionId, message: result.reason });
        }
      },
    }).then((result) => {
      if (!result.synchronized) wsSend(ws, { type: 'error', sessionId, message: '重试已提交，但实时同步失败，请重新载入会话。' });
    }).catch((error: unknown) => {
      // 附件解析的内部原因只记入服务端日志，保留重试入口。
      if (error instanceof CarryoverAttachmentResolutionError) {
        plog?.('ERROR', 'codex_carryover_attachment_resolution_failed', {
          sessionId, stage: 'manual_retry_prepare', ...userInputErrorDetails(error),
        });
        return wsSend(ws, { type: 'error', sessionId, message: '历史附件检查失败，未执行重试。' });
      }
      return wsSend(ws, { type: 'error', sessionId, message: error instanceof Error ? error.message : String(error) });
    });
  }

  return {
    handleAbort,
    handleRetryFailedSession,
    ...steerControls,
  };
}
