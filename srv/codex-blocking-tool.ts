import { z } from 'zod';
import { USER_INPUT_QUESTION_MAX, freshUserInputQuestionBatchSchema, validateUserInputAnswers, UserInputError, type UserInputQuestion } from '../src/shared/user-input';

export const BLOCKING_USER_INPUT_TOOL_NAME = 'request_user_input_blocking';
export const CLOSING_QUESTION_TOOL_NAME = 'publish_closing_question';
export type CodexUserInputTransport = 'native' | 'blocking-tool';

/** 工具参数只有问题；线程和回合身份由真实 RPC 信封提供，不能让模型自行指定。 */
export const blockingUserInputArgumentsSchema = z.object({
  questions: freshUserInputQuestionBatchSchema,
}).strict();

const questionToolInputSchema = {
  type: 'object', additionalProperties: false, required: ['questions'],
  properties: { questions: { type: 'array', minItems: 1, maxItems: 8, items: {
    type: 'object', additionalProperties: false, required: ['id', 'header', 'question'], properties: {
      id: { type: 'string', minLength: 1, maxLength: 256 }, header: { type: 'string', maxLength: 256 },
      question: { type: 'string', minLength: 1, maxLength: USER_INPUT_QUESTION_MAX },
      isOther: { type: 'boolean' }, isSecret: { type: 'boolean' },
      options: { type: 'array', maxItems: 16, items: { type: 'object', additionalProperties: false,
        required: ['label', 'description'], properties: {
          label: { type: 'string', maxLength: 1024 }, description: { type: 'string', maxLength: 4096 },
        } } },
    },
  } } },
};

/** 仅声明工具能力，不追加线程提示词、不切换计划模式或修改权限。 */
export const blockingUserInputTool = {
  type: 'function' as const,
  name: BLOCKING_USER_INPUT_TOOL_NAME,
  description: "Ask the user for a decision or missing information only when the current task cannot safely continue without their answer. Wait for the explicit answer and continue the same task. If exec yields a running cell ID, keep waiting until the tool returns an explicit answer. Never emit a final response or end the turn while this tool is pending. If the current task can finish and the question is about a future turn, use publish_closing_question instead. Unsupported asynchronous questions are rejected and stop the task. Do not substitute request_user_input_async or an ordinary message when you must wait.",
  inputSchema: questionToolInputSchema,
};

/** 收尾问题由最终气泡展示，工具回执只确认登记，不等待用户作答。 */
export const closingQuestionTool = {
  type: 'function' as const,
  name: CLOSING_QUESTION_TOOL_NAME,
  description: "Publish a follow-up question after the current task can finish. Use this for optional choices about the next turn; the site will show the question and options at the end of your final reply. After a successful tool result, send your normal final reply without repeating that question. Do not wait for an answer, ask for secrets, or use this tool if you need the answer to finish the current task.",
  inputSchema: questionToolInputSchema,
};

const rpcIdSchema = z.union([z.string().min(1).max(256), z.number().int().safe()]);
const dynamicCallSchema = z.object({
  threadId: z.string().min(1).max(256), turnId: z.string().min(1).max(256), callId: z.string().min(1).max(256),
  namespace: z.null().optional(), arguments: blockingUserInputArgumentsSchema,
});
const blockingCallSchema = dynamicCallSchema.extend({ tool: z.literal(BLOCKING_USER_INPUT_TOOL_NAME) });
const closingCallSchema = dynamicCallSchema.extend({ tool: z.literal(CLOSING_QUESTION_TOOL_NAME) });

/** 转为唯一身份表已有的提问形状；callId 只是 itemId，绝不能冒充原始 JSON-RPC ID。 */
export function parseBlockingUserInputCall(nativeId: unknown, rawParams: unknown, threadId: string, turnId: string) {
  const id = rpcIdSchema.parse(nativeId);
  const call = blockingCallSchema.parse(rawParams);
  if (call.threadId !== threadId || call.turnId !== turnId) throw new UserInputError('提问已不属于当前任务。', 'conflict');
  return { nativeId: id, params: { threadId: call.threadId, turnId: call.turnId, itemId: call.callId,
    isBlocking: true, questions: call.arguments.questions } };
}

/** 结构相同，收尾问题只接受当前回合的非秘密问题。 */
export function parseClosingQuestionCall(nativeId: unknown, rawParams: unknown, threadId: string, turnId: string) {
  const id = rpcIdSchema.parse(nativeId);
  const call = closingCallSchema.parse(rawParams);
  if (call.threadId !== threadId || call.turnId !== turnId) throw new UserInputError('收尾提问已不属于当前任务。', 'conflict');
  if (call.arguments.questions.some(question => question.isSecret)) throw new UserInputError('收尾提问不能要求秘密答案。');
  return { nativeId: id, callId: call.callId, questions: call.arguments.questions };
}

/** 两种真实 RPC 的回执差异收敛在此；答案只写原请求，不进入状态、普通消息或日志。 */
export function createCodexUserInputResponse(transport: CodexUserInputTransport, questions: UserInputQuestion[], rawAnswers: unknown) {
  const answers = validateUserInputAnswers(questions, rawAnswers);
  if (transport === 'native') return { answers };
  if (transport === 'blocking-tool') return { contentItems: [{ type: 'inputText' as const, text: JSON.stringify({ answers }) }], success: true };
  // 错误示范：未知传输静默降级成普通消息，会让界面显示已回答而原工具仍在等待。
  throw new Error('未知的 Codex 问答回传协议。');
}
