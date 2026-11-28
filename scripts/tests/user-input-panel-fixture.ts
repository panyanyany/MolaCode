import { createUserInputPanel } from '../../src/ui/user-input-panel';
import { userInputRequestSchema, type UserInputRequest } from '../../src/shared/user-input';

/** 只模拟浏览器 DOM 边界，卡片表单、面板生命周期与事件处理使用真实实现。 */
export class PanelNode {
  children: PanelNode[] = []; hidden = false; className = ''; textContent = ''; dataset: Record<string, string> = {};
  value = ''; type = ''; name = ''; checked = false; disabled = false; open = false;
  listeners = new Map<string, (event: any) => void>();
  append(...nodes: PanelNode[]) { this.children.push(...nodes); }
  replaceChildren() { this.children = []; }
  setAttribute() {}
  addEventListener(name: string, fn: (event: any) => void) { this.listeners.set(name, fn); }
  querySelector(selector: string): PanelNode | undefined { return this.querySelectorAll(selector)[0]; }
  querySelectorAll(selector: string): PanelNode[] {
    const found: PanelNode[] = [];
    for (const child of this.children) {
      if (selector.startsWith('.') ? child.className === selector.slice(1)
        : selector === 'input[type="radio"]' ? child.type === 'radio' : child.tag === selector) found.push(child);
      found.push(...child.querySelectorAll(selector));
    }
    return found;
  }
  constructor(readonly tag = 'div') {}
}

type NativeRequest = Extract<UserInputRequest, { replyMode?: 'native' }>;
export function inputRequest(overrides?: Partial<NativeRequest>): NativeRequest;
export function inputRequest(overrides: Partial<UserInputRequest>): UserInputRequest;
export function inputRequest(overrides: Partial<UserInputRequest> = {}): UserInputRequest {
  return userInputRequestSchema.parse({ requestId: 'request-1', sessionId: 's', threadId: 'thread', turnId: 'turn', itemId: 'item',
    replyMode: 'native', isBlocking: true, status: 'pending', createdAt: '2026-11-15T00:00:00.000Z',
    questions: [{ id: 'q', header: '选择', question: '选择方案？' }], ...overrides });
}

export function panelHarness() {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true,
    value: { createElement: (tag: string) => new PanelNode(tag) } });
  const diagnostics: { event: string; details: Record<string, unknown> }[] = [];
  const root = new PanelNode(); const sent: Record<string, unknown>[] = [];
  const panel = createUserInputPanel({ root: root as unknown as HTMLElement,
    diagnose: (event, details) => diagnostics.push({ event, details }),
    send: value => { sent.push(value); return true; } });
  panel.activate('s'); panel.connection(true);
  return { root, panel, sent, diagnostics,
    cards: () => root.querySelectorAll('.user-input-card'),
    free: () => root.querySelector('.user-input-free')!,
    type(value: string) { const input = root.querySelector('.user-input-free')!; input.value = value; input.listeners.get('input')!({}); },
    submit() { root.querySelector('.user-input-form')!.listeners.get('submit')!({ preventDefault() {} }); },
    cleanup() {
      if (previous) Object.defineProperty(globalThis, 'document', previous); else Reflect.deleteProperty(globalThis, 'document');
    },
  };
}
