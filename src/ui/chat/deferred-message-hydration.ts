import { getMessagesDiv } from './dom';
import { recordCompletionScrollStage } from './completion-scroll-debug';
import {
  countDeferredMessageRender,
  estimateDeferredMessageHeight,
  shouldDeferMessageRender,
} from './deferred-message-policy';
import { logRenderPerformanceDebug } from '../session-debug';
import { restoreProgressiveBottomAfterResize, updateScrollbar } from './scrollbar';
import type { ChatMessage } from './types';

/** 水合控制器依赖：完整 DOM 构建仍在渲染器，观察器和滚动修正集中在本模块。 */
export interface DeferredMessageHydrationDependencies {
  buildFullMessageElement: (message: ChatMessage) => HTMLElement;
  getContainer: () => HTMLElement | null;
  getSessionId: () => string | null;
}

export interface DeferredMessageRenderPlan {
  deferredCount: number;
  fallbackReason: 'observer_unavailable' | 'container_missing' | null;
}

/**
 * 管理旧消息占位的观察器生命周期。
 * 每轮重绘前 reset；同一轮内所有占位共享一个 IntersectionObserver。
 */
export class DeferredMessageHydrationController {
  private observer: IntersectionObserver | null = null;
  private readonly messageByElement = new WeakMap<HTMLElement, ChatMessage>();
  private readonly hydratedElements = new WeakSet<HTMLElement>();

  constructor(private readonly dependencies: DeferredMessageHydrationDependencies) {}

  /** 新一轮渲染前必须断开旧观察器，避免已脱离 DOM 的占位继续触发替换。 */
  reset(): void {
    this.observer?.disconnect();
    this.observer = null;
  }

  /** 输出渲染前的稳定计划值；统计必须与 create() 的 fallback 判定一致。 */
  getRenderPlan(messages: ChatMessage[]): DeferredMessageRenderPlan {
    if (typeof IntersectionObserver === 'undefined') {
      return { deferredCount: 0, fallbackReason: 'observer_unavailable' };
    }
    const deferredCount = countDeferredMessageRender(messages);
    if (deferredCount > 0 && !this.dependencies.getContainer()) {
      return { deferredCount: 0, fallbackReason: 'container_missing' };
    }
    return { deferredCount, fallbackReason: null };
  }

  /** 按策略返回完整消息或带稳定身份的轻量占位。 */
  create(message: ChatMessage, index: number, total: number): HTMLElement {
    if (!shouldDeferMessageRender({ index, total }) || typeof IntersectionObserver === 'undefined') {
      return this.dependencies.buildFullMessageElement(message);
    }
    const container = this.dependencies.getContainer();
    // 容器缺失时退回完整渲染；不能用无根观察器制造一个无法水合的空白历史。
    if (!container) return this.dependencies.buildFullMessageElement(message);

    this.ensureObserver(container);
    const identity = String(message.clientMessageId || message.timestamp || '').trim();
    const element = document.createElement('div');
    element.className = 'msg msg-deferred';
    if (identity) element.dataset.messageIdentity = identity;
    element.dataset.renderDeferred = 'true';

    const placeholder = document.createElement('div');
    placeholder.className = 'msg-render-placeholder';
    placeholder.style.setProperty('--deferred-message-height', `${estimateDeferredMessageHeight(message)}px`);
    placeholder.textContent = '历史消息占位，滚动到附近时加载完整内容';
    element.appendChild(placeholder);

    this.messageByElement.set(element, message);
    this.observer?.observe(element);
    return element;
  }

  /** 建立当前消息区专属观察器；不支持 IntersectionObserver 的环境不会到达这里。 */
  private ensureObserver(container: HTMLElement): void {
    if (this.observer) return;
    this.observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) this.hydrate(entry.target as HTMLElement);
      });
    }, { root: container, rootMargin: '320px 0px', threshold: 0 });
  }

  /** 将接近视口的占位替换成完整消息；上方占位替换后校正 scrollTop，避免阅读位置漂移。 */
  private hydrate(element: HTMLElement): void {
    if (this.hydratedElements.has(element) || !element.isConnected) return;
    const message = this.messageByElement.get(element);
    if (!message) return;
    this.hydratedElements.add(element);

    const container = getMessagesDiv();
    const oldRect = element.getBoundingClientRect();
    const containerRect = container?.getBoundingClientRect() || null;
    const wasAboveViewport = !!containerRect && oldRect.bottom <= containerRect.top + 1;
    const oldHeight = element.offsetHeight;
    const fullElement = this.dependencies.buildFullMessageElement(message);
    element.replaceWith(fullElement);
    const newHeight = fullElement.offsetHeight;
    const keptFollowing = container && restoreProgressiveBottomAfterResize(container, 'hydration');
    const adjustedScroll = !!container && !keptFollowing && wasAboveViewport;
    if (adjustedScroll) container.scrollTop += newHeight - oldHeight;
    updateScrollbar();
    const heightChange = newHeight - oldHeight;
    if (Math.abs(heightChange) >= 100) recordCompletionScrollStage(this.dependencies.getSessionId(), 'message-hydration',
      { heightChange, adjustedScroll }, true);
    logRenderPerformanceDebug('messages-render-deferred-hydrate', {
      sessionId: this.dependencies.getSessionId(),
      identity: String(message.clientMessageId || message.timestamp || ''),
      oldHeight,
      newHeight,
      adjustedScroll,
    });
  }
}
