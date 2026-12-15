import { autoResize } from './context';
import { getMsgInput } from './dom';
import {
  isAskQuestionToolName,
  normalizeAskQuestionList,
  type NormalizedAskOption,
  type NormalizedAskQuestion,
} from '../../shared/ask-question-tool';

export type AskUserOption = NormalizedAskOption;
export type AskUserQuestion = NormalizedAskQuestion;

/** 从 AskUserQuestion / Run ask_question 工具入参中提取归一化后的问题列表。 */
export function extractAskUserQuestions(input: unknown): AskUserQuestion[] {
  return normalizeAskQuestionList(input);
}

/** 格式化一组问题中已勾选的选项，按题号汇总为可直接发送的简洁文本。 */
export function formatAskQuestionSelections(
  questions: AskUserQuestion[],
  selections: Map<number, Set<number>>,
): string {
  const lines: string[] = [];
  questions.forEach((q, qIdx) => {
    const picked = selections.get(qIdx);
    if (!picked || picked.size === 0) return;
    const chosenOptions = q.options.filter((opt) => picked.has(opt.index));
    if (chosenOptions.length === 0) return;
    const prefix = questions.length > 1
      ? `${qIdx + 1}. `
      : (q.header ? `【${q.header}】` : '');
    const answerText = chosenOptions
      .map((opt) => `[${opt.index}] ${opt.label}`)
      .join('；');
    lines.push(`${prefix}${answerText}`);
  });
  return lines.join('\n');
}

/** 安全替换输入框中最近一次由本卡片组写入的块：使用 lastIndexOf + 切片避免 `$` 替换语法破坏与误改前文。 */
export function replaceSelectionBlock(current: string, previousBlock: string, nextBlock: string): string {
  let updated = current;
  if (previousBlock) {
    const pos = current.lastIndexOf(previousBlock);
    if (pos !== -1) {
      updated = `${current.slice(0, pos)}${nextBlock}${current.slice(pos + previousBlock.length)}`;
    } else if (nextBlock) {
      const trimmed = current.trim();
      updated = trimmed ? `${trimmed}\n${nextBlock}` : nextBlock;
    }
  } else if (nextBlock) {
    const trimmed = current.trim();
    updated = trimmed ? `${trimmed}\n${nextBlock}` : nextBlock;
  }
  return updated.replace(/\n{3,}/g, '\n\n').trim();
}

/** 将卡片组当前勾选同步到输入框：原地替换上次由本卡片组写入的块，并派发 input 事件同步工具栏状态。 */
function syncSelectionsToInput(
  nextBlock: string,
  lastWritten: { value: string },
): void {
  const msgInput = getMsgInput();
  if (!msgInput) return;
  msgInput.value = replaceSelectionBlock(msgInput.value, lastWritten.value, nextBlock);
  lastWritten.value = nextBlock;
  msgInput.dispatchEvent(new Event('input', { bubbles: true }));
  autoResize();
  msgInput.focus();
}

/** 历史渲染与流式渲染共用的提问工具卡片工厂：非提问工具或空题列表返回 null。 */
export function createAskQuestionSegmentElement(tool: {
  id?: string;
  name?: unknown;
  input?: unknown;
}): HTMLDivElement | null {
  if (!isAskQuestionToolName(tool?.name)) return null;
  const questions = normalizeAskQuestionList(tool.input);
  if (questions.length === 0) return null;
  const card = createAskUserQuestionView(questions);
  if (tool.id) card.id = `tool-${tool.id}`;
  return card;
}

/** 创建跨 Agent 统一的结构化提问卡片组（支持单选/多选、推荐标记与点选回填输入框）。 */
export function createAskUserQuestionView(questions: AskUserQuestion[]): HTMLDivElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'ask-user-question msg-segment';
  wrapper.dataset.askQuestionCard = '1';

  const selections = new Map<number, Set<number>>();
  const lastWritten = { value: '' };

  questions.forEach((q, qIdx) => {
    const card = document.createElement('section');
    card.className = 'ask-question-card';
    card.setAttribute('aria-label', `问题 ${qIdx + 1}`);

    const head = document.createElement('div');
    head.className = 'ask-question-head';

    const badge = document.createElement('span');
    badge.className = 'ask-question-badge';
    badge.textContent = `Q${qIdx + 1}`;
    head.appendChild(badge);

    if (q.header && q.header !== q.question) {
      const topic = document.createElement('span');
      topic.className = 'ask-question-topic';
      topic.textContent = q.header;
      head.appendChild(topic);
    }

    const modeTag = document.createElement('span');
    modeTag.className = 'ask-question-mode';
    modeTag.textContent = q.isMultiSelect ? '多选' : '单选';
    head.appendChild(modeTag);

    card.appendChild(head);

    if (q.question) {
      const body = document.createElement('div');
      body.className = 'ask-question-text';
      body.textContent = q.question;
      card.appendChild(body);
    }

    if (q.options.length > 0) {
      const opts = document.createElement('div');
      opts.className = 'ask-question-options';
      const buttons = new Map<number, HTMLButtonElement>();

      q.options.forEach((opt) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = `ask-option-item${opt.recommended ? ' is-recommended' : ''}`;
        item.setAttribute('aria-pressed', 'false');

        const indexEl = document.createElement('span');
        indexEl.className = 'ask-option-index';
        indexEl.textContent = String(opt.index);
        item.appendChild(indexEl);

        const content = document.createElement('span');
        content.className = 'ask-option-body';

        const labelRow = document.createElement('span');
        labelRow.className = 'ask-option-label-row';

        const labelEl = document.createElement('span');
        labelEl.className = 'ask-option-label';
        labelEl.textContent = opt.label;
        labelRow.appendChild(labelEl);

        if (opt.recommended) {
          const rec = document.createElement('span');
          rec.className = 'ask-option-recommended';
          rec.textContent = '推荐';
          labelRow.appendChild(rec);
        }

        content.appendChild(labelRow);

        if (opt.description) {
          const desc = document.createElement('span');
          desc.className = 'ask-option-desc';
          desc.textContent = opt.description;
          content.appendChild(desc);
        }

        item.appendChild(content);

        item.addEventListener('click', () => {
          const picked = selections.get(qIdx) || new Set<number>();
          if (q.isMultiSelect) {
            if (picked.has(opt.index)) picked.delete(opt.index);
            else picked.add(opt.index);
          } else {
            if (picked.has(opt.index)) picked.clear();
            else {
              picked.clear();
              picked.add(opt.index);
            }
          }
          selections.set(qIdx, picked);
          buttons.forEach((btn, idx) => {
            const active = picked.has(idx);
            btn.classList.toggle('is-selected', active);
            btn.setAttribute('aria-pressed', active ? 'true' : 'false');
          });
          syncSelectionsToInput(formatAskQuestionSelections(questions, selections), lastWritten);
        });

        buttons.set(opt.index, item);
        opts.appendChild(item);
      });

      card.appendChild(opts);
    }

    wrapper.appendChild(card);
  });

  if (questions.some((q) => q.options.length > 0)) {
    const hint = document.createElement('div');
    hint.className = 'ask-question-hint';
    hint.textContent = '点击选项可直接填入输入框，支持逐题点选后统一发送';
    wrapper.appendChild(hint);
  }

  return wrapper;
}
