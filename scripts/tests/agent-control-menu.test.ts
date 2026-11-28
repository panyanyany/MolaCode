import assert from 'node:assert/strict';
import test from 'node:test';

type Listener = (event: any) => void;

class FakeClassList {
  private readonly values = new Set<string>();

  constructor(className = '') {
    className.split(/\s+/).filter(Boolean).forEach((value) => this.values.add(value));
  }

  contains(value: string) {
    return this.values.has(value);
  }
}

class FakeElement {
  tagName: string;
  dataset: Record<string, string> = {};
  hidden = false;
  textContent = '';
  classList = new FakeClassList();
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  focused = false;
  private readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, Listener[]>();
  private html = '';

  constructor(tagName = 'div') {
    this.tagName = tagName.toUpperCase();
  }

  set innerHTML(value: string) {
    this.html = value;
    this.children = [];
    const buttonPattern = /<button[^>]*class="([^"]*)"[^>]*(data-agent-control-agent|data-agent-control-mode)="([^"]+)"[^>]*>([\s\S]*?)<\/button>/g;
    let match: RegExpExecArray | null;
    while ((match = buttonPattern.exec(value))) {
      const child = new FakeElement('button');
      child.classList = new FakeClassList(match[1]);
      child.textContent = match[4].trim();
      child.parent = this;
      if (match[2] === 'data-agent-control-agent') child.dataset.agentControlAgent = match[3];
      if (match[2] === 'data-agent-control-mode') child.dataset.agentControlMode = match[3];
      this.children.push(child);
    }
  }

  get innerHTML() {
    return this.html;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, listener: Listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  dispatch(type: string, event: Record<string, unknown> = {}) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ target: this, stopPropagation() {}, ...event });
    }
  }

  closest(selector: string) {
    if (selector === 'button' && this.tagName === 'BUTTON') return this;
    return this.parent?.closest(selector) ?? null;
  }

  contains(target: FakeElement) {
    for (let current: FakeElement | null = target; current; current = current.parent) {
      if (current === this) return true;
    }
    return false;
  }

  focus() {
    this.focused = true;
  }
}

class FakeDocument extends FakeElement {}

function installFakeDom() {
  const fakeDocument = new FakeDocument('document');
  globalThis.document = fakeDocument as unknown as Document;
  globalThis.HTMLElement = FakeElement as unknown as typeof HTMLElement;
  globalThis.Node = FakeElement as unknown as typeof Node;
  return fakeDocument;
}

async function loadAgentControlMenu() {
  globalThis.location ||= { protocol: 'http:', host: 'localhost' } as Location;
  return import('../../src/ui/agent-control-menu');
}

test('agent control menu keeps existing agent order and labels', async () => {
  const { getAgentControlAgentOptions } = await loadAgentControlMenu();
  assert.deepEqual(getAgentControlAgentOptions(), [
    { value: 'claude', label: 'Claude' },
    { value: 'codex', label: 'Codex' },
    { value: 'opencode', label: 'OpenCode' },
    { value: 'agy', label: 'Antigravity' },
    { value: 'genericagent', label: 'GenericAgent' },
    { value: 'hermes', label: 'Hermes' },
    { value: 'relay', label: '中转沙箱' },
  ]);
});

test('agent control menu keeps existing mode order and labels', async () => {
  const { getAgentControlModeOptions } = await loadAgentControlMenu();
  assert.deepEqual(getAgentControlModeOptions(), [
    { value: 'yolo', label: 'YOLO' },
    { value: 'default', label: '默认' },
    { value: 'plan', label: 'Plan' },
  ]);
});

test('agent control menu toggles and highlights current values', async () => {
  installFakeDom();
  const { setupAgentControlMenu } = await loadAgentControlMenu();
  const button = new FakeElement('button');
  const menu = new FakeElement('div');

  setupAgentControlMenu({
    button: button as unknown as HTMLElement,
    menu: menu as unknown as HTMLElement,
    getSelectedAgent: () => 'codex',
    getCurrentMode: () => 'plan',
    onAgentSelect: () => {},
    onModeSelect: () => {},
  });

  assert.equal(menu.hidden, true);
  assert.equal(button.getAttribute('aria-expanded'), 'false');

  button.dispatch('click');

  assert.equal(menu.hidden, false);
  assert.equal(button.textContent, 'Agent');
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(menu.children.filter((child) => child.classList.contains('active')).map((child) => child.textContent), ['Codex', 'Plan']);
});

test('agent control menu closes on outside click and Escape', async () => {
  const fakeDocument = installFakeDom();
  const { setupAgentControlMenu } = await loadAgentControlMenu();
  const button = new FakeElement('button');
  const menu = new FakeElement('div');
  setupAgentControlMenu({
    button: button as unknown as HTMLElement,
    menu: menu as unknown as HTMLElement,
    getSelectedAgent: () => 'claude',
    getCurrentMode: () => 'yolo',
    onAgentSelect: () => {},
    onModeSelect: () => {},
  });

  button.dispatch('click');
  fakeDocument.dispatch('click', { target: new FakeElement('div') });
  assert.equal(menu.hidden, true);
  assert.equal(button.getAttribute('aria-expanded'), 'false');

  button.dispatch('click');
  fakeDocument.dispatch('keydown', { key: 'Escape' });
  assert.equal(menu.hidden, true);
  assert.equal(button.focused, true);
});

test('agent control menu selects an item and closes', async () => {
  installFakeDom();
  const { setupAgentControlMenu } = await loadAgentControlMenu();
  const button = new FakeElement('button');
  const menu = new FakeElement('div');
  let selectedAgent = '';

  setupAgentControlMenu({
    button: button as unknown as HTMLElement,
    menu: menu as unknown as HTMLElement,
    getSelectedAgent: () => 'claude',
    getCurrentMode: () => 'default',
    onAgentSelect: (agent) => { selectedAgent = agent; },
    onModeSelect: () => {},
  });

  button.dispatch('click');
  const opencodeButton = menu.children.find((child) => child.dataset.agentControlAgent === 'opencode');
  assert.ok(opencodeButton);
  menu.dispatch('click', { target: opencodeButton });

  assert.equal(selectedAgent, 'opencode');
  assert.equal(menu.hidden, true);
  assert.equal(button.getAttribute('aria-expanded'), 'false');
});
