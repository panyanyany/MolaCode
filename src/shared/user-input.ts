import { z } from 'zod';

/** 可作答卡片的正文长度上限，也用于解释只读回退原因。 */
export const USER_INPUT_QUESTION_MAX = 8192;

/** 原生问答的共享白名单；限制网络与持久化大小，不保存用户答案原文。 */
export const userInputQuestionSchema = z.object({
  id: z.string().min(1).max(256), header: z.string().max(256), question: z.string().max(USER_INPUT_QUESTION_MAX),
  isOther: z.boolean().optional(), isSecret: z.boolean().optional(),
  options: z.array(z.object({ label: z.string().max(1024), description: z.string().max(4096) })).max(16).nullish(),
});
/** 新提问在注册等待前必须可写入历史；旧磁盘记录仍使用独立的兼容白名单。 */
export const freshUserInputQuestionBatchSchema = z.array(userInputQuestionSchema).min(1).max(8).superRefine((questions, context) => {
  const ids = new Set<string>();
  for (const [index, question] of questions.entries()) {
    // Zod 的答案映射会丢弃 __proto__，这种题号无法完成正常提交。
    if (!question.id.trim() || question.id === '__proto__' || !question.question.trim() || ids.has(question.id)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [index], message: '问题必须包含唯一且可提交的身份和非空正文。' });
    }
    ids.add(question.id);
  }
});
export const nativeUserInputSchema = z.object({
  threadId: z.string().min(1).max(256), turnId: z.string().min(1).max(256), itemId: z.string().min(1).max(256),
  isBlocking: z.boolean().optional(), autoResolutionMs: z.number().nonnegative().nullable().optional(),
  questions: freshUserInputQuestionBatchSchema,
});
export type UserInputQuestion = z.infer<typeof userInputQuestionSchema>;
export const USER_INPUT_PENDING_LIMIT = 16;
export const USER_INPUT_HISTORY_LIMIT = 24;
const requestFields = {
  requestId: z.string().min(1).max(128), sessionId: z.string().min(1).max(256),
  threadId: z.string().min(1).max(256), turnId: z.string().min(1).max(256), itemId: z.string().min(1).max(256),
  questions: z.array(userInputQuestionSchema).min(1).max(8), createdAt: z.string().datetime(),
  // 可选的助手消息身份用于把活请求挂入正确气泡；旧记录保持兼容。
  assistantMessageId: z.string().min(1).max(256).optional(),
};
/** 同一白名单用于存储与 WS；message 分支仅兼容历史读取，不再注册异步卡片。 */
export const userInputRequestSchema = z.discriminatedUnion('replyMode', [
  z.object({ ...requestFields, replyMode: z.literal('native'), isBlocking: z.boolean(),
    status: z.enum(['pending', 'submitting', 'stopping', 'answered', 'resolved', 'expired']) }),
  z.object({ ...requestFields, replyMode: z.literal('message'), isBlocking: z.literal(false),
    status: z.enum(['pending', 'expired']) }),
]);
export const userInputStateSchema = z.object({ type: z.literal('user_input_state'), sessionId: requestFields.sessionId,
  requests: z.array(userInputRequestSchema).max(USER_INPUT_HISTORY_LIMIT) });
export const userInputResultSchema = z.object({ type: z.literal('user_input_result'), sessionId: requestFields.sessionId,
  requestId: requestFields.requestId, accepted: z.boolean(), message: z.string().max(8192).optional() });
/** 停止必须绑定原问题和原任务；仅有会话 ID 的旧点击不能停止下一轮。 */
export const stopUserInputCommandSchema = z.object({ type: z.literal('stop_user_input'),
  sessionId: requestFields.sessionId, requestId: requestFields.requestId,
  threadId: requestFields.threadId, turnId: requestFields.turnId }).strict();
export type StopUserInputCommand = z.infer<typeof stopUserInputCommandSchema>;
export type UserInputRequest = z.infer<typeof userInputRequestSchema>;
export type UserInputStatus = UserInputRequest['status'];
export type UserInputAnswers = Record<string, { answers: string[] }>;

/** 预期的输入/身份拒绝与内部 I/O 异常分开，避免内部故障伪装成参数错误。 */
export class UserInputError extends Error {
  constructor(message: string, public readonly kind: 'invalid' | 'conflict' = 'invalid') { super(message); this.name = 'UserInputError'; }
}

/** 多条路径共享未完成状态判定，避免保留窗口与失效规则分叉。 */
export function isUserInputActive(request: UserInputRequest): boolean {
  return request.status === 'pending' || request.status === 'submitting' || request.status === 'stopping';
}

/** 每个问题必须显式作答；预选项、空答案和未知问题都不能冒充提交。 */
export function validateUserInputAnswers(questions: UserInputQuestion[], value: unknown): UserInputAnswers {
  const answers = z.record(z.object({ answers: z.array(z.string().min(1).max(16384)).min(1).max(16) }).strict()).parse(value);
  const ids = questions.map(question => question.id);
  if (Object.keys(answers).length !== ids.length || ids.some(id => !Object.prototype.hasOwnProperty.call(answers, id)
    || answers[id].answers.some(answer => !answer.trim()))) throw new UserInputError('请回答全部问题后再提交。');
  return answers as UserInputAnswers;
}

/** 展示真实问题摘要；每次异步调用的数组序号不是整段对话中的题号。 */
export function userInputQuestionTitle(question: UserInputQuestion, replyMode: UserInputRequest['replyMode']): string {
  const header = question.header?.trim();
  if (replyMode === 'native' && header && !/^问题\s*\d+$/.test(header)) return header;
  const line = question.question.trim().split(/\r?\n/)[0];
  const end = line.search(/[？?]/);
  const title = end >= 0 ? line.slice(0, end + 1) : line;
  const chars = Array.from(title);
  return chars.length > 64 ? `${chars.slice(0, 64).join('')}…` : title || '待确认事项';
}
