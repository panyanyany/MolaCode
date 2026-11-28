import assert from 'node:assert/strict';
import test from 'node:test';
import { createUserInputPanel } from '../../src/ui/user-input-panel';
import { inputRequest, PanelNode } from './user-input-panel-fixture';

class MountNode extends PanelNode {
  parentNode: MountNode | null = null;
  id = '';
  get nextSibling(): MountNode | null {
    const siblings = this.parentNode?.children ?? [];
    return (siblings[siblings.indexOf(this) + 1] as MountNode | undefined) ?? null;
  }
  append(...nodes: MountNode[]): void {
    for (const node of nodes) {
      node.remove();
      node.parentNode = this;
      super.append(node);
    }
  }
  insertBefore(node: MountNode, sibling: MountNode | null): void {
    if (!sibling) { this.append(node); return; }
    node.remove();
    this.children.splice(this.children.indexOf(sibling), 0, node);
    node.parentNode = this;
  }
  replaceWith(node: MountNode): void {
    this.parentNode?.insertBefore(node, this);
    this.remove();
  }
  querySelectorAll(selector: string): MountNode[] {
    if (!['.msg.assistant[data-assistant-message-id]', '#streaming-msg', '#streaming-msg[data-assistant-message-id]', '[data-question-batch-id]'].includes(selector)) {
      return super.querySelectorAll(selector) as MountNode[];
    }
    return (this.children as MountNode[]).flatMap(child => {
      const matches = selector === '[data-question-batch-id]' ? child.dataset.questionBatchId !== undefined
        : selector === '#streaming-msg' ? child.id === selector.slice(1)
        : child.dataset.assistantMessageId !== undefined
          && (selector.startsWith('#') ? child.id === 'streaming-msg' : child.className === 'msg assistant');
      return (matches ? [child] : []).concat(child.querySelectorAll(selector));
    });
  }
  remove(): void {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter(child => child !== this);
    this.parentNode = null;
  }
}

const html = (node: MountNode) => node as unknown as HTMLElement;

function withPanel(run: (env: {
  panel: ReturnType<typeof createUserInputPanel>;
  root: MountNode;
  sent: Record<string, unknown>[];
  setMount: (bubble: MountNode | null, history?: MountNode) => void;
  mounts: boolean[];
}) => void) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new MountNode(tag) } });
  try {
    const root = new MountNode();
    const sent: Record<string, unknown>[] = [];
    const mounts: boolean[] = [];
    let mount: { bubble: HTMLElement; historical?: HTMLElement } | null = null;
    const panel = createUserInputPanel({
      root: html(root),
      resolveInlineMount: () => mount,
      diagnose: (event, details) => { if (event === 'user-input:inline-mount') mounts.push(details.mounted === true); },
      send: command => { sent.push(command); return true; },
    });
    panel.activate('s');
    panel.connection(true);
    run({ panel, root, sent, mounts, setMount: (bubble, history) => {
      mount = bubble && { bubble: html(bubble), historical: history && html(history) };
    } });
  } finally {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
  }
}

test('缺少权威助手目标时不猜位置，待气泡出现后重挂原卡片并保留草稿', () => {
  withPanel(({ panel, root, sent, setMount, mounts }) => {
    const request = inputRequest({ assistantMessageId: 'assistant-A' });
    panel.receive('s', [request]);
    assert.equal(root.querySelector('.user-input-card'), undefined);

    const first = new MountNode();
    const originalHistory = new MountNode();
    first.append(originalHistory);
    setMount(first, originalHistory);
    panel.refreshMounts();
    const originalCard = first.querySelector('.user-input-card');
    assert.ok(originalCard);
    assert.equal(originalHistory.hidden, true);
    const input = first.querySelector('.user-input-free')!;
    input.value = '选择甲';
    input.listeners.get('input')!({});

    const replacement = new MountNode();
    const replacementHistory = new MountNode();
    replacement.append(replacementHistory);
    setMount(replacement, replacementHistory);
    panel.refreshMounts();
    assert.equal(first.querySelector('.user-input-card'), undefined);
    assert.equal(originalHistory.hidden, false);
    assert.equal(replacement.querySelector('.user-input-card'), originalCard);
    assert.equal(replacementHistory.hidden, true);
    assert.equal(replacement.querySelector('.user-input-free')?.value, '选择甲');
    panel.refreshMounts();
    assert.equal(replacement.querySelectorAll('.user-input-card').length, 1);

    replacement.querySelector('.user-input-form')!.listeners.get('submit')!({ preventDefault() {} });
    assert.deepEqual(sent.at(-1), {
      type: 'answer_user_input', sessionId: 's', requestId: request.requestId, answers: { q: { answers: ['选择甲'] } },
    });
    panel.receive('s', [{ ...request, status: 'answered' }]);
    assert.equal(replacement.querySelector('.user-input-card'), undefined);
    assert.equal(replacementHistory.hidden, false);
    assert.deepEqual(mounts, [false, true, false]);
    panel.receive('s', [request]);
    assert.equal(replacement.querySelector('.user-input-card'), undefined);
  });
});

