import { connectionState } from '../../state';
import { renderAttachmentLabels } from './context';
import { chatImageCache, ImageExpiredError, type GeneratedImageAsset } from './generated-image-cache';
import { openImageLightbox } from './image-lightbox';
import { observeLazyImage, releaseDetachedImageViews, trackImageView } from './image-view-lifecycle';

interface MessageAttachment {
  id?: string;
  kind?: string;
  filename?: string;
  storageState?: string;
  expiresAt?: string | null;
}

function isAttachmentExpired(attachment: MessageAttachment): boolean {
  if (attachment.storageState === 'expired') return true;
  if (attachment.expiresAt) {
    const expiresAtMs = new Date(attachment.expiresAt).getTime();
    if (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now()) return true;
  }
  return false;
}

function createAttachmentLabel(name: string, expired: boolean): HTMLSpanElement {
  const label = document.createElement('span');
  label.className = 'msg-attachment-label';
  label.textContent = `图片: ${name}${expired ? '（已过期）' : ''}`;
  return label;
}

function createAttachmentThumbCard(attachment: MessageAttachment, token: string): HTMLElement {
  const id = String(attachment.id || '').trim();
  const name = String(attachment.filename || 'image');
  const card = document.createElement('div');
  card.className = 'msg-attachment-card';

  const fullUrl = `/api/attachments/${encodeURIComponent(id)}`;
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
  trackImageView(card, cleanup);

  const renderPlaceholder = () => {
    const placeholder = document.createElement('div');
    placeholder.className = 'msg-attachment-placeholder';
    placeholder.textContent = '加载中…';
    card.replaceChildren(placeholder);
  };

  const renderExpired = () => {
    card.classList.add('is-expired');
    card.replaceChildren(createAttachmentLabel(name, true));
  };

  const renderError = () => {
    const box = document.createElement('div');
    box.className = 'msg-attachment-error';
    const text = document.createElement('span');
    text.textContent = name;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'chat-image-retry-btn';
    retry.textContent = '重试';
    retry.addEventListener('click', () => {
      if (!released) startLoad();
    });
    box.append(text, retry);
    card.replaceChildren(box);
  };

  const display = (asset: GeneratedImageAsset) => {
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'msg-attachment-thumb-btn';
    trigger.title = `查看大图：${name}`;
    trigger.setAttribute('aria-label', `查看大图：${name}`);
    const img = document.createElement('img');
    img.className = 'msg-attachment-thumb-img';
    img.src = asset.url;
    img.alt = name;
    img.decoding = 'async';
    img.onerror = () => {
      // 解码失败先失效缓存，避免点击重试继续命中同一损坏 Blob。
      activeLease?.release();
      activeLease = null;
      chatImageCache.invalidate(thumbUrl, token);
      renderError();
    };
    trigger.appendChild(img);
    trigger.addEventListener('click', () => {
      openImageLightbox({
        title: name,
        alt: name,
        thumbUrl: asset.url,
        downloadName: name,
        loadFull: () => chatImageCache.acquire(fullUrl, token, { variant: 'full' }),
        triggerEl: trigger,
      });
    });
    card.replaceChildren(trigger);
  };

  const startLoad = () => {
    if (released) return;
    activeLease?.release();
    const lease = chatImageCache.acquire(thumbUrl, token, { variant: 'thumb' });
    activeLease = lease;
    if (lease.image) {
      display(lease.image);
      return;
    }
    renderPlaceholder();
    void lease.ready.then((asset) => {
      if (!card.isConnected) { releaseDetachedImageViews(); return; }
      if (!released && activeLease === lease) display(asset);
    }).catch((reason) => {
      if (released || activeLease !== lease) return;
      if (reason instanceof DOMException && reason.name === 'AbortError') return;
      if (card.isConnected) {
        if (reason instanceof ImageExpiredError) renderExpired();
        else renderError();
      }
      activeLease?.release();
      activeLease = null;
    });
  };

  if (chatImageCache.peek(thumbUrl, token)) {
    startLoad();
    return card;
  }
  renderPlaceholder();
  cancelObserve = observeLazyImage(card, startLoad);
  return card;
}

export function appendMessageAttachments(bubble: Element | null, attachments: unknown[] = []): void {
  if (!bubble || !Array.isArray(attachments) || attachments.length === 0) return;
  const token = String(connectionState.authToken || '').trim();
  const items = attachments as MessageAttachment[];
  const hasPreviewable = Boolean(token) && items.some((item) => item?.id && !isAttachmentExpired(item));
  if (!hasPreviewable) {
    bubble.insertAdjacentHTML('beforeend', renderAttachmentLabels(attachments));
    return;
  }
  const container = document.createElement('div');
  container.className = 'msg-attachments has-thumbs';
  for (const item of items) {
    if (item?.id && !isAttachmentExpired(item)) {
      container.appendChild(createAttachmentThumbCard(item, token));
    } else {
      container.appendChild(createAttachmentLabel(String(item?.filename || 'image'), isAttachmentExpired(item)));
    }
  }
  bubble.appendChild(container);
}
