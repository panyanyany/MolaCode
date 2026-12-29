import { connectionState } from '../../state';
import { showToast } from '../toast';
import { renderAttachmentLabels } from './context';
import { chatImageCache, ImageExpiredError, type GeneratedImageAsset } from './generated-image-cache';
import { observeLazyImage, releaseDetachedImageViews, trackImageView } from './image-view-lifecycle';
import {
  attachmentImageUrl,
  isAttachmentExpired,
  isImageAttachment,
  type MessageAttachment,
} from './session-image-descriptors';
import { createAuthImageLightboxItem, openSessionImageLightbox, registerChatImageHost } from './session-image-gallery';

function formatAttachmentBytes(size: number | undefined): string {
  const bytes = Number(size || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function extractFileBadge(filename: string): string {
  const match = String(filename || '').match(/\.([a-z0-9]{1,6})$/i);
  return match ? match[1].toUpperCase() : 'FILE';
}

function createAttachmentLabel(name: string, expired: boolean, isFile: boolean): HTMLSpanElement {
  const label = document.createElement('span');
  label.className = 'msg-attachment-label';
  const prefix = isFile ? '文件' : '图片';
  label.textContent = `${prefix}: ${name}${expired ? '（已过期）' : ''}`;
  return label;
}

function createAttachmentFileCard(attachment: MessageAttachment): HTMLElement {
  const id = String(attachment.id || '').trim();
  const name = String(attachment.filename || 'file');
  const sizeLabel = formatAttachmentBytes(attachment.size);
  const card = document.createElement('div');
  card.className = 'msg-attachment-card msg-attachment-file-wrap';

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'msg-attachment-file-card';
  button.title = `下载文件：${name}`;
  button.setAttribute('aria-label', `下载文件：${name}`);

  const badge = document.createElement('span');
  badge.className = 'msg-attachment-file-badge';
  badge.textContent = extractFileBadge(name);

  const info = document.createElement('span');
  info.className = 'msg-attachment-file-info';
  const nameEl = document.createElement('span');
  nameEl.className = 'msg-attachment-file-name';
  nameEl.textContent = name;
  const metaEl = document.createElement('span');
  metaEl.className = 'msg-attachment-file-meta';
  metaEl.textContent = sizeLabel ? `${sizeLabel} · 点击下载` : '点击下载';
  info.appendChild(nameEl);
  info.appendChild(metaEl);

  button.appendChild(badge);
  button.appendChild(info);
  card.appendChild(button);

  let downloading = false;
  button.addEventListener('click', async () => {
    if (downloading) return;
    const activeToken = String(connectionState.authToken || '').trim();
    if (!activeToken) {
      showToast('登录状态已失效，请重新登录后再下载');
      return;
    }
    downloading = true;
    button.disabled = true;
    const prevMeta = metaEl.textContent;
    metaEl.textContent = '正在下载…';
    try {
      // 下载时动态读取最新认证 token，且不将 token 放入 URL。
      const response = await fetch(`/api/attachments/${encodeURIComponent(id)}?download=1`, {
        headers: { Authorization: `Bearer ${activeToken}` },
      });
      if (response.status === 410) {
        card.classList.add('is-expired');
        card.replaceChildren(createAttachmentLabel(name, true, true));
        return;
      }
      if (!response.ok) {
        throw new Error(`下载失败 (${response.status})`);
      }
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = name;
      document.body?.appendChild(link);
      if (typeof link.click === 'function') link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 30_000);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '文件下载失败');
    } finally {
      downloading = false;
      if (button.isConnected) {
        button.disabled = false;
        metaEl.textContent = prevMeta;
      }
    }
  });

  return card;
}

function createAttachmentThumbCard(attachment: MessageAttachment): HTMLElement {
  const id = String(attachment.id || '').trim();
  const name = String(attachment.filename || 'image');
  const card = document.createElement('div');
  card.className = 'msg-attachment-card';

  const fullUrl = attachmentImageUrl(id);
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
      title: name,
      alt: name,
      downloadName: name,
      fullUrl,
      thumbUrl,
      getRenderedThumbUrl: () => renderedThumbUrl,
      getTriggerEl: () => currentTriggerEl,
    });
  };
  registerChatImageHost(card, buildLightboxItem);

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
    expired = true;
    renderedThumbUrl = undefined;
    currentTriggerEl = null;
    card.classList.add('is-expired');
    card.replaceChildren(createAttachmentLabel(name, true, false));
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
    renderedThumbUrl = asset.url;
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'msg-attachment-thumb-btn';
    trigger.title = `查看大图：${name}`;
    trigger.setAttribute('aria-label', `查看大图：${name}`);
    currentTriggerEl = trigger;
    const img = document.createElement('img');
    img.className = 'msg-attachment-thumb-img';
    img.src = asset.url;
    img.alt = name;
    img.decoding = 'async';
    img.onerror = () => {
      // 解码失败先失效缓存，避免点击重试继续命中同一损坏 Blob。
      renderedThumbUrl = undefined;
      currentTriggerEl = null;
      activeLease?.release();
      activeLease = null;
      const currentToken = resolveToken();
      if (currentToken) chatImageCache.invalidate(thumbUrl, currentToken);
      renderError();
    };
    trigger.appendChild(img);
    trigger.addEventListener('click', () => {
      const item = buildLightboxItem();
      if (!item) return;
      openSessionImageLightbox(item, card);
    });
    card.replaceChildren(trigger);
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

  const initialToken = resolveToken();
  if (initialToken && chatImageCache.peek(thumbUrl, initialToken)) {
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
  const hasInteractive = Boolean(token) && items.some((item) => item?.id && !isAttachmentExpired(item));
  if (!hasInteractive) {
    bubble.insertAdjacentHTML('beforeend', renderAttachmentLabels(attachments));
    return;
  }
  const container = document.createElement('div');
  container.className = 'msg-attachments has-thumbs';
  for (const item of items) {
    const expired = isAttachmentExpired(item);
    const isImg = isImageAttachment(item);
    if (item?.id && !expired) {
      container.appendChild(isImg ? createAttachmentThumbCard(item) : createAttachmentFileCard(item));
    } else {
      container.appendChild(createAttachmentLabel(String(item?.filename || (isImg ? 'image' : 'file')), expired, !isImg));
    }
  }
  bubble.appendChild(container);
}
