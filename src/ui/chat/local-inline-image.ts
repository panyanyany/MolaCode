/**
 * 聊天气泡本地图片内联预览水合器：
 * - 通过 MutationObserver 监听 #messages 中新增的 [data-local-image-path] 占位（覆盖虚拟列表、历史渲染与流式刷新）；
 * - 复用现有带 Bearer 鉴权的 GET /api/files/image（?variant=thumb 缩略图 + 原图灯箱）、chatImageCache 与视口懒加载；
 * - 动态读取最新认证凭据并在 webcoding-auth-restored 时重置重拉；流式刷新命中在途缓存时同步承接租约不中止下载。
 */

import { connectionState } from '../../state';
import { readMessageFileContext as readStampedMessageFileContext } from '../files/context';
import { getCurrentFileContext } from '../files/current-context';
import { resolveClientFileLocation } from '../files/paths';
import { chatImageCache, type GeneratedImageAsset, type GeneratedImageCache } from './generated-image-cache';
import { openImageLightbox } from './image-lightbox';
import { observeLazyImage, releaseDetachedImageViews, trackImageView } from './image-view-lifecycle';

export interface LocalImageFileContext {
  projectId?: string;
  root?: string;
}

export interface HydrateLocalImageOptions {
  token?: string;
  fileContext?: LocalImageFileContext;
  cache?: GeneratedImageCache;
  openLightbox?: typeof openImageLightbox;
}

let observer: MutationObserver | undefined;
let authListenerBound = false;
const hostCleanupMap = new WeakMap<HTMLElement, () => void>();

function extractBasename(filePath: string): string {
  const parts = String(filePath || '').split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || 'image';
}

function isAbsolutePath(filePath: string): boolean {
  return filePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(filePath);
}

/** 构造经 Bearer 鉴权的 /api/files/image 请求路径；绝对路径不附加冗余 projectId，token 永不进 URL。 */
export function buildLocalFileImageUrl(
  rawPath: string,
  context: LocalImageFileContext = {},
  variant: 'full' | 'thumb' = 'full',
): string | null {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return null;
  let targetPath = trimmed;
  const projectId = String(context.projectId || '').trim();
  const root = String(context.root || '').trim();
  const absolute = isAbsolutePath(targetPath);
  if (!absolute) {
    if (!projectId && root) {
      try {
        targetPath = resolveClientFileLocation(targetPath, root).path;
      } catch {
        return null;
      }
    } else if (!projectId) {
      return null;
    }
  }
  const params = new URLSearchParams();
  params.set('path', targetPath);
  if (!isAbsolutePath(targetPath) && projectId) params.set('projectId', projectId);
  if (variant === 'thumb') params.set('variant', 'thumb');
  return `/api/files/image?${params.toString()}`;
}

/** 存在 .msg 祖先时严格使用该消息保存的快照上下文，不回退到后来切换的全局活动项目。 */
function resolveHostFileContext(host: HTMLElement): LocalImageFileContext {
  const msgEl = host.closest?.('.msg') as HTMLElement | null;
  if (msgEl) {
    const stamped = readStampedMessageFileContext(msgEl.dataset || {});
    return stamped ? { projectId: stamped.projectId, root: stamped.root } : {};
  }
  const current = getCurrentFileContext();
  return current ? { projectId: current.projectId, root: current.root } : {};
}

