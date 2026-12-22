import { polyphonic } from 'pinyin-pro';

type PinyinMatch = { start: number; end: number; kind: 'pinyin' };

// 只缓存单字读音，不保留项目名或消息正文。
const readings = new Map<string, string[]>();

function pronunciations(char: string): string[] {
  let values = readings.get(char);
  if (!values) {
    values = polyphonic(char, { type: 'array', toneType: 'none', v: true })[0] || [];
    readings.set(char, values);
  }
  return values;
}

/** 从单个候选起点开始，首字母和全拼保持两种独立解释。 */
function matchedLength(chars: string[], start: number, query: string): number {
  let initials = 0;
  let syllables = new Set<number>([0]);
  let length = 0;
  let fullLength = 0;
  for (let i = start; i < chars.length; i++) {
    const sounds = pronunciations(chars[i]);
    length += chars[i].length;
    if (initials >= 0) {
      initials = sounds.some(sound => sound[0] === query[initials]) ? initials + 1 : -1;
      // 首字母命中固定消费 query.length 个汉字，已是该起点能得到的最长范围。
      if (initials === query.length) return length;
    }
    if (syllables.size) {
      const next = new Set<number>();
      for (const position of syllables) {
        for (const sound of sounds) {
          if (query.startsWith(sound, position)) next.add(position + sound.length);
        }
      }
      if (next.delete(query.length)) fullLength = length;
      syllables = next;
    }
    if (initials < 0 && !syllables.size) return fullLength;
  }
  return fullLength;
}

function suffixMask(query: string, sound: string): bigint {
  let mask = 0n;
  let index = query.indexOf(sound);
  while (index >= 0 && index + sound.length <= query.length) {
    mask |= 1n << BigInt(index);
    index = query.indexOf(sound, index + 1);
  }
  return mask;
}

/** 对长查询反向筛选可能起点，避免每个起点反复检查长前缀。 */
function longQueryStarts(chars: string[], query: string): number[] {
  // 普通拼音音节不超过 6 个字母；8 给未来读音变化留余量。
  if (chars.length * 8 < query.length) return [];

  const initials = new Map<string, bigint>();
  const full = new Map<string, bigint>();
  // bit i 表示 query.slice(i) 能从当前字符起匹配到右侧某个边界；bit query.length 是每步新边界。
  const terminal = 1n << BigInt(query.length);
  const starts: number[] = [];
  let initialState = 0n;
  let fullState = 0n;

  for (let i = chars.length - 1; i >= 0; i--) {
    const sounds = pronunciations(chars[i]);
    let initialNext = 0n;
    let fullNext = 0n;
    for (const sound of sounds) {
      const initial = sound[0];
      let initialMask = initials.get(initial);
      if (initialMask === undefined) {
        initialMask = suffixMask(query, initial);
        initials.set(initial, initialMask);
      }
      initialNext |= ((initialState | terminal) >> 1n) & initialMask;

      let fullMask = full.get(sound);
      if (fullMask === undefined) {
        fullMask = suffixMask(query, sound);
        full.set(sound, fullMask);
      }
      fullNext |= ((fullState | terminal) >> BigInt(sound.length)) & fullMask;
    }
    initialState = initialNext;
    fullState = fullNext;
    if ((initialState | fullState) & 1n) starts.push(i);
  }
  return starts.reverse();
}

/** 产出连续汉字段内的拼音命中，坐标为原文 UTF-16 半开区间。 */
export function* pinyinMatches(text: string, query: string): Generator<PinyinMatch> {
  if (!query || !/^[a-z]+$/.test(query)) return;

  for (const run of text.matchAll(/\p{Script=Han}+/gu)) {
    const chars = Array.from(run[0]);
    const offsets: number[] = [];
    let utf16 = 0;
    for (const char of chars) {
      offsets.push(utf16);
      utf16 += char.length;
    }

    if (query.length < 32) {
      // 常用短查询按原文顺序早停，不付预处理掩码的成本。
      for (let start = 0; start < chars.length; start++) {
        if (!pronunciations(chars[start]).some(sound => sound[0] === query[0])) continue;
        const length = matchedLength(chars, start, query);
        if (length) yield { start: run.index + offsets[start], end: run.index + offsets[start] + length, kind: 'pinyin' };
      }
      continue;
    }

    for (const start of longQueryStarts(chars, query)) {
      const length = matchedLength(chars, start, query);
      if (length) yield { start: run.index + offsets[start], end: run.index + offsets[start] + length, kind: 'pinyin' };
    }
  }
}
