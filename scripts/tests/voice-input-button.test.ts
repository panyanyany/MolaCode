import assert from 'node:assert/strict';
import test from 'node:test';

class FakeRecognition {
  lang = '';
  continuous = false;
  interimResults = false;
  maxAlternatives = 1;
  start() {}
  stop() {}
}

test('voice button accessible name follows recording state', async () => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { SpeechRecognition: FakeRecognition },
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { language: 'zh-CN' },
  });

  const { createVoiceInputController } = await import('../../src/ui/voice-input');
  const button = {
    disabled: false,
    hidden: false,
    classList: {
      toggle() {},
    },
    value: '',
    focus() {},
    setAttribute(name: string, value: string) {
      (this as any)[name] = value;
    },
    getAttribute(name: string) {
      return (this as any)[name] ?? null;
    },
  };
  const input = {
    value: '',
    focus() {},
  } as any;
  const controller = createVoiceInputController({
    input,
    button: button as any,
    autoResize: () => {},
    onInputUpdated: () => {},
    showToast: () => {},
  });

  controller.toggle();
  assert.equal(button.getAttribute('aria-label'), '停止语音输入');

  controller.toggle();
  assert.equal(button.getAttribute('aria-label'), '语音输入');
});
