import assert from 'node:assert/strict';
import test from 'node:test';

class FakeControlElement {
  textContent = '';
  disabled = false;
  private readonly attributes = new Map<string, string>();

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
}

test('model picker button reuses custom model display labels', async () => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
      clear: () => storage.clear(),
    },
  });
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { protocol: 'http:', host: 'localhost' },
  });
  globalThis.document = {
    addEventListener() {},
    removeEventListener() {},
  } as any;

  const button = new FakeControlElement() as any;
  button.toggleAttribute = () => {};
  const label = new FakeControlElement() as any;
  const { bindModelPickerButton } = await import('../../src/ui/model-picker');
  bindModelPickerButton({
    button,
    labelEl: label,
    panel: null,
    sessionState: {
      currentSessionId: 'session-1',
      currentAgent: 'codex',
      currentModel: 'gpt-x',
    },
    selectedAgentProvider: () => 'codex',
    send: () => {},
    getModelConfig: () => ({
      customModels: ['gpt-x'],
      customModelLabels: { 'gpt-x': 'GLM X' },
    }),
    escapeHtml: (value: any) => String(value),
    showToast: () => {},
  });

  assert.equal(label.textContent, 'GLM X');
  assert.equal(button.getAttribute('aria-label'), '会话模型：GLM X');
});
