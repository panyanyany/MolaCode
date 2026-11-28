import { validateUserInputAnswers, userInputQuestionTitle, type UserInputAnswers, type UserInputRequest } from '../shared/user-input';
import type { QuestionHistorySegment } from '../shared/question-history';

import { escapeHtml } from '../utils';

declare const marked: {
  Marked: new () => {
    parse(text: string, options: {
      async: false; breaks: boolean; gfm: boolean;
      renderer: InstanceType<typeof marked.Renderer>;
    }): string;
  };
  Renderer: new () => {
    html: (html: string) => string;
    link: (href: string, title: string | null, text: string) => string;
    checkbox: (checked: boolean) => string;
    image: (href: string, title: string | null, text: string) => string;
  };
};

export type UserInputDraft = Record<string, string>;

/** 表单标签和选项只通过 textContent 写入。 */
export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

let questionMarkdown: InstanceType<typeof marked.Marked> | undefined;
let questionRenderer: InstanceType<typeof marked.Renderer> | undefined;

/** 正文复用隔离的 Markdown 渲染器，链接、图片和任务项只显示文字。 */
function createQuestionCopy(text: string, onRenderError?: (error: unknown) => void): HTMLElement {
  const copy = element('div', 'user-input-question-copy');
  if (typeof marked !== 'undefined') {
    try {
      if (!questionMarkdown || !questionRenderer) {
        const renderer = new marked.Renderer();
        renderer.html = escapeHtml;
        renderer.link = (_href, _title, text) => text;
        renderer.checkbox = checked => checked ? '☑ ' : '☐ ';
        renderer.image = (_href, _title, text) => escapeHtml(text);
        questionMarkdown = new marked.Marked();
        questionRenderer = renderer;
      }
      copy.innerHTML = questionMarkdown.parse(text, { async: false, breaks: true, gfm: true, renderer: questionRenderer });
      return copy;
    } catch (error) {
      onRenderError?.(error);
    }
  }
  copy.className += ' user-input-question-copy-plain';
  copy.textContent = text;
  return copy;
}

/** 活卡片退场后复用同一份历史表示；秘密回答只保留已回答标记。 */
export function createQuestionHistoryElement(segment: QuestionHistorySegment): HTMLElement {
  const record = element('div', 'msg-segment msg-segment-question-history');
  record.dataset.questionBatchId = segment.questionBatchId;
  record.dataset.questionStatus = segment.status;
  record.dataset.questionMode = segment.mode;
  for (const question of segment.questions) {
    record.append(createQuestionCopy(question.question));
    if (question.options?.length) {
      const options = element('ol', '');
      for (const [index, option] of question.options.entries()) {
        // 有序列表已绘制序号，只去掉与当前位置一致的展示前缀。
        const prefix = `${index + 1}. `;
        const label = option.label.trimStart();
        const item = element('li', '', label.startsWith(prefix) ? label.slice(prefix.length) : option.label);
        if (option.description) item.append(element('small', '', ` — ${option.description}`));
        options.append(item);
      }
      record.append(options);
    }
    if (segment.mode !== 'blocking') continue;
    const answer = segment.answers && Object.prototype.hasOwnProperty.call(segment.answers, question.id)
      ? segment.answers[question.id] : undefined;
    const label = answer
      ? ('values' in answer ? `回答：${answer.values.join('、')}` : '已回答')
      : (segment.status === 'answered' ? '已回答' : segment.status === 'stopped' ? '任务已停止，未回答' : '未回答');
    record.append(element('p', 'user-input-history-answer', label));
  }
  return record;
}

