import { generatedImageUrl } from '../../shared/generated-images';
import type { ToolCallSegment } from './types';
import { GeneratedImageCache, type GeneratedImageAsset } from './generated-image-cache';

/** 视图离开时释放租约；缓存保留近期原图，避免每次切会话都下载和解码。 */
const views = new Map<HTMLElement, () => void>();
const imageCache = new GeneratedImageCache();
let observer: MutationObserver | undefined;
function releaseDetachedViews(): void {
  for (const [element, release] of views) {
    if (element.isConnected) continue;
    release(); views.delete(element);
  }
  if (!views.size) { observer?.disconnect(); observer = undefined; }
}

/** 生图结果用认证请求读取，不经过 Markdown URL 过滤，也不把 token 写入 src。 */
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
  host.textContent = '正在加载生成的图片…';
  const lease = imageCache.acquire(generatedImageUrl(options.sessionId, tool.id), options.token);
  let released = false;
  views.set(host, () => { released = true; lease.release(); });
  observer ??= new MutationObserver(releaseDetachedViews);
  observer.observe(document.body, { childList: true, subtree: true });
  const display = (asset: GeneratedImageAsset) => {
    const fullSize = document.createElement('a');
    fullSize.href = asset.url; fullSize.target = '_blank'; fullSize.rel = 'noopener noreferrer';
    fullSize.title = '查看原图';
    const image = document.createElement('img'); image.src = asset.url; image.alt = 'Codex 生成的图片';
    image.onerror = () => { host.textContent = '生成图片解码失败'; };
    fullSize.append(image);
    const download = document.createElement('a'); download.href = asset.url;
    const extension = asset.mime === 'image/jpeg' ? 'jpg' : asset.mime.slice('image/'.length);
    download.download = `codex-${tool.id}.${extension}`; download.textContent = '保存图片';
    host.replaceChildren(fullSize, download);
  };
  // 命中缓存时同步挂图，不先闪一次“正在加载”；构建中的节点尚未插入 DOM，不能在此检查 isConnected。
  if (lease.image) { display(lease.image); return host; }
  void lease.ready.then(asset => {
    if (!host.isConnected) { releaseDetachedViews(); return; }
    if (!released) display(asset);
  }).catch(reason => {
    if (released) return;
    if (host.isConnected) host.textContent = reason instanceof Error ? reason.message : String(reason);
    releaseDetachedViews();
  });
  return host;
}
