import { randomUUID } from 'node:crypto';
import { createQuestionHistorySegment, type QuestionHistorySegment } from '../src/shared/question-history';
import { classifyInputCompletion, type InputFailureSource } from './codex-user-input-lifecycle';
import type { UserInputRequest } from '../src/shared/user-input';
import type { createCodexUserInput } from './codex-user-input';
import { describeUserInputError, userInputErrorDetails } from './user-input-errors';
import { BLOCKING_USER_INPUT_TOOL_NAME, CLOSING_QUESTION_TOOL_NAME, parseClosingQuestionCall } from './codex-blocking-tool';
import { UserInputError } from '../src/shared/user-input';

type Input = ReturnType<typeof createCodexUserInput>;
type Log = (level: string, event: string, details: Record<string, unknown>) => void;

/** 原生服务端请求独立分发，不能与同号客户端 RPC 结果混用。 */
export function handleCodexUserInputRequest(message: any, context: {
  input: Input; sessionId: string; threadId: string; turnId: string;
  write: (message: unknown) => void; log: Log;
  onRejected?: (error: unknown, questions: unknown) => void;
  onInputEnded?: (request: UserInputRequest, source: InputFailureSource) => void;
}): boolean {
  const blockingTool = message?.method === 'item/tool/call' && message.params?.namespace == null
    && message.params?.tool === BLOCKING_USER_INPUT_TOOL_NAME;
  if (message?.method === 'item/tool/requestUserInput' || blockingTool) {
    try {
      if (message.id === undefined || (!blockingTool && (message.params?.isBlocking === false
        || message.params?.autoResolutionMs != null))) {
        throw new UserInputError('此提问不支持阻塞等待，必须停止原任务。');
      }
      if (blockingTool) context.input.receiveBlocking(message.id, message.params, context.threadId, context.turnId);
      else context.input.receive(message.id, message.params, context.threadId, context.turnId);
    }
    catch (error) {
      const failure = describeUserInputError(error);
      context.log(failure.expected ? 'WARN' : 'ERROR', 'codex_user_input_rejected', {
        sessionId: context.sessionId, threadId: context.threadId, turnId: context.turnId, stage: 'receive', code: failure.code,
        ...(failure.expected ? { message: failure.message } : userInputErrorDetails(error)),
      });
      let fatalError = error;
      try {
        if (message.id !== undefined) context.write({ jsonrpc: '2.0', id: message.id,
          error: { code: failure.code, message: '此提问无法进入阻塞等待，原任务将停止。' } });
      } catch (writeError) {
        fatalError = writeError;
        context.log('ERROR', 'codex_user_input_rejection_write_failed', {
          sessionId: context.sessionId, stage: 'reject-reply', ...userInputErrorDetails(writeError),
        });
      }
      // 旧 turn 的迟到请求只能拒绝原 RPC，不能停止当前的新任务。
      const stale = (typeof message.params?.threadId === 'string' && message.params.threadId !== context.threadId)
        || (typeof message.params?.turnId === 'string' && message.params.turnId !== context.turnId);
      if (!stale) context.onRejected?.(fatalError,
        blockingTool ? message.params?.arguments?.questions : message.params?.questions);
    }
    return true;
  }
  if (message?.method === 'serverRequest/resolved') {
    if (message.params?.threadId === context.threadId) {
      const unanswered = context.input.resolve(message.params.requestId);
      if (unanswered) context.onInputEnded?.(unanswered, 'rpc-resolved');
    }
    return true;
  }
  return false;
}

type ClosingQuestionEntry = { closingQuestionHistory?: QuestionHistorySegment[] };
type ClosingCallRecord = { nativeId: string | number; segment: QuestionHistorySegment };
const MAX_CLOSING_QUESTION_CALLS = 16;
const closingQuestionAcknowledgement = {
  contentItems: [{ type: 'inputText', text: 'Closing question registered. Finish the current reply without repeating the question.' }],
  success: true,
};

