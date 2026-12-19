// Runtime controls：处理停止任务、失败重试和运行中 steer 的控制面操作。

import { stopRelayDevelopment } from './relay-session-actions';
import { markPendingThreadCarryover } from './session-thread-carryover';
import type { SessionContextReset } from './session-context-reset';
import {
  buildThreadCarryoverNotice, buildThreadCarryoverPayload, CarryoverAttachmentResolutionError,
  messageTextForCarryover, resolveCarryoverAttachments, stripToolDataForRetry,
} from './codex-carryover';
import { userInputErrorDetails } from './user-input-errors';
import { classifyCodexTurnError } from './codex-turn-error';
import { createMessageId } from './message-identity';
import { collectStoppedQuestionContext } from './session-question-context';
import { requestProcessStop } from './process-stop';
import { markUserAbort } from './process-user-abort';
import { createSkillCheckQueue, type PreparedSkills, type SkillMenuService } from './skill-menu-handler';
import type { MessageSubmissionResult } from './message-submission';
import type { PlogFn, RuntimeEntryLike, SessionLike, ViewerLike, WsSendFn } from './process-runner-types';

type RuntimeControlsDeps = {
  skillMenu?: SkillMenuService;
  cancelPendingSkillChecks?: (sessionId: string) => void;
  stopRelaySession?: (session: SessionLike, id?:string) => Promise<unknown>;
  contextReset: SessionContextReset;
  activeProcesses: Map<string, RuntimeEntryLike>;
  codexAppServer: Record<string, any>;
  wsSessionMap: Map<ViewerLike, string>;
  wsSend: WsSendFn;
  plog?: PlogFn;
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
  } = deps;

  const checks = createSkillCheckQueue<RuntimeEntryLike | string>(deps.skillMenu);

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
    const session=loadSession(sessionId);
    if (entry?.agent === 'relay' || session?.agent === 'relay') {
      if(!session)return wsSend(ws,{type:'error',sessionId,message:'Session not found'});
      if (entry && (!entry.relaySessionId || entry.agent !== 'relay')) {
        return wsSend(ws, { type: 'error', sessionId, message: '无法确认当前中转沙箱运行身份，请刷新后重试。' });
      }
      const rollbackAbort = entry ? markUserAbort(entry, () => activeProcesses.get(sessionId) === entry) : () => {};
      return (deps.stopRelaySession??stopRelayDevelopment)(session,entry?.relaySessionId).then(
        ()=>wsSend(ws,{type:'done',sessionId}),
        (error:unknown)=>{ rollbackAbort(); wsSend(ws,{type:'error',sessionId,message:error instanceof Error?error.message:String(error)}); },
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
        const result = handleMessage(viewer, { type: 'message', sessionId,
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
    }).then(result => {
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

  // 校验会话能力后，把运行中消息交给当前 Agent 的原生回合。
  function handleSteer(ws: ViewerLike, msg: Record<string, any>) {
    const sessionId = String(msg?.sessionId || wsSessionMap.get(ws) || '').trim();
    const text = typeof msg?.text === 'string' ? msg.text.trim() : '';
    const clientMessageId = typeof msg?.clientMessageId === 'string' ? msg.clientMessageId.trim() : '';
    if (!sessionId || !text) {
      logCodexSteeringDebugForSocket(ws, sessionId || null, 'rejected-invalid-input', {
        clientMessageId: clientMessageId || null,
        hasText: !!text,
      });
      return wsSend(ws, { type: 'steer_result', sessionId, accepted: false, message: '运行中追加消息不能为空。', clientMessageId, text });
    }
    // 先核验发送文本和来源，失败时把原消息身份交还草稿，不广播未通过的输入。
    const input = { sessionId, text, clientMessageId };
    const reject = (message: string) => wsSend(ws, { type: 'steer_result', ...input, accepted: false, message });
    const entry = activeProcesses.get(sessionId);
    // 投递前的读写可能同步抛错。异步目录回调须自行收口，避免未处理的拒绝。
    const dispatch = (prepared?: PreparedSkills) => {
      try {
        return dispatchSteer(ws, input, prepared);
      } catch (error) {
        plog?.('ERROR', 'steer_dispatch_failed', { sessionId, clientMessageId,
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : null });
        return reject('追加消息失败，请重试。');
      }
    };
    const { activeTurnId, generation } = entry?.codexTurnState?.snapshot ?? {};
    return checks.run(entry ?? sessionId, { ...input, skillBindings: msg.skillBindings }, prepared => {
      const current = entry?.codexTurnState?.snapshot;
      if (entry !== activeProcesses.get(sessionId) || current?.activeTurnId !== activeTurnId || current?.generation !== generation) {
        return reject('原回合已切换，请确认后重试。');
      }
      return dispatch(prepared);
    }, reject) ?? dispatch();
  }

  /** 保留原有追加通道的持久化、投递和回执顺序。 */
  function dispatchSteer(ws: ViewerLike, input: { sessionId: string; text: string; clientMessageId: string }, prepared?: PreparedSkills) {
    const { sessionId, text, clientMessageId } = input;
    const session = loadSession(sessionId);
    const entry = activeProcesses.get(sessionId);
    const agent = session && getSessionAgent(session);
    const steerAgy = agent === 'agy' ? entry?.steerAgy : undefined;
    const steerOpenCode = agent === 'opencode' ? entry?.steerOpenCode : undefined;
    if (!session || !entry || entry.finalized || (!steerAgy && !steerOpenCode && (agent !== 'codex' || !entry.codexAppServer))) {
      logCodexSteeringDebugForSocket(ws, sessionId, 'rejected-not-running', {
        clientMessageId: clientMessageId || null,
        sessionFound: !!session,
        agent: session ? getSessionAgent(session) : null,
        activeProcessPresent: !!entry,
        codexAppServerPresent: !!entry?.codexAppServer,
        activeTurnId: entry?.codexTurnState?.snapshot?.activeTurnId || null,
      });
      return wsSend(ws, { type: 'steer_result', sessionId, accepted: false, message: '当前会话不支持运行中追加消息。', clientMessageId, text });
    }
    if (prepared?.skills.length && agent !== prepared.agent) {
      return wsSend(ws, { type: 'steer_result', ...input, accepted: false, message: '当前 Agent 不支持追加指定来源的技能。' });
    }
    if (steerAgy && !clientMessageId) {
      return wsSend(ws, { type: 'steer_result', sessionId, accepted: false, message: 'Antigravity 追加缺少消息身份。', clientMessageId, text });
    }
    logCodexSteeringDebug(entry, 'accepted-for-dispatch', {
      clientMessageId: clientMessageId || null,
      activeProcessPresent: true,
      activeTurnId: entry.codexTurnState?.snapshot?.activeTurnId || null,
    });
    plog?.('INFO', `debug-${agent}-turn:steer-received`, {
      sessionId,
      clientMessageId: clientMessageId || null,
      textLength: text.length,
      entryTurnCount: entry.codexTurnCount || 0,
    });
    logCodexSteeringDebug(entry, 'received', {
      clientMessageId: clientMessageId || null,
      textLength: text.length,
      activeTurnId: entry.codexTurnState?.snapshot?.activeTurnId || null,
      threadId: entry.codexTurnState?.snapshot?.threadId || null,
    });
    // 目录返回时页面可能已断开或切至另一会话，不能把旧订阅重新加回。
    if (ws.readyState === 1 && wsSessionMap.get(ws) === sessionId) addViewer(entry, ws);
    const pendingSession = loadSession(sessionId) || session;
    pendingSession.messages = Array.isArray(pendingSession.messages) ? pendingSession.messages : [];
    const alreadyPersisted = pendingSession.messages.some((message: any) => message?.clientMessageId === clientMessageId);
    if (!alreadyPersisted) {
      const now = new Date().toISOString();
      pendingSession.messages.push({
        role: 'user',
        ...(steerAgy ? { messageId: createMessageId() } : {}),
        content: text,
        attachments: [],
        timestamp: now,
        clientMessageId: clientMessageId || undefined,
      });
      pendingSession.updated = now;
      saveSession(pendingSession);
      broadcastSessionSnapshot(pendingSession, entry);
      broadcastSessionListForSession(sessionId, entry);
    }
    const delivery = steerAgy ? steerAgy(text, clientMessageId, alreadyPersisted)
      : steerOpenCode ? steerOpenCode(text, clientMessageId)
      : prepared?.skills.length ? codexAppServer.steer(sessionId, text, clientMessageId, prepared.skills)
      : codexAppServer.steer(sessionId, text, clientMessageId);
    return delivery.then((result: any) => {
      // 历史写入早于投递，唯有原生通道确认后才能记录使用。
      prepared?.recordAccepted();
      plog?.('INFO', `debug-${agent}-turn:steer-accepted`, {
        sessionId,
        clientMessageId: clientMessageId || null,
        textLength: text.length,
        fallback: !!result?.fallback,
        turnId: result?.turnId || null,
      });
      logCodexSteeringDebug(entry, 'accepted', {
        clientMessageId: clientMessageId || null,
        textLength: text.length,
        fallback: !!result?.fallback,
        turnId: result?.turnId || null,
      });
      wsSend(ws, {
        type: 'steer_result',
        accepted: true,
        sessionId,
        clientMessageId,
        text,
        fallback: !!result?.fallback,
        turnId: result?.turnId || null,
      });
    }).catch((error: unknown) => {
      // steer 失败也保留用户消息，避免网络或协议错误造成静默丢消息；用户可从输入框重试。
      plog?.('WARN', steerAgy ? 'agy_acp_steer_rejected' : steerOpenCode ? 'opencode_service_steer_rejected' : 'codex_app_server_steer_rejected', {
        sessionId,
        clientMessageId: clientMessageId || null,
        message: error instanceof Error ? error.message : String(error),
        code: (error as any)?.code || null,
        stack: error instanceof Error ? error.stack : null,
      });
      logCodexSteeringDebug(entry, 'rejected', {
        clientMessageId: clientMessageId || null,
        message: error instanceof Error ? error.message : String(error),
        ...(agent === 'codex' && prepared?.skills.length ? { errorKind: classifyCodexTurnError(error) } : {
          code: (error as any)?.code || null,
          stack: error instanceof Error ? error.stack : null,
        }),
      });
      wsSend(ws, {
        type: 'steer_result',
        accepted: false,
        sessionId,
        message: (error instanceof Error ? error.message : undefined) || '运行中追加消息失败',
        clientMessageId,
        text,
        ...(steerAgy ? {} : { errorKind: classifyCodexTurnError(error) }),
      });
    });
  }

  return {
    handleAbort,
    handleRetryFailedSession,
    handleSteer,
  };
}
