// Codex 清线程上下文投影：只把可见对话、安全问答和可验证附件交给新线程。

import { estimateTokens, planHistory, MESSAGE_OVERHEAD } from './session-context-budget';
import { filterCodexStreamingCheckpointsForRetry } from './codex-checkpoint';
import { isCodexInterruptedMessage } from './codex-interruption';
import { TRUNCATE_EDIT_CARRYOVER_REASON } from './session-truncate-edit';
import type { QuestionHistorySegment } from '../src/shared/question-history';
import { formatQuestionHistoryContext, readSettledQuestionHistory, uniqueQuestionHistory } from './session-question-context';
import { isImageAttachmentMeta } from './attachment-store';

type MessageLike = Record<string, any>;
type CarryoverMessage = { role: 'user' | 'assistant'; content: string };
type CarryoverOptions = { resolveMessageAttachments?: (attachments: any[]) => any[]; maxHistoryTokens?: number };
type CarryoverStats = { userCount: number; assistantCount: number; attachmentCount: number; expiredAttachmentCount: number; estimatedTokens: number; summarizedCount: number; omittedCount: number };
const DEFAULT_HISTORY_TOKENS = 12000;
const MAX_ATTACHMENT_COUNT = 8;

/** 历史附件解析失败属于内部故障；保留原因链供安全日志记录。 */
export class CarryoverAttachmentResolutionError extends Error {
  constructor(readonly cause: unknown) {
    super('恢复会话历史附件时解析失败');
    this.name = 'CarryoverAttachmentResolutionError';
  }
}

/** resolver 正常返回空数组表示附件不可用；只有抛错才归类为解析故障。 */
export function resolveCarryoverAttachments(attachments: any[], resolver: (attachments: any[]) => any[]): any[] {
  try {
    return resolver(attachments) || [];
  } catch (cause) {
    throw new CarryoverAttachmentResolutionError(cause);
  }
}

function filterCarryoverHistory(messages: unknown): MessageLike[] {
  return filterCodexStreamingCheckpointsForRetry(messages).filter(message => message && !isCodexInterruptedMessage(message));
}

/** 只读可见文本段；旧记录正文为空时从安全 text segment 补取。 */
export function messageTextForCarryover(message: MessageLike | null | undefined): string {
  if (!message) return '';
  const content = typeof message.content === 'string' ? message.content : Array.isArray(message.content)
    ? message.content.filter((item: MessageLike) => item?.type === 'text' && typeof item.text === 'string').map((item: MessageLike) => item.text).join('\n')
    : '';
  const fromSegments = Array.isArray(message.segments)
    ? message.segments.filter((item: MessageLike) => item?.type === 'text' && typeof item.text === 'string').map((item: MessageLike) => item.text).join('\n')
    : '';
  return String(content || '').trim() || String(fromSegments || '').trim();
}

/** 当前输入完整保留；附件只列有限文件名，不复制二进制内容。 */
export function formatCurrentInputForCarryover(text: unknown, attachments: unknown, preserveText = false): string {
  const blocks: string[] = [];
  const original = String(text || '');
  const input = preserveText ? original : original.trim();
  if (input) blocks.push(input);
  const list = Array.isArray(attachments) ? attachments : [];
  if (list.length) {
    const allImages = list.every((attachment: MessageLike) => isImageAttachmentMeta(attachment));
    const names = list.slice(0, 8).map((attachment: MessageLike) => String(attachment?.filename || attachment?.id || (allImages ? 'image' : 'file')).trim()).filter(Boolean);
    blocks.push(`本次还附带${allImages ? '图片' : '附件'}: ${names.join(', ')}${list.length > names.length ? ` 等 ${list.length} 项` : ''}`);
  }
  if (!blocks.length) blocks.push('请继续处理当前会话中的下一步任务。');
  return blocks.join('\n');
}

