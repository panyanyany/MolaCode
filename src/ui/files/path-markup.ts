import { extractFileLocation } from './paths';
import { parser } from '@lezer/markdown';

// 用户 HTML 标签只是普通文字，不能让 HTMLBlock 吞掉后面的行内代码和围栏。
const plaintextParser = parser.configure({ remove: ['HTMLBlock', 'HTMLTag'] });

/** 属性和纯文本共用转义，任何候选字符串都不能注入标签或事件属性。 */
function escapeMarkup(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** 解析渲染器产生的实体，仅用于候选属性与纯文本还原，原显示文本保持原样。 */
export function decodeMarkup(text: string): string {
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, body: string) => {
    if (body.startsWith('#')) {
      const point = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : Number(body.slice(1));
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : entity;
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[body.toLowerCase()] || entity;
  });
}

function wrapPath(display: string, inline: boolean): string {
  const raw = decodeMarkup(display);
  if (!extractFileLocation(raw) || !inline && !/[\\/]/.test(raw)) return display;
  return `<span class="file-path" data-file-path="${escapeMarkup(raw)}" tabindex="0">${display}</span>`;
}

/** 普通正文按明确分隔符找候选；行内代码允许带空格的完整路径。 */
function decorateText(text: string, inline: boolean): string {
  if (inline && extractFileLocation(decodeMarkup(text))) return wrapPath(text, true);
  return text.replace(/(?:&(?:#[xX][\da-fA-F]+|#\d+|amp|lt|gt|quot|apos);|[^\s`"'<>()[\]{},;!?，。；：！？“”‘’])+/g, (token) => {
    const trailing = token.match(/[.:]+$/)?.[0] || '';
    const candidate = trailing ? token.slice(0, -trailing.length) : token;
    return wrapPath(candidate, inline) + trailing;
  });
}

/** 只装饰渲染后的文本节点；跳过链接、代码块、工具内容与已装饰节点，允许重复调用。 */
export function decorateFilePaths(html: string): string {
  const tagPattern = /<!--[\s\S]*?-->|<\/?[A-Za-z](?:[^"'<>]|"[^"]*"|'[^']*')*>/g;
  const stack: Array<{ name: string; skip: boolean; inline: boolean }> = [];
  let cursor = 0;
  let result = '';
  for (const match of html.matchAll(tagPattern)) {
    const top = stack[stack.length - 1];
    const text = html.slice(cursor, match.index);
    result += top?.skip ? text : decorateText(text, !!top?.inline);
    const tag = match[0];
    result += tag;
    const name = tag.match(/^<\/?([\w-]+)/)?.[1].toLowerCase();
    if (name) {
      if (tag.startsWith('</')) {
        const index = stack.map((entry) => entry.name).lastIndexOf(name);
        if (index >= 0) stack.length = index;
      } else if (!/\/>$/.test(tag) && !/^(?:br|hr|img|input|meta|link|wbr|source)$/.test(name)) {
        const skip = !!top?.skip || /^(?:a|pre|script|style|textarea|button)$/.test(name)
          || /\bdata-file-path\s*=|\bdata-local-image-path\s*=|\bdata-tool(?:[\s=>-])|\bclass\s*=\s*["'][^"']*\b(?:tool-[\w-]+|code-block-wrapper|code-preview-pane|chat-local-image)\b/i.test(tag);
        stack.push({ name, skip, inline: !!top?.inline || name === 'code' });
      }
    }
    cursor = (match.index ?? 0) + tag.length;
  }
  const tail = html.slice(cursor);
  return result + (stack[stack.length - 1]?.skip ? tail : decorateText(tail, !!stack[stack.length - 1]?.inline));
}

/** 用户消息继续以纯文本显示，反引号及 Markdown 原字符不转成格式标签。 */
export function renderPlaintextFilePaths(text: string): string {
  let cursor = 0;
  let result = '';
  // 复用 CodeMirror 已采用的 Markdown 语法树，只读取原文范围，不把用户消息转成 Markdown HTML。
  // 错误示范：逐行匹配开头反引号会漏掉引用、列表中的围栏和缩进代码块。
  plaintextParser.parse(text).iterate({ enter(node) {
    if (!['FencedCode', 'CodeBlock', 'InlineCode'].includes(node.name)) return;
    result += decorateText(escapeMarkup(text.slice(cursor, node.from)), false);
    const raw = text.slice(node.from, node.to);
    if (node.name === 'InlineCode') {
      const ticks = raw.match(/^`+/)?.[0] || '';
      result += ticks + decorateText(escapeMarkup(raw.slice(ticks.length, -ticks.length)), true) + ticks;
    } else result += escapeMarkup(raw);
    cursor = node.to;
    return false;
  } });
  return result + decorateText(escapeMarkup(text.slice(cursor)), false);
}
