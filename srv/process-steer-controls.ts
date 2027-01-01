// 追加与待发送队列控制面：统一承担 Steer 前置校验、先受理再落盘、排队降级及队列指令。

import { isDeepStrictEqual } from 'node:util';
import { canQueueWhileRunning } from '../src/shared/followup-queue';
import { projectPublicAttachments } from './attachment-projection';
import { resolveCarryoverAttachments } from './codex-carryover';
import { classifyCodexTurnError } from './codex-turn-error';
import { createMessageId } from './message-identity';
import type { LiveSteerOutcome, PlogFn, RuntimeEntryLike, SessionLike, SessionSteerAdapter, ViewerLike, WsSendFn } from './process-runner-types';
import type { SessionTurnCoordinator } from './session-turn-coordinator';
import type { createSkillCheckQueue, PreparedSkills } from './skill-menu-handler';
import { userInputErrorDetails } from './user-input-errors';

export interface ProcessSteerControlsDeps {
  checks: ReturnType<typeof createSkillCheckQueue<RuntimeEntryLike | string>>;
  turnCoordinator?: Pick<SessionTurnCoordinator, 'enqueue' | 'drainNext' | 'cancelItem' | 'resume' | 'clear'> & {
    getSnapshot?: SessionTurnCoordinator['getSnapshot'];
    hasItem?: (sessionId: string, clientMessageId: string) => boolean;
  };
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
  addViewer: (entry: RuntimeEntryLike, viewer: ViewerLike) => void;
  logCodexSteeringDebug: (entry: RuntimeEntryLike, event: string, payload?: Record<string, any>) => void;
  logCodexSteeringDebugForSocket: (viewer: ViewerLike, sessionId: string | null, event: string, payload?: Record<string, any>) => void;
  broadcastSessionSnapshot: (session: SessionLike, entry: RuntimeEntryLike | null, overrides?: Record<string, any>) => boolean | void;
  broadcastSessionListForSession: (sessionId: string, entry?: RuntimeEntryLike | null, options?: Record<string, any>) => void;
}

interface SteerInput {
  sessionId: string;
  text: string;
  clientMessageId: string;
  attachments: any[];
  mode: 'auto' | 'queue';
  skillBindings?: any[];
}

