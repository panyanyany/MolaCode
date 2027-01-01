// 观察实际进入视口的节点，虚拟列表重新挂载时恢复刷新，空闲期间不扫描页面。
const renderers = new WeakMap<HTMLElement, () => string>();
const visible = new Set<HTMLElement>();
let observer: IntersectionObserver | undefined;
let timer: number | undefined;

/** 可见气泡共享一次调度，切回前台时立即重算。 */
function refreshClocks(): void {
  for (const node of visible) {
    if (!node.isConnected) visible.delete(node);
    else if (!document.hidden) {
      const text = renderers.get(node)?.();
      if (text !== undefined && node.textContent !== text) node.textContent = text;
    }
  }
  if (document.hidden || !visible.size) {
    if (timer !== undefined) window.clearInterval(timer);
    timer = undefined;
  } else if (timer === undefined) timer = window.setInterval(refreshClocks, 1000);
}

/** 终态和封存的分段必须解除旧流式对象的绑定。 */
export function bindReplyClock(node: HTMLElement, render: (() => string) | null): void {
  if (!render) {
    renderers.delete(node);
    observer?.unobserve(node);
    if (visible.delete(node)) refreshClocks();
    return;
  }
  if (typeof IntersectionObserver === 'undefined') return;
  if (!observer) {
    observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const target = entry.target as HTMLElement;
        if (entry.isIntersecting && renderers.has(target)) visible.add(target);
        else visible.delete(target);
      }
      refreshClocks();
    });
    document.addEventListener('visibilitychange', refreshClocks);
  }
  if (!renderers.has(node)) observer.observe(node);
  renderers.set(node, render);
}
