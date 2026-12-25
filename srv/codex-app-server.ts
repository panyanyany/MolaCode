// @ts-nocheck

import { captureCodexTurnSettings, resolveCodexTurnModelContext, applyCodexTurnModel, codexContinuationSettings } from './codex-turn-model';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { deleteCodexThreadRecords } from './codex-history-delete';
import { buildCodexSkillInputs, buildCodexTurnInput, type CodexTurnRequest } from './codex-turn-input';
import { buildCodexCarryoverItems, codexCarryoverMetadata, isCodexMethodNotFound } from './codex-turn-carryover';
import { buildTurnEndedError, classifyCodexTurnError, isTurnEndedError } from './codex-turn-error';
import { createSteerRequestQueue } from './steer-request-queue';
import { isCodexUserMessageItem } from '../lib/codex-item-types.js';
import { createCodexUserInput } from './codex-user-input';
import { handleCodexUserInputRequest, consumeCodexQuestionToolEvent, createCodexClosingQuestionRecorder } from './codex-user-input-protocol';
import { blockingUserInputTool, closingQuestionTool } from './codex-blocking-tool';
import { userInputErrorDetails } from './user-input-errors';
import { UserInputError } from '../src/shared/user-input';
import { collectInputFailure } from './codex-user-input-lifecycle';
import { collectFailedUserInputDetails } from './codex-user-input-failure';
import { markUserAbort } from './process-user-abort';

const REQUEST_TIMEOUT_MS = 30_000;
const APP_SERVER_ARGS = ['app-server', '--listen', 'stdio://'];

function asText(value) {
  return typeof value === 'string' ? value : '';
}

function mapPermissionMode(mode) {
  if (mode === 'plan') return { sandbox: 'read-only', approvalPolicy: 'on-request' };
  if (mode === 'default') return { sandbox: 'workspace-write', approvalPolicy: 'on-request' };
  return { sandbox: 'danger-full-access', approvalPolicy: 'never' };
}

// 保留子进程真实退出信息，避免上层把 app-server 错误改写成固定退出码。
function buildAppServerExitError(code, signal) {
  const error = new Error(`Codex app-server exited (${code ?? 'unknown'}${signal ? `, ${signal}` : ''})`);
  error.exitCode = typeof code === 'number' ? code : null;
  error.signal = signal || null;
  return error;
}

/** 判断 app-server 是否仍有 turn、steer 或 pending 请求，Provider 切换不能打断这些工作。 */
function hasActiveCodexWork(state) {
  return !!state && (
    state.turnStarting
    || !!state.turnState.snapshot.activeTurnId
    || state.pending.size > 0
    || state.turnState.snapshot.pendingSteerCount > 0
  );
}

/** Provider 只在下一轮生效；空闲进程的 startup 参数变化后必须重建。 */
function shouldRestartForProviderSignature(existing, runtimeSpec) {
  const desiredSignature = runtimeSpec?.providerSignature || null;
  const currentSignature = existing?.runtimeSpec?.providerSignature || null;
  return !!existing && !hasActiveCodexWork(existing) && desiredSignature !== currentSignature;
}

function mapThreadItem(item) {
  if (!item || typeof item !== 'object') return item;
  const typeMap = {
    agentMessage: 'agent_message',
    commandExecution: 'command_execution',
    fileChange: 'file_change',
    mcpToolCall: 'mcp_tool_call',
    webSearch: 'web_search',
    reasoning: 'reasoning',
  };
  const mapped = { ...item, type: typeMap[item.type] || item.type };
  if (isCodexUserMessageItem(item)) mapped.type = 'user_message';
  if (item.exitCode !== undefined) mapped.exit_code = item.exitCode;
  if (item.aggregatedOutput !== undefined) mapped.aggregated_output = item.aggregatedOutput;
  if (item.toolName !== undefined) mapped.tool_name = item.toolName;
  if (item.serverName !== undefined) mapped.server_name = item.serverName;
  if (item.filePath !== undefined) mapped.file_path = item.filePath;
  return mapped;
}

// 将 Codex 原生通知统一转换为 Webcoding runtime 事件。
function mapNotification(message) {
  const method = asText(message?.method);
  const params = message?.params || {};
  if (method === 'thread/started') {
    return { type: 'thread.started', thread_id: params.thread?.id || params.threadId };
  }
  if (method === 'turn/started') {
    return { type: 'turn.started', turn_id: params.turn?.id || params.turnId };
  }
  if (method === 'turn/completed') {
    const turn = params.turn || {};
    return {
      type: 'turn.completed',
      turn_id: turn.id || params.turnId,
      status: turn.status,
      error: turn.error || null,
      usage: turn.usage || params.usage || null,
    };
  }
  if (method === 'item/started') {
    return { type: 'item.started', turn_id: params.turnId || params.turn?.id || params.item?.turnId || params.item?.turn_id, item: mapThreadItem(params.item) };
  }
  if (method === 'item/completed') {
    return { type: 'item.completed', turn_id: params.turnId || params.turn?.id || params.item?.turnId || params.item?.turn_id, item: mapThreadItem(params.item) };
  }
  if (method === 'item/agentMessage/delta') {
    return {
      type: 'item.completed',
      turn_id: params.turnId || params.turn?.id || params.item?.turnId || params.item?.turn_id,
      item: {
        id: params.itemId,
        type: 'agent_message',
        text: asText(params.delta),
      },
    };
  }
  if (method === 'error') {
    return { type: 'error', message: params.error?.message || params.message || 'Codex app-server error' };
  }
  return null;
}

