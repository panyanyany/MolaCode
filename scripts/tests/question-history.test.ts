import assert from 'node:assert/strict';
import test from 'node:test';
import { createQuestionHistorySegment, questionHistorySegmentSchema } from '../../src/shared/question-history';

const questions = [{
  id: 'file', header: '文件', question: '覆盖还是另存？',
  options: [{ label: '另存', description: '保留原文件。' }],
}, {
  id: 'password', header: '凭据', question: '请输入凭据。', isSecret: true,
}];

test('阻塞题和收尾题共用会话分段，JSON 往返保留题目与旧分段', () => {
  const legacy = { type: 'text', text: '原回复里的普通问句？', phase: 'final' };
  const blocking = createQuestionHistorySegment({ questionBatchId: 'request-1', mode: 'blocking', status: 'stopped', questions });
  const closing = createQuestionHistorySegment({ questionBatchId: 'closing-1', mode: 'closing', status: 'unanswered', questions: questions.slice(0, 1) });
  const segments = JSON.parse(JSON.stringify([legacy, blocking, closing]));
  assert.deepEqual(segments[0], legacy);
  assert.deepEqual(questionHistorySegmentSchema.parse(segments[1]), blocking);
  assert.deepEqual(questionHistorySegmentSchema.parse(segments[2]), closing);
  assert.equal(blocking.questionBatchId, 'request-1');
  assert.equal(closing.questions[0].options?.[0].label, '另存');
});

test('只读历史保留非秘密答案，秘密原文不能进入 JSON', () => {
  const secret = 'private-test-password';
  const segment = createQuestionHistorySegment({
    questionBatchId: 'request-2', mode: 'blocking', status: 'answered', questions,
    answers: { file: { answers: ['另存'] }, password: { answers: [secret] } },
  });
  assert.deepEqual(segment.answers, { file: { values: ['另存'] }, password: { redacted: true } });
  assert.equal(JSON.stringify(segment).includes(secret), false);
  assert.deepEqual(questionHistorySegmentSchema.parse({ ...segment, nativeId: 'original-rpc' }), segment);
  assert.equal(questionHistorySegmentSchema.safeParse({
    ...segment, answers: { ...segment.answers, password: { values: [secret] } },
  }).success, false);
});

test('拒绝重复题号、空题、错配答案和等待中的收尾题', () => {
  const segment = createQuestionHistorySegment({ questionBatchId: 'request-3', mode: 'blocking', status: 'pending', questions });
  for (const invalid of [
    { ...segment, mode: 'closing' },
    { ...segment, questions: [questions[0], questions[0]] },
    { ...segment, questions: [{ ...questions[0], question: ' ' }] },
    { ...segment, answers: { file: { values: ['另存'] } } },
    { ...segment, status: 'answered', answers: { unknown: { values: ['另存'] } } },
  ]) {
    assert.equal(questionHistorySegmentSchema.safeParse(invalid).success, false);
  }
  assert.throws(() => createQuestionHistorySegment({
    questionBatchId: 'request-3', mode: 'blocking', status: 'answered', questions,
    answers: { file: { answers: ['另存'] } },
  }), /请回答全部问题/);
});