test('切会话立即撤下旧卡片，迟到的原会话状态不能再次挂载', () => {
  withPanel(({ panel, root, setMount }) => {
    const bubble = new MountNode();
    const request = inputRequest({ assistantMessageId: 'assistant-A' });
    setMount(bubble);
    panel.receive('s', [request]);
    assert.ok(bubble.querySelector('.user-input-card'));
    panel.activate('t');
    panel.receive('s', [request]);
    panel.refreshMounts();
    assert.equal(bubble.querySelector('.user-input-card'), undefined);
    assert.equal(root.querySelector('.user-input-card'), undefined);
  });
});

test('已答题面保留在下一段文字之前，底栏始终在最后', () => {
  withPanel(({ panel, setMount }) => {
    const request = inputRequest({ assistantMessageId: 'assistant-A', questions: [
      { id: 'q', header: '', question: '继续吗？', options: [{ label: '1. 继续', description: '' }] },
    ] });
    const bubble = new MountNode();
    const meta = new MountNode();
    meta.className = 'msg-meta-bar';
    bubble.append(meta);
    setMount(bubble);
    panel.receive('s', [request]);
    panel.receive('s', [{ ...request, status: 'answered' }]);
    const preview = bubble.children[0];
    assert.equal(preview.dataset.questionStatus, 'answered-preview');
    assert.equal(preview.querySelector('li')?.textContent, '继续');
    const nextText = new MountNode();
    bubble.insertBefore(nextText, meta);
    assert.deepEqual(bubble.children, [preview, nextText, meta]);
  });
});

