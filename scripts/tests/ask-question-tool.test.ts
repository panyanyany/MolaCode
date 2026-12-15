import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isAskQuestionToolName,
  isDuplicateAskQuestionFallbackPrefix,
  isDuplicateAskQuestionFallbackText,
  normalizeAskQuestionList,
} from '../../src/shared/ask-question-tool';
import { projectSessionPreviewPayload } from '../../srv/session-preview-payload';

Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null }, configurable: true });
Object.defineProperty(globalThis, 'location', { value: { protocol: 'http:', host: 'localhost' }, configurable: true });

const SAMPLE_AGY_INPUT = {
  questions: [
    {
      is_multi_select: false,
      question: '数据抓取接口优先采用哪套组合？',
      options: [
        '(Recommended) Scrappa + DataForSEO + 免费 RDAP',
        '全走 DataForSEO + 免费 RDAP',
        '先只做手动录入 + 免费 RDAP',
      ],
    },
    {
      is_multi_select: true,
      question: '「关联网站」子表在后台放在哪个交互入口最顺手？',
      options: [
        '（推荐）每行展开区直接内嵌',
        '独立详情页管理',
      ],
    },
  ],
};

test('isAskQuestionToolName 兼容 Claude AskUserQuestion 与 Antigravity ask_question', () => {
  assert.equal(isAskQuestionToolName('AskUserQuestion'), true);
  assert.equal(isAskQuestionToolName('ask_question'), true);
  assert.equal(isAskQuestionToolName('Run ask_question'), true);
  assert.equal(isAskQuestionToolName('Bash'), false);
  assert.equal(isAskQuestionToolName(null), false);
});

test('normalizeAskQuestionList 统一解析字符串选项、推荐徽章与对象选项', () => {
  const agyQuestions = normalizeAskQuestionList(SAMPLE_AGY_INPUT);
  assert.equal(agyQuestions.length, 2);
  assert.equal(agyQuestions[0].isMultiSelect, false);
  assert.equal(agyQuestions[0].options[0].recommended, true);
  assert.equal(agyQuestions[0].options[0].label, 'Scrappa + DataForSEO + 免费 RDAP');
  assert.equal(agyQuestions[0].options[1].recommended, false);
  assert.equal(agyQuestions[1].isMultiSelect, true);
  assert.equal(agyQuestions[1].options[0].recommended, true);
  assert.equal(agyQuestions[1].options[0].label, '每行展开区直接内嵌');

  const claudeQuestions = normalizeAskQuestionList({
    questions: [
      {
        header: '部署方式',
        question: '希望部署到哪里？',
        options: [
          { label: '单机 PM2', description: '最轻量，无额外容器开销' },
        ],
      },
    ],
  });
  assert.equal(claudeQuestions.length, 1);
  assert.equal(claudeQuestions[0].header, '部署方式');
  assert.equal(claudeQuestions[0].options[0].description, '最轻量，无额外容器开销');
});

test('isDuplicateAskQuestionFallbackText 精准识别 Antigravity 纯文本兜底而不误吞补充正文', () => {
  const questions = normalizeAskQuestionList(SAMPLE_AGY_INPUT);
  const exactFallback = [
    '数据抓取接口优先采用哪套组合？',
    '- [1] (Recommended) Scrappa + DataForSEO + 免费 RDAP',
    '- [2] 全走 DataForSEO + 免费 RDAP',
    '- [3] 先只做手动录入 + 免费 RDAP',
    '',
    '「关联网站」子表在后台放在哪个交互入口最顺手？',
    '- [1] （推荐）每行展开区直接内嵌',
    '- [2] 独立详情页管理',
  ].join('\n');
  assert.equal(isDuplicateAskQuestionFallbackText(exactFallback, questions), true);

  const withExtraProse = `${exactFallback}\n\n补充说明：以上方案都可以随时切换。`;
  assert.equal(isDuplicateAskQuestionFallbackText(withExtraProse, questions), false);
});

test('normalizeSegmentsForDisplay 将 Run ask_question 独立展示、去重兜底文本并保留前置结论为 final', async () => {
  const { normalizeSegmentsForDisplay } = await import('../../src/ui/chat/assistant-segments');
  const fallbackText = [
    '数据抓取接口优先采用哪套组合？',
    '- [1] (Recommended) Scrappa + DataForSEO + 免费 RDAP',
    '- [2] 全走 DataForSEO + 免费 RDAP',
    '- [3] 先只做手动录入 + 免费 RDAP',
    '',
    '「关联网站」子表在后台放在哪个交互入口最顺手？',
    '- [1] （推荐）每行展开区直接内嵌',
    '- [2] 独立详情页管理',
  ].join('\n');

  const displaySegments = normalizeSegmentsForDisplay([
    { type: 'tool_call', id: 't1', name: 'Read', input: { file_path: 'a.ts' }, done: true },
    { type: 'tool_call', id: 't2', name: 'Read', input: { file_path: 'b.ts' }, done: true },
    { type: 'tool_call', id: 't3', name: 'Read', input: { file_path: 'c.ts' }, done: true },
    { type: 'text', text: '在定稿方案前，先确认 2 个核心决策：' },
    { type: 'tool_call', id: 'q1', name: 'Run ask_question', input: SAMPLE_AGY_INPUT, done: true },
    { type: 'text', text: fallbackText },
  ]);

  // 3 个 Read 合并为 1 个 tool_group；紧随的结论正文为 final；Run ask_question 保持独立 tool_call；重复兜底纯文本被过滤。
  assert.equal(displaySegments.length, 3);
  assert.equal(displaySegments[0].type, 'tool_group');
  assert.equal(displaySegments[1].type, 'text');
  assert.equal(displaySegments[1].phase, 'final');
  assert.equal(displaySegments[2].type, 'tool_call');
  assert.equal(displaySegments[2].name, 'Run ask_question');
});

