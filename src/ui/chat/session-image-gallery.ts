/**
 * 会话级图片画廊收集器与宿主注册中心：
 * - 统一托管 DOM 宿主 WeakMap 注册表与带短期 TTL 的失效链接缓存（与 no-store 策略对齐）；
 * - 提供共享认证图片灯箱项工厂，统一动态读取实时 authToken、cache.peek 与 forceRefresh 失效重拉；
 * - 整合 VirtualMessageList 全量逻辑消息（含已卸载离屏消息）与已挂载 DOM（含实时 #streaming-msg）。
 */

import { generatedImageUrl } from '../../shared/generated-images';
import { connectionState, sessionState } from '../../state';
import { readMessageFileContext } from '../files/context';
import { getCurrentFileContext } from '../files/current-context';
import { chatImageCache, type GeneratedImageCache } from './generated-image-cache';
import { openImageLightbox, type ImageLightboxItem } from './image-lightbox';
import {
  attachmentImageUrl,
  buildLocalFileImageUrl,
  EXTERNAL_IMAGE_META,
  extractAssistantImageDescriptors,
  extractImageBasename,
  GENERATED_IMAGE_META,
  isAttachmentExpired,
  isImageAttachment,
  type LocalImageFileContext,
  type MessageAttachment,
} from './session-image-descriptors';
import type { ChatMessage } from './types';
import { getActiveVirtualMessageList } from './virtual-list-registry';
import type { VirtualMessageList } from './virtual-message-list';

// 显式排除非图片文件卡，避免隐式依赖“未注册宿主”跳过。
const GALLERY_DOM_SELECTOR = '.generated-image, .msg-attachment-card:not(.msg-attachment-file-wrap), .chat-local-image, img.md-inline-image';
const MAX_UNAVAILABLE_LINK_ENTRIES = 200;
const UNAVAILABLE_LINK_TTL_MS = 5000;

const chatImageHostRegistry = new WeakMap<HTMLElement, () => ImageLightboxItem | null>();
const unavailableLocalLinkCache = new Map<string, number>();

interface CollectedGalleryEntry {
  item: ImageLightboxItem;
  sourceEl?: HTMLElement | null;
}

export interface CollectSessionImageGalleryOptions {
  activeSourceEl?: HTMLElement | null;
  clickedItem?: ImageLightboxItem;
  virtualList?: Pick<
    VirtualMessageList,
    'isActive' | 'getSessionId' | 'getMessages' | 'getMessageCount' | 'getElementByIndex'
  > | null;
  messagesRoot?: ParentNode | null;
  sessionId?: string;
  fileContext?: LocalImageFileContext;
  resolveToken?: () => string;
  cache?: GeneratedImageCache;
}

export interface AuthImageLightboxItemOptions {
  title: string;
  alt: string;
  downloadName: string;
  fullUrl: string;
  thumbUrl: string;
  getRenderedThumbUrl?: () => string | undefined;
  getTriggerEl?: () => HTMLElement | null;
  resolveToken?: () => string;
  cache?: GeneratedImageCache;
}

function readLiveAuthToken(): string {
  return String(connectionState.authToken || '').trim();
}

/** 注册图片宿主节点的动态灯箱项解析函数（WeakMap 存放避免脱离 DOM 后内存泄漏）。 */
export function registerChatImageHost(host: HTMLElement, resolver: () => ImageLightboxItem | null): void {
  chatImageHostRegistry.set(host, resolver);
}

/** 读取图片宿主节点注册的灯箱项解析函数。 */
export function getChatImageHostResolver(host: HTMLElement): (() => ImageLightboxItem | null) | undefined {
  return chatImageHostRegistry.get(host);
}

function buildUnavailableLinkKey(sessionId: string, fullUrl: string): string {
  return `${sessionId || ''}\0${fullUrl}`;
}

