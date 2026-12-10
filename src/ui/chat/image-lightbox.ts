import { ImageExpiredError, type GeneratedImageAsset } from './generated-image-cache';

export interface ImageLightboxLease {
  image?: GeneratedImageAsset;
  ready: Promise<GeneratedImageAsset>;
  release(): void;
}

export interface ImageLightboxOptions {
  title?: string;
  alt?: string;
  thumbUrl?: string;
  fullUrl?: string;
  downloadName?: string;
  loadFull?: (forceRefresh?: boolean) => ImageLightboxLease;
  triggerEl?: HTMLElement | null;
}

function extensionFromMime(mime: string): string {
  if (mime === 'image/jpeg') return 'jpg';
  if (mime.startsWith('image/')) return mime.slice('image/'.length);
  return 'png';
}

function resolveDownloadFilename(baseName: string | undefined, mime: string): string {
  const fallback = `image.${extensionFromMime(mime)}`;
  const raw = String(baseName || '').trim();
  if (!raw) return fallback;
  if (/\.[a-z0-9]{2,5}$/i.test(raw)) return raw;
  return `${raw}.${extensionFromMime(mime)}`;
}

/** 用原生 dialog 提供桌面与移动端一致的图片灯箱：缩略图瞬时铺底，后台按需加载原图并支持缩放保存。 */
export function openImageLightbox(options: ImageLightboxOptions): void {
  document.querySelector<HTMLDialogElement>('.image-lightbox')?.close();

  const dialog = document.createElement('dialog');
  dialog.className = 'image-lightbox';
  dialog.setAttribute('aria-label', options.title || '查看大图');

  const toolbar = document.createElement('div');
  toolbar.className = 'image-lightbox-toolbar';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'image-lightbox-title-wrap';
  const titleEl = document.createElement('strong');
  titleEl.className = 'image-lightbox-title';
  titleEl.textContent = options.title || '查看原图';
  const statusEl = document.createElement('span');
  statusEl.className = 'image-lightbox-status';
  titleWrap.append(titleEl, statusEl);

  const actions = document.createElement('div');
  actions.className = 'image-lightbox-actions';

  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'image-lightbox-btn';
  retryBtn.dataset.action = 'retry';
  retryBtn.textContent = '重试原图';
  retryBtn.hidden = true;

  const zoomOutBtn = document.createElement('button');
  zoomOutBtn.type = 'button';
  zoomOutBtn.className = 'image-lightbox-btn';
  zoomOutBtn.dataset.action = 'out';
  zoomOutBtn.setAttribute('aria-label', '缩小图片');
  zoomOutBtn.textContent = '−';

  const fitBtn = document.createElement('button');
  fitBtn.type = 'button';
  fitBtn.className = 'image-lightbox-btn';
  fitBtn.dataset.action = 'fit';
  fitBtn.textContent = '适应';

  const zoomInBtn = document.createElement('button');
  zoomInBtn.type = 'button';
  zoomInBtn.className = 'image-lightbox-btn';
  zoomInBtn.dataset.action = 'in';
  zoomInBtn.setAttribute('aria-label', '放大图片');
  zoomInBtn.textContent = '＋';

  const downloadLink = document.createElement('a');
  downloadLink.className = 'image-lightbox-btn image-lightbox-download';
  downloadLink.textContent = '保存原图';
  downloadLink.hidden = true;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'image-lightbox-btn image-lightbox-close';
  closeBtn.dataset.action = 'close';
  closeBtn.setAttribute('aria-label', '关闭大图');
  closeBtn.textContent = '关闭';
  closeBtn.autofocus = true;

  actions.append(retryBtn, zoomOutBtn, fitBtn, zoomInBtn, downloadLink, closeBtn);
  toolbar.append(titleWrap, actions);

  const viewport = document.createElement('div');
  viewport.className = 'image-lightbox-viewport';

  const img = document.createElement('img');
  img.className = 'image-lightbox-img';
  img.alt = options.alt || options.title || '图片预览';
  img.decoding = 'async';
  viewport.appendChild(img);

  dialog.append(toolbar, viewport);

  let zoomMode: 'fit' | 'custom' = 'fit';
  let scale = 1;
  let fullLease: ImageLightboxLease | null = null;
  let closed = false;

  const applyZoom = (nextMode: 'fit' | 'custom', nextScale = 1) => {
    zoomMode = nextMode;
    if (zoomMode === 'fit') {
      scale = 1;
      img.classList.remove('is-zoomed');
      img.style.width = '';
      img.style.height = '';
      return;
    }
    const baseWidth = img.naturalWidth || img.getBoundingClientRect().width || 640;
    scale = Math.min(4, Math.max(0.25, nextScale));
    img.classList.add('is-zoomed');
    img.style.width = `${Math.round(baseWidth * scale)}px`;
    img.style.height = 'auto';
  };

  const applyFullAsset = (asset: GeneratedImageAsset) => {
    img.src = asset.url;
    // 原图分辨率与缩略图不同，替换后重置为适应视口避免缩放基数错位。
    if (zoomMode === 'custom') applyZoom('fit');
    statusEl.textContent = '原图';
    statusEl.className = 'image-lightbox-status is-ready';
    retryBtn.hidden = true;
    downloadLink.href = asset.url;
    downloadLink.download = resolveDownloadFilename(options.downloadName, asset.mime);
    downloadLink.hidden = false;
  };

  const startLoadFull = (forceRefresh = false) => {
    if (!options.loadFull) return;
    fullLease?.release();
    fullLease = null;
    retryBtn.hidden = true;
    const lease = options.loadFull(forceRefresh);
    fullLease = lease;
    if (lease.image) {
      applyFullAsset(lease.image);
      return;
    }
    statusEl.textContent = '正在加载原图…';
    statusEl.className = 'image-lightbox-status is-loading';
    void lease.ready.then((asset) => {
      if (closed || fullLease !== lease) return;
      applyFullAsset(asset);
    }).catch((error) => {
      if (closed || fullLease !== lease) return;
      if (error instanceof DOMException && error.name === 'AbortError') return;
      const expired = error instanceof ImageExpiredError;
      statusEl.textContent = expired ? '原图已超过 7 天保留期' : (error instanceof Error ? error.message : '原图加载失败');
      statusEl.className = 'image-lightbox-status is-error';
      retryBtn.hidden = expired;
    });
  };

  img.onerror = () => {
    statusEl.textContent = '图片加载或解码失败';
    statusEl.className = 'image-lightbox-status is-error';
    if (options.loadFull) retryBtn.hidden = false;
  };

  if (options.thumbUrl) {
    img.src = options.thumbUrl;
  }
  if (options.loadFull) {
    startLoadFull();
  } else if (options.fullUrl) {
    img.src = options.fullUrl;
    statusEl.textContent = '';
    downloadLink.href = options.fullUrl;
    if (/^data:image\//i.test(options.fullUrl)) {
      // 现代浏览器会拦截向 data: URL 的顶层跳转，改为直接下载。
      const mimeMatch = options.fullUrl.match(/^data:(image\/[a-z0-9.+-]+)/i);
      downloadLink.download = resolveDownloadFilename(options.downloadName || options.title, mimeMatch?.[1] || 'image/png');
      downloadLink.textContent = '保存图片';
    } else {
      downloadLink.target = '_blank';
      downloadLink.rel = 'noopener noreferrer';
      downloadLink.textContent = '打开原图';
    }
    downloadLink.hidden = false;
  }

  dialog.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target === dialog || target === viewport) {
      dialog.close();
      return;
    }
    const action = target.closest<HTMLButtonElement>('[data-action]')?.dataset.action;
    if (action === 'close') dialog.close();
    else if (action === 'fit') applyZoom('fit');
    else if (action === 'in') {
      const currentRatio = zoomMode === 'fit'
        ? Math.max(0.25, (img.getBoundingClientRect().width || 1) / (img.naturalWidth || img.getBoundingClientRect().width || 1))
        : scale;
      applyZoom('custom', currentRatio * 1.3);
    } else if (action === 'out') {
      const currentRatio = zoomMode === 'fit'
        ? Math.max(0.25, (img.getBoundingClientRect().width || 1) / (img.naturalWidth || img.getBoundingClientRect().width || 1))
        : scale;
      applyZoom('custom', currentRatio / 1.3);
    } else if (action === 'retry') {
      startLoadFull(true);
    }
  });

  img.addEventListener('dblclick', () => {
    if (zoomMode === 'fit') applyZoom('custom', 1.5);
    else applyZoom('fit');
  });

  dialog.addEventListener('close', () => {
    closed = true;
    fullLease?.release();
    fullLease = null;
    dialog.remove();
    if (options.triggerEl?.isConnected && !document.querySelector('.image-lightbox[open]')) {
      options.triggerEl.focus();
    }
  }, { once: true });

  document.body.appendChild(dialog);
  dialog.showModal();
}
