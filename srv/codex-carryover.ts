// Codex carryover prompt 构造：把可安全文本化的历史转换为清线程续接提示。

import { filterCodexStreamingCheckpointsForRetry } from './codex-checkpoint';
import { isCodexInterruptedMessage } from './codex-interruption';
import { TRUNCATE_EDIT_CARRYOVER_REASON } from './session-truncate-edit';
import type { QuestionHistorySegment } from '../src/shared/question-history';
import { formatQuestionHistoryContext, readSettledQuestionHistory, uniqueQuestionHistory } from './session-question-context';

import { isImageAttachmentMeta } from './attachment-store';

type MessageLike = Record<string, any>;

/** 两条续接路径都先排除运行残留，再计算历史窗口。 */
function filterCarryoverHistory(messages: unknown): MessageLike[] {
  return filterCodexStreamingCheckpointsForRetry(messages)
    .filter(message => message && !isCodexInterruptedMessage(message));
}

/** 只提取文本内容；工具数据由调用方按需过滤，避免把运行细节当作对话原文。 */
export function messageTextForCarryover(message: MessageLike | null | undefined): string {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content.trim();
  if (Array.isArray(message.content)) {
    return message.content
      .filter((item: MessageLike) => item?.type === 'text' && item.text)
      .map((item: MessageLike) => item.text)
      .join('\n')
      .trim();
  }
  return '';
}

/** 当前输入文本全量保留；图片仅摘要文件名，避免 prompt 复制二进制或 base64。 */
export function formatCurrentInputForCarryover(text: unknown, attachments: unknown, preserveText = false): string {
  const blocks: string[] = [];
  const original = String(text || '');
  const input = preserveText ? original : original.trim();
  if (input) blocks.push(input);
  const list = Array.isArray(attachments) ? attachments : [];
  if (list.length > 0) {
    const allImages = list.every((attachment: MessageLike) => isImageAttachmentMeta(attachment));
    const names = list
      .map((attachment: MessageLike) => String(attachment?.filename || attachment?.id || (allImages ? 'image' : 'file')).trim())
      .filter(Boolean)
      .slice(0, 8);
    blocks.push(`本次还附带${allImages ? '图片' : '附件'}: ${names.join(', ')}${list.length > names.length ? ` 等 ${list.length} 项` : ''}`);
  }
  if (blocks.length === 0) blocks.push('请继续处理当前会话中的下一步任务。');
  return blocks.join('\n');
}

/** 清线程重试只保留角色、文本、附件和时间戳，不携带 tool call 与结果。 */
export function stripToolDataForRetry(message: MessageLike | null | undefined): MessageLike | null {
  if (!message || typeof message !== 'object') return null;
  const role = message.role === 'assistant' || message.role === 'system' ? message.role : 'user';
  const text = messageTextForCarryover({
    ...message,
    content: Array.isArray(message.content)
      ? message.content.filter((segment: MessageLike) => segment?.type !== 'tool_call')
      : message.content,
  });
  const hasAttachments = Array.isArray(message.attachments) && message.attachments.length > 0;
  const questions = readSettledQuestionHistory(message);
  if (!text && !hasAttachments && !questions.length) return null;
  return {
    role,
    content: text,
    attachments: hasAttachments ? message.attachments : [],
    timestamp: message.timestamp || null,
    ...(questions.length ? { segments: questions } : {}),
  };
}