/** 记录 link 自动预览已返回 404/413/415 的图片（带短期 TTL，避免文件后来恢复时被永久隐藏）。 */
export function markLocalLinkImageUnavailable(sessionId: string, fullUrl: string, now = Date.now()): void {
  if (!fullUrl) return;
  const key = buildUnavailableLinkKey(sessionId, fullUrl);
  unavailableLocalLinkCache.delete(key);
  unavailableLocalLinkCache.set(key, now + UNAVAILABLE_LINK_TTL_MS);
  while (unavailableLocalLinkCache.size > MAX_UNAVAILABLE_LINK_ENTRIES) {
    const oldest = unavailableLocalLinkCache.keys().next().value;
    if (oldest === undefined) break;
    unavailableLocalLinkCache.delete(oldest);
  }
}

/** 查询 link 自动预览是否仍在失效缓存 TTL 窗口内。 */
export function isLocalLinkImageUnavailable(sessionId: string, fullUrl: string, now = Date.now()): boolean {
  if (!fullUrl) return false;
  const key = buildUnavailableLinkKey(sessionId, fullUrl);
  const expiresAt = unavailableLocalLinkCache.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    unavailableLocalLinkCache.delete(key);
    return false;
  }
  return true;
}

/** 认证凭据切换、登出或重新水合时清空失效链接记录。 */
export function clearLocalLinkUnavailableCache(): void {
  unavailableLocalLinkCache.clear();
}

/** 统一构造需要 Bearer 鉴权的图片灯箱项：始终动态读取实时 token，支持缩略图秒开与强制刷新原图。 */
export function createAuthImageLightboxItem(options: AuthImageLightboxItemOptions): ImageLightboxItem {
  const cache = options.cache ?? chatImageCache;
  const resolveToken = options.resolveToken ?? readLiveAuthToken;
  return {
    title: options.title,
    alt: options.alt,
    downloadName: options.downloadName,
    triggerEl: options.getTriggerEl?.() ?? null,
    // 不预填静态 thumbUrl，避免宿主清空或凭据吊销缓存后切回仍复用死 Blob URL。
    resolveThumbUrl: () => {
      const current = options.getRenderedThumbUrl?.();
      if (current) return current;
      const token = resolveToken();
      return token ? cache.peek(options.thumbUrl, token)?.url : undefined;
    },
    loadFull: (forceRefresh?: boolean) => {
      const token = resolveToken();
      if (!token) {
        return {
          ready: Promise.reject(new Error('登录状态已失效，请重新登录后查看原图')),
          release() {},
        };
      }
      if (forceRefresh) cache.invalidate(options.fullUrl, token);
      return cache.acquire(options.fullUrl, token, { variant: 'full' });
    },
  };
}

function createLocalImageItem(
  rawPath: string,
  alt: string,
  title: string,
  mode: 'markdown' | 'link',
  fileContext: LocalImageFileContext,
  sessionId: string,
  cache: GeneratedImageCache,
  resolveToken: () => string,
): ImageLightboxItem | null {
  const fullUrl = buildLocalFileImageUrl(rawPath, fileContext, 'full');
  const thumbUrl = buildLocalFileImageUrl(rawPath, fileContext, 'thumb');
  if (!fullUrl || !thumbUrl) return null;
  if (mode === 'link' && isLocalLinkImageUnavailable(sessionId, fullUrl)) return null;
  const basename = extractImageBasename(rawPath);
  const resolvedAlt = alt || basename;
  return createAuthImageLightboxItem({
    title: title || resolvedAlt,
    alt: resolvedAlt,
    downloadName: basename,
    fullUrl,
    thumbUrl,
    cache,
    resolveToken,
  });
}

