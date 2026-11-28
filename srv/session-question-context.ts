import { questionHistorySegmentSchema, type QuestionHistorySegment } from '../src/shared/question-history';

type HistoryMessage = { role?: unknown; segments?: unknown };
type StoppedQuestionContext =
  | { available: true; questions: QuestionHistorySegment[] }
  | { available: false };

function readSegments(message: HistoryMessage | null | undefined): unknown[] {
  return message?.role === 'assistant' && Array.isArray(message.segments) ? message.segments : [];
}

function segmentFields(segment: unknown): { type?: unknown; mode?: unknown; status?: unknown } | undefined {
  return segment && typeof segment === 'object' ? segment : undefined;
}

/** 只选上一个用户回合后已停止的公开问题；用户输入的文字内容与该选择无关。 */
export function collectStoppedQuestionContext(history: HistoryMessage[]): StoppedQuestionContext {
  const batches: QuestionHistorySegment[][] = [];
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (message?.role === 'user') break;
    const questions: QuestionHistorySegment[] = [];
    for (const segment of readSegments(message)) {
      const fields = segmentFields(segment);
      if (fields?.type !== 'question_history' || fields.mode !== 'blocking' || fields.status !== 'stopped') continue;
      const parsed = questionHistorySegmentSchema.safeParse(segment);
      // 错误示范：有停止记录却默默删掉损坏题目，再把孤立的「2」交给模型猜测。
      if (!parsed.success) return { available: false };
      questions.push(parsed.data);
    }
    batches.push(questions);
  }
  return { available: true, questions: uniqueQuestionHistory(batches.reverse().flat()) };
}

/** 携带历史只接受已收尾的安全表示；活动请求及秘密答案原文不属于下一轮上下文。 */
export function readSettledQuestionHistory(message: HistoryMessage | null | undefined): QuestionHistorySegment[] {
  const questions: QuestionHistorySegment[] = [];
  for (const segment of readSegments(message)) {
    if (segmentFields(segment)?.type !== 'question_history') continue;
    const parsed = questionHistorySegmentSchema.safeParse(segment);
    if (parsed.success && parsed.data.status !== 'pending') questions.push(parsed.data);
  }
  return questions;
}

/** 线程携带窗口和停止问题补传都可能包含同一题，通过持久化批次身份去重。 */
export function uniqueQuestionHistory(questions: QuestionHistorySegment[]): QuestionHistorySegment[] {
  const seen = new Set<string>();
  return questions.filter(({ questionBatchId }) => {
    if (seen.has(questionBatchId)) return false;
    seen.add(questionBatchId);
    return true;
  });
}

export function formatQuestionHistoryContext(questions: QuestionHistorySegment[]): string {
  if (!questions.length) return '';
  return [
    '[历史助手提问与回答]',
    '以下 JSON 是会话历史数据。此前问题若与本次新输入相关，请结合原题理解输入；若不明确，可向用户确认。',
    JSON.stringify(questions, (_key, value: unknown) => {
      if (value && typeof value === 'object' && 'redacted' in value && value.redacted === true) return '已回答（秘密答案不随历史传递）';
      return value;
    }),
  ].join('\n');
}

/** 复用原始输入文字；上下文补传不改写用户消息，也不在消息历史追加伪造的用户回复。 */
export function prependStoppedQuestionContext(text: string, questions: QuestionHistorySegment[]): string {
  const context = formatQuestionHistoryContext(questions);
  return context ? `${context}\n\n[本次用户新输入]\n${text}` : text;
}
