import { ZodError } from 'zod';
import { UserInputError } from '../src/shared/user-input';

/** 不记录参数和答案；协议校验只给摘要，内部错误保留原堆栈与原因链。 */
export function describeUserInputError(error: unknown) {
  if (error instanceof ZodError) return { expected: true, code: -32602, message: '答案或提问格式不正确，请检查后重试。' };
  if (error instanceof UserInputError) return {
    expected: true, code: error.kind === 'invalid' ? -32602 : -32000, message: error.message,
  };
  return { expected: false, code: -32603, message: '问答处理失败，请稍后刷新重试。' };
}

/** 原始 Error 只走服务器日志；不向网页或 RPC 泄露路径、堆栈及内部细节。 */
export function userInputErrorDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { message: String(error) };
  const cause = (error as Error & { cause?: unknown }).cause;
  return { name: error.name, message: error.message, stack: error.stack,
    ...(cause === undefined ? {} : { cause: userInputErrorDetails(cause) }) };
}