/** 清线程重试只保留可见角色、文本、附件和时间戳。 */
export function stripToolDataForRetry(message: MessageLike | null | undefined): MessageLike | null {
  if (!message || typeof message !== 'object' || !isVisibleMessage(message)) return null;
  const text = messageTextForCarryover(message);
  const hasAttachments = Array.isArray(message.attachments) && message.attachments.length > 0;
  const questions = uniqueQuestionHistory(readSettledQuestionHistory(message));
  if (!text && !hasAttachments && !questions.length) return null;
  return { role: message.role, content: text, attachments: hasAttachments ? message.attachments : [], timestamp: message.timestamp || null,
    ...(message.clientMessageId ? { clientMessageId: message.clientMessageId } : {}), ...(questions.length ? { segments: questions } : {}) };
}

function isVisibleMessage(message: MessageLike): boolean {
  if (message.role !== 'user' && message.role !== 'assistant') return false;
  if (isCodexInterruptedMessage(message)) return false;
  if (message.retryAction || message.failed || message.error || message.meta?.streamingCheckpointId || message.meta?.checkpoint || message.checkpoint || message.isCheckpoint) return false;
  if (['failed', 'interrupted', 'streaming'].includes(message.status)) return false;
  return true;
}

function safeAttachmentId(value: unknown): string | null {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(value)) return null;
  return value;
}

function resolveAttachments(raw: unknown, options: CarryoverOptions): { lines: string[]; count: number; expired: number } {
  const input = Array.isArray(raw) ? raw.slice(0, MAX_ATTACHMENT_COUNT) : [];
  const ids = input.map((item: MessageLike) => safeAttachmentId(item?.id)).filter(Boolean) as string[];
  if (!ids.length || !options.resolveMessageAttachments) return { lines: input.map(() => '[历史附件已失效]'), count: 0, expired: input.length };
  const resolved = resolveCarryoverAttachments(input, options.resolveMessageAttachments);
  const byId = new Map(resolved.filter(item => item && safeAttachmentId(item.id)).map(item => [item.id, item]));
  const lines: string[] = [];
  let count = 0;
  let expired = 0;
  for (const item of input) {
    const id = safeAttachmentId(item?.id);
    const meta = id ? byId.get(id) : null;
    if (!meta || meta.storageState !== 'available' || meta.expired) { expired++; lines.push('[历史附件已失效]'); continue; }
    const name = String(meta.filename || item?.filename || '附件').slice(0, 200);
    const filePath = typeof meta.path === 'string' ? meta.path : '';
    if (!filePath) { expired++; lines.push('[历史附件已失效]'); continue; }
    count++;
    lines.push(`[历史${isImageAttachmentMeta(meta) ? '图片' : '文件'}附件: ${name}；可按需读取 ${filePath}]`);
  }
  if (Array.isArray(raw) && raw.length > MAX_ATTACHMENT_COUNT) expired += raw.length - MAX_ATTACHMENT_COUNT;
  return { lines, count, expired };
}

function projectMessage(message: MessageLike, options: CarryoverOptions): { message: CarryoverMessage; excerptText?: string; questions: QuestionHistorySegment[]; attachmentCount: number; expired: number } | null {
  if (!isVisibleMessage(message)) return null;
  const text = messageTextForCarryover(message);
  const attachment = resolveAttachments(message.attachments, options);
  const questions = uniqueQuestionHistory(readSettledQuestionHistory(message));
  const content = [text, ...attachment.lines].filter(Boolean).join('\n\n');
  if (!content && !questions.length) return null;
  return { message: { role: message.role, content }, excerptText: text, questions, attachmentCount: attachment.count, expired: attachment.expired };
}

function reasonText(reason: unknown): string {
  if (reason === 'manual_retry') return '请根据此前的对话继续处理失败的请求。';
  if (reason === 'context_compacted_lost_prompt') return '上次压缩后未能继续处理请求，请结合此前对话恢复任务。';
  if (reason === 'legacy_runtime') return '检测到这是旧版线程，当前必须按最新配置重建底层线程。';
  if (reason === 'channel_changed') return '检测到当前会话切换到了新的渠道或模型，当前会在该渠道下建立新线程。';
  if (reason === 'manual_rebuild') return '检测到你手动要求重建会话，当前会保留必要上下文并切换到新线程。';
  if (reason === TRUNCATE_EDIT_CARRYOVER_REASON) return '检测到你截断会话并编辑了历史消息，当前会保留截断点之前的必要上下文并切换到新线程。';
  return '检测到配置已经变化，当前必须按最新配置重建底层线程。';
}

