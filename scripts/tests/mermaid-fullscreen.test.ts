import assert from 'node:assert/strict';
import test from 'node:test';
import { openMermaidFullscreen } from '../../src/ui/chat/mermaid-fullscreen';

// 原生 dialog 行为在浏览器验证；此处锁定副本缩放、关闭清理与原图不受影响的规则。
for (const naturalWidth of [1000, 10000, 50]) test(`全屏宽度 ${naturalWidth}：适应、连续缩放、关闭与原图隔离`, () => {
  const listeners = new Map<string, (event?: any) => void>();
  const original = { viewBox: { baseVal: { width: naturalWidth } }, cloneNode: () => clone };
  const clone = { style: {} as Record<string, string> };
  let focused = false;
  let removed = false;
  let opened = false;
  const dialog = {
    className: '', innerHTML: '', setAttribute() {}, appendChild() {},
    addEventListener: (event: string, handler: () => void) => listeners.set(event, handler),
    showModal: () => { opened = true; },
    close: () => listeners.get('close')?.(),
    remove: () => { removed = true; },
  };
  const viewport = { className: '', clientWidth: 432, appendChild() {} };
  const host = { className: '', style: {}, attachShadow: () => ({ append() {} }) };
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try {
    let divIndex = 0;
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {
      querySelector: () => null,
      createElement: (tag: string) => tag === 'dialog' ? dialog : tag === 'style' ? {} : divIndex++ === 0 ? viewport : host,
      body: { appendChild() {} },
    } });
    const button = {
      isConnected: true, focus: () => { focused = true; },
      closest: () => ({ querySelector: () => ({ shadowRoot: { querySelector: () => original } }) }),
    };
    openMermaidFullscreen(button as any);
    assert.equal(opened, true);
    assert.ok(Math.abs(Number.parseFloat(clone.style.width) - Math.min(naturalWidth, 400)) < 1e-8);
    // 初始不放大小图；显式适应后仍应允许连续放大、缩小。
    const click = (action: string) => listeners.get('click')?.({ target: { closest: () => ({ dataset: { action } }) } });
    click('fit');
    click('in');
    assert.ok(Math.abs(Number.parseFloat(clone.style.width) - 500) < 1e-8);
    click('out');
    assert.ok(Math.abs(Number.parseFloat(clone.style.width) - 400) < 1e-8);
    click('fit');
    assert.ok(Math.abs(Number.parseFloat(clone.style.width) - 400) < 1e-8);
    assert.equal(original.viewBox.baseVal.width, naturalWidth);
    click('close');
    assert.equal(removed, true);
    assert.equal(focused, true);
  } finally {
    if (oldDocument) Object.defineProperty(globalThis, 'document', oldDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});
