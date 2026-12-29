import { openMermaidFullscreen } from './mermaid-fullscreen';
import { EXTERNAL_IMAGE_META } from './session-image-descriptors';
import { openSessionImageLightbox } from './session-image-gallery';
import { setupMermaidRendering } from './mermaid';
import { setupLocalInlineImageRendering } from './local-inline-image';
import { isClosedMermaidFence } from './mermaid-runtime';
import { extractFileLocation, isInlineLocalImagePath } from '../files/paths';
import { decodeMarkup, decorateFilePaths } from '../files/path-markup';
import { escapeHtml, normalizeSafeHref } from '../../utils';
import { showToast } from '../toast';
import { copyText } from './clipboard';
import { buildCsvPreviewSrcdoc, buildMarkdownPreviewSrcdoc, PREVIEW_SRCDOC_CSP } from './preview-templates';

declare const marked: any;
declare const hljs: any;

const PREVIEW_LANGS = new Set(['html', 'svg']);
const RENDER_LANGS = new Set(['md', 'markdown', 'json', 'csv']);
const previewCodeMap = new Map<number, string>();
let previewCodeId = 0;
let markdownRenderingSetup = false;

declare global {
  interface Window {
    ccCopyCode: (btn: HTMLElement) => void;
    ccMermaidFullscreen: (btn: HTMLElement) => void;
    ccTogglePreview: (btn: HTMLElement) => void;
  }
}