test('formatAskQuestionSelections 按题号汇总单选与多选结果', async () => {
  const { formatAskQuestionSelections } = await import('../../src/ui/chat/ask-user-question');
  const questions = normalizeAskQuestionList(SAMPLE_AGY_INPUT);
  const selections = new Map<number, Set<number>>([
    [0, new Set([1])],
    [1, new Set([1, 2])],
  ]);
  assert.equal(
    formatAskQuestionSelections(questions, selections),
    '1. [1] Scrappa + DataForSEO + 免费 RDAP\n2. [1] 每行展开区直接内嵌；[2] 独立详情页管理',
  );
});

test('normalizeAskQuestionList 过滤空选项后保持连续编号，且空白段不阻断兜底去重', async () => {
  const { normalizeSegmentsForDisplay } = await import('../../src/ui/chat/assistant-segments');
  const inputWithEmpty = {
    questions: [
      {
        question: '选择方案？',
        options: ['(Recommended) 方案 A', '   ', null, '方案 B'],
      },
    ],
  };
  const questions = normalizeAskQuestionList(inputWithEmpty);
  assert.equal(questions[0].options.length, 2);
  assert.deepEqual(questions[0].options.map((o) => o.index), [1, 2]);

  const fallback = '选择方案？\n- [1] (Recommended) 方案 A\n- [2] 方案 B';
  const segments = normalizeSegmentsForDisplay([
    { type: 'tool_call', id: 'q-empty', name: 'Run ask_question', input: inputWithEmpty, done: true },
    { type: 'text', text: '\n   \n' },
    { type: 'text', text: fallback },
  ]);
  assert.equal(segments.filter((s) => s.type === 'text' && s.text.trim()).length, 0);
  assert.equal(segments.some((s) => s.type === 'tool_call' && s.name === 'Run ask_question'), true);
});

test('isDuplicateAskQuestionFallbackPrefix 准确识别流式前缀并在出现真实正文时放行', () => {
  const questions = normalizeAskQuestionList(SAMPLE_AGY_INPUT);
  assert.equal(isDuplicateAskQuestionFallbackPrefix('\n数据抓取接口优先', questions), true);
  assert.equal(
    isDuplicateAskQuestionFallbackPrefix(
      '数据抓取接口优先采用哪套组合？\n- [1] (Recommended) Scrappa + Data',
      questions,
    ),
    true,
  );
  assert.equal(
    isDuplicateAskQuestionFallbackPrefix(
      '数据抓取接口优先采用哪套组合？\n补充说明：请特别注意预算。',
      questions,
    ),
    false,
  );
});

test('replaceSelectionBlock 正确处理含 $ 价格字符的选项文本并优先替换末尾块', async () => {
  const { replaceSelectionBlock } = await import('../../src/ui/chat/ask-user-question');
  const first = '1. [2] 全走 DataForSEO（约 $0.05/域名）';
  const next = '1. [1] Scrappa（$& $10 $$ 原样保留）';
  // 输入框前文恰好有相同草稿时，只替换末尾由卡片组写入的块，且不解释 $& / $$。
  const current = `参考：${first}\n${first}`;
  assert.equal(
    replaceSelectionBlock(current, first, next),
    `参考：${first}\n${next}`,
  );
});

test('projectSessionPreviewPayload 保留 JSON 字符串与对象形式的 Run ask_question 问题结构', () => {
  const preview = projectSessionPreviewPayload({
    sessionId: 'preview-ask-1',
    messages: [
      {
        role: 'assistant',
        content: '',
        segments: [
          {
            type: 'tool_call',
            id: 'call-1',
            name: 'Run ask_question',
            input: JSON.stringify(SAMPLE_AGY_INPUT),
            done: true,
          },
        ],
      },
    ],
  });
  const seg = (preview.messages[0] as any).segments[0];
  assert.ok(seg.input && typeof seg.input === 'object');
  assert.equal(Array.isArray(seg.input.questions), true);
  assert.equal(seg.input.questions.length, 2);
  assert.equal(typeof seg.input.questions[0].options[0], 'string');
});
