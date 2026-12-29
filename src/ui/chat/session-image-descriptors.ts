/**
 * 会话内图片描述符与解析底座（纯函数层）：
 * - 仅依赖无 DOM 副作用的纯工具与 shared 层，不持有任何全局可变运行时注册表，也不依赖灯箱视图组件；
 * - 统一承载附件/生图可展示判定、共享默认文案与 URL 构造、助手分段去重、@lezer/markdown GFM 图片提取，
 *   以及基于不可变消息对象的 WeakMap 解析结果缓存。
 */

import { GFM, parser } from '@lezer/markdown';
import {
  isAskQuestionToolSegment,
  isDuplicateAskQuestionFallbackText,
  normalizeAskQuestionList,
} from '../../shared/ask-question-tool';
import { isImageGenerationKind } from '../../shared/generated-images';
import { questionHistorySegmentSchema } from '../../shared/question-history';
import { normalizeSafeHref } from '../../utils';
import { decodeMarkup } from '../files/path-markup';
import {
  extractFileLocation,
  isAbsoluteFilePath,
  isInlineLocalImagePath,
  resolveClientFileLocation,
} from '../files/paths';
import { toolKind } from './tool-model';
import type { AssistantSegment, ChatMessage, TextSegment, ToolCallSegment } from './types';

export interface MessageAttachment {
  id?: string;
  kind?: string;
  filename?: string;
  mime?: string;
  size?: number;
  storageState?: string;
  expiresAt?: string | null;
}

export interface LocalImageFileContext {
  projectId?: string;
  root?: string;
}

export type ExtractedMarkdownImage =
  | {
    kind: 'external';
    fullUrl: string;
    alt: string;
    title: string;
  }
  | {
    kind: 'local';
    mode: 'markdown' | 'link';
    rawPath: string;
    alt: string;
    title: string;
  };

export type MessageImageDescriptor =
  | {
    kind: 'external';
    fullUrl: string;
    alt: string;
    title: string;
  }
  | {
    kind: 'local';
    mode: 'markdown' | 'link';
    rawPath: string;
    alt: string;
    title: string;
  }
  | {
    kind: 'generated';
    toolId: string;
  };

/** 各类聊天图片的共享默认展示文案，避免宿主与离屏画廊各自硬编码。 */
export const GENERATED_IMAGE_META = {
  title: '生成的图片',
  alt: 'Codex 生成的图片',
  downloadName: (toolId: string) => `codex-${toolId}`,
} as const;

export const EXTERNAL_IMAGE_META = {
  title: '查看图片',
  alt: '图片预览',
} as const;

const markdownImageParser = parser.configure([GFM]);
const SKIPPED_SYNTAX_NODES = new Set(['FencedCode', 'CodeBlock', 'InlineCode', 'HTMLBlock', 'HTMLTag']);

/** 仅按不可变 ChatMessage 引用缓存纯图片提取结果，快照更新或切会话后自动失效回收。 */
const messageImageDescriptorCache = new WeakMap<ChatMessage, MessageImageDescriptor[]>();

/** 构造用户上传图片附件的鉴权资源路径（token 永不进 URL）。 */
export function attachmentImageUrl(attachmentId: string): string {
  return `/api/attachments/${encodeURIComponent(String(attachmentId || '').trim())}`;
}

/** 判定附件是否为可内联预览/灯箱查看的图片附件。 */
export function isImageAttachment(attachment: MessageAttachment): boolean {
  if (attachment.kind === 'image') return true;
  if (attachment.kind === 'file') return false;
  const mime = String(attachment.mime || '').trim().toLowerCase();
  return !mime || mime.startsWith('image/');
}

/** 判定附件是否已过期（含服务端标记或本地到期时间戳）。 */
export function isAttachmentExpired(attachment: MessageAttachment): boolean {
  if (attachment.storageState === 'expired') return true;
  if (attachment.expiresAt) {
    const expiresAtMs = new Date(attachment.expiresAt).getTime();
    if (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now()) return true;
  }
  return false;
}

/** 解析原生生图工具结果中的 imageError 字段；普通截断文本不报错。 */
export function resolveGeneratedImageError(tool: ToolCallSegment): string | undefined {
  if (typeof tool.result === 'string' && tool.result.startsWith('{')) {
    try {
      const parsed = JSON.parse(tool.result) as { imageError?: unknown };
      if (typeof parsed.imageError === 'string') return parsed.imageError;
    } catch {
      /* 历史普通工具文本不一定是完整 JSON；不把它作为图片地址或错误使用。 */
    }
  }
  return undefined;
}