export function buildManualRetryPrompt(session: MessageLike | null | undefined): string {
  const rawMessages = filterCarryoverHistory(session?.messages);
  const messages = rawMessages
    .filter((message: MessageLike) => !message?.retryAction)
    .filter((message: MessageLike) => !(message?.role === 'system' && /任务失败|运行失败|compact|压缩/i.test(String(message.content || ''))))
    .map((message: MessageLike) => stripToolDataForRetry(message))
    .filter(Boolean);
  const lastUserIndex = (() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]?.role === 'user') return index;
    }
    return -1;
  })();
  const lastUser = lastUserIndex >= 0 ? messages[lastUserIndex] : null;
  const history = lastUserIndex >= 0 ? messages.slice(0, lastUserIndex) : messages;
  const cappedHistory = history.slice(-12);
  const historyText = cappedHistory.map((message: MessageLike) => {
    const label = message.role === 'assistant' ? 'Assistant' : (message.role === 'system' ? 'System' : 'User');
    return `${label}: ${String(message.content || '').trim()}`;
  }).filter(Boolean).join('\n\n');
  const questionContext = formatQuestionHistoryContext(uniqueQuestionHistory(cappedHistory.flatMap(readSettledQuestionHistory)));
  const currentInput = String(lastUser?.content || '').trim();
  return [
    '[webcoding 手动清线程续接]',
    '当前 Codex 原生线程在自动压缩上下文时失败。下面是不包含工具调用和工具结果的历史消息，请基于这些上下文继续处理最后一条用户请求。',
    '不要复述这段提示，直接继续完成任务。',
    '',
    '[历史消息]',
    historyText || '无',
    ...(questionContext ? ['', questionContext] : []),
    '',
    '[最后一条用户请求]',
    currentInput || '请继续处理当前会话中的下一步任务。',
  ].join('\n');
}

export function buildThreadCarryoverPayload(
  session: MessageLike | null | undefined,
  text: unknown,
  attachments: unknown,
  historyMessages: unknown,
  threadReset: MessageLike | null | undefined,
  requiredQuestions: QuestionHistorySegment[] = [],
) {
  void session;
  const history = filterCarryoverHistory(historyMessages);
  const recentHistory = history.slice(-6).map((message: MessageLike) => ({
    role: message.role === 'assistant' ? 'assistant' : 'user',
    body: messageTextForCarryover(message),
    questions: readSettledQuestionHistory(message),
  }));
  const structuredSummary = recentHistory.map(({ role, body }, index) =>
    body ? `${index + 1}. ${role}: ${body}` : '').filter(Boolean);
  const recentMessages = recentHistory.map(({ role, body }) =>
    body ? `${role === 'assistant' ? 'Assistant' : 'User'}: ${body}` : '').filter(Boolean);
  // 问题只出现在一个明确的历史数据块，避免同时出现在结构摘要和最近原文中。
  const historicalQuestions = recentHistory.flatMap(({ questions }) => questions);
  const questionContext = formatQuestionHistoryContext(uniqueQuestionHistory(requiredQuestions.concat(historicalQuestions)));
  if (!recentMessages.length && !questionContext) return null;
  let reasonText = '检测到配置已经变化，当前必须按最新配置重建底层线程。';
  if (threadReset?.reason === 'legacy_runtime') {
    reasonText = '检测到这是旧版线程，当前必须按最新配置重建底层线程。';
  } else if (threadReset?.reason === 'channel_changed') {
    reasonText = '检测到当前会话切换到了新的渠道或模型，当前会在该渠道下建立新线程。';
  } else if (threadReset?.reason === 'manual_rebuild') {
    reasonText = '检测到你手动要求重建会话，当前会保留必要上下文并切换到新线程。';
  } else if (threadReset?.reason === TRUNCATE_EDIT_CARRYOVER_REASON) {
    reasonText = '检测到你截断会话并编辑了历史消息，当前会保留截断点之前的必要上下文并切换到新线程。';
  }
  const prompt = [
    '[webcoding 自动上下文续接]',
    reasonText,
    '下面提供最近几轮对话和本次用户新输入。请吸收这些上下文后，直接继续当前任务，不要复述这段提示。',
    '',
    '[结构化上下文摘要]',
    structuredSummary.join('\n'),
    '',
    '[最近对话原文]',
    recentMessages.join('\n\n'),
    ...(questionContext ? ['', questionContext] : []),
    '',
    '[本次用户新输入]',
    formatCurrentInputForCarryover(text, attachments, requiredQuestions.length > 0),
  ].join('\n');
  return {
    prompt,
    summaryDetailed: history.length >= 4,
    recentCount: recentHistory.filter(({ body, questions }) => body || questions.length > 0).length,
    historyCount: history.length,
  };
}

export function buildThreadCarryoverNotice(carryover: MessageLike | null | undefined): string {
  if (!carryover) return '已新开线程；历史较少，本次仅发送当前输入。';
  return carryover.summaryDetailed
    ? `已新开线程，并补充摘要和最近 ${carryover.recentCount} 条消息。`
    : `已新开线程，并补充轻量摘要和最近 ${carryover.recentCount} 条消息。`;
}
