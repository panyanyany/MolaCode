import assert from 'node:assert/strict';
import test from 'node:test';

import { createToastStackController } from '../../src/ui/toast-controller';

type PendingTimer = { id: number; handler: () => void; delay: number };
type FakeElement = {
  className: string;
  textContent: string;
  style: Record<string, string>;
  classList: {
    add(name: string): void;
    remove(name: string): void;
  };
  listeners: Map<string, () => void>;
  addEventListener(type: string, handler: () => void): void;
  remove(): void;
};

function createHarness() {
  const classes = new WeakMap<FakeElement, Set<string>>();
  const stackChildren: FakeElement[] = [];
  const stack = {
    appendChild(element: FakeElement) {
      stackChildren.push(element);
    },
  } as unknown as HTMLElement;
  const pending: PendingTimer[] = [];
  let nextTimerId = 1;
  let openedSessionId: string | null = null;

  const dom = {
    getStack: () => stack,
    createElement: () => {
      const classesForElement = new Set<string>();
      const listeners = new Map<string, () => void>();
      const element: FakeElement = {
        className: '',
        textContent: '',
        style: {},
        classList: {
          add: (name) => classesForElement.add(name),
          remove: (name) => classesForElement.delete(name),
        },
        listeners,
        addEventListener: (type, handler) => listeners.set(type, handler),
        remove: () => {
          const index = stackChildren.indexOf(element);
          if (index >= 0) stackChildren.splice(index, 1);
        },
      };
      classes.set(element, classesForElement);
      return element;
    },
  };
  const controller = createToastStackController({
    dom,
    timers: {
      setTimeoutFn: (handler, delay) => {
        const id = nextTimerId++;
        pending.push({ id, handler, delay });
        return id;
      },
      clearTimeoutFn: (timer) => {
        const index = pending.findIndex((item) => item.id === timer);
        if (index >= 0) pending.splice(index, 1);
      },
    },
    openSession: (sessionId) => {
      openedSessionId = sessionId;
    },
  });

  function classListOf(element: FakeElement): Set<string> {
    return classes.get(element)!;
  }
  function fireTimers(delay?: number) {
    for (const timer of [...pending]) {
      if (delay === undefined || timer.delay === delay) timer.handler();
    }
  }

  return { controller, stackChildren, pending, fireTimers, classListOf, openedSessionId: () => openedSessionId };
}

test('多个 toast 按到达顺序纵向并列并独立关闭', () => {
  const harness = createHarness();
  harness.controller.show('第一条');
  harness.controller.show('第二条');
  harness.controller.show('第三条');

  assert.deepEqual(harness.stackChildren.map((element) => element.textContent), ['第一条', '第二条', '第三条']);
  harness.fireTimers(10);
  assert.equal(harness.stackChildren.length, 3);
  assert.ok(harness.stackChildren.every((element) => harness.classListOf(element).has('show')));

  harness.fireTimers(5000);
  assert.ok(harness.stackChildren.every((element) => !harness.classListOf(element).has('show')));
  harness.fireTimers(300);
  assert.deepEqual(harness.stackChildren, []);
});

test('带会话的 toast 点击后跳转会话并关闭自己', () => {
  const harness = createHarness();
  harness.controller.show('后台任务已完成', 'session-a');
  const element = harness.stackChildren[0];

  element.listeners.get('click')?.();

  assert.equal(harness.openedSessionId(), 'session-a');
  assert.equal(harness.classListOf(element).has('show'), false);
});
