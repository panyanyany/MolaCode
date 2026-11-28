const STREAMING_MEDIUM_TEXT_LENGTH = 1200;
const STREAMING_LARGE_TEXT_LENGTH = 2400;
const DEFAULT_STREAMING_RENDER_DELAY = 100;
const STREAMING_MEDIUM_DELAY = 150;
const STREAMING_LARGE_DELAY = 220;

// Markdown 越长，单次全量解析越贵，因此逐步放大流式刷新间隔。
export function getStreamingRenderDelay(textLength: number): number {
  if (textLength > STREAMING_LARGE_TEXT_LENGTH) return STREAMING_LARGE_DELAY;
  if (textLength > STREAMING_MEDIUM_TEXT_LENGTH) return STREAMING_MEDIUM_DELAY;
  return DEFAULT_STREAMING_RENDER_DELAY;
}

// 只在不跨 fenced code block 的空行处拆分，避免截断未闭合的代码块。
export function findStableMarkdownPrefixLength(text: string): number {
  let fence: { marker: string; length: number } | null = null;
  let lastStableBoundary = 0;
  let lineStart = 0;
  while (lineStart < text.length) {
    const newlineIndex = text.indexOf('\n', lineStart);
    const lineEnd = newlineIndex === -1 ? text.length : newlineIndex + 1;
    const line = text.slice(lineStart, lineEnd);
    const content = line.replace(/\r?\n$/, '');
    const fenceMatch = content.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      const markerLength = fenceMatch[1].length;
      if (!fence) {
        fence = { marker, length: markerLength };
      } else if (fence.marker === marker && markerLength >= fence.length) {
        fence = null;
      }
    }
    if (!fence && content.trim() === '') lastStableBoundary = lineStart + line.length;
    lineStart = lineEnd;
  }
  return lastStableBoundary;
}