function isItemEvent(event) {
  return event?.type === 'item.started' || event?.type === 'item.completed';
}

export function createCodexTurnState(sessionId) {
  let state = {
    sessionId,
    threadId: null,
    activeTurnId: null,
    status: 'idle',
    generation: 0,
    pendingSteerCount: 0,
    connectionState: 'disconnected',
  };
  return {
    get snapshot() { return { ...state }; },
    setThread(threadId) { state = { ...state, threadId: asText(threadId) || null }; },
    startTurn(turnId) {
      const normalizedTurnId = asText(turnId) || null;
      if (normalizedTurnId && state.activeTurnId === normalizedTurnId && state.status === 'inProgress') return;
      state = { ...state, activeTurnId: normalizedTurnId, status: 'inProgress', generation: state.generation + 1 };
    },
    finishTurn(status = 'completed') {
      state = { ...state, activeTurnId: null, status, pendingSteerCount: 0 };
    },
    setConnection(connectionState) { state = { ...state, connectionState }; },
    incrementSteer() { state = { ...state, pendingSteerCount: state.pendingSteerCount + 1 }; },
    decrementSteer() { state = { ...state, pendingSteerCount: Math.max(0, state.pendingSteerCount - 1) }; },
  };
}

// 管理单个会话的 app-server 进程及 JSON-RPC 生命周期。
export function createCodexAppServerManager(options = {}) {
  const {
    codexPath = 'codex',
    processEnv = process.env,
    plog = null,
    onRuntimeEvent = null,
    onTurnCompleted = null,
    onProcessError = null,
    spawnProcess = spawn,
    idleTimeoutMs = 5 * 60 * 1000,
  } = options;
  const sessions = new Map();
  // 浏览多个项目仅保留最近完成查询的空闲维护进程，普通会话沿用各自的生命周期。
  let idleSkillId: string | undefined;
  const closingSessions = new Map();
  const startingRequests = new Map();
  let requestCounter = 0;
  let handlers = { onRuntimeEvent, onTurnCompleted, onProcessError, onSteerEvent: null };

  function log(level, event, details = {}) {
    if (typeof plog === 'function') plog(level, event, details);
  }

  function rejectPending(state, error) {
    for (const pending of state.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    state.pending.clear();
  }

  /** 不支持的提问必须等待原进程真实退出；无法确认时只报告错误，不伪造业务终态。 */
  function failUserInput(state, error, rawQuestions, failure = undefined) {
    if (state.userInputFailure || sessions.get(state.sessionId) !== state) return;
    const turnId = state.turnState.snapshot.activeTurnId;
    if (!turnId) return;
    state.userInputFailure = true;
    const details = failure?.details ?? collectFailedUserInputDetails(rawQuestions);
    const reason = failure?.reason;
    const source = failure?.source;
    const failureMessage = reason === 'answer-failed' ? '答案提交后执行失败，原任务已停止。' : reason === 'wait-ended'
      ? '提问等待被提前结束，原任务已停止。' : '此提问无法进入阻塞等待，原任务已停止。';
    // 捕获旧 state 的退出承诺，后续同 session 新进程不能被此回调停止或收尾。
    void state.closed.then(() => handlers.onProcessError?.(state,
      new UserInputError(failureMessage), details)).catch(callbackError => {
      log('ERROR', 'codex_user_input_stop_finalize_failed', { sessionId: state.sessionId,
        stage: 'stop-finalize', ...userInputErrorDetails(callbackError) });
    });
    const unconfirmed = stopError => {
      log('ERROR', 'codex_user_input_stop_unconfirmed', { sessionId: state.sessionId,
        threadId: state.threadId, turnId, stage: 'stop-unconfirmed', ...userInputErrorDetails(stopError) });
      try {
        handlers.onUserInputFailure?.(state, stopError, { stage: 'stop-unconfirmed', stopped: false, ...details,
          message: '无法确认原任务已停止，请检查连接后重试。' });
      } catch (publishError) {
        log('ERROR', 'codex_user_input_failure_publish_failed', { sessionId: state.sessionId,
          stage: 'stop-unconfirmed-publish', ...userInputErrorDetails(publishError) });
      }
    };
    log(reason ? 'ERROR' : 'WARN', reason === 'answer-failed' ? 'codex_user_input_answer_failed' : reason === 'wait-ended' ? 'codex_user_input_wait_ended' : 'codex_user_input_blocking_unavailable', { sessionId: state.sessionId,
      threadId: state.threadId, turnId, stage: 'stop-requested', ...(source ? { source } : {}), ...userInputErrorDetails(error) });
    try {
      close(state.sessionId);
      void waitForStateClosed(state).catch(unconfirmed);
    } catch (stopError) { unconfirmed(stopError); }
  }

  /** 未答提前结束或提交后失败统一收集整轮问题，再由原进程退出链路收尾。 */
  function failInputLifecycle(state, requests, source) {
    const failure = collectInputFailure(state.userInput.snapshot(), requests, state.turnState.snapshot.activeTurnId, source);
    if (!failure) return false;
    failUserInput(state, new Error(`Codex user-input lifecycle failed: ${failure.reason}`), undefined, failure);
    return true;
  }

  function handleMessage(state, message) {
    if (state.userInputFailure) return;
    if (state.runtimeSpec?.skillsOnly && message?.method) {
      // 维护连接不参与会话事件投递。变更发生时在途列表不能继续使用。
      if (message.method === 'skills/changed') state.skillsChanged = true;
      return;
    }
    const turn = state.turnState.snapshot;
    const entry = turn.activeTurnId && state.entry?.codexTurnId === turn.activeTurnId
      && state.entry?.codexTurnGeneration === turn.generation && !state.entry.finalized ? state.entry : null;
    const write = (reply) => state.proc.stdin.write(`${JSON.stringify(reply)}\n`);
    if (state.recordClosingQuestion(message, {
      entry, sessionId: state.sessionId, threadId: state.threadId, turnId: turn.activeTurnId, write, log,
    })) return;
    if (handleCodexUserInputRequest(message, {
      input: state.userInput, sessionId: state.sessionId, threadId: state.threadId,
      turnId: turn.activeTurnId,
      write, log,
      onRejected: (error, questions) => failUserInput(state, error, questions),
      onInputEnded: (request, source) => failInputLifecycle(state, [request], source),
    })) return;
    if (consumeCodexQuestionToolEvent(message, { input: state.userInput, threadId: state.threadId,
      turnId: turn.activeTurnId,
      onInputEnded: (request, source) => failInputLifecycle(state, [request], source) })) return;
    if (!message?.method && message?.id !== undefined && state.pending.has(String(message.id))) {
      const pending = state.pending.get(String(message.id));
      state.pending.delete(String(message.id));
      clearTimeout(pending.timer);
      if (message.error) {
        const error = new Error(message.error.message || 'Codex app-server request failed');
        error.code = message.error.code;
        error.data = message.error.data;
        pending.reject(error);
      } else {
        // 同一批 stdout 可能紧跟启动通知、增量甚至终态，先绑定身份再唤醒异步调用者。
        const turnId = pending.method === 'turn/start' ? message.result?.turn?.id : null;
        if (turnId && pending.startedTurnId !== turnId && !state.entry?.codexStartCancelled) {
          state.turnState.startTurn(turnId);
          syncEntryTurnIdentity(state);
        }
        pending.resolve(message.result);
      }
      return;
    }
    const event = mapNotification(message);
    if (!event) return;
    const itemId = event.item?.id || message?.params?.itemId || null;
    if (isItemEvent(event) || message?.method === 'item/agentMessage/delta') {
      const knownTurnId = itemId ? state.itemTurnIds.get(itemId) : null;
      event.turn_id = event.turn_id || knownTurnId || null;
      if (itemId && event.turn_id) state.itemTurnIds.set(itemId, event.turn_id);
      if (!event.turn_id) {
        log('WARN', 'codex_app_server_unowned_item_event_ignored', {
          sessionId: state.sessionId,
          eventType: event.type,
          itemId,
          activeTurnId: state.turnState.snapshot.activeTurnId || null,
        });
        return;
      }
    }
    const activeTurnIdBeforeEvent = state.turnState.snapshot.activeTurnId;
    if (event.turn_id && event.turn_id !== activeTurnIdBeforeEvent
      && event.type !== 'turn.started' && event.type !== 'turn.completed') {
      // 已结束时活动 ID 为空，迟到文本与工具事件同样没有可写入的回合。
      log('WARN', 'codex_app_server_stale_turn_event_ignored', {
        sessionId: state.sessionId,
        eventType: event.type,
        activeTurnId: activeTurnIdBeforeEvent || null,
        eventTurnId: event.turn_id,
      });
      return;
    }
    if (state.steerObservations.length > 0 && event.type !== 'turn.completed') {
      const observation = state.steerObservations.shift();
      handlers.onSteerEvent?.(state, 'runtime-event', {
        clientMessageId: observation.clientMessageId,
        eventType: event.type,
        turnId: event.turn_id || state.turnState.snapshot.activeTurnId || null,
        delayMs: Date.now() - observation.sentAt,
      });
    }
    if (event.type === 'turn.started' || event.type === 'turn.completed' || event.type === 'item/agentMessage/delta') {
      log('INFO', 'debug-codex-turn:app-server-event', {
        method: message?.method || null,
        eventType: event.type,
        turnId: event.turn_id || null,
        itemId: event.item?.id || message?.params?.itemId || null,
        deltaLength: typeof message?.params?.delta === 'string' ? message.params.delta.length : 0,
        activeTurnId: state.turnState.snapshot.activeTurnId || null,
        pendingSteerCount: state.turnState.snapshot.pendingSteerCount,
      });
    }
    if (message?.method === 'item/agentMessage/delta' && message.params?.itemId) {
      state.deltaItemIds.add(message.params.itemId);
    }
    // 错误示范：异步 questions 没有可回传 RPC，转成可答卡片仍会让 AI 越过用户决定。
    if (['item/started', 'item/completed'].includes(message?.method) && event.item?.type === 'agent_message'
      && event.item.delivery === 'async' && event.item.questions?.length
      && (!message.params?.threadId || message.params.threadId === state.threadId)
      && event.turn_id === state.turnState.snapshot.activeTurnId) {
      failUserInput(state, new UserInputError('异步提问无法阻塞当前任务。'), event.item.questions);
      return;
    }
    if (message?.method === 'item/completed' && event.item?.type === 'agent_message' && state.deltaItemIds.has(event.item.id)) {
      state.deltaItemIds.delete(event.item.id);
      return;
    }
    if (event.type === 'thread.started' && event.thread_id) {
      state.turnState.setThread(event.thread_id);
      if (state.deferThreadStartedForCarryover) {
        state.pendingThreadStartedEvent = event;
        return;
      }
      if (state.deliveredThreadStartedIds.has(event.thread_id)) return;
      state.deliveredThreadStartedIds.add(event.thread_id);
    }
    if (event.type === 'turn.started' && event.turn_id) {
      const activeTurnId = state.turnState.snapshot.activeTurnId;
      const threadId = message.params?.threadId;
      const starting = activeTurnId ? null : [...state.pending.values()].find(pending => pending.method === 'turn/start');
      // 通知可能先于 RPC 回执；仅本站发出的启动请求允许建立新的活动身份。
      if ((threadId && threadId !== state.threadId) || (activeTurnId
        ? activeTurnId !== event.turn_id
        : state.entry?.codexStartCancelled || !starting || starting.startedTurnId)) {
        log('WARN', 'codex_app_server_stale_turn_started_ignored', { sessionId: state.sessionId, activeTurnId, eventTurnId: event.turn_id });
        return;
      }
      if (starting) starting.startedTurnId = event.turn_id;
      state.turnState.startTurn(event.turn_id);
      syncEntryTurnIdentity(state);
    }
    if (event.type === 'turn.completed') {
      const activeTurnId = state.turnState.snapshot.activeTurnId;
      if (!activeTurnId || !event.turn_id || activeTurnId !== event.turn_id) {
        log('WARN', 'codex_app_server_stale_turn_completed_ignored', {
          sessionId: state.sessionId,
          activeTurnId: activeTurnId || null,
          eventTurnId: event.turn_id,
        });
        return;
      }
      // 完成回调可能跨过 turn.started 通知到达，先把当前 turn 身份同步给运行条目，避免上层误判为迟到事件。
      syncEntryTurnIdentity(state);
      const unanswered = state.userInput.snapshot().filter(request =>
        request.turnId === event.turn_id && (request.status === 'pending' || request.status === 'submitting'));
      if (unanswered.length && failInputLifecycle(state, unanswered, 'turn-completed')) return;
      const failed = event.status === 'failed' || !!event.error;
      state.userInput.expire(event.turn_id);
      state.turnState.finishTurn(event.status === 'failed' ? 'failed' : event.status || 'completed');
    }
    if (typeof handlers.onRuntimeEvent === 'function') handlers.onRuntimeEvent(state, event);
    if (event.type === 'turn.completed') {
      const failed = event.status === 'failed' || !!event.error;
      if (typeof handlers.onTurnCompleted === 'function') {
        handlers.onTurnCompleted(state, event);
      }
      if (!failed) scheduleIdleClose(state);
    }
  }

  function syncEntryTurnIdentity(state) {
    const entry = state?.entry;
    if (!entry) return;
    const snapshot = state.turnState.snapshot;
    entry.codexTurnId = snapshot.activeTurnId || null;
    entry.codexTurnGeneration = snapshot.generation;
  }

  function attachProcess(state) {
    let remainder = '';
    // 错误示范：String(chunk) 会把跨 Buffer 的 UTF-8 字符替换成乱码，之后拼接也无法恢复。
    const decoder = new StringDecoder('utf8');
    state.proc.stdout.on('data', (chunk) => {
      if (state.terminated) return;
      remainder += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      const lines = remainder.split(/\r?\n/);
      remainder = lines.pop() || '';
      for (const line of lines) {
        const text = line.trim();
        if (!text) continue;
        let message;
        try {
          message = JSON.parse(text);
        } catch (error) {
          log('ERROR', 'codex_app_server_protocol_parse_failed', {
            sessionId: state.sessionId,
            message: error.message,
            stack: error.stack || null,
            line: text.slice(0, 500),
          });
          continue;
        }
        try {
          handleMessage(state, message);
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          // 错误示范：合法 JSON 的业务回调失败不能算解析失败，更不能丢下运行条目继续接收事件。
          log('ERROR', 'codex_app_server_event_dispatch_failed', {
            sessionId: state.sessionId,
            method: message?.method || null,
            threadId: message?.params?.threadId || state.threadId,
            turnId: message?.params?.turnId || message?.params?.turn?.id || state.turnState.snapshot.activeTurnId,
            code: failure.code || null,
            message: failure.message,
            stack: failure.stack || null,
          });
          handleProcessTermination(state, { error: failure, connectionState: 'error', stopProcess: true });
          return;
        }
      }
    });
    state.proc.stderr.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) log('WARN', 'codex_app_server_stderr', { sessionId: state.sessionId, message: text.slice(0, 1000) });
    });
    state.proc.on('error', (error) => {
      handleProcessTermination(state, { error, connectionState: 'error' });
    });
    state.proc.on('close', (code, signal) => {
      state.resolveClosed();
      if (closingSessions.get(state.sessionId) === state) closingSessions.delete(state.sessionId);
      handleProcessTermination(state, {
        error: buildAppServerExitError(code, signal),
        connectionState: 'closed',
        exitCode: code,
        signal,
      });
    });
  }

  // 统一处理 error/close，保证一个 app-server 生命周期只结束一次。
  function handleProcessTermination(state, details) {
    if (!state || state.terminated) return;
    state.terminated = true;
    state.userInput.expire();
    const expectedClose = !!state.expectedClose;
    clearTimeout(state.idleTimer);
    state.turnState.setConnection(details.connectionState || 'closed');
    const snapshot = state.turnState.snapshot;
    // turn.completed 已清空活动 turn 后，分发失败仍必须通知业务层收尾。
    const hasActiveWork = !!details.stopProcess || !!state.turnStarting
      || !!snapshot.activeTurnId
      || state.pending.size > 0
      || snapshot.pendingSteerCount > 0;
    const error = details.error || buildAppServerExitError(details.exitCode, details.signal);
    rejectPending(state, error);
    log(expectedClose ? 'INFO' : (hasActiveWork ? 'ERROR' : 'WARN'), 'codex_app_server_terminated', {
      sessionId: state.sessionId,
      exitCode: Number.isInteger(error.exitCode) ? error.exitCode : null,
      signal: error.signal || null,
      expected: expectedClose,
      activeWork: hasActiveWork,
      terminationReason: state.terminationReason || null,
      message: error.message,
      stack: error.stack || null,
    });
    // 先登记退出等待，再通知业务层；close/error 重入由 terminated 守卫隔离。
    if (details.stopProcess && sessions.get(state.sessionId) === state) close(state.sessionId);
    if (!state.runtimeSpec?.skillsOnly && !expectedClose && hasActiveWork && typeof handlers.onProcessError === 'function') {
      handlers.onProcessError(state, error);
    }
    if (sessions.get(state.sessionId) === state) sessions.delete(state.sessionId);
  }

  function request(state, method, params = {}) {
    const id = String(++requestCounter);
    const payload = JSON.stringify({ jsonrpc: '2.0', id: Number(id), method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(id);
        reject(new Error(`Codex app-server request timed out: ${method}`));
      }, REQUEST_TIMEOUT_MS);
      state.pending.set(id, { method, startedTurnId: null, resolve, reject, timer });
      try {
        state.proc.stdin.write(`${payload}\n`);
      } catch (error) {
        clearTimeout(timer);
        state.pending.delete(id);
        reject(error);
      }
    });
  }

  // 初始化协议连接后，后续请求才能安全使用 thread/turn 方法。
  async function initialize(state) {
    state.turnState.setConnection('connecting');
    await request(state, 'initialize', {
      clientInfo: { name: 'webcoding', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    });
    state.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);
    state.turnState.setConnection('ready');
  }

  function buildThreadParams(session) {
    const permissions = mapPermissionMode(session.permissionMode || 'yolo');
    return {
      cwd: session.cwd || process.cwd(),
      model: session.model || null,
      sandbox: permissions.sandbox,
      approvalPolicy: permissions.approvalPolicy,
    };
  }

  async function ensureThread(state, session, { forceNewThread, hasCarryover }) {
    if (state.threadStateReady) return { threadId: state.threadId, created: false };
    const savedThreadId = forceNewThread ? '' : asText(session.codexThreadId || session.runtimeContexts?.codex?.runtimeId);
    // 渠道不兼容时会话仍保留旧 ID，是否延后发布必须与本次实际的 start/resume 选择一致。
    state.deferThreadStartedForCarryover = hasCarryover && !savedThreadId;
    const threadParams = buildThreadParams(session);
    // 网站历史由会话快照负责；恢复只需线程身份，不要回传全部原生工具历史。
    // 错误示范：大线程默认返回数十 MiB 单行 JSON，stdio 累积解析可能耗尽请求期限。
    const result = savedThreadId
      ? await request(state, 'thread/resume', { ...threadParams, threadId: savedThreadId, excludeTurns: true })
      : await request(state, 'thread/start', { ...threadParams, dynamicTools: [blockingUserInputTool, closingQuestionTool] });
    const threadId = result?.thread?.id || savedThreadId;
    if (!threadId) throw new Error('Codex app-server did not return a thread ID');
    state.threadId = threadId;
    state.threadStateReady = true;
    state.turnState.setThread(threadId);
    return { threadId, created: !savedThreadId };
  }

  function getOrCreate(session, runtimeSpec = {}) {
    const sessionId = asText(session?.id);
    if (!sessionId) throw new Error('Codex app-server requires a session ID');
    const existing = sessions.get(sessionId);
    if (existing) return existing;
    const appServerArgs = Array.isArray(runtimeSpec.appServerArgs) && runtimeSpec.appServerArgs.length > 0
      ? runtimeSpec.appServerArgs
      : APP_SERVER_ARGS;
    const proc = spawnProcess(codexPath, appServerArgs, {
      cwd: runtimeSpec.cwd || session.cwd || process.cwd(),
      env: runtimeSpec.env || processEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: !!runtimeSpec.useShell,
    });
    const state = {
      sessionId,
      proc,
      recordClosingQuestion: createCodexClosingQuestionRecorder(),
      pending: new Map(),
      threadId: null,
      threadStateReady: false,
      entry: null,
      turnState: createCodexTurnState(sessionId),
      deltaItemIds: new Set(),
      itemTurnIds: new Map(),
      steerRequestQueue: createSteerRequestQueue(),
      steerObservations: [],
      session,
      runtimeSpec,
      ready: null,
      idleTimer: null,
      expectedClose: false,
      terminated: false,
      turnStarting: false,
      turnModelContext: null,
      deferThreadStartedForCarryover: false,
      pendingThreadStartedEvent: null,
      deliveredThreadStartedIds: new Set(),
      terminationReason: null,
    };
    state.userInput = createCodexUserInput({
      sessionId,
      write: (message) => state.proc.stdin.write(`${JSON.stringify(message)}\n`),
      changed: (requests) => handlers.onUserInputChanged?.(state, requests),
      onPublishError: (error) => log('ERROR', 'codex_user_input_publish_failed', {
        sessionId, threadId: state.threadId, turnId: state.turnState.snapshot.activeTurnId,
        stage: 'publish', ...userInputErrorDetails(error),
      }),
    });
    // close 事件意味着子进程和 stdio 已结束，此后才允许恢复同一线程。
    state.closed = new Promise((resolve) => { state.resolveClosed = resolve; });
    sessions.set(sessionId, state);
    attachProcess(state);
    state.ready = initialize(state).catch((error) => {
      state.turnState.setConnection('error');
      log(state.expectedClose ? 'INFO' : 'ERROR', 'codex_app_server_initialize_failed', {
        sessionId, expectedClose: state.expectedClose, message: error.message, stack: error.stack || null,
      });
      throw error;
    });
    return state;
  }

  // 兼容内部 steer 入口；生产启动统一使用具名请求，避免跨层位置参数漏传。
  async function startTurn(session, runtimeSpec, text, clientMessageId, attachments = []) {
    return startRequest(session, runtimeSpec, { text, clientMessageId, attachments });
  }

  /** 准备进程、绑定条目、发送回合必须处于同一个生命周期入口。 */
  function startRequest(session, runtimeSpec, turnRequest: CodexTurnRequest, onPrepared = null) {
    // 取消后马上重发时，旧准备流程必须先结束，避免两个流程交叉绑定同一个进程。
    const settings = captureCodexTurnSettings(session);
    const previous = startingRequests.get(session.id) || Promise.resolve();
    const pending = previous.catch(() => {}).then(() => startPreparedRequest(session, runtimeSpec, turnRequest, onPrepared, settings));
    startingRequests.set(session.id, pending);
    const cleanup = () => {
      if (startingRequests.get(session.id) === pending) startingRequests.delete(session.id);
    };
    void pending.then(cleanup, cleanup);
    return pending;
  }

  async function startPreparedRequest(session, runtimeSpec, turnRequest: CodexTurnRequest, onPrepared, settings) {
    const existing = sessions.get(asText(session?.id));
    if (runtimeSpec?.threadReset && existing) {
      if (hasActiveCodexWork(existing)) throw new Error('Codex thread reset requires the existing turn to finish first');
      close(session.id);
    } else if (shouldRestartForProviderSignature(existing, runtimeSpec)) close(session.id);
    await waitForClosed(session.id);
    const state = getOrCreate(session, runtimeSpec);
    clearTimeout(state.idleTimer);
    state.turnStarting = true;
    try {
      try {
        onPrepared?.(state);
      } catch (error) {
        // 业务会话在等待退出期间已取消，关闭刚创建的进程，不发送回合。
        void state.ready.catch(() => {});
        close(session.id);
        throw error;
      }
      await state.ready;
      if (state.entry?.codexStartCancelled) throw new Error('Codex startup cancelled');
      const context = await resolveCodexTurnModelContext(settings, session.cwd || process.cwd(),
        (method, params) => request(state, method, params));
      if (state.entry?.codexStartCancelled) throw new Error('Codex startup cancelled');
      const { threadId, created: threadCreated } = await ensureThread(state,
        { ...session, model: settings.requestedModel },
        { forceNewThread: !!runtimeSpec?.threadReset, hasCarryover: !!turnRequest.carryover });
      let requestForTurn = turnRequest;
      if (turnRequest.carryover) {
        const carryover = turnRequest.carryover;
        let mode = threadCreated ? 'native-inject' : 'existing-thread';
        if (threadCreated && carryover.messages.length > 0) {
          try {
            await request(state, 'thread/inject_items', {
              threadId,
              items: buildCodexCarryoverItems(carryover.messages),
            });
          } catch (error) {
            if (!isCodexMethodNotFound(error)) {
              // 注入可能已落盘但回执丢失；不发布线程身份，关闭连接后让重试创建新线程。
              throw error;
            }
            mode = 'fallback-text';
            requestForTurn = { ...turnRequest, text: carryover.fallbackText };
          }
        }
        log('INFO', 'codex_turn_carryover', {
          sessionId: session.id, threadId,
          ...codexCarryoverMetadata(carryover), mode,
        });
      }
      state.turnModelContext = context;
      const { model, requestedModel, effort } = context;
      if (state.entry) applyCodexTurnModel(state.entry, model);
      if (state.entry?.codexStartCancelled) throw new Error('Codex startup cancelled');
      log('INFO', 'codex_turn_model_requested', { sessionId: session.id, threadId,
        clientMessageId: turnRequest.clientMessageId || null, requestedModel,
        model, effort, modelConfirmation: 'requested' });
      const result = await request(state, 'turn/start', {
        threadId,
        // 错误示范：只在 thread/start 传 model，复用线程会静默沿用旧型号。
        model,
        effort,
        input: buildCodexTurnInput(requestForTurn),
        clientUserMessageId: turnRequest.clientMessageId || null,
      }).catch(error => {
        if (!turnRequest.skills?.length) throw error;
        // 仅把安全提示带回前端，原生路径只留在服务端的错误原因中。
        throw Object.assign(new Error('Codex 发送技能失败，请检查引用后重试。', { cause: error }), { code: error?.code });
      });
      const turnId = result?.turn?.id || null;
      if (state.entry?.codexStartCancelled) {
        // 启动请求发出后才收到取消时，必须中断已创建的回合。
        if (turnId) await request(state, 'turn/interrupt', { threadId, turnId });
        throw new Error('Codex startup cancelled');
      }
      if (state.deferThreadStartedForCarryover) {
        state.deferThreadStartedForCarryover = false;
        const deferredThreadEvent = state.pendingThreadStartedEvent;
        state.pendingThreadStartedEvent = null;
        if (deferredThreadEvent && !state.deliveredThreadStartedIds.has(deferredThreadEvent.thread_id)) {
          state.deliveredThreadStartedIds.add(deferredThreadEvent.thread_id);
          handlers.onRuntimeEvent?.(state, deferredThreadEvent);
        }
      }
      log('INFO', 'debug-codex-turn:turn-start-response', {
        sessionId: session.id,
        threadId, turnId,
        clientMessageId: turnRequest.clientMessageId || null,
        textLength: turnRequest.text.length,
        effort,
        requestedModel, model, modelConfirmation: 'requested',
        pendingSteerCount: state.turnState.snapshot.pendingSteerCount,
      });
      state.session = session;
      // threadReset 只描述本次启动；复用规格给迟到 steer 续接时不能再次清线程。
      if (runtimeSpec?.threadReset) {
        const reusableRuntimeSpec = { ...runtimeSpec };
        delete reusableRuntimeSpec.threadReset;
        state.runtimeSpec = reusableRuntimeSpec;
      } else {
        state.runtimeSpec = runtimeSpec;
      }
      state.threadStateReady = true;
      return turnId || state.turnState.snapshot.activeTurnId;
    } catch (error) {
      if (sessions.get(session.id) === state) close(session.id);
      throw error;
    } finally {
      state.turnStarting = false;
    }
  }

  // 运行中追加消息按入队顺序发送；旧 turn 已结束时只自动续接一次新 turn。
  async function steer(sessionId, text, clientMessageId, skills?: CodexTurnRequest['skills']) {
    const state = sessions.get(sessionId);
    if (!state) throw Object.assign(new Error('Codex app-server session is not running'), { code: 'CODEX_SESSION_NOT_RUNNING' });
    return state.steerRequestQueue.enqueue(async () => {
      await state.ready;
      clearTimeout(state.idleTimer);
      const snapshot = state.turnState.snapshot;
      state.turnState.incrementSteer();
      const startedAt = Date.now();
      try {
        if (!snapshot.threadId || !snapshot.activeTurnId) throw buildTurnEndedError();
        const requestParams = {
          threadId: snapshot.threadId,
          expectedTurnId: snapshot.activeTurnId,
          input: [{ type: 'text', text: asText(text), text_elements: [] }, ...buildCodexSkillInputs(skills)],
        };
        handlers.onSteerEvent?.(state, 'rpc-request', {
          clientMessageId: clientMessageId || null,
          method: 'turn/steer',
          threadId: snapshot.threadId,
          expectedTurnId: snapshot.activeTurnId,
        });
        const result = await request(state, 'turn/steer', requestParams);
        const response = { queued: false, turnId: result?.turnId || null };
        handlers.onSteerEvent?.(state, 'rpc-response', {
          clientMessageId: clientMessageId || null,
          method: 'turn/steer',
          accepted: true,
          turnId: response.turnId,
          durationMs: Date.now() - startedAt,
        });
        state.steerObservations.push({ clientMessageId: clientMessageId || null, sentAt: startedAt });
        return response;
      } catch (error) {
        const errorKind = classifyCodexTurnError(error);
        const ended = isTurnEndedError(error);
        // 调试事件也会转发给浏览器，不能直接传递含技能路径的原生错误或堆栈。
        const message = ended ? '原回合已结束，正在续接。'
          : errorKind === 'invalid-request' || error?.code === -32602
          ? '当前 Codex 追加不支持此技能引用，请等回合结束后再发送。'
          : 'Codex 追加技能失败，请检查引用后重试。';
        handlers.onSteerEvent?.(state, 'rpc-error', {
          clientMessageId: clientMessageId || null,
          method: 'turn/steer',
          durationMs: Date.now() - startedAt,
          ...(skills?.length ? { message } : {
            code: error?.code || null, message: error?.message || String(error), stack: error?.stack || null,
          }),
          errorKind,
        });
        // 只有 Codex 明确表示旧 turn 已结束时，才用相同消息启动新 turn。
        if (ended) {
          const turnId = await startRequest({ ...state.session, ...codexContinuationSettings(state.turnModelContext) },
            state.runtimeSpec, { text, clientMessageId, attachments: [], skills });
          handlers.onSteerEvent?.(state, 'fallback-turn-started', {
            clientMessageId: clientMessageId || null,
            previousTurnId: snapshot.activeTurnId || null,
            turnId,
            errorKind,
          });
          return { queued: false, turnId, fallback: true };
        }
        if (skills?.length) {
          throw Object.assign(new Error(message, { cause: error }), { code: error?.code });
        }
        throw error;
      } finally {
        state.turnState.decrementSteer();
      }
    });
  }

  async function interrupt(sessionId) {
    const state = sessions.get(sessionId);
    if (!state) return;
    await state.ready;
    const snapshot = state.turnState.snapshot;
    if (!snapshot.threadId || !snapshot.activeTurnId) return;
    state.userInput.expire(snapshot.activeTurnId);
    await request(state, 'turn/interrupt', { threadId: snapshot.threadId, turnId: snapshot.activeTurnId });
  }

  /** 问题级停止同步占用原身份；不能在 await 后重新读取当前任务再中断。 */
  function stopUserInput(sessionId, requestId, threadId, turnId) {
    const state = sessions.get(sessionId);
    const current = state?.turnState.snapshot;
    if (!state || state.expectedClose || state.terminated || current.threadId !== threadId || current.activeTurnId !== turnId) {
      throw new UserInputError('问题已不属于当前任务，请刷新后查看最新状态。', 'conflict');
    }
    state.userInput.claimStop(requestId, threadId, turnId);
    // 用户关闭当前阻塞问题属于主动停止，不应生成终态未读提醒。
    const entry = state.entry;
    const rollbackAbort = entry ? markUserAbort(entry, () => sessions.get(sessionId) === state
      && state.entry === entry && state.turnState.snapshot.threadId === threadId
      && state.turnState.snapshot.activeTurnId === turnId) : () => {};
    return request(state, 'turn/interrupt', { threadId, turnId }).then(() => ({ accepted: true })).catch(error => {
      // 错误示范：超时只表示结果未知，回 pending 会允许用户作答到一个可能已被中止的任务。
      if (typeof error.code === 'number' && sessions.get(sessionId) === state
        && state.turnState.snapshot.activeTurnId === turnId) state.userInput.releaseStop(requestId, threadId, turnId);
      rollbackAbort();
      throw error;
    });
  }

  function setHandlers(nextHandlers = {}) {
    handlers = {
      ...handlers,
      ...nextHandlers,
    };
  }

  function getState(sessionId) {
    return sessions.get(sessionId) || null;
  }

  /** 退出等待有明确超时；不得用固定延时、删锁或立即重启掩盖退出失败。 */
  async function waitForClosed(sessionId) {
    const state = closingSessions.get(sessionId);
    if (!state) return;
    return waitForStateClosed(state);
  }

  /** 等待捕获的原进程，不能在异步失败路径重新按 sessionId 查找新进程。 */
  async function waitForStateClosed(state) {
    let timer;
    try {
      await Promise.race([
        state.closed,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Codex process close timed out: ${state.sessionId}`)), REQUEST_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function close(sessionId) {
    const state = sessions.get(sessionId);
    if (!state) return;
    state.userInput.expire();
    clearTimeout(state.idleTimer);
    state.expectedClose = true;
    state.terminationReason = 'manual';
    closingSessions.set(sessionId, state);
    sessions.delete(sessionId);
    try {
      state.proc.kill('SIGTERM');
    } catch (error) {
      log('ERROR', 'codex_app_server_close_failed', { sessionId, message: error.message, stack: error.stack });
      throw error;
    }
  }

  function scheduleIdleClose(state) {
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return;
    clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => {
      if (state.turnState.snapshot.activeTurnId || state.turnState.snapshot.pendingSteerCount > 0) return;
      state.terminationReason = 'idle';
      close(state.sessionId);
    }, idleTimeoutMs);
    state.idleTimer.unref?.();
  }

  function closeAll() {
    for (const sessionId of sessions.keys()) close(sessionId);
  }

  /** 冒号不能出现在业务会话 ID 中。独立维护连接不打开线程，也不替换会话 Provider。 */
  async function listSkills(cwd: string) {
    const id = `skills:${cwd}`;
    const state = getOrCreate({ id, cwd }, { skillsOnly: true });
    // 浏览器缓存公开目录。原生入口只合并在途请求，刷新目录和提交消息时都重新核验。
    if (state.skillRequest) return state.skillRequest;
    clearTimeout(state.idleTimer);
    state.skillRequest = state.ready.then(async () => {
      // 仅立即重读一次，持续变更时留给菜单显示重试。
      for (let attempt = 0; attempt < 2; attempt++) {
        state.skillsChanged = false;
        const reply = await request(state, 'skills/list', { cwds: [cwd], forceReload: true });
        if (!state.skillsChanged) return reply;
      }
      throw new Error('Codex 技能目录持续变更');
    });
    try {
      return await state.skillRequest;
    } catch (error) {
      if (sessions.get(id) === state) close(id);
      throw error;
    } finally {
      state.skillRequest = null;
      if (sessions.get(id) === state) {
        scheduleIdleClose(state);
        const previous = sessions.get(idleSkillId);
        idleSkillId = id;
        if (previous && previous !== state && !previous.skillRequest) close(previous.sessionId);
      }
    }
  }

  let deleteConnectionSeq = 0;

  /** 使用冒号隔离键创建临时维护连接，仅关闭正持有目标线程的旧进程，避免后台回收误杀清空后新开的活跃回合。 */
  async function deleteThreads(session, ids) {
    const idSet = new Set(ids);
    const active = sessions.get(session.id);
    const activeThreadId = active?.turnState?.snapshot?.threadId || active?.session?.codexThreadId || null;
    if (active && activeThreadId && idSet.has(activeThreadId)) {
      close(session.id);
      await waitForClosed(session.id);
    }
    const maintenanceId = `delete:${session.id}:${++deleteConnectionSeq}`;
    const state = getOrCreate({ ...session, id: maintenanceId }, { skillsOnly: true });
    try {
      await state.ready;
      await deleteCodexThreadRecords((method, params) => request(state, method, params), ids);
    } finally {
      close(maintenanceId);
      await waitForClosed(maintenanceId);
    }
  }

  return {
    getUserInputRequests: (sessionId) => sessions.get(sessionId)?.userInput.snapshot() || [],
    answerUserInput(sessionId, requestId, answers) {
      const state = sessions.get(sessionId);
      if (!state || state.expectedClose || state.terminated) throw new UserInputError('原问题已结束或失效，请查看最新问题。', 'conflict');
      const current = state.turnState.snapshot;
      state.userInput.answer(requestId, current.threadId, current.activeTurnId, answers);
    },
    startTurn,
    startRequest,
    steer,
    interrupt,
    stopUserInput,
    setHandlers,
    getState,
    close,
    closeAll,
    deleteThreads,
    listSkills,
    closeAndWait: async (sessionId) => { close(sessionId); await waitForClosed(sessionId); },
    isAvailable: () => true,
  };
}