/** 历史与新输入只在文本适配器合并，原生调用方直接使用按角色排列的 messages。 */
export function buildThreadCarryoverPayload(
  _session: MessageLike | null | undefined, text: unknown, attachments: unknown, historyMessages: unknown,
  threadReset: MessageLike | null | undefined, requiredQuestions: QuestionHistorySegment[] = [], options: CarryoverOptions = {},
) {
  // 用户正在回答的问题必须完整保留。先为这些批次留位，再从最近的历史向前去重。
  const required = uniqueQuestionHistory(requiredQuestions);
  const seen = new Set(required.map(question => question.questionBatchId));
  const history: NonNullable<ReturnType<typeof projectMessage>>[] = [];
  for (const message of filterCarryoverHistory(historyMessages).reverse()) {
    const item = projectMessage(message, options);
    if (!item) continue;
    const questions = item.questions.filter(question => {
      if (seen.has(question.questionBatchId)) return false;
      seen.add(question.questionBatchId);
      return true;
    });
    item.message.content = [item.message.content, formatQuestionHistoryContext(questions)].filter(Boolean).join('\n\n');
    if (item.message.content) history.push(item);
  }
  if (!history.length && !required.length) return null;
  const currentInput = formatCurrentInputForCarryover(text, attachments, required.length > 0);
  const questionText = formatQuestionHistoryContext(required);
  const inputEstimate = estimateTokens(currentInput) + (questionText ? estimateTokens(questionText) + MESSAGE_OVERHEAD : 0);
  const configured = Number(options.maxHistoryTokens ?? process.env.CODEX_CARRYOVER_MAX_HISTORY_TOKENS);
  const maximum = Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_HISTORY_TOKENS;
  const budget = Math.max(0, Math.floor(maximum - inputEstimate));
  const plan = planHistory(history.reverse(), budget, text);
  if (questionText) plan.messages.push({ role: 'assistant', content: questionText });
  const historyCount = history.length + (questionText ? 1 : 0);
  const stats: CarryoverStats = {
    userCount: plan.messages.filter(m => m.role === 'user').length,
    assistantCount: plan.messages.filter(m => m.role === 'assistant').length,
    attachmentCount: plan.includedEntries.reduce((sum, item) => sum + item.attachmentCount, 0),
    expiredAttachmentCount: plan.includedEntries.reduce((sum, item) => sum + item.expired, 0),
    estimatedTokens: plan.estimatedTokens + inputEstimate,
    summarizedCount: plan.summarizedCount,
    omittedCount: plan.omittedCount,
  };
  const dialogue = plan.messages.map(m => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content}`).join('\n\n');
  const prompt = [
    '[webcoding 自动上下文续接]', reasonText(threadReset?.reason),
    '下面提供按预算筛选的历史对话和本次用户新输入。请吸收这些上下文后，直接继续当前任务，不要复述这段提示。',
    '', '[历史对话]', dialogue || '无',
    '', '[本次用户新输入]', currentInput,
  ].join('\n');
  return { prompt, messages: plan.messages, stats, summaryDetailed: stats.summarizedCount > 0 || stats.omittedCount > 0, recentCount: plan.messages.length, historyCount };
}

/** 在启动之前说明本次计划的历史范围，避免把当前输入或不可用附件计为已恢复。 */
export function buildThreadCarryoverNotice(carryover: ReturnType<typeof buildThreadCarryoverPayload>, unavailable = 0) {
  const warning = unavailable > 0 ? `本次输入有 ${unavailable} 个附件已失效，已跳过。` : '';
  if (!carryover) return warning + '没有可恢复的历史，本次仅发送当前输入。';
  const { stats } = carryover;
  const details = [`将恢复 ${stats.userCount} 条用户消息、${stats.assistantCount} 条助手消息`];
  if (stats.attachmentCount) details.push(`含 ${stats.attachmentCount} 个可用附件`);
  if (stats.expiredAttachmentCount) details.push(`${stats.expiredAttachmentCount} 个历史附件已失效`);
  if (stats.summarizedCount) details.push(`${stats.summarizedCount} 条消息使用摘录`);
  if (stats.omittedCount) details.push(`省略 ${stats.omittedCount} 条较早消息`);
  return warning + details.join('，') + '。';
}