test('实际挂载适配器只认同会话和唯一助手身份，权威快照可原位展示只读答案', async () => {
  const globals = {
    document: { readyState: 'loading', addEventListener() {}, createElement: (tag: string) => new MountNode(tag) },
    location: { protocol: 'https:', host: 'example.test' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { addEventListener() {} },
  };
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  try {
    const { resolveInlineQuestionMount, syncInlineQuestionHistory } = await import('../../src/ui/session-user-input');
    const { createQuestionHistorySegment } = await import('../../src/shared/question-history');
    const messages = new MountNode();
    messages.dataset.renderSessionId = 's';
    const bubble = new MountNode();
    bubble.className = 'msg-bubble';
    const assistant = new MountNode();
    assistant.id = 'streaming-msg';
    assistant.className = 'msg assistant';
    assistant.append(bubble);
    const old = new MountNode();
    old.className = 'msg assistant';
    old.dataset.assistantMessageId = 'assistant-a';
    old.dataset.sessionId = 'old-session';
    messages.append(old, assistant);
    const request = inputRequest({ assistantMessageId: 'assistant-a' });
    const pending = createQuestionHistorySegment({
      mode: 'blocking', questionBatchId: request.requestId, status: 'pending', questions: request.questions,
    });
    assistant.dataset.sessionId = 's';
    const running = { sessionId: 's', isRunning: true, messages: [
      { role: 'assistant', status: 'streaming', messageId: 'assistant-a', segments: [pending] },
    ] };
    const access = () => resolveInlineQuestionMount(html(messages), request);
    syncInlineQuestionHistory(html(messages), 's', running);
    assert.equal(access(), null, '旧助手气泡即使无 ID 且被复用为流式节点，也不能认领');
    assistant.dataset.freshStreamingPlaceholder = 'true';
    messages.dataset.renderSessionId = 'old-session';
    syncInlineQuestionHistory(html(messages), 's', running);
    assert.equal(access(), null, '当前会话不能改写上一会话的渲染树');
    messages.dataset.renderSessionId = 's';
    assistant.dataset.sessionId = 'old-session';
    syncInlineQuestionHistory(html(messages), 's', running);
    assert.equal(assistant.dataset.assistantMessageId, undefined, '不能复用别的会话的占位');
    assistant.dataset.sessionId = 's';
    assistant.dataset.assistantMessageId = 'different-assistant';
    syncInlineQuestionHistory(html(messages), 's', running);
    assert.equal(assistant.dataset.assistantMessageId, 'different-assistant', '已绑定的气泡不能改属');
    delete assistant.dataset.assistantMessageId;
    syncInlineQuestionHistory(html(messages), 's', running);
    assert.equal(access()?.bubble, html(bubble), '运行快照修复重建后缺少身份的同会话气泡');
    withPanel(({ panel, setMount }) => {
      panel.receive('s', [request]);
      if (access()) setMount(bubble);
      panel.refreshMounts();
      assert.ok(bubble.querySelector('.user-input-card'));
      panel.receive('s', [{ ...request, status: 'expired' }]);
    });
    assert.equal(resolveInlineQuestionMount(html(messages), request)?.bubble, html(bubble));
    assert.equal(resolveInlineQuestionMount(html(messages), { ...request, assistantMessageId: 'unknown' }), null);

    const duplicate = new MountNode();
    duplicate.className = 'msg assistant';
    duplicate.dataset.assistantMessageId = 'assistant-a';
    messages.append(duplicate);
    assert.equal(resolveInlineQuestionMount(html(messages), request), null);
    duplicate.remove();

    const segment = createQuestionHistorySegment({
      mode: 'blocking', questionBatchId: request.requestId, status: 'answered',
      questions: [{ id: 'public', header: '', question: '保留文件吗？' },
        { id: 'secret', header: '', question: '口令？', isSecret: true }],
      answers: { public: { answers: ['保留'] }, secret: { answers: ['DO_NOT_RENDER'] } },
    });
    const terminal = { sessionId: 's', messages: [
      { role: 'assistant', messageId: 'assistant-other', segments: [segment] },
      { role: 'assistant', messageId: 'assistant-a', segments: [segment] },
    ] };
    syncInlineQuestionHistory(html(messages), 'old-session', terminal);
    assert.equal(bubble.children.length, 0);
    const preview = new MountNode();
    preview.dataset.questionBatchId = request.requestId;
    preview.dataset.questionStatus = 'answered-preview';
    bubble.append(preview);
    syncInlineQuestionHistory(html(messages), 's', terminal);
    const history = bubble.querySelector('[data-question-batch-id]');
    assert.ok(history);
    assert.equal(history.dataset.questionBatchId, request.requestId);
    assert.deepEqual(history.querySelectorAll('.user-input-history-answer').map(node => node.textContent), ['回答：保留', '已回答']);
    assert.equal(history.children.some(node => node.textContent.includes('DO_NOT_RENDER')), false);
    syncInlineQuestionHistory(html(messages), 's', terminal);
    assert.equal(bubble.children.length, 1);
  } finally {
    for (const [key, property] of previous) {
      if (property) Object.defineProperty(globalThis, key, property);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('收到原请求已回答的确认后，快照到达前也保留同气泡内的只读题面', () => {
  withPanel(({ panel, setMount }) => {
    const request = inputRequest({ assistantMessageId: 'assistant-A' });
    const bubble = new MountNode();
    setMount(bubble);
    panel.receive('s', [request]);
    panel.receive('s', [{ ...request, status: 'answered' }]);
    assert.equal(bubble.querySelector('.user-input-card'), undefined);
    const preview = bubble.querySelector('[data-question-batch-id]');
    assert.equal(preview?.dataset.questionStatus, 'answered-preview');
    assert.equal(preview?.querySelector('.user-input-history-answer')?.textContent, '已回答');
    assert.equal(preview?.querySelector('form'), undefined);
    panel.receive('s', [{ ...request, status: 'answered' }]);
    assert.equal(bubble.querySelectorAll('[data-question-batch-id]').length, 1);
  });
});
