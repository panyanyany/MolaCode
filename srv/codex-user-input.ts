import type { InputCompletion } from './codex-user-input-lifecycle';
import { randomUUID } from 'node:crypto';
import { nativeUserInputSchema, isUserInputActive, UserInputError, USER_INPUT_PENDING_LIMIT, USER_INPUT_HISTORY_LIMIT, type UserInputRequest } from '../src/shared/user-input';
import { parseBlockingUserInputCall, createCodexUserInputResponse, type CodexUserInputTransport } from './codex-blocking-tool';

// 活身份只由真实 RPC 注册；历史 message 记录由存储读取层单独兼容。
type NativeQuestion = Extract<UserInputRequest, { replyMode?: 'native' }>;
type NewQuestion = Omit<NativeQuestion, 'requestId' | 'sessionId' | 'status' | 'createdAt'>;

type RegisteredQuestion = { nativeId: string | number; transport: CodexUserInputTransport; view: NativeQuestion };

/** 每个 app-server 进程独占问答身份；与客户端发起的 JSON-RPC 请求表严格分离。 */
export function createCodexUserInput(options: {
  sessionId: string;
  write: (message: unknown) => void;
  changed: (requests: UserInputRequest[]) => void;
  onPublishError: (error: unknown) => void;
}) {
  const requests = new Map<string, RegisteredQuestion>();
  const snapshot = () => Array.from(requests.values(), entry => structuredClone(entry.view));
  // 错误示范：让落盘/广播异常穿透 expire，会阻断 close、interrupt 和任务完成收尾。
  // 状态仍以进程身份表为准；记录发布故障，核心生命周期必须继续。
  const publish = () => {
    try { options.changed(snapshot()); }
    catch (error) { options.onPublishError(error); }
  };

  /** 原生 ID 保留类型；公开 ID 每次生成，防止重启后旧页面回答到新请求。 */
  function receive(nativeId: string | number, raw: unknown, threadId: string, turnId: string) {
    receiveRpc(nativeId, nativeUserInputSchema.parse(raw), threadId, turnId, 'native');
  }

  /** 动态工具复用同一身份表；不新增公开 replyMode，也不给模型指定任务身份的机会。 */
  function receiveBlocking(nativeId: unknown, raw: unknown, threadId: string, turnId: string) {
    const request = parseBlockingUserInputCall(nativeId, raw, threadId, turnId);
    receiveRpc(request.nativeId, request.params, threadId, turnId, 'blocking-tool');
  }

  /** 两类可回答请求共享容量、去重和原回合校验，只在回执适配处区分传输。 */
  function receiveRpc(nativeId: string | number, params: ReturnType<typeof nativeUserInputSchema.parse>,
    threadId: string, turnId: string, transport: CodexUserInputTransport) {
    if (typeof nativeId !== 'string' && typeof nativeId !== 'number') throw new UserInputError('原生请求身份无效。');
    if (params.threadId !== threadId || params.turnId !== turnId) throw new UserInputError('提问已不属于当前任务。', 'conflict');
    const previous = Array.from(requests.values()).find(entry => entry.nativeId === nativeId);
    if (previous) {
      if (previous.transport !== transport || previous.view.threadId !== params.threadId || previous.view.turnId !== params.turnId
        || previous.view.itemId !== params.itemId) throw new UserInputError('原生请求身份已绑定其他提问。', 'conflict');
      return;
    }
    // 错误示范：只按 RPC ID 去重，会让同一 callId 绑定两张卡片并各自回传答案。
    if (transport === 'blocking-tool' && Array.from(requests.values()).some(entry => entry.transport === transport
      && entry.view.threadId === params.threadId && entry.view.turnId === params.turnId && entry.view.itemId === params.itemId)) {
      throw new UserInputError('工具调用身份已绑定其他原生请求。', 'conflict');
    }
    // 旧协议的非空自动解析时间代表非阻塞提问，网站不据此设置自动作答计时器。
    add(nativeId, { threadId: params.threadId, turnId: params.turnId, itemId: params.itemId,
      replyMode: 'native', isBlocking: params.isBlocking ?? (params.autoResolutionMs == null), questions: params.questions }, transport);
  }

  /** 两种 RPC 传输复用容量与公开身份边界。 */
  function add(nativeId: RegisteredQuestion['nativeId'], value: NewQuestion, transport: RegisteredQuestion['transport']) {
    const pending = Array.from(requests.values()).filter(entry => isUserInputActive(entry.view));
    if (pending.length >= USER_INPUT_PENDING_LIMIT) throw new UserInputError('待回答问题过多。', 'conflict');
    for (const [id, entry] of requests) {
      if (requests.size < USER_INPUT_HISTORY_LIMIT) break;
      if (!isUserInputActive(entry.view)) requests.delete(id);
    }
    const requestId = randomUUID();
    requests.set(requestId, { nativeId, transport, view: {
      ...value, requestId, sessionId: options.sessionId, status: 'pending', createdAt: new Date().toISOString(),
    } });
    publish();
  }

  /** 回复原始 JSON-RPC ID，不使用 turn/steer 冒充工具答案。 */
  function answer(requestId: string, threadId: string, turnId: string, value: unknown) {
    const entry = requests.get(requestId);
    if (!entry || entry.view.status !== 'pending' || entry.view.threadId !== threadId || entry.view.turnId !== turnId) {
      throw new UserInputError('问题已回答或已失效，请刷新后查看最新状态。', 'conflict');
    }
    // 先改变状态防止同步重入重复发送；写出失败才能安全退回待回答。
    const result = createCodexUserInputResponse(entry.transport, entry.view.questions, value);
    entry.view.status = 'submitting';
    try { options.write({ jsonrpc: '2.0', id: entry.nativeId, result }); }
    catch (error) { entry.view.status = 'pending'; publish(); throw error; }
    publish();
  }

  /** 先占用再向原任务发停止，作答与停止在唯一身份表内只能赢一次。 */
  function claimStop(requestId: string, threadId: string, turnId: string) {
    const entry = requests.get(requestId);
    if (!entry || !entry.view.isBlocking
      || entry.view.status !== 'pending' || entry.view.threadId !== threadId || entry.view.turnId !== turnId) {
      throw new UserInputError('问题已回答或已失效，请刷新后查看最新状态。', 'conflict');
    }
    entry.view.status = 'stopping';
    publish();
    return { sessionId: entry.view.sessionId, requestId, threadId: entry.view.threadId, turnId: entry.view.turnId, itemId: entry.view.itemId };
  }

  /** 仅确定停止未生效时释放；迟到失败不能复活已结束、已失效或另一回合的问题。 */
  function releaseStop(requestId: string, threadId: string, turnId: string): boolean {
    const entry = requests.get(requestId);
    if (!entry || entry.view.status !== 'stopping' || entry.view.threadId !== threadId || entry.view.turnId !== turnId) return false;
    entry.view.status = 'pending';
    publish();
    return true;
  }

  /** 原生 resolved 确认提交；动态 resolved 没有结果，必须继续等明确成功或失败。 */
  function resolve(nativeId: string | number, outcome: InputCompletion = 'resolved') {
    const entry = Array.from(requests.values()).find(entry => entry.nativeId === nativeId);
    if (!entry || (!isUserInputActive(entry.view) && !(outcome === 'failed' && entry.view.status === 'answered'))) return;
    // 错误示范：问题 RPC 取消/完成不等于原任务结束；停止中的卡片必须等任务终态 expire。
    if (entry.view.status === 'stopping') return;
    const affected = entry.view.status === 'pending' || outcome === 'failed' ? structuredClone(entry.view) : undefined;
    if (entry.transport === 'blocking-tool' && entry.view.status === 'submitting' && outcome === 'resolved') return;
    if (entry.view.status === 'answered' && outcome !== 'failed') return;
    entry.view.status = outcome === 'failed' ? 'expired' : entry.view.status === 'submitting' ? 'answered' : 'resolved';
    publish();
    return affected;
  }

  /** 动态完成 item.id 等于真实 RPC callId；只匹配本工具，答案正文不进入运行时事件。 */
  function resolveBlocking(threadId: string, turnId: string, itemId: string, outcome: InputCompletion = 'resolved') {
    const entry = Array.from(requests.values()).find(entry => entry.transport === 'blocking-tool'
      && entry.view.threadId === threadId && entry.view.turnId === turnId && entry.view.itemId === itemId);
    if (entry) return resolve(entry.nativeId, outcome);
  }

  /** 任务终止后保留明确的失效记录，禁止旧问题被下一轮复用。 */
  function expire(turnId?: string) {
    let changed = false;
    for (const { view } of requests.values()) {
      if ((!turnId || view.turnId === turnId) && isUserInputActive(view)) {
        view.status = 'expired'; changed = true;
      }
    }
    if (changed) publish();
  }
  return { receive, receiveBlocking, answer, claimStop, releaseStop, resolve, resolveBlocking, expire, snapshot };
}