/** 判定 AI 生图工具是否具备在灯箱中展示的完整身份与成功状态。 */
export function isRenderableGeneratedImageTool(tool: ToolCallSegment): boolean {
  if (!tool || tool.done === false) return false;
  if (resolveGeneratedImageError(tool)) return false;
  if (tool.meta?.status === 'failed') return false;
  return Boolean(tool.id);
}

/** 提取路径末级文件名作为默认 alt 或下载文件名。 */
export function extractImageBasename(filePath: string): string {
  const parts = String(filePath || '').split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || 'image';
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
  const absolute = isAbsoluteFilePath(targetPath);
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
  if (!isAbsoluteFilePath(targetPath) && projectId) params.set('projectId', projectId);
  if (variant === 'thumb') params.set('variant', 'thumb');
  return `/api/files/image?${params.toString()}`;
}

function isTextSegment(segment: AssistantSegment): segment is TextSegment {
  return segment.type === 'text';
}

function isToolCallSegment(segment: AssistantSegment): segment is ToolCallSegment & { type: 'tool_call' } {
  return segment.type === 'tool_call';
}

/** 获取助手消息的原始分段列表；缺失 segments 时统一从 content 与 toolCalls 回退拼装。 */
export function getRawAssistantSegments(message: ChatMessage): AssistantSegment[] {
  if (Array.isArray(message?.segments) && message.segments.length > 0) {
    return message.segments;
  }
  const fallback: AssistantSegment[] = [];
  if (typeof message?.content === 'string' && message.content) {
    fallback.push({
      type: 'text',
      text: message.content,
      ...(message.format === 'user-input-failure' ? { format: message.format } : {}),
    });
  }
  if (Array.isArray(message?.toolCalls)) {
    for (const tool of message.toolCalls) {
      if (!tool) continue;
      fallback.push({ type: 'tool_call', ...tool, done: tool.done !== false });
    }
  }
  return fallback;
}

/**
 * 过滤 Antigravity ACP 在调用 ask_question 后紧跟吐出的重复纯文本问题清单（忽略中间纯空白文本段）。
 * 供渲染层（assistant-segments.ts）与画廊提取层共用同一套前驱判定规则，保留非文本分段参与阻断。
 */
export function dedupeAskQuestionFallbackSegments<T extends AssistantSegment>(segments: T[]): T[] {
  const deduped: T[] = [];
  for (const segment of segments) {
    if (isTextSegment(segment)) {
      let prevIdx = deduped.length - 1;
      while (prevIdx >= 0) {
        const candidate = deduped[prevIdx];
        if (!isTextSegment(candidate) || candidate.text.trim()) break;
        prevIdx -= 1;
      }
      const previous = prevIdx >= 0 ? deduped[prevIdx] : null;
      if (previous && isToolCallSegment(previous) && isAskQuestionToolSegment(previous)) {
        const questions = normalizeAskQuestionList(previous.input);
        if (isDuplicateAskQuestionFallbackText(segment.text, questions)) {
          continue;
        }
      }
    }
    deduped.push(segment);
  }
  return deduped;
}

type AstNode = ReturnType<ReturnType<typeof markdownImageParser.parse>['topNode']['getChildren']>[number];

function normalizeLinkRefLabel(rawLabel: string): string {
  let label = rawLabel.trim();
  if (label.startsWith('[') && label.endsWith(']')) {
    label = label.slice(1, -1);
  }
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

function unwrapAngleUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function unwrapLinkTitle(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === '(' && last === ')')) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/** 找到节点内与起始 '[' 配对的 ']' 结束下标，读取 Image alt 或 Link label 原文并解码 HTML 实体。 */
function extractBracketInnerText(text: string, node: AstNode, startOffset: number): string {
  let child = node.firstChild;
  while (child) {
    if (child.name === 'LinkMark' && text.slice(child.from, child.to) === ']') {
      return decodeMarkup(text.slice(startOffset, child.from));
    }
    child = child.nextSibling;
  }
  return '';
}

