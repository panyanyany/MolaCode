import type { CodexTurnRequest } from './codex-turn-input';

/** 将站内历史映射为 Responses API 注入项，不包含本轮当前输入。 */
export function buildCodexCarryoverItems(messages: NonNullable<CodexTurnRequest['carryover']>['messages']) {
  return messages.map(({ role, content }) => ({
    type: 'message',
    role,
    content: [{ type: role === 'user' ? 'input_text' : 'output_text', text: content }],
  }));
}

/** 只有服务端明确报告未知方法时才允许改用已拼好的整段输入。 */
export function isCodexMethodNotFound(error: unknown) {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === -32601;
}

/** 日志只保留模式、条数及字符数，绝不记录历史正文。 */
export function codexCarryoverMetadata(carryover: NonNullable<CodexTurnRequest['carryover']>) {
  return {
    mode: 'native-inject',
    messageCount: carryover.messages.length,
    userMessageCount: carryover.messages.filter(message => message.role === 'user').length,
    assistantMessageCount: carryover.messages.filter(message => message.role === 'assistant').length,
    characterCount: carryover.messages.reduce((total, message) => total + message.content.length, 0),
  };
}
