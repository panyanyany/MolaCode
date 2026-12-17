import { getSummary, setSummary } from './model-usage-cache';
import { BinaryReader, WireType } from '@bufbuild/protobuf/wire';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { UsageRow } from '../src/shared/model-usage';
import { emptyUsageAgentIndex, type IndexedAgentUsage } from './model-usage-index';

type Counts = Pick<UsageRow, 'input' | 'cached' | 'output' | 'reasoning'>;
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;


/** 只解析 CortexStepGeneratorMetadata.chat_model.usage，跳过提示词和工具正文。 */
export function decodeAgyUsage(data: Uint8Array): (Counts & { model: string }) | null {
  const gen = new BinaryReader(data);
  let chat: BinaryReader | undefined;
  while (gen.pos < gen.len) {
    const [key, wire] = gen.tag();
    if (key === 1 && wire === WireType.LengthDelimited) {
      chat = new BinaryReader(gen.bytes());
      break;
    }
    gen.skip(wire, key);
  }
  if (!chat) return null;
  let usage: BinaryReader | undefined;
  let model = '', display = '';
  while (chat.pos < chat.len) {
    const [key, wire] = chat.tag();
    if (wire === WireType.LengthDelimited && key === 4) usage = new BinaryReader(chat.bytes());
    else if (wire === WireType.LengthDelimited && key === 19) model = chat.string();
    else if (wire === WireType.LengthDelimited && key === 21) display = chat.string();
    else chat.skip(wire, key);
  }
  if (!usage) return null;
  const counts: Counts = { input: 0, cached: 0, output: 0, reasoning: 0 };
  // ModelUsageStats 的 input_tokens、cache_read_tokens 分列；output_tokens 已含 thinking。
  const keys: Record<number, keyof Counts> = { 2: 'input', 3: 'output', 5: 'cached', 9: 'reasoning' };
  let found = false;
  while (usage.pos < usage.len) {
    const [key, wire] = usage.tag();
    if (wire !== WireType.Varint || !keys[key]) { usage.skip(wire, key); continue; }
    const value = Number(usage.uint64());
    if (!Number.isSafeInteger(value)) return null;
    counts[keys[key]] = value;
    found = true;
  }
  if (!found || counts.reasoning > counts.output) return null;
  // 同一模型不同强度合并；少数原生记录只有带强度的展示名。
  const label = display.replace(/\s*\((?:low|medium|high|xhigh|max)\)$/i, '').trim();
  return { model: (label || model || '未知模型').slice(0, 120), ...counts };
}

/** WAL 未合并时主文件的时间戳可能不变。读前后版本一致才可复用。 */
function versionOf(file: string): string {
  return [file, file + '-wal'].map(name => {
    const stat = statSync(name, { throwIfNoEntry: false, bigint: true });
    return stat ? [stat.ino, stat.size, stat.mtimeNs].join(':') : '-';
  }).join('/');
}

function readConversation(file: string) {
  const version = versionOf(file);
  const previous = getSummary(file, version);
  if (previous) return { totals: previous, partial: false };
  const totals = new Map<string, Counts>();
  let partial = false;
  const db = new DatabaseSync(file, { readOnly: true, timeout: 250 });
  try {
    // 单行游标限制峰值内存，跳过异常大记录。只有统计数字进入缓存。
    for (const row of db.prepare('SELECT CASE WHEN length(data) <= 16777216 THEN data END AS data FROM gen_metadata').iterate()) {
      let item;
      try { item = row.data && decodeAgyUsage(row.data as Uint8Array); }
      catch { partial = true; continue; }
      if (!item) { partial = true; continue; }
      const sum = totals.get(item.model) ?? { input: 0, cached: 0, output: 0, reasoning: 0 };
      sum.input += item.input;
      sum.cached += item.cached;
      sum.output += item.output;
      sum.reasoning += item.reasoning;
      totals.set(item.model, sum);
    }
  } finally { db.close(); }
  if (!partial && version === versionOf(file)) {
    setSummary(file, version, totals);
  }
  return { totals, partial };
}

/** 单次读取 Antigravity 父子索引，并对所有传入根的并集子树逐会话汇总一次。 */
export function scanAgyUsageIndex(roots: string[], home = path.join(homedir(), '.gemini', 'antigravity-cli')): IndexedAgentUsage {
  const result = emptyUsageAgentIndex();
  result.roots = [...new Set(roots.filter(id => typeof id === 'string' && id))];
  if (!result.roots.length) return result;
  const rootIds = new Set(result.roots);
  const children = new Map<string, string[]>();
  try {
    const db = new DatabaseSync(path.join(home, 'conversation_summaries.db'), { readOnly: true, timeout: 500 });
    try {
      for (const row of db.prepare("SELECT conversation_id, parent_conversation_id FROM conversation_summaries WHERE parent_conversation_id <> ''").iterate()) {
        const parent = String(row.parent_conversation_id);
        const list = children.get(parent) ?? [];
        list.push(String(row.conversation_id));
        children.set(parent, list);
      }
    } finally { db.close(); }
  } catch (error) {
    // 索引缺失时仍可读取已知根会话，错误只影响本次请求的根范围。
    for (const id of result.roots) result.errorsByRoot[id] = ['Antigravity 本地索引不可用'];
    result.diagnostics = [{ stage: 'scan-agy-index', name: error instanceof Error ? error.name : 'UnknownError', message: error instanceof Error ? error.message : String(error) }];
  }
  const ids = new Set(rootIds);
  const queue = [...ids];
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const id = queue[cursor];
    const childIds = [...new Set(children.get(id) ?? [])];
    for (const child of childIds) if (!ids.has(child)) { ids.add(child); queue.push(child); }
    if (!uuid.test(id)) {
      result.nodes[id] = { id, childIds, rows: [], missing: true, errors: [] };
      continue;
    }
    try {
      const { totals, partial } = readConversation(path.join(home, 'conversations', id + '.db'));
      const rows: UsageRow[] = [];
      for (const [model, counts] of totals) {
        rows.push({ agent: 'agy', id, name: '', role: 'child', model, ...counts });
      }
      result.nodes[id] = { id, childIds, rows, missing: partial || !rows.length, errors: [] };
    } catch (error) {
      result.diagnostics ??= [];
      result.diagnostics.push({ stage: 'scan-agy-conversation', name: error instanceof Error ? error.name : 'UnknownError', message: error instanceof Error ? error.message : String(error) });
      result.nodes[id] = { id, childIds, rows: [], missing: true, errors: ['Antigravity 会话统计不可用'] };
    }
  }
  return result;
}