function readLinkOrImageTarget(
  text: string,
  node: AstNode,
  fallbackLabel: string,
  references: Map<string, { url: string; title: string }>,
): { href: string; title: string } | null {
  let rawUrl = '';
  let rawTitle = '';
  let refLabel = '';
  let child = node.firstChild;
  while (child) {
    if (child.name === 'URL') rawUrl = text.slice(child.from, child.to);
    else if (child.name === 'LinkTitle') rawTitle = text.slice(child.from, child.to);
    else if (child.name === 'LinkLabel') refLabel = text.slice(child.from, child.to);
    child = child.nextSibling;
  }
  if (rawUrl) {
    return {
      href: decodeMarkup(unwrapAngleUrl(rawUrl)),
      title: rawTitle ? decodeMarkup(unwrapLinkTitle(rawTitle)) : '',
    };
  }
  const normalizedRef = refLabel && refLabel !== '[]'
    ? normalizeLinkRefLabel(refLabel)
    : normalizeLinkRefLabel(fallbackLabel);
  if (!normalizedRef) return null;
  const resolved = references.get(normalizedRef);
  if (!resolved) return null;
  return { href: resolved.url, title: resolved.title };
}

function isRenderableImageNode(
  text: string,
  node: AstNode,
  references: Map<string, { url: string; title: string }>,
): boolean {
  const altStart = node.from + (text.startsWith('![', node.from) ? 2 : 0);
  const alt = extractBracketInnerText(text, node, altStart).trim();
  const target = readLinkOrImageTarget(text, node, alt, references);
  if (!target || !target.href) return false;
  if (normalizeSafeHref(target.href, { externalOnly: false, allowRelative: false, allowDataImage: true })) {
    return true;
  }
  const loc = extractFileLocation(target.href);
  return Boolean(loc && !loc.line);
}

function subtreeHasRenderableImage(
  text: string,
  node: AstNode,
  references: Map<string, { url: string; title: string }>,
): boolean {
  let child = node.firstChild;
  while (child) {
    if (child.name === 'Image' && isRenderableImageNode(text, child, references)) return true;
    if (subtreeHasRenderableImage(text, child, references)) return true;
    child = child.nextSibling;
  }
  return false;
}

/**
 * 使用 @lezer/markdown（GFM）按文档顺序提取 Markdown 文本中所有可进灯箱的图片：
 * - 跳过代码块、行内代码与原始 HTML 块/标签；
 * - 解码 HTML 实体以对齐 markdown.ts（marked）展示口径；
 * - 保留外链/data 图片（仅当未包裹在 <a> 内，与 markdown.ts 点击行为一致）；
 * - 保留本地 ![alt](path) 与无行号图片链接 [alt](path)（含 file://、sandbox:/ 与相对路径）；
 * - 链接内包裹本地图片（[![alt](a.png)](a.png)）只产出一次 markdown 本地预览，避免重复。
 */