function appendAttachmentImageEntries(
  out: CollectedGalleryEntry[],
  attachments: unknown,
  cache: GeneratedImageCache,
  resolveToken: () => string,
): void {
  if (!Array.isArray(attachments) || attachments.length === 0) return;
  for (const raw of attachments) {
    const attachment = raw as MessageAttachment | null | undefined;
    if (!attachment?.id) continue;
    if (!isImageAttachment(attachment) || isAttachmentExpired(attachment)) continue;
    const name = String(attachment.filename || 'image');
    const fullUrl = attachmentImageUrl(attachment.id);
    out.push({
      item: createAuthImageLightboxItem({
        title: name,
        alt: name,
        downloadName: name,
        fullUrl,
        thumbUrl: `${fullUrl}?variant=thumb`,
        cache,
        resolveToken,
      }),
    });
  }
}

function extractEntriesFromMessage(
  message: ChatMessage,
  sessionId: string,
  fileContext: LocalImageFileContext,
  cache: GeneratedImageCache,
  resolveToken: () => string,
): CollectedGalleryEntry[] {
  if (!message || message.role === 'system') return [];
  const entries: CollectedGalleryEntry[] = [];

  if (message.role === 'assistant') {
    for (const descriptor of extractAssistantImageDescriptors(message)) {
      if (descriptor.kind === 'external') {
        entries.push({
          item: {
            title: descriptor.title,
            alt: descriptor.alt,
            fullUrl: descriptor.fullUrl,
          },
        });
      } else if (descriptor.kind === 'local') {
        const item = createLocalImageItem(
          descriptor.rawPath,
          descriptor.alt,
          descriptor.title,
          descriptor.mode,
          fileContext,
          sessionId,
          cache,
          resolveToken,
        );
        if (item) entries.push({ item });
      } else if (sessionId && descriptor.toolId) {
        const fullUrl = generatedImageUrl(sessionId, descriptor.toolId);
        entries.push({
          item: createAuthImageLightboxItem({
            title: GENERATED_IMAGE_META.title,
            alt: GENERATED_IMAGE_META.alt,
            downloadName: GENERATED_IMAGE_META.downloadName(descriptor.toolId),
            fullUrl,
            thumbUrl: `${fullUrl}?variant=thumb`,
            cache,
            resolveToken,
          }),
        });
      }
    }
  }

  // 用户正文不走 Markdown 渲染，仅收集其图片附件；助手消息末尾同样附带附件图片。
  appendAttachmentImageEntries(entries, message.attachments, cache, resolveToken);
  return entries;
}

function resolveElementFileContext(el: HTMLElement, fallback: LocalImageFileContext): LocalImageFileContext {
  const msgEl = el.closest?.('.msg') as HTMLElement | null;
  if (msgEl) {
    const stamped = readMessageFileContext(msgEl.dataset || {});
    // 与 local-inline-image.ts 对齐：存在 .msg 快照容器但缺失根目录时返回 {}，不回退全局活动项目。
    return stamped ? { projectId: stamped.projectId, root: stamped.root } : {};
  }
  return fallback;
}

function collectEntriesFromElement(
  root: ParentNode,
  sessionId: string,
  fallbackFileContext: LocalImageFileContext,
  cache: GeneratedImageCache,
  resolveToken: () => string,
): CollectedGalleryEntry[] {
  const nodes = root.querySelectorAll<HTMLElement>(GALLERY_DOM_SELECTOR);
  const entries: CollectedGalleryEntry[] = [];
  for (const node of nodes) {
    const resolver = getChatImageHostResolver(node);
    if (resolver) {
      const resolved = resolver();
      if (resolved) entries.push({ item: resolved, sourceEl: node });
      continue;
    }
    if (node.classList?.contains('chat-local-image')) {
      const rawPath = (node.dataset?.localImagePath || '').trim();
      const mode = node.dataset?.localImageMode === 'link' ? 'link' : 'markdown';
      if (!rawPath || node.hidden) continue;
      if (mode === 'link' && node.dataset?.localImageState === 'error') continue;
      const item = createLocalImageItem(
        rawPath,
        (node.dataset?.localImageAlt || '').trim(),
        (node.dataset?.localImageTitle || '').trim(),
        mode,
        resolveElementFileContext(node, fallbackFileContext),
        sessionId,
        cache,
        resolveToken,
      );
      if (item) entries.push({ item, sourceEl: node });
      continue;
    }
    if (node.tagName === 'IMG' && node.classList?.contains('md-inline-image')) {
      if (node.closest?.('a')) continue;
      const img = node as HTMLImageElement;
      const src = img.src || img.getAttribute('src') || '';
      if (!src) continue;
      entries.push({
        item: {
          title: img.alt || EXTERNAL_IMAGE_META.title,
          alt: img.alt || EXTERNAL_IMAGE_META.alt,
          fullUrl: src,
          triggerEl: img,
        },
        sourceEl: img,
      });
    }
  }
  return entries;
}