/** 单张问题卡片只负责表单交互，连接、会话和提交中的状态由面板统一管理。 */
export function createUserInputCard(request: UserInputRequest, draft: UserInputDraft, deps: {
  connected: boolean; confirmed: boolean; operation?: 'answer' | 'stop';
  expanded?: boolean; setExpanded: (expanded: boolean) => void; close: () => void;
  onRenderError?: (error: unknown) => void;
  submit: (answers: UserInputAnswers) => void;
}): HTMLElement {
  const card = element('section', 'user-input-card');
  card.dataset.requestId = request.requestId;
  const editable = request.replyMode === 'native' && request.isBlocking && request.status === 'pending'
    && deps.connected && deps.confirmed && !deps.operation;
  const stopping = request.status === 'stopping' || deps.operation === 'stop';
  const submitting = request.status === 'submitting' || deps.operation === 'answer';
  const header = element('div', 'user-input-heading');
  header.append(element('strong', '', stopping ? '正在停止，等待任务结束确认…'
    : submitting ? '答案已发送，等待 Agent 确认' : '等待你回答'));
  const close = element('button', 'user-input-close', '关闭并停止'); close.type = 'button'; close.disabled = !editable;
  close.setAttribute('aria-label', '关闭并停止'); close.title = '停止原任务，保留已有修改';
  close.addEventListener('click', () => { if (!close.disabled) deps.close(); }); header.append(close);
  if (!deps.connected) header.append(element('span', '', '连接已断开，重连后核对问题状态'));
  else if (!deps.confirmed) header.append(element('span', '', '正在核对问题状态…'));
  card.append(header);
  // 面板只传入有效阻塞问题；终态由权威状态撤下，不生成普通消息替代答案。
  const details = element('details', 'user-input-details');
  details.open = deps.expanded ?? true;
  const summary = element('summary', '', request.questions.map(question => userInputQuestionTitle(question, request.replyMode)).join(' · '));
  // 只记住用户操作，不能把每次 DOM 创建产生的初始 toggle 当成用户展开意图。
  summary.addEventListener('click', () => deps.setExpanded(!details.open));
  details.append(summary);
  const form = element('form', 'user-input-form');
  for (const [questionIndex, question] of request.questions.entries()) {
    const fieldset = element('fieldset', 'user-input-question');
    fieldset.disabled = !editable;
    const questionCopy = createQuestionCopy(question.question, deps.onRenderError);
    questionCopy.id = `question-${request.requestId}-${questionIndex}`;
    fieldset.setAttribute('aria-labelledby', questionCopy.id);
    fieldset.append(questionCopy);
    for (const [index, option] of (question.options || []).entries()) {
      const label = element('label', 'user-input-option');
      const radio = element('input', ''); radio.type = 'radio'; radio.name = `${request.requestId}-${question.id}`;
      radio.value = option.label; radio.checked = draft[question.id] === option.label;
      radio.id = `answer-${request.requestId}-${question.id}-${index}`;
      const copy = element('span', ''); copy.append(element('span', '', option.label));
      if (option.description) copy.append(element('small', '', option.description));
      radio.addEventListener('change', () => {
        draft[question.id] = option.label;
        const input = fieldset.querySelector<HTMLInputElement>('.user-input-free');
        if (input) input.value = '';
        updateSubmit();
      });
      label.append(radio, copy); fieldset.append(label);
    }
    const custom = element('input', 'user-input-free');
    custom.type = question.isSecret ? 'password' : 'text';
    custom.autocomplete = 'off'; custom.maxLength = 16384;
    custom.setAttribute('aria-label', `${question.header || '问题'}：自由回答`);
    custom.placeholder = question.options?.length ? '或输入其他回答…' : '输入回答…';
    if (!(question.options || []).some(option => option.label === draft[question.id])) custom.value = draft[question.id] || '';
    custom.addEventListener('input', () => {
      draft[question.id] = custom.value;
      fieldset.querySelectorAll<HTMLInputElement>('input[type="radio"]').forEach(radio => { radio.checked = false; });
      updateSubmit();
    });
    fieldset.append(custom); form.append(fieldset);
  }
  const actions = element('div', 'user-input-actions');
  const submit = element('button', 'user-input-submit', submitting ? '正在提交…' : '提交回答'); submit.type = 'submit';
  const hasAll = () => request.questions.every(question => !!draft[question.id]?.trim());
  function updateSubmit() { submit.disabled = !editable || !hasAll(); }
  const answers = (): UserInputAnswers => {
    const value = Object.fromEntries(request.questions.map(question => [question.id, { answers: [draft[question.id] || ''] }]));
    return validateUserInputAnswers(request.questions, value);
  };
  updateSubmit();
  form.addEventListener('submit', event => {
    event.preventDefault();
    // 错误示范：只隐藏提交按钮仍会触发 form 的隐式 Enter 提交。
    // 键盘和按钮共用显式非空校验；面板另行原子占用，拦截旧 DOM 的重复事件。
    if (submit.disabled) return;
    deps.submit(answers());
  });
  actions.append(submit);
  form.append(actions);
  form.append(element('p', 'user-input-hint', '选择不会自动发送。请填写全部问题后提交回答；关闭将停止原任务。'));
  details.append(form); card.append(details); return card;
}
