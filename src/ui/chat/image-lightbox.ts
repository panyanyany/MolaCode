import { ImageExpiredError, type GeneratedImageAsset } from './generated-image-cache';
import {
  bindLightboxSwipe,
  createLightboxWheelStepper,
  resolveLightboxKeyAction,
  type LightboxKeyAction,
  type LightboxKeyState,
  type LightboxWheelEventLike,
  type LightboxWheelStepperConfig,
} from './image-lightbox-nav';

export {
  createLightboxWheelStepper,
  resolveLightboxKeyAction,
  type LightboxKeyAction,
  type LightboxKeyState,
  type LightboxWheelEventLike,
  type LightboxWheelStepperConfig,
};

export interface ImageLightboxLease {
  image?: GeneratedImageAsset;
  ready: Promise<GeneratedImageAsset>;
  release(): void;
}

export interface ImageLightboxItem {
  title?: string;
  alt?: string;
  thumbUrl?: string;
  /** 切到该项时按需解析当前最新缩略图 URL（如离屏缓存已命中或当前刚水合）。 */
  resolveThumbUrl?: () => string | undefined;
  fullUrl?: string;
  downloadName?: string;
  loadFull?: (forceRefresh?: boolean) => ImageLightboxLease;
  triggerEl?: HTMLElement | null;
}

export interface ImageLightboxOptions extends ImageLightboxItem {
  /** 会话内完整图片列表；未传或为空时自动回退为单图模式 [options]。 */
  items?: ImageLightboxItem[];
  initialIndex?: number;
}

interface LightboxElements {
  dialog: HTMLDialogElement;
  titleEl: HTMLElement;
  counterEl: HTMLElement;
  statusEl: HTMLElement;
  retryBtn: HTMLButtonElement;
  downloadLink: HTMLAnchorElement;
  stage: HTMLElement;
  prevBtn: HTMLButtonElement;
  nextBtn: HTMLButtonElement;
  viewport: HTMLElement;
  loadingEl: HTMLElement;
  img: HTMLImageElement;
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

function createActionButton(
  datasetAction: string,
  text: string,
  className = 'image-lightbox-btn',
  ariaLabel?: string,
  title?: string,
): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.dataset.action = datasetAction;
  btn.textContent = text;
  if (ariaLabel) btn.setAttribute('aria-label', ariaLabel);
  if (title) btn.title = title;
  return btn;
}

function buildLightboxElements(hasGallery: boolean): LightboxElements {
  const dialog = document.createElement('dialog');
  dialog.className = hasGallery ? 'image-lightbox has-gallery' : 'image-lightbox';

  const toolbar = document.createElement('div');
  toolbar.className = 'image-lightbox-toolbar';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'image-lightbox-title-wrap';
  const titleEl = document.createElement('strong');
  titleEl.className = 'image-lightbox-title';
  const counterEl = document.createElement('span');
  counterEl.className = 'image-lightbox-counter';
  counterEl.hidden = !hasGallery;
  const statusEl = document.createElement('span');
  statusEl.className = 'image-lightbox-status';
  titleWrap.append(titleEl, counterEl, statusEl);

  const actions = document.createElement('div');
  actions.className = 'image-lightbox-actions';

  const retryBtn = createActionButton('retry', '重试原图');
  retryBtn.hidden = true;
  const zoomOutBtn = createActionButton('out', '−', 'image-lightbox-btn', '缩小图片');
  const fitBtn = createActionButton('fit', '适应');
  const zoomInBtn = createActionButton('in', '＋', 'image-lightbox-btn', '放大图片');

  const downloadLink = document.createElement('a');
  downloadLink.className = 'image-lightbox-btn image-lightbox-download';
  downloadLink.textContent = '保存原图';
  downloadLink.hidden = true;

  const closeBtn = createActionButton('close', '关闭', 'image-lightbox-btn image-lightbox-close', '关闭大图');
  closeBtn.autofocus = true;

  actions.append(retryBtn, zoomOutBtn, fitBtn, zoomInBtn, downloadLink, closeBtn);
  toolbar.append(titleWrap, actions);

  const stage = document.createElement('div');
  stage.className = 'image-lightbox-stage';

  const prevBtn = createActionButton('prev', '‹', 'image-lightbox-nav image-lightbox-nav-prev', '上一张图片', '上一张（← / ↑ / 滚轮上）');
  prevBtn.hidden = !hasGallery;
  const nextBtn = createActionButton('next', '›', 'image-lightbox-nav image-lightbox-nav-next', '下一张图片', '下一张（→ / ↓ / 滚轮下）');
  nextBtn.hidden = !hasGallery;

  const viewport = document.createElement('div');
  viewport.className = 'image-lightbox-viewport';
  const loadingEl = document.createElement('div');
  loadingEl.className = 'image-lightbox-loading';
  loadingEl.hidden = true;
  const img = document.createElement('img');
  img.className = 'image-lightbox-img';
  img.decoding = 'async';
  viewport.append(loadingEl, img);
  stage.append(prevBtn, viewport, nextBtn);

  dialog.append(toolbar, stage);
  return { dialog, titleEl, counterEl, statusEl, retryBtn, downloadLink, stage, prevBtn, nextBtn, viewport, loadingEl, img };
}

