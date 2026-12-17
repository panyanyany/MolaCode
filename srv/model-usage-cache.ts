import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

// 私有缓存只保存模型名、数字和文件指纹，不保存任何正文或路径。
const count = z.number().int().nonnegative().safe();
const schema = z.tuple([z.string(), z.string(), z.array(z.tuple([
  z.string(), z.object({ input: count, cached: count, output: count, reasoning: count }),
]))]);
type Entry = z.infer<typeof schema>;
type Totals = Map<string, Required<Entry[2][number][1]>>;
const entries = new Map<string, Entry>();
let target: string | undefined;
let dirty = false;
const keyOf = (file: string) => createHash('sha256').update(file).digest('hex');

/** 仅在用量工作线程初始化一次，升级统计口径时换版本号即可。 */
export function openSummaryCache(directory?: string) {
  if (!directory) return;
  target = path.join(directory, 'model-usage-v1.json');
  try {
    if (fs.statSync(target).size > 8 * 1024 * 1024) return;
    for (const entry of z.array(schema).max(8192).parse(JSON.parse(fs.readFileSync(target, 'utf8')))) {
      entries.set(entry[0], entry);
    }
  } catch { /* 首次使用或损坏时从原生记录重建。 */ }
}

export function getSummary(file: string, version: string): Totals | undefined {
  const entry = entries.get(keyOf(file));
  if (!entry || entry[1] !== version) return undefined;
  const totals: Totals = new Map();
  for (const [name, { input, cached, output, reasoning }] of entry[2]) {
    totals.set(name, { input, cached, output, reasoning });
  }
  return totals;
}

/** 每份文件只保留最后一个完整版本，历史范围变化不会将缓存孤儿带入统计。 */
export function setSummary(file: string, version: string, totals: Totals) {
  const key = keyOf(file);
  if (entries.size >= 8192 && !entries.has(key)) entries.delete(entries.keys().next().value);
  entries.set(key, [key, version, [...totals]]);
  dirty = true;
}

/** 单次扫描只落盘一次，写入失败不影响本次真实统计。 */
export function flushSummaryCache() {
  if (!target || !dirty) return;
  const temp = target + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify([...entries.values()]), { mode: 0o600 });
    fs.renameSync(temp, target);
    dirty = false;
  } catch { /* 只读环境继续使用内存缓存。 */ }
}
