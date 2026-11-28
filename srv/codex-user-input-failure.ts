import { z } from 'zod';
import { USER_INPUT_QUESTION_MAX } from '../src/shared/user-input';

type QuestionIssue = 'invalid-item' | 'missing-body' | 'invalid-body' | 'body-too-long';
type ListIssue = 'missing-list' | 'invalid-list' | 'empty-list';
type FailedQuestion = { number: number; question?: string; options: string[]; issue?: QuestionIssue };
type FailedQuestionBatch = { questions: FailedQuestion[]; issue?: ListIssue };
const issueLabels: Record<QuestionIssue | ListIssue, string> = {
  'invalid-item': '提问条目类型错误',
  'missing-body': '缺少提问正文',
  'invalid-body': '提问正文类型错误',
  'body-too-long': `提问正文超过 ${USER_INPUT_QUESTION_MAX} 的长度上限`,
  'missing-list': '缺少提问列表',
  'invalid-list': '提问列表类型错误',
  'empty-list': '提问列表为空',
};
const failedQuestionSchema = z.object({
  question: z.unknown(),
  title: z.unknown(),
  options: z.unknown(),
});
const failedOptionSchema = z.object({ label: z.string(), description: z.unknown() });

export type FailedUserInputDetails = {
  reason?: 'wait-ended' | 'answer-failed';
  batches: FailedQuestionBatch[];
};

/** 逐题提取白名单字段，保留题号和异常原因，供实时显示和落盘复用。 */
export function collectFailedUserInputDetails(rawQuestions: unknown): FailedUserInputDetails {
  if (rawQuestions == null) return { batches: [{ questions: [], issue: 'missing-list' }] };
  if (!Array.isArray(rawQuestions)) return { batches: [{ questions: [], issue: 'invalid-list' }] };
  if (!rawQuestions.length) return { batches: [{ questions: [], issue: 'empty-list' }] };

  const questions = rawQuestions.map((raw, index): FailedQuestion => {
    const number = index + 1;
    const parsed = failedQuestionSchema.safeParse(raw);
    if (!parsed.success) return { number, options: [], issue: 'invalid-item' };
    const { question, title, options: rawOptions } = parsed.data;
    const options = (Array.isArray(rawOptions) ? rawOptions : []).flatMap(option => {
      if (typeof option === 'string') return [option];
      const result = failedOptionSchema.safeParse(option);
      if (!result.success) return [];
      const { label, description } = result.data;
      return [typeof description === 'string' && description ? `${label}：${description}` : label];
    });
    const body = 'question' in parsed.data ? question : title;
    if (body === undefined || typeof body === 'string' && !body.trim()) return { number, options, issue: 'missing-body' };
    if (typeof body !== 'string') return { number, options, issue: 'invalid-body' };
    const issue = body.length > USER_INPUT_QUESTION_MAX ? 'body-too-long' : undefined;
    return { number, question: body, options, ...(issue ? { issue } : {}) };
  });
  return { batches: [{ questions }] };
}

/** 已退出的失败记录直接交给纯文本分段，保留原字节和换行。 */
export function formatFailedUserInputNotice(details: FailedUserInputDetails, stopped: boolean): string {
  const status = details.reason === 'answer-failed'
    ? (stopped ? '答案提交后执行失败，原任务已停止，确认框已取消。' : '答案提交后执行失败，尚无法确认原任务已停止。')
    : details.reason === 'wait-ended'
    ? (stopped ? '提问等待被提前结束，原任务已停止，确认框已取消。' : '提问等待被提前结束，尚无法确认原任务已停止。')
    : (stopped ? '此次提问未进入等待，原任务已停止。' : '此次提问未进入等待，尚无法确认原任务已停止。');
  const lines = [status, '', '以下问题仅作只读记录，无法在此提交回答。'];
  for (const [batchIndex, batch] of details.batches.entries()) {
    if (details.batches.length > 1) lines.push('', `第 ${batchIndex + 1} 组`);
    if (batch.issue) lines.push('', issueLabels[batch.issue]);
    for (const { number, issue, question, options } of batch.questions) {
      if (batch.questions.length > 1 || issue) lines.push('', `第 ${number} 题${issue ? '：' + issueLabels[issue] : ''}`);
      if (question !== undefined) lines.push('', question);
      options.forEach((option, index) => {
        // 选项可能已由模型编号。只识别当前顺序的编号，保留正文和原换行。
        const prefix = `${index + 1}.`;
        lines.push('', option.trimStart().startsWith(`${prefix} `) ? option : `${prefix} ${option}`);
      });
    }
  }
  return stopped ? `\n\n---\n\n${lines.join('\n')}\n\n` : lines.join('\n');
}
