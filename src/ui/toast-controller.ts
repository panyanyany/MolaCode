/**
 * Toast 堆栈控制器：每个 toast 独立计时，按插入顺序纵向并列显示。
 * 错误示范：不要让一个 activeToast 独占队列；否则多个通知会在同一位置轮播覆盖。
 */
type ToastElement = HTMLElement;

type ActiveToast<TToast extends ToastElement> = {
  element: TToast;
  hideTimer: unknown;
  removeTimer: unknown;
};

export type ToastStackDom = {
  getStack(): HTMLElement;
  createElement(tag: 'div'): HTMLElement;
};

export type ToastStackTimers = {
  setTimeoutFn(handler: () => void, timeoutMs: number): unknown;
  clearTimeoutFn(timer: unknown): void;
};

export type ToastStackOptions = {
  dom: ToastStackDom;
  timers: ToastStackTimers;
  durationMs?: number;
  removeDelayMs?: number;
  openSession?: (sessionId: string) => void;
};

export type ToastStackController = {
  show(text: string, sessionId?: string | null): void;
};

export function createToastStackController(options: ToastStackOptions): ToastStackController {
  const durationMs = options.durationMs ?? 5000;
  const removeDelayMs = options.removeDelayMs ?? 300;
  const activeToasts = new Set<ActiveToast<HTMLElement>>();

  function closeToast(state: ActiveToast<HTMLElement>): void {
    // removeTimer 阶段可能再次触发点击；只能收尾还没移除的 toast。
    if (!activeToasts.has(state)) return;
    options.timers.clearTimeoutFn(state.hideTimer);
    state.element.classList.remove('show');
    state.removeTimer = options.timers.setTimeoutFn(() => {
      state.element.remove();
      activeToasts.delete(state);
    }, removeDelayMs);
  }

  return {
    show(text, sessionId) {
      const message = String(text || '').trim();
      if (!message) return;

      const element = options.dom.createElement('div');
      element.className = 'toast-notification';
      element.textContent = message;
      if (sessionId && options.openSession) {
        element.style.cursor = 'pointer';
        element.addEventListener('click', () => {
          options.openSession?.(sessionId);
          const state = Array.from(activeToasts).find((item) => item.element === element);
          if (state) closeToast(state);
        });
      }

      options.dom.getStack().appendChild(element);
      options.timers.setTimeoutFn(() => element.classList.add('show'), 10);
      const state: ActiveToast<HTMLElement> = {
        element,
        hideTimer: options.timers.setTimeoutFn(() => closeToast(state), durationMs),
        removeTimer: null,
      };
      activeToasts.add(state);
    },
  };
}
