import { createScanner, getNodeValue, parseTree, ParseErrorCode, SyntaxKind, type Node, type ParseError } from 'jsonc-parser';
import { MAX_TRAFFIC_SAMPLE_BYTES, sanitizeTrafficData } from '../shared/traffic-recording';

type Edit = { start: number; end: number; text: string };
const encoder = new TextEncoder();

/** 只补全末尾字符串转义以交给原生解析器证明前缀，绝不修复中间坏语法。 */
function validStringPrefix(raw: string): boolean {
  return ['"', '\\"', '0"', '00"', '000"', '0000"'].some(suffix => {
    try { return typeof JSON.parse(raw + suffix) === 'string'; } catch { return false; }
  });
}

/** JSONC 的容错 AST 只能在严格合法 JSON 前缀上使用，注释和恢复后的坏语法均拒绝。 */
function prefixTree(text: string): Node | undefined {
  const errors: ParseError[] = [], tree = parseTree(text, errors, { disallowComments: true, allowTrailingComma: false });
  const scanner = createScanner(text), eof = new Set([ParseErrorCode.ValueExpected, ParseErrorCode.PropertyNameExpected,
    ParseErrorCode.ColonExpected, ParseErrorCode.CloseBraceExpected, ParseErrorCode.CloseBracketExpected]);
  let count = 0;
  for (let kind; (kind = scanner.scan()) !== SyntaxKind.EOF;) {
    if (++count > 100_000) return;
    if (kind === SyntaxKind.LineCommentTrivia || kind === SyntaxKind.BlockCommentTrivia) return;
  }
  if (!errors.every(error => {
    if (error.offset === text.length && error.length === 0 && eof.has(error.error)) return true;
    if (error.offset + error.length !== text.length) return false;
    const raw = text.slice(error.offset);
    if (error.error === ParseErrorCode.UnexpectedEndOfString) return validStringPrefix(raw);
    if (error.error === ParseErrorCode.UnexpectedEndOfNumber) { try { JSON.parse(raw + '0'); return true; } catch { return false; } }
    return error.error === ParseErrorCode.InvalidSymbol && ['t', 'tr', 'tru', 'f', 'fa', 'fal', 'fals', 'n', 'nu', 'nul', '-'].includes(raw);
  })) return;
  return tree;
}

/** 按原 UTF-8 槽位配额重新分块，避免拆开 surrogate 后被 TextEncoder 改为替换字符。 */
function distribute(text: string, chunks: readonly string[]): string[] {
  const bytes = encoder.encode(text), decoder = new TextDecoder(); let offset = 0;
  return chunks.map((chunk, index) => {
    const end = index === chunks.length - 1 ? bytes.length : Math.min(bytes.length, offset + encoder.encode(chunk).length);
    const value = decoder.decode(bytes.subarray(offset, end), { stream: index !== chunks.length - 1 }); offset = end; return value;
  });
}

/** 原文只在有界私有缓冲中存在；返回值才允许提交录制槽位。 */
export function sanitizeRecordedHttpBody(chunks: readonly string[], options: { complete: boolean; maxBytes?: number }) {
  const empty = (reason: string) => ({ chunks: chunks.map(() => ''), incomplete: [reason] });
  if (chunks.reduce((sum, chunk) => sum + encoder.encode(chunk).length, 0) > (options.maxBytes ?? MAX_TRAFFIC_SAMPLE_BYTES)) return empty('http-body-limit');
  const text = chunks.join(''); if (!text.trim()) return { chunks: [...chunks], incomplete: [] };
  try {
    const value = JSON.parse(text), clean = sanitizeTrafficData(value);
    const encoded = JSON.stringify(clean.value);
    const changed = encoded !== JSON.stringify(value);
    return { chunks: changed ? distribute(encoded, chunks) : [...chunks], incomplete: [...clean.incomplete, ...(changed ? ['http-body-redacted'] : [])] };
  } catch { if (options.complete) return empty('http-body-invalid-json'); }
  try {
    const tree = prefixTree(text); if (!tree) return empty('http-body-invalid-prefix');
    const edits: Edit[] = [], incomplete = new Set<string>(); let visited = 0;
    const edit = (node: Node, replacement: string, reason: string) => {
      edits.push({ start: node.offset, end: node.offset + node.length, text: replacement }); incomplete.add(reason);
    };
    const walk = (node: Node, depth: number) => {
      if (++visited > 100_000 || depth > 64) throw new Error('structure-limit');
      if (node.type === 'object') {
        const properties = node.children ?? [];
        const binary = properties.some(property => /^(mimeType|mime_type|media_type)$/.test(String(property.children?.[0].value)) && property.children?.[1]?.type === 'string'
          || property.children?.[0].value === 'type' && property.children?.[1]?.value === 'base64');
        const open = text[node.offset + node.length - 1] !== '}';
        for (const property of properties) {
          const [key, value] = property.children ?? [], name = String(key?.value);
          const probe = sanitizeTrafficData({ [name]: 'probe' }).value as Record<string, unknown>;
          if (!Object.prototype.hasOwnProperty.call(probe, name)) { edit(property, '"_omitted":null', 'http-body-redacted'); continue; }
          if (!value) continue;
          if ((/headers$/i.test(name) || /^(url|href|requesturl)$/i.test(name)) && value.type === 'array') {
            const clean = sanitizeTrafficData({ [name]: getNodeValue(value) });
            const safe = (clean.value as Record<string, unknown>)[name];
            if (JSON.stringify(safe) !== JSON.stringify(getNodeValue(value))) {
              edit(value, JSON.stringify(safe), clean.incomplete[0] ?? 'http-body-redacted'); continue;
            }
          }
          if (value.type === 'string' && (/^(base64|bytes)$/i.test(name) || name === 'data' && (binary || open))) {
            edit(value, '{"omitted":"binary-excluded"}', open && !binary ? 'http-body-uncertain-binary' : 'binary-excluded'); continue;
          }
          if (value.type === 'string') {
            const clean = sanitizeTrafficData({ [name]: value.value });
            const safe = (clean.value as Record<string, unknown>)[name];
            if (JSON.stringify(safe) !== JSON.stringify(value.value)) { edit(value, JSON.stringify(safe), clean.incomplete[0] ?? 'http-body-redacted'); continue; }
          }
          walk(value, depth + 1);
        }
      } else if (node.type === 'array') for (const child of node.children ?? []) walk(child, depth + 1);
      else if (node.type === 'string' && /^data:/i.test(String(node.value))) edit(node, '{"omitted":"binary-excluded"}', 'binary-excluded');
    };
    walk(tree, 0);
    let safe = text;
    for (const edit of edits.sort((a, b) => b.start - a.start)) safe = safe.slice(0, edit.start) + edit.text + safe.slice(edit.end);
    return { chunks: edits.length ? distribute(safe, chunks) : [...chunks], incomplete: [...incomplete] };
  } catch { return empty('http-body-invalid-prefix'); }
}