/** 收集当前会话内所有已加载图片（含虚拟列表离屏消息与实时流式消息），并精确定位被点击项。 */
export function collectSessionImageGallery(options: CollectSessionImageGalleryOptions = {}): {
  items: ImageLightboxItem[];
  initialIndex: number;
} {
  const cache = options.cache ?? chatImageCache;
  // 不捕获旧 token 快照回退：若登出/force_logout 清空 authToken，切图应明确失败而非复用旧凭据。
  const resolveToken = options.resolveToken ?? readLiveAuthToken;
  const virtualList = options.virtualList !== undefined ? options.virtualList : getActiveVirtualMessageList();
  const fallbackFileContext = options.fileContext ?? (getCurrentFileContext() || {});

  const entries: CollectedGalleryEntry[] = [];
  if (virtualList && virtualList.isActive() && virtualList.getMessageCount() > 0) {
    const sessionId = options.sessionId ?? (virtualList.getSessionId() || sessionState.currentSessionId || '');
    const messages = virtualList.getMessages();
    for (let index = 0; index < messages.length; index += 1) {
      const mountedEl = virtualList.getElementByIndex(index);
      if (mountedEl) {
        entries.push(...collectEntriesFromElement(mountedEl, sessionId, fallbackFileContext, cache, resolveToken));
      } else {
        entries.push(...extractEntriesFromMessage(messages[index], sessionId, fallbackFileContext, cache, resolveToken));
      }
    }
  } else {
    const sessionId = options.sessionId ?? (sessionState.currentSessionId || '');
    const fallbackRoot = options.messagesRoot
      ?? options.activeSourceEl?.closest?.('#messages')
      ?? (typeof document !== 'undefined' ? document.getElementById('messages') : null)
      ?? options.activeSourceEl?.closest?.('.msg')
      ?? null;
    if (fallbackRoot) {
      entries.push(...collectEntriesFromElement(fallbackRoot, sessionId, fallbackFileContext, cache, resolveToken));
    }
  }

  if (options.activeSourceEl) {
    const matchedIndex = entries.findIndex((entry) => entry.sourceEl === options.activeSourceEl);
    if (matchedIndex >= 0) {
      if (options.clickedItem) {
        entries[matchedIndex].item = {
          ...entries[matchedIndex].item,
          ...options.clickedItem,
        };
      }
      return {
        items: entries.map((entry) => entry.item),
        initialIndex: matchedIndex,
      };
    }
  }

  if (options.clickedItem) {
    return { items: [options.clickedItem], initialIndex: 0 };
  }
  return { items: entries.map((entry) => entry.item), initialIndex: 0 };
}

/** 收集整会话画廊并打开灯箱；无匹配或单图时自动平滑退化为单图预览。 */
export function openSessionImageLightbox(
  clickedOptions: ImageLightboxItem,
  sourceEl?: HTMLElement | null,
): void {
  const { items, initialIndex } = collectSessionImageGallery({
    activeSourceEl: sourceEl ?? null,
    clickedItem: clickedOptions,
  });
  openImageLightbox({
    items,
    initialIndex,
    triggerEl: clickedOptions.triggerEl,
  });
}
