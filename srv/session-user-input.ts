import { userInputRequestSchema, stopUserInputCommandSchema, isUserInputActive, UserInputError, USER_INPUT_HISTORY_LIMIT, type UserInputRequest } from '../src/shared/user-input';
import { describeUserInputError } from './user-input-errors';
import type { RuntimeEntryLike, SessionLike, ViewerLike, WsSendFn } from './process-runner-types';
import { attachQuestionAssistantIdentity, projectBlockingQuestionHistory, stageQuestionAnswer } from './session-question-history';

type InputManager = {
  getUserInputRequests: (sessionId: string) => UserInputRequest[];
  answerUserInput: (sessionId: string, requestId: string, answers: unknown) => void;
  stopUserInput: (sessionId: string, requestId: string, threadId: string, turnId: string) => Promise<{ accepted: boolean }>;
};

/** 问答状态独立同步，存储仍复用会话 JSON；不改变正文 ETag 或依赖历史消息窗口。 */
export function createSessionUserInput(deps: {
  manager: InputManager;
  loadSession: (id: string) => SessionLike | null;
  saveSession: (session: SessionLike) => void;
  getRuntimeEntry?: (sessionId: string) => RuntimeEntryLike | undefined;
  onQuestionHistoryChanged?: (session: SessionLike, entry: RuntimeEntryLike) => void;
  viewers: (id: string) => ViewerLike[];
  wsSessionMap: Map<ViewerLike, string>;
  wsSend: WsSendFn;
  onInternalError: (sessionId: string, stage: string, error: unknown) => void;
  diagnose?: (event: string, details: Record<string, unknown>) => void;
}) {
  /** 进程不存在时，只把旧问题恢复为失效记录，绝不重发旧原生请求。 */
  function getRequests(session: SessionLike): UserInputRequest[] {
    const entry = deps.getRuntimeEntry?.(session.id);
    const live = deps.manager.getUserInputRequests(session.id).map(request => attachQuestionAssistantIdentity(request, entry));
    const liveIds = new Set(live.map(request => request.requestId));
    const stored = userInputRequestSchema.array().max(USER_INPUT_HISTORY_LIMIT).parse(session.userInputRequests ?? []);
    return stored.filter(request => !liveIds.has(request.requestId)).map((request): UserInputRequest => {
      if (isUserInputActive(request)) request.status = 'expired';
      return request;
    }).concat(live).slice(-USER_INPUT_HISTORY_LIMIT);
  }

  /** 生命周期状态不携带答案。气泡的历史分段随真实运行条目更新。 */
  function changed(sessionId: string, requests: UserInputRequest[], sourceEntry?: RuntimeEntryLike | null) {
    const entry = deps.getRuntimeEntry?.(sessionId);
    if (deps.getRuntimeEntry && sourceEntry && sourceEntry !== entry) return;
    const session = deps.loadSession(sessionId);
    if (!session) return;
    const ownedEntry = entry && sourceEntry === entry ? entry : undefined;
    const historyChanged = ownedEntry ? projectBlockingQuestionHistory(ownedEntry, requests) : false;
    const ids = new Set(requests.map(request => request.requestId));
    const stored = getRequests(session).filter(request => !ids.has(request.requestId));
    session.userInputRequests = stored.concat(requests.map(request => attachQuestionAssistantIdentity(request, ownedEntry)))
      .slice(-USER_INPUT_HISTORY_LIMIT);
    deps.saveSession(session);
    const message = { type: 'user_input_state', sessionId, requests: session.userInputRequests };
    const viewers = deps.viewers(sessionId);
    for (const viewer of viewers) deps.wsSend(viewer, message);
    deps.diagnose?.('session_user_input_published', { sessionId, candidateViewerCount: viewers.length, completionScope: 'send_attempted',
      requests: message.requests.map(({ requestId, turnId, status }) => ({ requestId, turnId, status })) });
    if (historyChanged && ownedEntry) deps.onQuestionHistoryChanged?.(session, ownedEntry);
  }

  /** 刷新、focus 和跨设备重连显式读取权威状态，不从缓存正文推测可回答性。 */
  function handleGetUserInput(ws: ViewerLike, message: Record<string, unknown>) {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    if (!/^[a-zA-Z0-9-]+$/.test(sessionId)) return;
    const session = deps.loadSession(sessionId);
    if (!session) return;
    const requests = getRequests(session);
    deps.wsSend(ws, { type: 'user_input_state', sessionId, requests });
    deps.diagnose?.('session_user_input_snapshot_sent', { sessionId, completionScope: 'send_attempted',
      requests: requests.map(({ requestId, turnId, status }) => ({ requestId, turnId, status })) });
  }

  /** 同步校验并占用请求，第二个设备重复提交会被 manager 拒绝。 */
  function handleAnswerUserInput(ws: ViewerLike, message: Record<string, unknown>) {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    let rollbackHistory: (() => void) | undefined;
    try {
      if (deps.wsSessionMap.get(ws) !== sessionId || !requestId || requestId.length > 128) throw new UserInputError('请在当前会话回答问题。', 'conflict');
      const entry = deps.getRuntimeEntry?.(sessionId);
      const request = entry && deps.manager.getUserInputRequests(sessionId).find(item => item.requestId === requestId);
      if (entry && request) rollbackHistory = stageQuestionAnswer(entry, request, message.answers);
      deps.manager.answerUserInput(sessionId, requestId, message.answers);
      rollbackHistory = undefined;
      deps.wsSend(ws, { type: 'user_input_result', sessionId, requestId, accepted: true });
    } catch (error) {
      rollbackHistory?.();
      const failure = describeUserInputError(error);
      if (!failure.expected) deps.onInternalError(sessionId, 'answer', error);
      deps.wsSend(ws, { type: 'user_input_result', sessionId, requestId, accepted: false,
        message: failure.message });
      handleGetUserInput(ws, { sessionId });
    }
  }
  /** 鉴权和原问题身份先校验；manager 同步占用后才等待 RPC，不另建停止锁。 */
  async function handleStopUserInput(ws: ViewerLike, message: Record<string, unknown>) {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    try {
      const command = stopUserInputCommandSchema.parse(message);
      if (deps.wsSessionMap.get(ws) !== command.sessionId) throw new UserInputError('请在当前会话关闭问题。', 'conflict');
      await deps.manager.stopUserInput(command.sessionId, command.requestId, command.threadId, command.turnId);
      // accepted 仅表示中断命令已接收，真正停止仍由原任务终态同步。
      deps.wsSend(ws, { type: 'user_input_result', sessionId, requestId, accepted: true });
    } catch (error) {
      const failure = describeUserInputError(error);
      if (!failure.expected) deps.onInternalError(sessionId, 'stop', error);
      deps.wsSend(ws, { type: 'user_input_result', sessionId, requestId, accepted: false, message: failure.message });
      if (deps.wsSessionMap.get(ws) === sessionId) handleGetUserInput(ws, { sessionId });
    }
  }
  /** 上下文重置已落盘后通知所有观看页，页面同时淘汰旧问题对应的内存草稿。 */
  function reset(sessionId: string) {
    for (const viewer of deps.viewers(sessionId)) deps.wsSend(viewer, { type: 'user_input_state', sessionId, requests: [] });
  }
  return { changed, reset, handleGetUserInput, handleAnswerUserInput, handleStopUserInput };
}