export function createProcessSteerControls(deps: ProcessSteerControlsDeps) {
  const {
    checks,
    activeProcesses,
    codexAppServer,
    wsSessionMap,
    wsSend: sendFrame,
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
  } = deps;
  const maxAttachments = deps.maxMessageAttachments ?? 8;

  // 同一身份的并发请求共用一次投递；断线重连的只读查询也可以等待原回执。
  const payload = (msg: Record<string, any>) => [msg.text, msg.attachments ?? [], msg.mode ?? 'auto', msg.skillBindings ?? []];
  const pending = new Map<string, { viewers: Set<ViewerLike>; payload: unknown[] }>();
  const receiptKey = (sessionId: string, id: string) => JSON.stringify([sessionId, id]);
  const wsSend: WsSendFn = (ws, packet) => {
    const key = packet.type === 'steer_result' && packet.clientMessageId
      ? receiptKey(packet.sessionId, packet.clientMessageId) : null;
    const viewers = key ? pending.get(key)?.viewers : undefined;
    if (!key || !viewers) return sendFrame(ws, packet);
    pending.delete(key);
    for (const viewer of viewers) {
      try { sendFrame(viewer, packet); }
      catch (error) {
        plog?.('WARN', 'steer_receipt_send_failed', {
          sessionId: packet.sessionId, clientMessageId: packet.clientMessageId, ...userInputErrorDetails(error),
        });
      }
    }
  };

  /** 统一构造并发送 steer 拒绝回执，避免各校验分支重复拼装协议字段。 */
  function sendSteerRejection(
    ws: ViewerLike,
    input: { sessionId: string; clientMessageId: string; text: string },
    message: string,
    extra: Record<string, unknown> = {},
  ) {
    return wsSend(ws, {
      type: 'steer_result',
      sessionId: input.sessionId,
      clientMessageId: input.clientMessageId,
      text: input.text,
      accepted: false,
      disposition: 'rejected',
      message,
      ...extra,
    });
  }

  /** 仅使用统一 steerAdapter；单测若直接构造合成 codexAppServer 条目则按其 steer 方法适配。 */
  function resolveSteerAdapter(entry: RuntimeEntryLike, agent: string): SessionSteerAdapter | null {
    if (entry.steerAdapter) return entry.steerAdapter;
    if (agent === 'codex' && entry.codexAppServer && codexAppServer?.steer) {
      return {
        async tryLiveSteer({ text, clientMessageId, skills }) {
          try {
            const result = skills?.length
              ? await codexAppServer.steer(entry.sessionId, text, clientMessageId, skills)
              : await codexAppServer.steer(entry.sessionId, text, clientMessageId);
            return { outcome: 'steered', turnId: result?.turnId ?? null, fallback: !!result?.fallback };
          } catch (error) {
            if (!skills?.length && (error as { code?: unknown })?.code === 'CODEX_SESSION_NOT_RUNNING') {
              return { outcome: 'unavailable', reason: 'codex_session_unavailable' };
            }
            throw error;
          }
        },
      };
    }
    return null;
  }

  /** 运行时确认受理后落盘并广播；保存或广播失败绝不返回 rejected，防止用户误重发已执行消息。 */
  function persistAcceptedSteer(
    ws: ViewerLike,
    session: SessionLike,
    entry: RuntimeEntryLike,
    input: SteerInput,
  ): void {
    const { sessionId, text, clientMessageId } = input;
    const now = new Date().toISOString();
    let persistedSession: SessionLike | null = null;
    try {
      const latestSession = loadSession(sessionId) || session;
      latestSession.messages = Array.isArray(latestSession.messages) ? latestSession.messages : [];
      const persistedNow = !!clientMessageId
        && latestSession.messages.some((message: any) => message?.clientMessageId === clientMessageId);
      if (persistedNow) return;
      latestSession.messages.push({
        role: 'user',
        messageId: createMessageId(),
        content: text,
        attachments: [],
        timestamp: now,
        clientMessageId: clientMessageId || undefined,
      });
      latestSession.updated = now;
      saveSession(latestSession);
      persistedSession = latestSession;
    } catch (saveError) {
      plog?.('ERROR', 'steer_persist_after_accept_failed', {
        sessionId,
        clientMessageId: clientMessageId || null,
        message: saveError instanceof Error ? saveError.message : String(saveError),
        stack: saveError instanceof Error ? saveError.stack : null,
      });
      wsSend(ws, {
        type: 'system_message',
        sessionId,
        message: '消息已发送至运行中任务，但保存历史失败，请勿重复发送。',
        timestamp: now,
      });
      return;
    }
    try {
      broadcastSessionSnapshot(persistedSession, entry);
      broadcastSessionListForSession(sessionId, entry);
    } catch (broadcastError) {
      plog?.('ERROR', 'steer_broadcast_after_accept_failed', {
        sessionId,
        clientMessageId: clientMessageId || null,
        message: broadcastError instanceof Error ? broadcastError.message : String(broadcastError),
        stack: broadcastError instanceof Error ? broadcastError.stack : null,
      });
    }
  }

  /** 将消息排入会话待发队列；若入队瞬间回合刚好结束，立即兜底触发出队启动。 */
  function enqueueFollowUp(ws: ViewerLike, input: SteerInput) {
    const { sessionId, text, clientMessageId, attachments, skillBindings } = input;
    if (!deps.turnCoordinator) {
      return sendSteerRejection(ws, input, '当前会话不支持运行中排队消息。');
    }
    const effectiveId = clientMessageId || createMessageId();
    const enqueued = deps.turnCoordinator.enqueue(sessionId, {
      clientMessageId: effectiveId,
      text,
      attachments,
      ...(skillBindings?.length ? { skillBindings } : {}),
      createdAt: new Date().toISOString(),
      requesterWs: ws,
    });
    if (!enqueued.ok || !('item' in enqueued)) {
      const errorMessage = 'message' in enqueued ? enqueued.message : '入队失败';
      return sendSteerRejection(ws, input, errorMessage);
    }
    wsSend(ws, {
      type: 'steer_result',
      accepted: true,
      disposition: 'queued',
      queuedItem: enqueued.item,
      sessionId,
      clientMessageId: effectiveId,
      text,
    });
    // 竞态兜底：若排队完成时当前活动回合恰好结束，立即出队启动下一轮，避免卡死。
    if (!activeProcesses.has(sessionId)) {
      deps.turnCoordinator.drainNext(sessionId, { preferredViewer: ws });
    }
  }

  /** 严格执行「先受理/入队，后落盘」：未确认前绝不污染 SQLite 权威对话历史。 */
  function dispatchSteer(ws: ViewerLike, input: SteerInput, prepared?: PreparedSkills) {
    const { sessionId, text, clientMessageId, attachments, mode } = input;
    const session = loadSession(sessionId);
    if (!session) return sendSteerRejection(ws, input, '会话不存在或已删除。');
    const agent = getSessionAgent(session);
    if (!canQueueWhileRunning(agent)) {
      logCodexSteeringDebugForSocket(ws, sessionId, 'rejected-not-running', {
        clientMessageId: clientMessageId || null,
        sessionFound: true,
        agent,
        activeProcessPresent: !!activeProcesses.get(sessionId),
      });
      return sendSteerRejection(ws, input, '当前会话不支持运行中追加消息。');
    }
    if (prepared?.skills.length && agent !== prepared.agent) {
      return sendSteerRejection(ws, input, '当前 Agent 不支持追加指定来源的技能。');
    }
    // 前置幂等去重：无论实时追加还是排队路径，同身份已落盘均不得重复执行或重复入队。
    const alreadyPersisted = Array.isArray(session.messages)
      && !!clientMessageId
      && session.messages.some((message: any) => message?.clientMessageId === clientMessageId);
    if (alreadyPersisted) {
      return wsSend(ws, {
        type: 'steer_result',
        accepted: true,
        disposition: 'steered',
        sessionId,
        clientMessageId,
        text,
        fallback: false,
        turnId: null,
      });
    }
    // 若同身份已处于内存待发队列，直接走队列幂等路径，避免再次触发实时追加。
    if (clientMessageId && deps.turnCoordinator?.hasItem?.(sessionId, clientMessageId)) {
      return enqueueFollowUp(ws, input);
    }

    const entry = activeProcesses.get(sessionId);
    if (!entry || entry.finalized) {
      return enqueueFollowUp(ws, input);
    }
    const adapter = attachments.length === 0 && mode !== 'queue' ? resolveSteerAdapter(entry, agent) : null;
    if (!adapter) {
      return enqueueFollowUp(ws, input);
    }
    if (agent === 'agy' && !clientMessageId) {
      return sendSteerRejection(ws, input, 'Antigravity 追加缺少消息身份。');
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
    let delivery: Promise<LiveSteerOutcome>;
    try {
      delivery = Promise.resolve(adapter.tryLiveSteer({ text, clientMessageId, skills: prepared?.skills }));
    } catch (syncError) {
      delivery = Promise.reject(syncError);
    }
    return delivery
      .then((outcome: LiveSteerOutcome) => {
        if (outcome.outcome === 'unavailable') {
          plog?.('INFO', `debug-${agent}-turn:steer-fallback-queued`, {
            sessionId,
            clientMessageId: clientMessageId || null,
            reason: outcome.reason,
          });
          return enqueueFollowUp(ws, input);
        }
        persistAcceptedSteer(ws, session, entry, input);
        prepared?.recordAccepted();
        plog?.('INFO', `debug-${agent}-turn:steer-accepted`, {
          sessionId,
          clientMessageId: clientMessageId || null,
          textLength: text.length,
          fallback: !!outcome.fallback,
          turnId: outcome.turnId || null,
        });
        logCodexSteeringDebug(entry, 'accepted', {
          clientMessageId: clientMessageId || null,
          textLength: text.length,
          fallback: !!outcome.fallback,
          turnId: outcome.turnId || null,
        });
        wsSend(ws, {
          type: 'steer_result',
          accepted: true,
          disposition: 'steered',
          sessionId,
          clientMessageId,
          text,
          fallback: !!outcome.fallback,
          turnId: outcome.turnId || null,
        });
      })
      .catch((error: unknown) => {
        // 业务或协议明确拒绝时不再写入 SQLite 历史，仅返回拒绝回执供前端撤回或标红重试。
        plog?.('WARN', agent === 'agy' ? 'agy_acp_steer_rejected' : agent === 'opencode' ? 'opencode_service_steer_rejected' : 'codex_app_server_steer_rejected', {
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
        sendSteerRejection(
          ws,
          input,
          (error instanceof Error ? error.message : undefined) || '运行中追加消息失败',
          agent === 'codex' ? { errorKind: classifyCodexTurnError(error) } : {},
        );
      });
  }

  /** 校验会话能力后，先尝试实时注入当前回合，遇窗口期或非实时场景自动排入待发队列。 */
  function handleSteer(ws: ViewerLike, msg: Record<string, any>) {
    const sessionId = String(msg.sessionId || wsSessionMap.get(ws) || '').trim();
    const id = typeof msg.clientMessageId === 'string' ? msg.clientMessageId.trim() : '';
    const key = receiptKey(sessionId, id);
    const active = pending.get(key);
    if (active) {
      if (msg.type !== 'steer_status' && !isDeepStrictEqual(payload(msg), active.payload)) {
        // 仅回给冲突方，不能用冲突拒绝结算最初的投递。
        return sendFrame(ws, {
          type: 'steer_result', sessionId, clientMessageId: id, accepted: false,
          disposition: 'rejected', errorKind: 'identity_conflict', retryClientMessageId: createMessageId(), message: '消息 ID 已被不同内容占用，请重新发送。',
        });
      }
      active.viewers.add(ws);
      return;
    }
    if (msg.type === 'steer_status') {
      // 只查询，不调用适配器，不重新入队。查无记录也不能断言未送达。
      if (!sessionId || !id) return;
      const stored = deps.hasUserMessage?.(sessionId, id)
        ?? loadSession(sessionId)?.messages?.some(m => m.role === 'user' && m.clientMessageId === id);
      const queuedItem = stored ? undefined : deps.turnCoordinator?.getSnapshot?.(sessionId)
        .items.find(item => item.clientMessageId === id);
      if (stored || queuedItem) sendFrame(ws, {
        type: 'steer_result', accepted: true, sessionId, clientMessageId: id,
        ...(queuedItem ? { disposition: 'queued', queuedItem } : { disposition: 'steered' }),
      });
      return;
    }
    if (!sessionId || !id) return startSteer(ws, msg);
    const subscribers = { viewers: new Set([ws]), payload: payload(msg) };
    pending.set(key, subscribers);
    const cleanup = () => {
      if (pending.get(key) === subscribers) pending.delete(key);
    };
    try {
      const result = startSteer(ws, msg);
      if (result) return Promise.resolve(result).finally(cleanup);
      cleanup();
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  /** 仅首次投递进入校验、排队或运行中追加。 */
  function startSteer(ws: ViewerLike, msg: Record<string, any>) {
    const sessionId = String(msg?.sessionId || wsSessionMap.get(ws) || '').trim();
    const text = typeof msg?.text === 'string' ? msg.text.trim() : '';
    const clientMessageId = typeof msg?.clientMessageId === 'string' ? msg.clientMessageId.trim() : '';
    const rawAttachments = Array.isArray(msg?.attachments) ? msg.attachments : [];
    const requestedMode: 'auto' | 'queue' = msg?.mode === 'queue' ? 'queue' : 'auto';
    const rawSkillBindings = Array.isArray(msg?.skillBindings) ? msg.skillBindings : undefined;
    const baseInput = { sessionId, text, clientMessageId };
    if (!sessionId || (!text && rawAttachments.length === 0)) {
      logCodexSteeringDebugForSocket(ws, sessionId || null, 'rejected-invalid-input', {
        clientMessageId: clientMessageId || null,
        hasText: !!text,
      });
      return sendSteerRejection(ws, baseInput, '运行中追加消息不能为空。');
    }
    if (rawAttachments.length > maxAttachments) {
      return sendSteerRejection(ws, baseInput, `单条消息最多附带 ${maxAttachments} 个文件。`);
    }
    let savedAttachments: any[] = [];
    if (rawAttachments.length > 0) {
      try {
        const resolved = resolveCarryoverAttachments(rawAttachments, resolveMessageAttachments);
        if (resolved.length < rawAttachments.length) {
          return sendSteerRejection(ws, baseInput, '附件已过期或不可用，请重新上传后再试。');
        }
        savedAttachments = projectPublicAttachments(resolved);
      } catch (error) {
        plog?.('ERROR', 'steer_attachment_resolution_failed', {
          sessionId,
          clientMessageId: clientMessageId || null,
          ...userInputErrorDetails(error),
        });
        return sendSteerRejection(ws, baseInput, '附件检查失败，消息未发送。');
      }
    }
    const input: SteerInput = { ...baseInput, attachments: savedAttachments, mode: requestedMode, skillBindings: rawSkillBindings };
    const reject = (message: string) => sendSteerRejection(ws, baseInput, message);
    const entry = activeProcesses.get(sessionId);
    const dispatch = (prepared?: PreparedSkills) => {
      try {
        return dispatchSteer(ws, input, prepared);
      } catch (error) {
        plog?.('ERROR', 'steer_dispatch_failed', {
          sessionId,
          clientMessageId,
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : null,
        });
        return reject('追加消息失败，请重试。');
      }
    };
    const { activeTurnId, generation } = entry?.codexTurnState?.snapshot ?? {};
    return checks.run(entry ?? sessionId, { sessionId, text, clientMessageId, skillBindings: msg.skillBindings }, (prepared) => {
      const current = activeProcesses.get(sessionId);
      const currentSnap = current?.codexTurnState?.snapshot;
      // 与基线一致：异步核验期间原进程已结束或回合已切换均拒绝，避免旧上下文校验结果错投新回合。
      if (current !== entry || currentSnap?.activeTurnId !== activeTurnId || currentSnap?.generation !== generation) {
        return reject('原回合已切换，请确认后重试。');
      }
      return dispatch(prepared);
    }, reject) ?? dispatch();
  }

  /** 取消单条待发消息；若要求退回草稿则把原文、附件摘要与技能来源回传发起端。 */
  function handleCancelQueuedMessage(ws: ViewerLike, msg: Record<string, any>) {
    const sessionId = String(msg?.sessionId || wsSessionMap.get(ws) || '').trim();
    const clientMessageId = String(msg?.clientMessageId || '').trim();
    if (!sessionId || !clientMessageId || !deps.turnCoordinator) return;
    const removed = deps.turnCoordinator.cancelItem(sessionId, clientMessageId);
    if (!removed) return;
    wsSend(ws, {
      type: 'queued_message_cancelled',
      sessionId,
      clientMessageId,
      restoreToInput: !!msg?.restoreToInput,
      item: {
        clientMessageId: removed.clientMessageId,
        text: removed.text,
        attachments: removed.attachments,
        ...(removed.skillBindings?.length ? { skillBindings: removed.skillBindings } : {}),
      },
    });
  }

  /** 解除待发队列暂停状态；若当前无活动回合则立即启动队头消息。 */
  function handleResumeQueuedMessages(ws: ViewerLike, msg: Record<string, any>) {
    const sessionId = String(msg?.sessionId || wsSessionMap.get(ws) || '').trim();
    if (!sessionId || !deps.turnCoordinator) return;
    if (activeProcesses.has(sessionId)) {
      deps.turnCoordinator.resume(sessionId);
      return;
    }
    deps.turnCoordinator.drainNext(sessionId, { forceResume: true, preferredViewer: ws });
  }

  /** 清空指定会话的全部待发队列。 */
  function handleClearQueuedMessages(ws: ViewerLike, msg: Record<string, any>) {
    const sessionId = String(msg?.sessionId || wsSessionMap.get(ws) || '').trim();
    if (!sessionId || !deps.turnCoordinator) return;
    deps.turnCoordinator.clear(sessionId);
  }

  return {
    handleSteer,
    handleCancelQueuedMessage,
    handleResumeQueuedMessages,
    handleClearQueuedMessages,
  };
}
