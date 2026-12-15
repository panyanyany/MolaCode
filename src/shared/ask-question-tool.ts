/**
 * 跨 Agent 提问工具的统一识别、归一化与兜底纯文本去重模块。
 * 同时兼容 Claude `AskUserQuestion` 与 Antigravity `ask_question` / `Run ask_question`。
 */

export interface NormalizedAskOption {
  index: number;
  label: string;
  rawLabel: string;
  description: string;
  recommended: boolean;
}

export interface NormalizedAskQuestion {
  header: string;
  question: string;
  isMultiSelect: boolean;
  options: NormalizedAskOption[];
}

const RECOMMENDED_PREFIX_RE = /^(?:\(\s*recommended\s*\)|（\s*推荐\s*）|\(\s*推荐\s*\)|\[\s*推荐\s*\])\s*/i;

/** 判断工具名称是否属于交互式提问工具（Claude / Antigravity）。 */
export function isAskQuestionToolName(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  const normalized = name.trim().toLowerCase();
  return normalized === 'askuserquestion'
    || normalized === 'ask_question'
    || normalized === 'run ask_question';
}

function parseRawAskInput(input: unknown): { questions?: unknown } | null {
  if (input === null || input === undefined) return null;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' ? parsed as { questions?: unknown } : null;
    } catch {
      return null;
    }
  }
  return typeof input === 'object' ? input as { questions?: unknown } : null;
}

function normalizeAskOption(raw: unknown, index: number): NormalizedAskOption | null {
  let rawLabel = '';
  let description = '';
  if (typeof raw === 'string') {
    rawLabel = raw.trim();
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    rawLabel = typeof record.label === 'string' ? record.label.trim() : '';
    description = typeof record.description === 'string' ? record.description.trim() : '';
  }
  if (!rawLabel && !description) return null;
  const recommended = RECOMMENDED_PREFIX_RE.test(rawLabel);
  const label = (recommended ? rawLabel.replace(RECOMMENDED_PREFIX_RE, '') : rawLabel).trim() || rawLabel;
  return {
    index: index + 1,
    label,
    rawLabel,
    description,
    recommended,
  };
}

/** 将不同 Agent 的提问工具入参归一化为统一的问题列表。 */
export function normalizeAskQuestionList(input: unknown): NormalizedAskQuestion[] {
  const parsed = parseRawAskInput(input);
  if (!parsed || !Array.isArray(parsed.questions)) return [];
  const result: NormalizedAskQuestion[] = [];
  for (const item of parsed.questions) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const header = typeof record.header === 'string' ? record.header.trim() : '';
    const question = typeof record.question === 'string' ? record.question.trim() : '';
    const isMultiSelect = record.is_multi_select === true || record.isMultiSelect === true || record.multiSelect === true;
    const rawOptions = Array.isArray(record.options) ? record.options : [];
    const options: NormalizedAskOption[] = [];
    for (const opt of rawOptions) {
      const normalized = normalizeAskOption(opt, options.length);
      if (normalized) options.push(normalized);
    }
    if (!question && !header && options.length === 0) continue;
    result.push({ header, question, isMultiSelect, options });
  }
  return result;
}

/** 判断一条 tool_call 分段是否应渲染为独立的提问卡片。 */
export function isAskQuestionToolSegment(segment: { type?: unknown; name?: unknown; input?: unknown } | null | undefined): boolean {
  if (!segment || segment.type !== 'tool_call') return false;
  if (!isAskQuestionToolName(segment.name)) return false;
  return normalizeAskQuestionList(segment.input).length > 0;
}

function normalizeComparableLine(line: string): string {
  return line.trim().replace(/\s+/g, ' ');
}

function buildExpectedFallbackLineSets(questions: NormalizedAskQuestion[]): {
  expectedQuestionLines: Set<string>;
  expectedOptionLines: Set<string>;
} {
  const expectedQuestionLines = new Set(
    questions.map((q) => normalizeComparableLine(q.question)).filter(Boolean),
  );
  const expectedOptionLines = new Set<string>();
  for (const q of questions) {
    for (const opt of q.options) {
      expectedOptionLines.add(normalizeComparableLine(`- [${opt.index}] ${opt.rawLabel}`));
      expectedOptionLines.add(normalizeComparableLine(`- [${opt.index}] ${opt.label}`));
      expectedOptionLines.add(normalizeComparableLine(`[${opt.index}] ${opt.rawLabel}`));
      expectedOptionLines.add(normalizeComparableLine(`[${opt.index}] ${opt.label}`));
    }
  }
  return { expectedQuestionLines, expectedOptionLines };
}

/**
 * 判断紧跟在 `Run ask_question` 之后的纯文本分段是否为 Antigravity ACP 自动吐出的重复兜底清单。
 * 只有当该段文本的全部非空行都与结构化问题/选项一一对应时才判定为重复，避免误吞模型补充正文。
 */
export function isDuplicateAskQuestionFallbackText(text: unknown, questions: NormalizedAskQuestion[]): boolean {
  if (typeof text !== 'string' || questions.length === 0) return false;
  const lines = text.split(/\r?\n/).map(normalizeComparableLine).filter(Boolean);
  if (lines.length === 0) return false;

  const { expectedQuestionLines, expectedOptionLines } = buildExpectedFallbackLineSets(questions);

  let matchedQuestions = 0;
  let matchedOptions = 0;
  for (const line of lines) {
    if (expectedQuestionLines.has(line)) {
      matchedQuestions += 1;
      continue;
    }
    if (expectedOptionLines.has(line)) {
      matchedOptions += 1;
      continue;
    }
    // 只要存在任何非问题/非选项的额外正文，就绝不隐藏该文本分段。
    return false;
  }
  return matchedQuestions > 0 && matchedOptions > 0;
}

/**
 * 流式阶段前缀校验：判断正在逐块到达的纯文本是否仍完全落在兜底清单的前缀范围内。
 * 除最后一行允许作为预期行的前缀外，其余已完成行必须完全命中；一旦出现非兜底正文立即返回 false 放行渲染。
 */
export function isDuplicateAskQuestionFallbackPrefix(text: unknown, questions: NormalizedAskQuestion[]): boolean {
  if (typeof text !== 'string' || questions.length === 0) return false;
  if (!text.trim()) return true;
  const rawLines = text.split(/\r?\n/);
  const endsWithNewline = /\r?\n$/.test(text);
  const nonEmptyLines = rawLines.map(normalizeComparableLine).filter(Boolean);
  if (nonEmptyLines.length === 0) return true;

  const { expectedQuestionLines, expectedOptionLines } = buildExpectedFallbackLineSets(questions);
  const allExpected = [...expectedQuestionLines, ...expectedOptionLines];
  const completeCount = endsWithNewline ? nonEmptyLines.length : nonEmptyLines.length - 1;

  for (let i = 0; i < completeCount; i += 1) {
    const line = nonEmptyLines[i];
    if (!expectedQuestionLines.has(line) && !expectedOptionLines.has(line)) {
      return false;
    }
  }
  if (!endsWithNewline) {
    const partial = nonEmptyLines[nonEmptyLines.length - 1];
    if (!allExpected.some((candidate) => candidate.startsWith(partial))) {
      return false;
    }
  }
  return true;
}
