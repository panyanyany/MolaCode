/**
 * 聊天区图片卡片的共享生命周期管理：
 * - 单一 MutationObserver（带 wasConnected 守卫，防止尚未挂载的新节点被微任务误判脱离）；
 * - 单一 IntersectionObserver（rootMargin 300px 视口懒加载）。
 */

interface TrackedView {
  wasConnected: boolean;
  release: () => void;
}

const trackedViews = new Map<HTMLElement, TrackedView>();
const lazyCallbacks = new WeakMap<Element, () => void>();
let mutationObserver: MutationObserver | undefined;
let intersectionObserver: IntersectionObserver | undefined;

export function releaseDetachedImageViews(): void {
  for (const [element, entry] of trackedViews) {
    if (element.isConnected) {
      entry.wasConnected = true;
      continue;
    }
    // 尚未插入 DOM 的构建中节点不提前释放，仅释放“曾挂载后脱离”的视图。
    if (!entry.wasConnected) continue;
    entry.release();
    trackedViews.delete(element);
  }
  if (!trackedViews.size) {
    mutationObserver?.disconnect();
    mutationObserver = undefined;
  }
}

/** 注册图片卡片卸载清理回调；全局共享单个 MutationObserver，避免重复监听整个 document.body。 */
export function trackImageView(element: HTMLElement, release: () => void): void {
  trackedViews.set(element, { wasConnected: element.isConnected, release });
  if (!mutationObserver && typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.body) {
    mutationObserver = new MutationObserver(releaseDetachedImageViews);
    const root = document.getElementById('messages') || document.body;
    mutationObserver.observe(root, { childList: true, subtree: true });
  }
}

/** 视口懒加载观察器：进入或接近视口 300px 时触发实际加载，减少长会话移动端并发压力。 */
export function observeLazyImage(element: Element, onVisible: () => void): () => void {
  if (typeof IntersectionObserver !== 'function') {
    onVisible();
    return () => {};
  }
  intersectionObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const callback = lazyCallbacks.get(entry.target);
      if (!callback) continue;
      lazyCallbacks.delete(entry.target);
      intersectionObserver?.unobserve(entry.target);
      callback();
    }
  }, { rootMargin: '300px 0px' });
  lazyCallbacks.set(element, onVisible);
  intersectionObserver.observe(element);
  return () => {
    lazyCallbacks.delete(element);
    intersectionObserver?.unobserve(element);
  };
}
