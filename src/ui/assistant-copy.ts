import { escapeHtml } from '../utils';

declare const marked: {
  Renderer: new () => { html: (text: string) => string };
  parse: (text: string, options: object) => string;
};

export type CopyFormat = 'plain' | 'markdown';

/** 只选气泡直属正文。历史和流式渲染都在 rawText 保留当前段完整源码。 */
export function assistantCopyText(bubble: Element | null, format: CopyFormat): string {
  if (!bubble) return '';
  return Array.from(bubble.children)
    .filter(node => node.classList.contains('msg-segment-text'))
    .map(node => node.getAttribute('data-raw-text') || '')
    .filter(text => text.trim())
    // 分段渲染与页面一致，避免未闭合的代码块跨过工具吞掉下一段。
    .map(text => format === 'markdown' ? text : plainAssistantText(text))
    .join('\n\n');
}

/** 用独立渲染器解析到惰性模板，避免引入聊天界面的代码工具栏、路径按钮与预览。 */
function plainAssistantText(markdown: string): string {
  if (!markdown || typeof marked === 'undefined') return markdown;
  try {
    return renderPlainSegment(markdown);
  } catch (error) {
    // 异常可能含有正文，日志只保留错误类别。
    console.warn('复制纯文本时解析失败，该段保留原文', error instanceof Error ? error.name : 'unknown');
    return markdown;
  }
}

/** 将没有文本节点的控件转换为文字，保留首行代码缩进。 */
function renderPlainSegment(markdown: string): string {
  const template = document.createElement('template');
  const renderer = new marked.Renderer();
  renderer.html = escapeHtml;
  template.innerHTML = marked.parse(markdown, { renderer, breaks: true, gfm: true });
  const root = template.content;
  for (const image of root.querySelectorAll('img')) image.replaceWith(image.alt);
  for (const br of root.querySelectorAll('br')) br.replaceWith('\n');
  for (const box of root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
    box.replaceWith(box.checked ? '☑' : '☐');
  }
  for (const list of root.querySelectorAll('ol, ul')) {
    let number = list instanceof HTMLOListElement ? list.start : null;
    for (const item of list.children) {
      if (item.tagName === 'LI') item.prepend(number === null ? '• ' : number++ + '. ');
    }
  }
  for (const row of root.querySelectorAll('tr')) {
    row.replaceWith(Array.from(row.cells, cell => cell.textContent?.trim()).join('\t') + '\n');
  }
  return (root.textContent || '').replace(/^\n+|\n+$/g, '');
}
