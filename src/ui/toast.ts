// === Toast & Browser Notification ===

import { createToastStackController } from './toast-controller';

// 依赖注入：点击 toast 时跳转 session（避免与 session 模块循环引���）
let _openSession: ((id: string) => void) | null = null;
export function setToastSessionOpener(fn: (id: string) => void): void {
  _openSession = fn;
}

const toastStackController = createToastStackController({
  dom: {
    getStack: () => {
      const existing = document.getElementById('toast-stack');
      if (existing) return existing;
      // 兜底旧缓存页面：静态 HTML 缺少容器时先补建，避免多个 toast 直接重叠。
      const stack = document.createElement('div');
      stack.id = 'toast-stack';
      stack.className = 'toast-stack';
      stack.setAttribute('aria-label', '系统通知');
      document.body.appendChild(stack);
      return stack;
    },
    createElement: (tag) => document.createElement(tag),
  },
  timers: {
    setTimeoutFn: (handler, timeoutMs) => globalThis.setTimeout(handler, timeoutMs),
    clearTimeoutFn: (timer) => globalThis.clearTimeout(timer as Parameters<typeof globalThis.clearTimeout>[0]),
  },
  openSession: (sessionId) => _openSession?.(sessionId),
});

export function showToast(text: string, sessionId?: string | null): void {
  toastStackController.show(text, sessionId);
}

/** 通过 Service Worker 发送系统通知（任务完成时调用） */
export function showBrowserNotification(title: string, options: {
  status?: string;
  error?: string | null;
  projectName?: string;
  durationMs?: number | null;
} = {}): void {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.ready.then((reg) => {
      const failed = options.status === 'failed';
      const durationMinutes = Number.isFinite(options.durationMs)
        ? Math.max(0, Math.round(Number(options.durationMs) / 60000))
        : null;
      const opts: NotificationOptions & { renotify?: boolean } = {
        body: failed
          ? `任务失败：${options.projectName || '未分组'} > ${title || '未命名会话'} (${durationMinutes === null ? '未知' : `${durationMinutes}分钟`})${options.error ? `\n错误：${String(options.error).slice(0, 160)}` : ''}`
          : `任务完成：${options.projectName || '未分组'} > ${title || '未命名会话'} (${durationMinutes === null ? '未知' : `${durationMinutes}分钟`})`,
        tag: 'webcoding-task',
        renotify: true,
      };
      reg.showNotification(failed ? 'Webcoding 失败' : 'Webcoding', opts);
    }).catch((error) => {
      console.warn('[notify] failed to show notification', error);
    });
  }
}

/** 请求系统通知权限（首次登录时调用） */
export function requestNotificationPermission(): void {
  if ('Notification' in window && Notification.permission === 'default') {
    const result = Notification.requestPermission();
    if (result && typeof result.catch === 'function') {
      result.catch((error) => {
        console.warn('[notify] request permission failed', error);
      });
    }
  }
}
