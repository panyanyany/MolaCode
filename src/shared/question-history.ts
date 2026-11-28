import { z } from 'zod';
import { freshUserInputQuestionBatchSchema, validateUserInputAnswers, UserInputError, type UserInputQuestion } from './user-input';

const answerValues = z.array(z.string().min(1).max(16384).refine(value => !!value.trim())).min(1).max(16);
const historicalAnswer = z.union([
  z.object({ values: answerValues }).strict(),
  z.object({ redacted: z.literal(true) }).strict(),
]);

/** 会话历史与公开消息共用白名单；活请求、原生身份及秘密值不属于历史分段。 */
export const questionHistorySegmentSchema = z.object({
  type: z.literal('question_history'),
  questionBatchId: z.string().min(1).max(256).refine(value => !!value.trim()),
  mode: z.enum(['blocking', 'closing']),
  status: z.enum(['pending', 'answered', 'stopped', 'unanswered']),
  questions: freshUserInputQuestionBatchSchema,
  answers: z.record(historicalAnswer).optional(),
}).superRefine((segment, context) => {
  function invalid(path: (string | number)[], message: string): void {
    context.addIssue({ code: z.ZodIssueCode.custom, path, message });
  }

  if (segment.mode === 'closing' && segment.status !== 'unanswered') {
    invalid(['status'], '收尾提问不等待作答，也不接收阻塞请求的终态。');
  }
  if (segment.status !== 'answered') {
    if (segment.answers !== undefined) invalid(['answers'], '未回答的历史问题不能携带答案。');
    return;
  }
  const { answers } = segment;
  if (!answers || Object.keys(answers).length !== segment.questions.length) {
    invalid(['answers'], '已回答的历史问题必须与答案逐题对应。');
    return;
  }
  for (const question of segment.questions) {
    const answer = Object.prototype.hasOwnProperty.call(answers, question.id) ? answers[question.id] : undefined;
    if (!answer || ('redacted' in answer) !== (question.isSecret === true)) {
      invalid(['answers', question.id], '历史答案缺失或与题目的秘密标记不符。');
    }
  }
});

export type QuestionHistorySegment = z.infer<typeof questionHistorySegmentSchema>;

/** 已确认的回答先按原问答规则校验，再将秘密答案投影为「已回答」标记。 */
export function createQuestionHistorySegment(input: {
  questionBatchId: string;
  mode: QuestionHistorySegment['mode'];
  status: QuestionHistorySegment['status'];
  questions: UserInputQuestion[];
  answers?: unknown;
}): QuestionHistorySegment {
  const { questionBatchId, mode, status, questions, answers } = input;
  if (status !== 'answered' && answers !== undefined) throw new UserInputError('未回答的历史问题不能携带答案。');
  const checked = status === 'answered' ? validateUserInputAnswers(questions, answers) : undefined;
  const publicAnswers = checked && Object.fromEntries(questions.map(question => [
    question.id, question.isSecret ? { redacted: true } : { values: checked[question.id].answers },
  ]));

  // 错误示范：把原请求或包含答案原文的对象展开到分段，会让秘密进入历史和快照。
  return questionHistorySegmentSchema.parse({
    type: 'question_history', questionBatchId, mode, status, questions,
    ...(checked ? { answers: publicAnswers } : {}),
  });
}