export function extractMarkdownImages(text: string): ExtractedMarkdownImage[] {
  if (!text || !text.includes('[')) return [];
  const tree = markdownImageParser.parse(text);
  const references = new Map<string, { url: string; title: string }>();

  // 仅当存在参考式定义分隔符时才做首轮收集，避免普通消息多遍历一次。
  if (text.includes(']:')) {
    tree.iterate({
      enter(nodeRef) {
        if (nodeRef.name !== 'LinkReference') return;
        const node = nodeRef.node;
        let label = '';
        let url = '';
        let title = '';
        let child = node.firstChild;
        while (child) {
          if (child.name === 'LinkLabel' && !label) label = text.slice(child.from, child.to);
          else if (child.name === 'URL' && !url) url = text.slice(child.from, child.to);
          else if (child.name === 'LinkTitle' && !title) title = text.slice(child.from, child.to);
          child = child.nextSibling;
        }
        const key = normalizeLinkRefLabel(label);
        if (key && url && !references.has(key)) {
          references.set(key, {
            url: decodeMarkup(unwrapAngleUrl(url)),
            title: title ? decodeMarkup(unwrapLinkTitle(title)) : '',
          });
        }
        return false;
      },
    });
  }

  const results: ExtractedMarkdownImage[] = [];
  // 在 enter 登记含图 Link 的起始位置，leave 阶段 O(1) 配对出栈，避免重复子树扫描。
  const imageLinkStarts = new Set<number>();

  tree.iterate({
    enter(nodeRef) {
      const name = nodeRef.name;
      if (SKIPPED_SYNTAX_NODES.has(name)) return false;

      if (name === 'Image') {
        const node = nodeRef.node;
        const altStart = node.from + (text.startsWith('![', node.from) ? 2 : 0);
        const alt = extractBracketInnerText(text, node, altStart).trim();
        const target = readLinkOrImageTarget(text, node, alt, references);
        if (!target || !target.href) return false;

        const safeHref = normalizeSafeHref(target.href, {
          externalOnly: false,
          allowRelative: false,
          allowDataImage: true,
        });
        if (safeHref) {
          // 包裹在外链 <a> 内的外链图片保持原有链接跳转语义，不进入灯箱。
          if (imageLinkStarts.size === 0) {
            results.push({
              kind: 'external',
              fullUrl: safeHref,
              alt: alt || EXTERNAL_IMAGE_META.alt,
              title: alt || EXTERNAL_IMAGE_META.title,
            });
          }
          return false;
        }

        // 本地图片无论是否被外层链接包裹，markdown.ts 都会平级输出可点击预览节点。
        const loc = extractFileLocation(target.href);
        if (loc && !loc.line) {
          const fallbackName = extractImageBasename(loc.path);
          const resolvedAlt = alt || fallbackName;
          results.push({
            kind: 'local',
            mode: 'markdown',
            rawPath: loc.path,
            alt: resolvedAlt,
            title: target.title || resolvedAlt,
          });
        }
        return false;
      }

      if (name === 'Link') {
        const node = nodeRef.node;
        if (subtreeHasRenderableImage(text, node, references)) {
          // 外层链接包含有效图片时继续向下遍历，自身不重复产出 link 模式预览。
          imageLinkStarts.add(node.from);
          return;
        }
        const labelStart = node.from + (text.startsWith('[', node.from) ? 1 : 0);
        const label = extractBracketInnerText(text, node, labelStart).trim();
        const target = readLinkOrImageTarget(text, node, label, references);
        if (target && target.href) {
          const loc = extractFileLocation(target.href);
          if (loc && !loc.line && isInlineLocalImagePath(loc.path)) {
            const resolvedLabel = label || loc.path;
            results.push({
              kind: 'local',
              mode: 'link',
              rawPath: loc.path,
              alt: resolvedLabel,
              title: resolvedLabel,
            });
          }
        }
        return false;
      }
      return undefined;
    },
    leave(nodeRef) {
      if (nodeRef.name === 'Link') {
        imageLinkStarts.delete(nodeRef.from);
      }
    },
  });

  return results;
}

/** 按渲染相同顺序提取助手消息中的纯图片描述符（与 assistant-segments.ts 对齐前置过滤与 ask_question 去重规则）。 */
export function extractAssistantImageDescriptors(message: ChatMessage): MessageImageDescriptor[] {
  const cached = messageImageDescriptorCache.get(message);
  if (cached) return cached;

  const rawSegments: AssistantSegment[] = [];
  for (const segment of getRawAssistantSegments(message)) {
    if (!segment) continue;
    if (segment.type === 'question_history') {
      const validated = questionHistorySegmentSchema.safeParse(segment);
      if (validated.success) rawSegments.push(validated.data);
      continue;
    }
    if (segment.type === 'tool_call') {
      rawSegments.push({ ...segment, type: 'tool_call', done: segment.done !== false });
      continue;
    }
    if (segment.type === 'text' && segment.text) {
      rawSegments.push(segment);
    }
  }

  const deduped = dedupeAskQuestionFallbackSegments(rawSegments);
  const descriptors: MessageImageDescriptor[] = [];

  for (const segment of deduped) {
    if (isTextSegment(segment)) {
      if (segment.format === 'user-input-failure' || !segment.text) continue;
      for (const image of extractMarkdownImages(segment.text)) {
        descriptors.push(image);
      }
    } else if (isToolCallSegment(segment)) {
      if (isImageGenerationKind(toolKind(segment)) && isRenderableGeneratedImageTool(segment) && segment.id) {
        descriptors.push({ kind: 'generated', toolId: segment.id });
      }
    }
  }

  messageImageDescriptorCache.set(message, descriptors);
  return descriptors;
}
