import assert from 'node:assert/strict';
import test from 'node:test';

import { createToastStackController } from '../../src/ui/toast-controller';
import { createFrontendTrafficHarness } from '../replay/session-traffic-frontend';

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
    contains(element: FakeElement) {
      return stackChildren.includes(element);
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

test('相同文案的活跃 toast 去重并重置自动隐藏计时，不同文案仍并列显示', () => {
  const harness = createHarness();
  harness.controller.show('连接已断开，正在重连…');
  harness.controller.show('连接已断开，正在重连…');
  harness.controller.show('连接已断开，正在重连…');
  harness.controller.show('后台任务已完成', 'session-a');

  assert.deepEqual(
    harness.stackChildren.map((element) => element.textContent),
    ['连接已断开，正在重连…', '后台任务已完成'],
  );
  // 重复触发时清除了旧的 5000ms 计时器，当前每条活跃 toast 仅保留一个 5000ms 隐藏计时器。
  assert.equal(harness.pending.filter((timer) => timer.delay === 5000).length, 2);
});

test('相同文案但不同 sessionId 不合并，closing 退场阶段可重入展示新 toast', () => {
  const harness = createHarness();
  harness.controller.show('后台任务已完成', 'session-a');
  harness.controller.show('后台任务已完成', 'session-b');
  assert.equal(harness.stackChildren.length, 2);

  // 触发 5000ms 进入 closing 退场阶段（此时尚未执行 300ms remove）
  harness.fireTimers(5000);
  harness.controller.show('后台任务已完成', 'session-a');
  assert.equal(harness.stackChildren.length, 3);
});

test('外部移除 DOM 中的 toast 后清理计时器并允许重新展示同文案', () => {
  const harness = createHarness();
  harness.controller.show('连接已断开，正在重连…');
  // 进入 closing 阶段以挂起 removeTimer，再模拟外部清空容器
  harness.fireTimers(5000);
  const removeTimersBefore = harness.pending.filter((timer) => timer.delay === 300).length;
  assert.equal(removeTimersBefore, 1);

  harness.stackChildren.length = 0;
  harness.controller.show('连接已断开，正在重连…');

  assert.equal(harness.stackChildren.length, 1);
  // 旧脱离条目的 removeTimer 已被清理，不会悬空等待 300ms。
  assert.equal(harness.pending.filter((timer) => timer.delay === 300).length, 0);
});

test('shouldToastOnSendSkip 静默后台同步帧并保留用户主动操作提示', async () => {
  await createFrontendTrafficHarness();
  const { shouldToastOnSendSkip } = await import('../../src/ws/connection');
  for (const type of ['focus_session', 'load_session', 'preload_session', 'list_sessions', 'session_event_ack', 'ping', 'auth', 'get_projects_git_status']) {
    assert.equal(shouldToastOnSendSkip({ type }), false, `${type} 断连跳过应静默`);
  }
  assert.equal(shouldToastOnSendSkip({ type: 'chat' }), true);
  assert.equal(shouldToastOnSendSkip({ type: 'abort' }), true);
  assert.equal(shouldToastOnSendSkip({}), true);
  assert.equal(shouldToastOnSendSkip(null), true);
});