/** 水合单个本地图片占位节点；通过 Bearer 头按需拉取缩略图，点开灯箱按需加载原图。 */
export function hydrateLocalInlineImage(host: HTMLElement, options: HydrateLocalImageOptions = {}): void {
  if (!host.isConnected || host.dataset.localImageState) return;
  const rawPath = (host.dataset.localImagePath || '').trim();
  if (!rawPath) return;

  const mode = host.dataset.localImageMode === 'link' ? 'link' : 'markdown';
  const resolveToken = () => (options.token !== undefined ? options.token : (connectionState.authToken || ''));
  const initialToken = resolveToken();
  if (!initialToken) return;

  const context = options.fileContext ?? resolveHostFileContext(host);
  const fullUrl = buildLocalFileImageUrl(rawPath, context, 'full');
  const thumbUrl = buildLocalFileImageUrl(rawPath, context, 'thumb');
  if (!fullUrl || !thumbUrl) {
    if (mode === 'link') host.hidden = true;
    return;
  }

  const cache = options.cache ?? chatImageCache;
  const openLightboxFn = options.openLightbox ?? openImageLightbox;
  host.dataset.localImageState = 'pending';
  const basename = extractBasename(rawPath);
  const alt = (host.dataset.localImageAlt || '').trim() || basename;
  const title = (host.dataset.localImageTitle || '').trim() || alt;

  let released = false;
  let activeLease: { release(): void } | null = null;
  let cancelObserve: (() => void) | null = null;

  const cleanup = () => {
    released = true;
    cancelObserve?.();
    cancelObserve = null;
    activeLease?.release();
    activeLease = null;
    if (hostCleanupMap.get(host) === cleanup) hostCleanupMap.delete(host);
  };
  hostCleanupMap.set(host, cleanup);
  trackImageView(host, cleanup);

  const renderPlaceholder = () => {
    const placeholder = document.createElement('div');
    placeholder.className = 'chat-image-placeholder chat-local-image-placeholder';
    placeholder.textContent = '正在加载图片…';
    host.replaceChildren(placeholder);
  };

  const renderError = (message: string, quietForLink: boolean) => {
    host.dataset.localImageState = 'error';
    if (quietForLink) {
      // 文件链接自动展开预览遇到 404/413/415（不存在、超限或非栅格图）时静默收起占位，保留上方文件链接不干扰阅读。
      host.hidden = true;
      host.replaceChildren();
      return;
    }
    const box = document.createElement('div');
    box.className = 'chat-image-error';
    const text = document.createElement('span');
    text.textContent = message || '图片加载失败';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'chat-image-retry-btn';
    retry.textContent = '重试';
    retry.addEventListener('click', () => {
      if (released) return;
      const currentToken = resolveToken();
      if (currentToken) cache.invalidate(thumbUrl, currentToken);
      startLoad();
    });
    box.append(text, retry);
    host.replaceChildren(box);
  };

  const display = (asset: GeneratedImageAsset) => {
    host.hidden = false;
    host.dataset.localImageState = 'ready';
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'chat-image-trigger chat-local-image-trigger';
    trigger.title = '点击查看大图';
    trigger.setAttribute('aria-label', `查看大图：${alt}`);
    const image = document.createElement('img');
    image.src = asset.url;
    image.alt = alt;
    image.decoding = 'async';
    image.onerror = () => {
      activeLease?.release();
      activeLease = null;
      const currentToken = resolveToken();
      if (currentToken) cache.invalidate(thumbUrl, currentToken);
      renderError('图片解码失败', false);
    };
    trigger.append(image);

    trigger.addEventListener('click', () => {
      openLightboxFn({
        title,
        alt,
        thumbUrl: asset.url,
        downloadName: basename,
        loadFull: (forceRefresh) => {
          const currentToken = resolveToken();
          if (forceRefresh && currentToken) cache.invalidate(fullUrl, currentToken);
          return cache.acquire(fullUrl, currentToken, { variant: 'full' });
        },
        triggerEl: trigger,
      });
    });

    host.replaceChildren(trigger);
  };

  const startLoad = () => {
    if (released) return;
    const currentToken = resolveToken();
    if (!currentToken) return;
    activeLease?.release();
    host.dataset.localImageState = 'loading';
    const lease = cache.acquire(thumbUrl, currentToken, { variant: 'thumb' });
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
        const msg = reason instanceof Error ? reason.message : String(reason);
        const isNotFoundOrUnsupported = /\((?:404|413|415)\)/.test(msg);
        renderError(msg, mode === 'link' && isNotFoundOrUnsupported);
      }
      activeLease?.release();
      activeLease = null;
    });
  };

  // 已就绪或在途请求均同步承接租约：防止流式输出频繁替换 innerHTML 时旧节点卸载把在途下载 abort 掉。
  if (cache.has(thumbUrl, initialToken)) {
    startLoad();
    return;
  }
  renderPlaceholder();
  cancelObserve = observeLazyImage(host, startLoad);
}

/** 认证恢复或切换凭据后释放旧租约并重置节点状态，按新 token 重新水合所有已挂本地图片。 */
export function rehydrateLocalInlineImagesOnAuthRestored(
  root: Element | null,
  options: HydrateLocalImageOptions = {},
): void {
  if (!root) return;
  const targets: HTMLElement[] = [];
  if (root.matches('[data-local-image-path]')) targets.push(root as HTMLElement);
  root.querySelectorAll<HTMLElement>('[data-local-image-path]').forEach((node) => targets.push(node));
  for (const host of targets) {
    hostCleanupMap.get(host)?.();
    delete host.dataset.localImageState;
    host.hidden = false;
    hydrateLocalInlineImage(host, options);
  }
}

function hydrateAddedRoot(root: Element): void {
  if (root.matches('[data-local-image-path]')) hydrateLocalInlineImage(root as HTMLElement);
  root.querySelectorAll<HTMLElement>('[data-local-image-path]').forEach((node) => hydrateLocalInlineImage(node));
}

/** 使用单一 DOM 观察器统一接入聊天气泡本地图片水合，覆盖历史、虚拟列表与流式替换。 */
export function setupLocalInlineImageRendering(): void {
  if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
  if (!authListenerBound) {
    authListenerBound = true;
    document.addEventListener('webcoding-auth-restored', () => {
      rehydrateLocalInlineImagesOnAuthRestored(document.getElementById('messages'));
    });
  }
  if (observer) return;
  const messages = document.getElementById('messages');
  if (!messages) return;
  observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType === 1) hydrateAddedRoot(node as Element);
      }
    }
  });
  observer.observe(messages, { childList: true, subtree: true });
  hydrateAddedRoot(messages);
}
