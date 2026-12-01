import { generatedImageUrl } from '../../shared/generated-images';
import type { ToolCallSegment } from './types';
import { chatImageCache, ImageExpiredError, type GeneratedImageAsset } from './generated-image-cache';
import { openImageLightbox } from './image-lightbox';
import { observeLazyImage, releaseDetachedImageViews, trackImageView } from './image-view-lifecycle';

/** 生图结果用认证请求读取缩略图，点开灯箱按需加载原图；不把 token 写入 src。 */
export function createGeneratedImageContent(tool: ToolCallSegment, options: {
  sessionId: string; token: string;
}): HTMLElement {
  const host = document.createElement('div');
  host.className = 'tool-call-content generated-image';
  if (tool.done === false) { host.textContent = '正在生成图片…'; return host; }
  let error: string | undefined;
  // 历史 __truncated 结果没有可用正文，但可按会话/工具身份读取原生保存的 PNG。
  if (typeof tool.result === 'string' && tool.result.startsWith('{')) {
    try { const result = JSON.parse(tool.result); if (typeof result.imageError === 'string') error = result.imageError; }
    catch { /* 历史普通工具文本不一定是完整 JSON；不把它作为图片地址使用。 */ }
  }
  if (error || tool.meta?.status === 'failed') { host.textContent = error || '图片生成失败'; return host; }
  if (!options.sessionId || !tool.id) { host.textContent = '缺少图片所属会话或工具身份'; return host; }

  const fullUrl = generatedImageUrl(options.sessionId, tool.id);
  const thumbUrl = `${fullUrl}?variant=thumb`;
  let released = false;
  let activeLease: { release(): void } | null = null;
  let cancelObserve: (() => void) | null = null;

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
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'chat-image-trigger';
    trigger.title = '点击查看大图';
    trigger.setAttribute('aria-label', '点击查看大图');
    const image = document.createElement('img');
    image.src = asset.url;
    image.alt = 'Codex 生成的图片';
    image.decoding = 'async';
    image.onerror = () => {
      // 解码失败时先失效缓存条目，确保点击重试时真正重新拉取而非复用坏 Blob。
      activeLease?.release();
      activeLease = null;
      chatImageCache.invalidate(thumbUrl, options.token);
      renderError('生成图片解码失败');
    };
    trigger.append(image);

    const openLightbox = () => {
      openImageLightbox({
        title: '生成的图片',
        alt: 'Codex 生成的图片',
        thumbUrl: asset.url,
        downloadName: `codex-${tool.id}`,
        loadFull: () => chatImageCache.acquire(fullUrl, options.token, { variant: 'full' }),
        triggerEl: trigger,
      });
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
    activeLease?.release();
    const lease = chatImageCache.acquire(thumbUrl, options.token, { variant: 'thumb' });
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
  if (chatImageCache.peek(thumbUrl, options.token)) {
    startLoad();
    return host;
  }
  renderPlaceholder();
  cancelObserve = observeLazyImage(host, startLoad);
  return host;
}