/** 只在该运行条目中记录已确认的收尾提问，旧回合身份不复用。 */
export function createCodexClosingQuestionRecorder() {
  const entries = new WeakMap<ClosingQuestionEntry, {
    turnId: string; calls: Map<string, ClosingCallRecord>;
  }>();

  return (message: any, context: {
    entry: ClosingQuestionEntry | null; sessionId: string; threadId: string; turnId: string;
    write: (message: unknown) => void; log: Log;
  }): boolean => {
    if (message?.method !== 'item/tool/call' || message.params?.namespace != null
      || message.params?.tool !== CLOSING_QUESTION_TOOL_NAME) return false;

    let accepted;
    try {
      const call = parseClosingQuestionCall(message.id, message.params, context.threadId, context.turnId);
      const { entry } = context;
      if (!entry) throw new UserInputError('收尾提问没有对应的运行条目。', 'conflict');
      const current = entries.get(entry);
      const ledger = current?.turnId === context.turnId ? current : {
        turnId: context.turnId, calls: new Map<string, ClosingCallRecord>(),
      };
      const previous = ledger.calls.get(call.callId);
      if (previous) {
        if (previous.nativeId !== call.nativeId || JSON.stringify(previous.segment.questions) !== JSON.stringify(call.questions)) {
          throw new UserInputError('收尾提问身份已绑定其它请求。', 'conflict');
        }
      } else {
        if (Array.from(ledger.calls.values()).some(record => record.nativeId === call.nativeId)) {
          throw new UserInputError('原生请求身份已绑定其它收尾提问。', 'conflict');
        }
        if ((entry.closingQuestionHistory?.length ?? 0) >= MAX_CLOSING_QUESTION_CALLS) {
          throw new UserInputError('收尾提问过多。', 'conflict');
        }
      }
      accepted = {
        entry, ledger, previous, call,
        segment: previous?.segment ?? createQuestionHistorySegment({
          questionBatchId: randomUUID(), mode: 'closing', status: 'unanswered', questions: call.questions,
        }),
      };
    } catch (error) {
      const failure = describeUserInputError(error);
      context.log(failure.expected ? 'WARN' : 'ERROR', 'codex_closing_question_rejected', {
        sessionId: context.sessionId, threadId: context.threadId, turnId: context.turnId, code: failure.code,
        ...(failure.expected ? { message: failure.message } : userInputErrorDetails(error)),
      });
      if (typeof message.id === 'string' || typeof message.id === 'number') {
        context.write({ jsonrpc: '2.0', id: message.id, error: { code: failure.code, message: failure.message } });
      }
      return true;
    }

    const { entry, ledger, previous, call, segment } = accepted;
    // 错误示范：回复失败后仍写入题目，会让最终气泡显示未被 Codex 确认登记的提问。
    context.write({ jsonrpc: '2.0', id: call.nativeId, result: closingQuestionAcknowledgement });
    if (!previous) {
      entries.set(entry, ledger);
      ledger.calls.set(call.callId, { nativeId: call.nativeId, segment });
      (entry.closingQuestionHistory ??= []).push(segment);
    }
    return true;
  };
}

/** 网站问答工具参数和结果在通用轨迹投影前消费，其它动态工具照常转发。 */
export function consumeCodexQuestionToolEvent(message: any, context: { input: Input; threadId: string; turnId: string;
  onInputEnded?: (request: UserInputRequest, source: InputFailureSource) => void }): boolean {
  const item = message?.params?.item;
  if (!['item/started', 'item/completed'].includes(message?.method) || item?.type !== 'dynamicToolCall'
    || item.namespace != null) return false;
  // 收尾工具不创建阻塞请求，完成通知也不参与作答状态。
  if (item.tool === CLOSING_QUESTION_TOOL_NAME) return true;
  if (item.tool !== BLOCKING_USER_INPUT_TOOL_NAME) return false;
  if (message.method === 'item/completed' && message.params.threadId === context.threadId && message.params.turnId === context.turnId) {
    const unanswered = context.input.resolveBlocking(context.threadId, context.turnId, item.id, classifyInputCompletion(item));
    // 完成不等于用户作答；取消、失败或无答案完成均不能静默撤下 pending。
    if (unanswered) context.onInputEnded?.(unanswered, 'tool-completed');
  }
  // 错误示范：删除 contentItems 后仍广播 arguments，会把秘密问答的内部轨迹带入网站录制。
  return true;
}
