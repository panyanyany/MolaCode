import assert from 'node:assert/strict';
import test from 'node:test';
import { createQuestionHistorySegment } from '../../src/shared/question-history';
import type { AssistantSegment } from '../../src/ui/chat/types';
import { PanelNode } from './user-input-panel-fixture';

const question = {
  id: 'q', header: '', question: '下一步选哪项？',
  options: [{ label: '第一项', description: '保留' }, { label: '第二项', description: '调整' }],
};

/** 只替换浏览器边界，助手消息与流式共用的分段规范化和渲染使用实际实现。 */
async function withSegments(run: (segments: typeof import('../../src/ui/chat/assistant-segments')) => void): Promise<void> {
  const globals = {
    document: { readyState: 'loading', addEventListener() {}, createElement: (tag: string) => new PanelNode(tag) },
    location: { protocol: 'https:', host: 'example.test' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { addEventListener() {} },
  };
  const descriptors = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  try {
    run(await import('../../src/ui/chat/assistant-segments'));
  } finally {
    for (const [key, previous] of descriptors) {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

test('收尾问题与结论按原顺序渲染成助手正文', () => withSegments(({ normalizeSegmentsForDisplay, buildMessageSegmentElement }) => {
  const closing = createQuestionHistorySegment({
    questionBatchId: 'closing-batch', mode: 'closing', status: 'unanswered', questions: [question],
  });
  const displayed = normalizeSegmentsForDisplay([{ type: 'text', text: '当前结论。' }, closing]);
  assert.deepEqual(displayed.map(segment => segment.type), ['text', 'question_history']);
  assert.equal(displayed[0]?.type === 'text' && displayed[0].phase, 'final');
  const closingDisplay = displayed[1];
  assert.ok(closingDisplay);
  const rendered = buildMessageSegmentElement(closingDisplay) as unknown as PanelNode;
  assert.equal(rendered.dataset.questionBatchId, 'closing-batch');
  assert.equal(rendered.dataset.questionMode, 'closing');
  assert.ok(!rendered.className.split(' ').includes('user-input-card'));
  assert.equal(rendered.querySelector('form'), undefined);
  assert.equal(rendered.querySelector('.user-input-history-answer'), undefined);
  assert.equal(rendered.querySelectorAll('li')[1]?.textContent, '第二项');
}));

test('阻塞问题保留停止状态、已确认答案和秘密答案标记', () => withSegments(({ normalizeSegmentsForDisplay, buildMessageSegmentElement }) => {
  const stopped = createQuestionHistorySegment({
    questionBatchId: 'stopped-batch', mode: 'blocking', status: 'stopped', questions: [question],
  });
  const answered = createQuestionHistorySegment({
    questionBatchId: 'answered-batch', mode: 'blocking', status: 'answered',
    questions: [question, { id: 'secret', header: '', question: '请输入秘密值', isSecret: true }],
    answers: { q: { answers: ['第二项'] }, secret: { answers: ['秘密值示例'] } },
  });
  const [stoppedDisplay, answeredDisplay] = normalizeSegmentsForDisplay([stopped, answered]);
  assert.ok(stoppedDisplay && answeredDisplay);
  const stoppedElement = buildMessageSegmentElement(stoppedDisplay) as unknown as PanelNode;
  const answeredElement = buildMessageSegmentElement(answeredDisplay) as unknown as PanelNode;
  assert.equal(stoppedElement.dataset.questionStatus, 'stopped');
  assert.equal(stoppedElement.querySelectorAll('li')[1]?.textContent, '第二项');
  assert.equal(stoppedElement.querySelector('.user-input-history-answer')?.textContent, '任务已停止，未回答');
  assert.deepEqual(answeredElement.querySelectorAll('.user-input-history-answer').map(node => node.textContent), ['回答：第二项', '已回答']);
  assert.equal(answeredElement.querySelector('input'), undefined);
  assert.ok(!JSON.stringify(answeredElement).includes('秘密值示例'));

  // 错误示范：含秘密答案原文的历史分段不能直接渲染。
  const invalid: AssistantSegment = { ...answered, answers: { ...answered.answers, secret: { values: ['秘密值示例'] } } };
  assert.deepEqual(normalizeSegmentsForDisplay([invalid]), []);
}));
