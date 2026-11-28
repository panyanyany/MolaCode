import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatOutlineController, resolveOutlineFocusIndex } from '../../src/ui/chat-outline';

test('resolveOutlineFocusIndex: 空列表返回 -1', () => {
  assert.equal(resolveOutlineFocusIndex({
    scrollTop: 0,
    scrollHeight: 500,
    clientHeight: 500,
    containerTop: 0,
    containerHeight: 500,
    itemTops: [],
  }), -1);
});

test('resolveOutlineFocusIndex: 聊天区贴底时默认聚焦最新一条用户消息', () => {
  assert.equal(resolveOutlineFocusIndex({
    scrollTop: 1960,
    scrollHeight: 2500,
    clientHeight: 500,
    containerTop: 100,
    containerHeight: 500,
    itemTops: [-1800, -1200, -600, 120, 460],
  }), 4);
});

test('resolveOutlineFocusIndex: 正在回看历史时定位到当前视口对应的用户消息', () => {
  assert.equal(resolveOutlineFocusIndex({
    scrollTop: 800,
    scrollHeight: 2500,
    clientHeight: 500,
    containerTop: 100,
    containerHeight: 500,
    // anchorY = 100 + 500 * 0.45 = 325；第 3 条（索引 2，top=260）是最接近视口上部的当前消息
    itemTops: [-700, -200, 260, 720, 1400],
  }), 2);
});

test('createChatOutlineController: 打开时扣除标题栏偏移且 refresh 保持原滚动位置', () => {
  const listeners: Record<string, Array<(e: any) => void>> = {};
  const createStubEl = (tag = 'div') => {
    const el: any = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      hidden: false,
      textContent: '',
      title: '',
      dataset: {},
      attributes: {} as Record<string, string>,
      children: [] as any[],
      scrollTop: 0,
      scrollHeight: 600,
      clientHeight: 200,
      offsetTop: 0,
      offsetHeight: 30,
      offsetParent: null,
      setAttribute(k: string, v: string) { this.attributes[k] = v; },
      getAttribute(k: string) { return this.attributes[k]; },
      appendChild(child: any) { this.children.push(child); return child; },
      append(...nodes: any[]) { this.children.push(...nodes); },
      addEventListener(type: string, fn: any) {
        listeners[type] = listeners[type] || [];
        listeners[type].push(fn);
      },
      insertAdjacentElement() {},
      contains() { return false; },
      querySelector(sel: string) {
        if (sel === '.chat-outline-list') return this.children.find((c: any) => c.className === 'chat-outline-list') || null;
        return null;
      },
      querySelectorAll(sel: string) {
        if (sel === '.chat-outline-item') {
          const rows = this.children.filter((c: any) => String(c.className).includes('chat-outline-item'));
          // 模拟外层 panel 为 offsetParent，标题栏占 40px，每条 30px
          rows.forEach((row: any, idx: number) => {
            row.offsetTop = 40 + idx * 30;
            row.offsetHeight = 30;
            row.offsetParent = panelEl;
          });
          this.offsetTop = 40;
          this.clientHeight = 120;
          this.scrollHeight = 400;
          return rows;
        }
        return [];
      },
      set innerHTML(_v: string) { this.children = []; },
    };
    return el;
  };

  let panelEl: any = null;
  const origDocument = (globalThis as any).document;
  const origMutationObserver = (globalThis as any).MutationObserver;
  const origRaf = (globalThis as any).requestAnimationFrame;
  const origCancelRaf = (globalThis as any).cancelAnimationFrame;

  (globalThis as any).document = {
    createElement(tag: string) {
      const node = createStubEl(tag);
      if (!panelEl && tag === 'div') panelEl = node;
      return node;
    },
    addEventListener() {},
  };
  (globalThis as any).MutationObserver = class { observe() {} disconnect() {} };
  (globalThis as any).requestAnimationFrame = (fn: () => void) => { fn(); return 1; };
  (globalThis as any).cancelAnimationFrame = () => {};

  try {
    const button = createStubEl('button');
    let buttonClickHandler: ((e: any) => void) | null = null;
    button.addEventListener = (type: string, fn: any) => { if (type === 'click') buttonClickHandler = fn; };

    const userMsgNodes = [0, 1, 2, 3, 4].map((idx) => ({
      dataset: { outlineText: `消息 ${idx + 1}`, messageIdentity: `m-${idx}` },
      getBoundingClientRect: () => ({ top: idx <= 2 ? 120 + idx * 60 : 600 + idx * 60 }),
    }));
    const messages: any = {
      scrollTop: 500,
      scrollHeight: 2000,
      clientHeight: 500,
      getBoundingClientRect: () => ({ top: 100, height: 500 }),
      querySelectorAll: () => userMsgNodes,
    };

    const controller = createChatOutlineController({ button, messages });
    buttonClickHandler?.({ stopPropagation() {} });
    const listAfterOpen = panelEl.querySelector('.chat-outline-list');
    // 索引 2：rowTopInList = (40 + 60) - 40 = 60；targetTop = 60 - (120 - 30)/2 = 15
    assert.equal(listAfterOpen.scrollTop, 15);

    // 模拟用户手动滚动列表后外部触发 refresh()，必须保留 scrollTop=92 而非跳回 0
    listAfterOpen.scrollTop = 92;
    controller.refresh();
    const listAfterRefresh = panelEl.querySelector('.chat-outline-list');
    assert.equal(listAfterRefresh.scrollTop, 92);
  } finally {
    (globalThis as any).document = origDocument;
    (globalThis as any).MutationObserver = origMutationObserver;
    (globalThis as any).requestAnimationFrame = origRaf;
    (globalThis as any).cancelAnimationFrame = origCancelRaf;
  }
});
