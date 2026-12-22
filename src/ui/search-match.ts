import { pinyinMatches } from './pinyin-search';

/** 搜索命中统一使用原文 UTF-16 半开区间。 */
export type SearchMatch = { start: number; end: number; kind: 'literal' | 'pinyin' };
export type SearchHighlightRange = { start: number; end: number };

/** 只有小写结果长度变化时，才建立原文区间映射。 */
function lowercaseSourceRanges(text: string) {
  const starts: number[] = [];
  const ends: number[] = [];
  let sourceOffset = 0;
  for (const char of text) {
    const lowered = char.toLowerCase();
    for (let index = 0; index < lowered.length; index++) {
      starts.push(sourceOffset);
      ends.push(sourceOffset + char.length);
    }
    sourceOffset += char.length;
  }
  return { starts, ends };
}

/** 取得原文边界对应的小写偏移，保留整段文本的大小写上下文。 */
function lowercaseOffsetAtSource(text: string, sourceOffset: number) {
  let source = 0;
  let lowered = 0;
  for (const char of text) {
    if (source >= sourceOffset) break;
    source += char.length;
    lowered += char.toLowerCase().length;
  }
  return lowered;
}

function* literalRanges(
  text: string,
  query: string,
  visibleRange: SearchHighlightRange = { start: 0, end: text.length },
): Generator<SearchHighlightRange> {
  if (!query) return;
  const lowered = text.toLowerCase();
  const normalized = query.toLowerCase();
  const expanded = lowered.length !== text.length;
  const lowerStart = expanded
    ? visibleRange.start === text.length ? lowered.length : lowercaseOffsetAtSource(text, visibleRange.start)
    : visibleRange.start;
  const lowerEnd = expanded
    ? visibleRange.end === text.length ? lowered.length : lowercaseOffsetAtSource(text, visibleRange.end)
    : visibleRange.end;
  let offset = lowerStart;
  let sourceRanges: ReturnType<typeof lowercaseSourceRanges> | undefined;
  while (offset <= lowerEnd - normalized.length) {
    const index = lowered.indexOf(normalized, offset);
    if (index < 0 || index + normalized.length > lowerEnd) break;
    if (!expanded) {
      yield { start: index, end: index + normalized.length };
    } else {
      sourceRanges ||= lowercaseSourceRanges(text);
      const range = { start: sourceRanges.starts[index], end: sourceRanges.ends[index + normalized.length - 1] };
      if (range.start >= visibleRange.start && range.end <= visibleRange.end) yield range;
    }
    offset = index + 1;
  }
}

/** 同一条结果原文优先；否则取按起点排序的首个拼音命中。 */
export function findSearchMatch(text: string, query: string): SearchMatch | null {
  if (!query) return null;
  const literal = literalRanges(text, query).next().value;
  if (literal) return { ...literal, kind: 'literal' };
  const normalized = query.toLowerCase();
  if (!/^[a-z]+$/.test(normalized)) return null;
  const pinyin = pinyinMatches(text, normalized).next().value;
  return pinyin ? { ...pinyin, kind: 'pinyin' } : null;
}

/** 收集可见原文中的所有字面与拼音命中，只合并互相重叠的范围。 */
export function searchHighlightRanges(
  text: string,
  query: string,
  visibleRange: SearchHighlightRange = { start: 0, end: text.length },
): SearchHighlightRange[] {
  if (!query) return [];
  const ranges = [...literalRanges(text, query, visibleRange)];
  const normalized = query.toLowerCase();
  if (/^[a-z]+$/.test(normalized)) {
    const visibleText = text.slice(visibleRange.start, visibleRange.end);
    for (const match of pinyinMatches(visibleText, normalized)) {
      ranges.push({ start: match.start + visibleRange.start, end: match.end + visibleRange.start });
    }
  }
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: SearchHighlightRange[] = [];
  for (const range of ranges) {
    const previous = merged[merged.length - 1];
    if (previous && range.start < previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

/** 同级结果继续沿用各面板的排序。 */
export function compareSearchMatches(a?: SearchMatch, b?: SearchMatch) {
  return Number(a?.kind === 'pinyin') - Number(b?.kind === 'pinyin');
}

/** 只插入文本节点，消息内容就算带有 HTML 也不会被解释为标签。 */
export function renderSearchText(
  target: HTMLElement,
  text: string,
  query: string,
  ranges = searchHighlightRanges(text, query),
) {
  if (ranges.length === 0) {
    target.textContent = text;
    return;
  }
  let cursor = 0;
  for (const range of ranges) {
    const mark = document.createElement('mark');
    mark.className = 'search-match';
    mark.textContent = text.slice(range.start, range.end);
    target.append(text.slice(cursor, range.start), mark);
    cursor = range.end;
  }
  target.append(text.slice(cursor));
}