function setStatusBadge(el: HTMLElement, text: string, tone: '' | 'ready' | 'loading' | 'error' = ''): void {
  el.textContent = text;
  el.className = tone ? `image-lightbox-status is-${tone}` : 'image-lightbox-status';
}

function resetDownloadLink(link: HTMLAnchorElement): void {
  link.hidden = true;
  link.removeAttribute('href');
  link.removeAttribute('download');
  link.removeAttribute('target');
  link.removeAttribute('rel');
  link.textContent = '保存原图';
}

function applyDownloadLinkForExternalUrl(link: HTMLAnchorElement, item: ImageLightboxItem, fullUrl: string): void {
  resetDownloadLink(link);
  link.href = fullUrl;
  if (/^data:image\//i.test(fullUrl)) {
    // 现代浏览器会拦截向 data: URL 的顶层跳转，改为直接下载。
    const mimeMatch = fullUrl.match(/^data:(image\/[a-z0-9.+-]+)/i);
    link.download = resolveDownloadFilename(item.downloadName || item.title, mimeMatch?.[1] || 'image/png');
    link.textContent = '保存图片';
  } else {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = '打开原图';
  }
  link.hidden = false;
}

/** 用原生 dialog 提供桌面与移动端一致的图片灯箱：缩略图瞬时铺底，后台按需加载原图并支持缩放、保存与会话级相邻切换。 */
export function openImageLightbox(options: ImageLightboxOptions): void {
  document.querySelector<HTMLDialogElement>('.image-lightbox')?.close();

  const items: ImageLightboxItem[] = Array.isArray(options.items) && options.items.length > 0
    ? options.items
    : [options];
  const hasGallery = items.length > 1;
  let activeIndex = Math.min(Math.max(0, Math.trunc(options.initialIndex ?? 0)), items.length - 1);

  const els = buildLightboxElements(hasGallery);
  const { dialog, titleEl, counterEl, statusEl, retryBtn, downloadLink, stage, prevBtn, nextBtn, viewport, loadingEl, img } = els;

  let zoomMode: 'fit' | 'custom' = 'fit';
  let scale = 1;
  let fullLease: ImageLightboxLease | null = null;
  let loadSeq = 0;
  let closed = false;
  const wheelStepper = createLightboxWheelStepper();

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

  const showPlaceholder = (message: string) => {
    img.hidden = true;
    img.removeAttribute('src');
    loadingEl.textContent = message;
    loadingEl.hidden = false;
  };

  const showImageSrc = (src: string) => {
    loadingEl.hidden = true;
    img.hidden = false;
    img.src = src;
  };

  const applyFullAsset = (item: ImageLightboxItem, asset: GeneratedImageAsset) => {
    showImageSrc(asset.url);
    // 原图分辨率与缩略图不同，替换后重置为适应视口避免缩放基数错位。
    if (zoomMode === 'custom') applyZoom('fit');
    setStatusBadge(statusEl, '原图', 'ready');
    retryBtn.hidden = true;
    resetDownloadLink(downloadLink);
    downloadLink.href = asset.url;
    downloadLink.download = resolveDownloadFilename(item.downloadName, asset.mime);
    downloadLink.hidden = false;
  };

  const startLoadFull = (item: ImageLightboxItem, activeSeq: number, forceRefresh = false) => {
    if (!item.loadFull) return;
    fullLease?.release();
    fullLease = null;
    retryBtn.hidden = true;
    const lease = item.loadFull(forceRefresh);
    fullLease = lease;
    if (lease.image) {
      applyFullAsset(item, lease.image);
      return;
    }
    setStatusBadge(statusEl, '正在加载原图…', 'loading');
    if (img.hidden) showPlaceholder('正在加载原图…');
    void lease.ready.then((asset) => {
      if (closed || loadSeq !== activeSeq || fullLease !== lease) return;
      applyFullAsset(item, asset);
    }).catch((error) => {
      if (closed || loadSeq !== activeSeq || fullLease !== lease) return;
      if (error instanceof DOMException && error.name === 'AbortError') return;
      const expired = error instanceof ImageExpiredError;
      const message = expired ? '原图已超过 7 天保留期' : (error instanceof Error ? error.message : '原图加载失败');
      setStatusBadge(statusEl, message, 'error');
      if (img.hidden) showPlaceholder(message);
      retryBtn.hidden = expired;
    });
  };

  const updateNavControls = () => {
    if (!hasGallery) {
      counterEl.hidden = true;
      prevBtn.hidden = true;
      nextBtn.hidden = true;
      return;
    }
    counterEl.hidden = false;
    counterEl.textContent = `${activeIndex + 1} / ${items.length}`;
    prevBtn.hidden = false;
    nextBtn.hidden = false;
    prevBtn.disabled = activeIndex <= 0;
    nextBtn.disabled = activeIndex >= items.length - 1;
  };

  const showItem = (nextIndex: number) => {
    if (closed || nextIndex < 0 || nextIndex >= items.length) return;
    activeIndex = nextIndex;
    const item = items[activeIndex];
    const activeSeq = ++loadSeq;

    // 切换图片先释放上一张原图租约并复位缩放/滚动与下载属性，防止状态与属性串台。
    fullLease?.release();
    fullLease = null;
    applyZoom('fit');
    viewport.scrollTop = 0;
    viewport.scrollLeft = 0;
    resetDownloadLink(downloadLink);
    retryBtn.hidden = true;
    setStatusBadge(statusEl, '');

    dialog.setAttribute('aria-label', item.title || '查看大图');
    titleEl.textContent = item.title || '查看原图';
    img.alt = item.alt || item.title || '图片预览';
    updateNavControls();

    const thumbUrl = item.resolveThumbUrl?.() || item.thumbUrl;
    if (item.loadFull) {
      if (thumbUrl) showImageSrc(thumbUrl);
      else showPlaceholder('正在加载原图…');
      startLoadFull(item, activeSeq, false);
    } else if (item.fullUrl) {
      // 互斥分支直接设置 fullUrl，避免 thumbUrl + fullUrl 并存时同步双写 img.src。
      showImageSrc(item.fullUrl);
      applyDownloadLinkForExternalUrl(downloadLink, item, item.fullUrl);
    } else if (thumbUrl) {
      showImageSrc(thumbUrl);
    } else {
      showPlaceholder('暂无可用图片地址');
      setStatusBadge(statusEl, '加载失败', 'error');
    }
  };

  const navigateTo = (targetIndex: number) => {
    const clamped = Math.min(Math.max(0, targetIndex), items.length - 1);
    if (clamped !== activeIndex) showItem(clamped);
  };

  img.onerror = () => {
    // 主动移除 src 清残影时不视为图片解码错误。
    if (closed || !img.getAttribute('src')) return;
    setStatusBadge(statusEl, '图片加载或解码失败', 'error');
    if (items[activeIndex]?.loadFull) retryBtn.hidden = false;
  };

  const onDocumentKeyDown = (event: KeyboardEvent) => {
    if (closed || !dialog.open) return;
    const action = resolveLightboxKeyAction(event, { zoomMode, itemCount: items.length });
    if (!action) return;
    event.preventDefault();
    if (action === 'prev') navigateTo(activeIndex - 1);
    else if (action === 'next') navigateTo(activeIndex + 1);
    else if (action === 'first') navigateTo(0);
    else if (action === 'last') navigateTo(items.length - 1);
  };

  const onDialogWheel = (event: WheelEvent) => {
    if (closed || !hasGallery || zoomMode !== 'fit' || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const step = wheelStepper({
      deltaX: event.deltaX,
      deltaY: event.deltaY,
      deltaMode: event.deltaMode,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      now: typeof event.timeStamp === 'number' && event.timeStamp > 0 ? event.timeStamp : performance.now(),
      zoomMode,
      itemCount: items.length,
    });
    if (step !== 0) navigateTo(activeIndex + step);
  };

  const unbindSwipe = bindLightboxSwipe(viewport, {
    canSwipe: () => !closed && hasGallery && zoomMode === 'fit',
    onStep: (delta) => navigateTo(activeIndex + delta),
  });

  dialog.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target === dialog || target === stage || target === viewport) {
      dialog.close();
      return;
    }
    const action = target.closest<HTMLButtonElement>('[data-action]')?.dataset.action;
    if (action === 'close') dialog.close();
    else if (action === 'prev') navigateTo(activeIndex - 1);
    else if (action === 'next') navigateTo(activeIndex + 1);
    else if (action === 'fit') applyZoom('fit');
    else if (action === 'in' || action === 'out') {
      const currentRatio = zoomMode === 'fit'
        ? Math.max(0.25, (img.getBoundingClientRect().width || 1) / (img.naturalWidth || img.getBoundingClientRect().width || 1))
        : scale;
      applyZoom('custom', action === 'in' ? currentRatio * 1.3 : currentRatio / 1.3);
    } else if (action === 'retry') {
      const currentItem = items[activeIndex];
      if (currentItem?.loadFull) startLoadFull(currentItem, ++loadSeq, true);
    }
  });

  dialog.addEventListener('wheel', onDialogWheel, { passive: false });
  img.addEventListener('dblclick', () => {
    if (zoomMode === 'fit') applyZoom('custom', 1.5);
    else applyZoom('fit');
  });

  document.addEventListener('keydown', onDocumentKeyDown);
  dialog.addEventListener('close', () => {
    closed = true;
    document.removeEventListener('keydown', onDocumentKeyDown);
    dialog.removeEventListener('wheel', onDialogWheel);
    unbindSwipe();
    fullLease?.release();
    fullLease = null;
    dialog.remove();
    const restoreTarget = items[activeIndex]?.triggerEl?.isConnected
      ? items[activeIndex].triggerEl
      : options.triggerEl;
    if (restoreTarget?.isConnected && !document.querySelector('.image-lightbox[open]')) {
      restoreTarget.focus();
    }
  }, { once: true });

  document.body.appendChild(dialog);
  dialog.showModal();
  showItem(activeIndex);
}
