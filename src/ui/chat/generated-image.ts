import { generatedImageUrl } from '../../shared/generated-images';
import { connectionState } from '../../state';
import type { ToolCallSegment } from './types';
import { chatImageCache, ImageExpiredError, type GeneratedImageAsset } from './generated-image-cache';
import { observeLazyImage, releaseDetachedImageViews, trackImageView } from './image-view-lifecycle';
import { GENERATED_IMAGE_META, resolveGeneratedImageError } from './session-image-descriptors';
import { createAuthImageLightboxItem, openSessionImageLightbox, registerChatImageHost } from './session-image-gallery';

/** 生图结果用认证请求读取缩略图，点开灯箱按需加载原图；不把 token 写入 src。 */
export function createGeneratedImageContent(tool: ToolCallSegment, options: {
  sessionId: string; token: string;
}): HTMLElement {
  const host = document.createElement('div');
  host.className = 'tool-call-content generated-image';
  if (tool.done === false) { host.textContent = '正在生成图片…'; return host; }
  const error = resolveGeneratedImageError(tool);
  if (error || tool.meta?.status === 'failed') { host.textContent = error || '图片生成失败'; return host; }
  if (!options.sessionId || !tool.id) { host.textContent = '缺少图片所属会话或工具身份'; return host; }

  const fullUrl = generatedImageUrl(options.sessionId, tool.id);
  const thumbUrl = `${fullUrl}?variant=thumb`;
  // 缩略图与灯箱原图统一实时读取最新 authToken，避免挂载期间切换/清空凭据后产生同卡双轨。
  const resolveToken = () => String(connectionState.authToken || '').trim();
  let released = false;
  let expired = false;
  let renderedThumbUrl: string | undefined;
  let currentTriggerEl: HTMLButtonElement | null = null;
  let activeLease: { release(): void } | null = null;
  let cancelObserve: (() => void) | null = null;

  const buildLightboxItem = () => {
    if (expired) return null;
    return createAuthImageLightboxItem({
      title: GENERATED_IMAGE_META.title,
      alt: GENERATED_IMAGE_META.alt,
      downloadName: GENERATED_IMAGE_META.downloadName(tool.id || ''),
      fullUrl,
      thumbUrl,
      getRenderedThumbUrl: () => renderedThumbUrl,
      getTriggerEl: () => currentTriggerEl,
    });
  };
  registerChatImageHost(host, buildLightboxItem);

  const cleanup = () => {
    released = true;
    cancelObserve?.();
    cancelObserve = null;
    activeLease?.release();
    activeLease = null;
  };
  trackImageView(host, cleanup);

  const renderPlaceholder = () => {
    const placeholder = document.createElement('div');
    placeholder.className = 'chat-image-placeholder';
    placeholder.textContent = '正在加载图片…';
    host.replaceChildren(placeholder);
  };

  const renderExpired = (message: string) => {
    expired = true;
    renderedThumbUrl = undefined;
    currentTriggerEl = null;
    const notice = document.createElement('div');
    notice.className = 'chat-image-expired';
    notice.textContent = message || '图片已超过 7 天保留期';
    host.replaceChildren(notice);
  };

  const renderError = (message: string) => {
    const box = document.createElement('div');
    box.className = 'chat-image-error';
    const text = document.createElement('span');
    text.textContent = message || '图片加载失败';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'chat-image-retry-btn';
    retry.textContent = '重试';
    retry.addEventListener('click', () => {
      if (!released) startLoad();
    });
    box.append(text, retry);
    host.replaceChildren(box);
  };

  const display = (asset: GeneratedImageAsset) => {
    renderedThumbUrl = asset.url;
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'chat-image-trigger';
    trigger.title = '点击查看大图';
    trigger.setAttribute('aria-label', '点击查看大图');
    currentTriggerEl = trigger;
    const image = document.createElement('img');
    image.src = asset.url;
    image.alt = 'Codex 生成的图片';
    image.decoding = 'async';
    image.onerror = () => {
      // 解码失败时先失效缓存条目，确保点击重试时真正重新拉取而非复用坏 Blob。
      renderedThumbUrl = undefined;
      currentTriggerEl = null;
      activeLease?.release();
      activeLease = null;
      const currentToken = resolveToken();
      if (currentToken) chatImageCache.invalidate(thumbUrl, currentToken);
      renderError('生成图片解码失败');
    };
    trigger.append(image);

    const openLightbox = () => {
      const item = buildLightboxItem();
      if (!item) return;
      openSessionImageLightbox(item, host);
    };
    trigger.addEventListener('click', openLightbox);

    const actions = document.createElement('div');
    actions.className = 'chat-image-actions';
    const viewBtn = document.createElement('button');
    viewBtn.type = 'button';
    viewBtn.className = 'chat-image-action-btn';
    viewBtn.textContent = '查看原图';
    viewBtn.addEventListener('click', openLightbox);
    actions.append(viewBtn);

    host.replaceChildren(trigger, actions);
  };

  const startLoad = () => {
    if (released) return;
    const currentToken = resolveToken();
    if (!currentToken) return;
    activeLease?.release();
    const lease = chatImageCache.acquire(thumbUrl, currentToken, { variant: 'thumb' });
    activeLease = lease;
    if (lease.image) {
      display(lease.image);
      return;
    }
    renderPlaceholder();
    void lease.ready.then((asset) => {
      if (!host.isConnected) { releaseDetachedImageViews(); return; }
      if (!released && activeLease === lease) display(asset);
    }).catch((reason) => {
      if (released || activeLease !== lease) return;
      if (reason instanceof DOMException && reason.name === 'AbortError') return;
      if (host.isConnected) {
        if (reason instanceof ImageExpiredError) renderExpired(reason.message);
        else renderError(reason instanceof Error ? reason.message : String(reason));
      }
      activeLease?.release();
      activeLease = null;
    });
  };

  // 内存已命中时同步挂图，不先闪占位框；未命中则挂占位框并走视口懒加载。
  const initialToken = resolveToken();
  if (initialToken && chatImageCache.peek(thumbUrl, initialToken)) {
    startLoad();
    return host;
  }
  renderPlaceholder();
  cancelObserve = observeLazyImage(host, startLoad);
  return host;
}