function sanitizePreviewMarkup(markup: unknown): string {
  if (!markup) return '';
  let safe = String(markup);
  safe = safe.replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '');
  safe = safe.replace(/<iframe[\s\S]*?>[\s\S]*?<\/iframe>/gi, '');
  safe = safe.replace(/\son[a-z]+\s*=\s*(['"]).*?\1/gis, '');
  safe = safe.replace(/\son[a-z]+\s*=\s*[^\s>]+/gi, '');
  safe = safe.replace(/\s(href|src)\s*=\s*(['"])\s*javascript:[\s\S]*?\2/gi, ' $1="#"');
  safe = safe.replace(/\s(href|src)\s*=\s*javascript:[^\s>]+/gi, ' $1="#"');
  return safe;
}

function buildSafePreviewSrcdoc(markup: unknown): string {
  return `${PREVIEW_SRCDOC_CSP}${sanitizePreviewMarkup(markup)}`;
}

function buildMarkdownSrcdoc(code: string): string {
  let html;
  try { html = marked.parse(code); } catch { html = escapeHtml(code); }
  return buildMarkdownPreviewSrcdoc(html);
}

function buildCsvSrcdoc(code: string): string {
  const rows = code.trim().split('\n').map((r) => r.split(',').map((c) => c.trim().replace(/^"|"$/g, '')));
  return buildCsvPreviewSrcdoc(rows);
}

function createMarkdownRenderer() {
  const renderer = new marked.Renderer();
  renderer.html = function (html: string) {
    return escapeHtml(html || '');
  };
  renderer.link = function (href: string, title: string, text: string) {
    const rawHref = String(href || '').trim();
    const rawText = String(text || '');
    const hasLocalImage = /<span\b[^>]*\bclass="[^"]*\bchat-local-image\b/i.test(rawText);
    const hasInlineImg = /<img\b/i.test(rawText);
    const loc = extractFileLocation(rawHref);
    // 相对路径与本机 file:// 链接统一保留为文件操作入口，操作时用消息根节点保存的项目归属解析。
    if (loc) {
      const linkPath = loc.line
        ? `${loc.path}:${loc.line}${loc.column ? `:${loc.column}` : ''}`
        : loc.path;
      // 链接内已包裹本地图片占位（如 [![alt](local.png)](local.png)）时平级输出，避免 <a> 内嵌 <button> 且不重复渲染。
      if (hasLocalImage) {
        const plainLabel = decodeMarkup(rawText.replace(/<[^>]*>/g, '')).trim() || loc.path;
        return `<a href="#" class="local-file-link" data-path="${escapeHtml(linkPath)}" title="文件操作">${escapeHtml(plainLabel)}</a>${rawText}`;
      }
      const anchor = `<a href="#" class="local-file-link" data-path="${escapeHtml(linkPath)}" title="文件操作">${rawText || escapeHtml(loc.path)}</a>`;
      // 指向本机常见栅格图片的文件链接（如 Antigravity image-generator 输出的 file:// 链接）自动在气泡内联预览。
      if (!hasInlineImg && !loc.line && isInlineLocalImagePath(loc.path)) {
        const plainAlt = decodeMarkup(rawText.replace(/<[^>]*>/g, '')).trim() || loc.path;
        return `${anchor}<span class="chat-local-image chat-local-image-link-preview" data-local-image-path="${escapeHtml(loc.path)}" data-local-image-alt="${escapeHtml(plainAlt)}" data-local-image-mode="link"></span>`;
      }
      return anchor;
    }
    const safeHref = normalizeSafeHref(href, { externalOnly: false, allowRelative: true });
    if (!safeHref) return rawText;
    const safeTitle = title ? ` title="${escapeHtml(title)}"` : '';
    const isExternal = /^https?:\/\//i.test(safeHref);
    const externalAttrs = isExternal ? ' target="_blank" rel="noopener noreferrer"' : '';
    if (hasLocalImage) {
      const plainLabel = decodeMarkup(rawText.replace(/<[^>]*>/g, '')).trim() || safeHref;
      return `<a href="${escapeHtml(safeHref)}"${safeTitle}${externalAttrs}>${escapeHtml(plainLabel)}</a>${rawText}`;
    }
    return `<a href="${escapeHtml(safeHref)}"${safeTitle}${externalAttrs}>${rawText || ''}</a>`;
  };
  renderer.image = function (href: string, title: string, text: string) {
    const rawHref = String(href || '').trim();
    const safeHref = normalizeSafeHref(rawHref, { externalOnly: false, allowRelative: false, allowDataImage: true });
    if (safeHref) {
      const safeTitle = title ? ` title="${escapeHtml(title)}"` : '';
      return `<img class="md-inline-image" loading="lazy" decoding="async" src="${escapeHtml(safeHref)}" alt="${escapeHtml(text || '')}"${safeTitle}>`;
    }
    // 支持 ![说明](file:///...jpg) 或本地路径图片：输出受控占位节点，由 local-inline-image 经鉴权接口加载。
    const loc = extractFileLocation(rawHref);
    if (!loc || loc.line) return '';
    return `<span class="chat-local-image" data-local-image-path="${escapeHtml(loc.path)}" data-local-image-alt="${escapeHtml(text || '')}" data-local-image-title="${escapeHtml(title || '')}" data-local-image-mode="markdown"></span>`;
  };
  renderer.code = function (code: string, language: string) {
    const pendingMermaid = language === 'mermaid-pending';
    const isMermaid = /^mermaid(?:\s|$)/i.test(language || '');
    const lang = pendingMermaid || isMermaid ? 'mermaid' : (language || 'plaintext').toLowerCase();
    if (lang === 'mermaid' && !pendingMermaid) {
      return `<div class="code-block-wrapper has-preview" data-mermaid>
        <div class="code-block-header"><span>mermaid</span><div class="code-block-actions">
        <button class="code-preview-btn" onclick="ccTogglePreview(this)">View</button>
        <button class="code-preview-btn mermaid-fullscreen-btn" onclick="ccMermaidFullscreen(this)" disabled aria-label="全屏查看 Mermaid 图表">全屏</button>
        <button class="code-copy-btn" onclick="ccCopyCode(this)">Copy</button></div></div>
        <div class="code-preview-pane code-render-pane mermaid-display" data-rtype="mermaid" role="img" aria-label="Mermaid 图表"></div>
        <pre><code class="language-mermaid">${escapeHtml(code)}</code></pre></div>`;
    }
    let highlighted;
    try {
      if (hljs.getLanguage(lang)) {
        highlighted = hljs.highlight(code, { language: lang }).value;
      } else {
        highlighted = hljs.highlightAuto(code).value;
      }
    } catch {
      highlighted = escapeHtml(code);
    }
    const canPreview = PREVIEW_LANGS.has(lang);
    const canRender = RENDER_LANGS.has(lang);
    const hasAction = canPreview || canRender;
    const btnLabel = canRender ? 'View' : 'Preview';
    const renderType = canPreview ? 'html' : ((['md', 'markdown'].includes(lang)) ? 'md' : lang);
    const actionBtn = hasAction
      ? `<button class="code-preview-btn" onclick="ccTogglePreview(this)">${btnLabel}</button>`
      : '';
    const previewPane = canPreview
      ? `<div class="code-preview-pane"><iframe class="code-preview-iframe" sandbox="allow-same-origin" loading="lazy" referrerpolicy="no-referrer"></iframe></div>`
      : canRender
        ? `<div class="code-preview-pane code-render-pane" data-rtype="${escapeHtml(renderType)}"></div>`
        : '';
    const cid = hasAction ? (++previewCodeId) : 0;
    if (hasAction) previewCodeMap.set(cid, code);
    return `<div class="code-block-wrapper${hasAction ? ' has-preview' : ''}"${hasAction ? ` data-cid="${cid}"` : ''}>
    <div class="code-block-header">
      <span>${escapeHtml(lang)}</span>
      <div class="code-block-actions">${actionBtn}<button class="code-copy-btn" onclick="ccCopyCode(this)">Copy</button></div>
    </div>
    ${previewPane}<pre><code class="hljs language-${escapeHtml(lang)}">${highlighted}</code></pre>
  </div>`;
  };
  return renderer;
}

function installMarkdownGlobals(): void {
  window.ccMermaidFullscreen = openMermaidFullscreen;
  window.ccCopyCode = function (btn: HTMLElement) {
    const wrapper = btn.closest('.code-block-wrapper') as HTMLElement | null;
    if (!wrapper) return;
    const cid = wrapper.dataset.cid ? Number(wrapper.dataset.cid) : 0;
    const codeEl = wrapper.querySelector('code');
    const code = (cid && previewCodeMap.has(cid)) ? previewCodeMap.get(cid) || '' : codeEl?.textContent || '';
    const onCopied = () => {
      btn.textContent = 'Copied!';
      setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
    };
    const onFailed = () => {
      showToast('复制失败，请手动复制代码');
    };
    copyText(code, onCopied, onFailed);
  };

  window.ccTogglePreview = function (btn: HTMLElement) {
    const wrapper = btn.closest('.code-block-wrapper') as HTMLElement | null;
    if (!wrapper) return;
    const inPreview = wrapper.classList.contains('preview-mode');
    if (wrapper.hasAttribute('data-mermaid')) wrapper.dataset.mermaidView = inPreview ? 'source' : 'diagram';
    if (inPreview) {
      wrapper.classList.remove('preview-mode');
      const renderPane = wrapper.querySelector('.code-render-pane');
      btn.textContent = renderPane ? 'View' : 'Preview';
    } else {
      const iframe = wrapper.querySelector('.code-preview-iframe') as HTMLIFrameElement | null;
      const renderPane = wrapper.querySelector('.code-render-pane') as HTMLElement | null;
      const cid = wrapper.dataset.cid ? Number(wrapper.dataset.cid) : 0;
      const rawCode = (cid && previewCodeMap.has(cid)) ? previewCodeMap.get(cid) || '' : '';
      if (iframe && !iframe.dataset.loaded) {
        iframe.srcdoc = buildSafePreviewSrcdoc(rawCode);
        iframe.dataset.loaded = '1';
      } else if (renderPane && !renderPane.dataset.loaded) {
        const rtype = renderPane.dataset.rtype || '';
        if (rtype === 'md' || rtype === 'markdown') {
          const iframe2 = document.createElement('iframe');
          iframe2.className = 'code-preview-iframe';
          iframe2.setAttribute('sandbox', 'allow-same-origin');
          iframe2.setAttribute('referrerpolicy', 'no-referrer');
          iframe2.srcdoc = buildMarkdownSrcdoc(rawCode);
          renderPane.appendChild(iframe2);
        } else if (rtype === 'csv') {
          const iframe2 = document.createElement('iframe');
          iframe2.className = 'code-preview-iframe';
          iframe2.setAttribute('sandbox', 'allow-same-origin');
          iframe2.setAttribute('referrerpolicy', 'no-referrer');
          iframe2.srcdoc = buildCsvSrcdoc(rawCode);
          renderPane.appendChild(iframe2);
        } else if (rtype === 'json') {
          const pre = document.createElement('pre');
          pre.className = 'json-render-pre';
          pre.textContent = (() => { try { return JSON.stringify(JSON.parse(rawCode), null, 2); } catch { return rawCode; } })();
          renderPane.appendChild(pre);
        }
        renderPane.dataset.loaded = '1';
      }
      wrapper.classList.add('preview-mode');
      btn.textContent = 'Source';
    }
  };

}

export function setupMarkdownRendering(): void {
  // 两个观察器各自维护幂等状态，放在 markdownRenderingSetup 守卫之前，确保 #messages 晚挂载时仍可补装。
  setupMermaidRendering();
  setupLocalInlineImageRendering();
  if (markdownRenderingSetup) return;
  markdownRenderingSetup = true;
  marked.setOptions({ renderer: createMarkdownRenderer(), breaks: true, gfm: true });
  installMarkdownGlobals();
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    // Markdown 外链图片点击直接打开页内灯箱，若图片外层本身是链接则保持原跳转行为。
    document.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      if (!target || !target.matches?.('img.md-inline-image')) return;
      if (target.closest('a')) return;
      const img = target as HTMLImageElement;
      if (!img.src) return;
      openSessionImageLightbox({
        title: img.alt || EXTERNAL_IMAGE_META.title,
        alt: img.alt || EXTERNAL_IMAGE_META.alt,
        fullUrl: img.src,
        triggerEl: img,
      }, img);
    });
  }
}

export function clearPreviewCode(): void {
  previewCodeMap.clear();
  previewCodeId = 0;
}

export function renderMarkdown(text: string): string {
  setupMarkdownRendering();
  if (!text) return '';
  try {
    return decorateFilePaths(marked.parse(text, { walkTokens(token: { type: string; lang?: string; raw?: string }) {
      // 保留 marked 自身的 fence 解析（含列表/引用），只对 Mermaid 检查是否已闭合。
      if (token.type === 'code' && /^mermaid(?:\s|$)/i.test(token.lang || '') && !isClosedMermaidFence(token.raw || '')) {
        token.lang = 'mermaid-pending';
      }
    } }));
  }
  catch { return escapeHtml(text); }
}
