import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { AgyOption, AgySessionOptions } from '../src/shared/agy-session-options';
import type { AgyOptionsSelection } from './agy-session-options';

type DefaultEntry = {
  options: AgySessionOptions;
  updatedAt: number;
};

/** 归一化单项 ACP 配置（model / effort），过滤空值与重复项，避免脏数据进入快照或磁盘。 */
function normalizeAgyOption(raw: unknown): AgyOption | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const current = typeof record.current === 'string' ? record.current.trim() : '';
  if (!current) return undefined;
  const rawChoices = Array.isArray(record.choices) ? record.choices : [];
  const seen = new Set<string>();
  const choices: AgyOption['choices'] = [];
  for (const item of rawChoices) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const choice = item as Record<string, unknown>;
    const value = typeof choice.value === 'string' ? choice.value.trim() : '';
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const label = typeof choice.label === 'string' && choice.label.trim() ? choice.label.trim() : value;
    choices.push({ value, label });
  }
  return { current, choices };
}

/** 校验并裁剪 AGY 选项快照；无任何有效项时返回 null。 */
export function normalizeAgySessionOptions(raw: unknown): AgySessionOptions | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const model = normalizeAgyOption(record.model);
  const effort = normalizeAgyOption(record.effort);
  if (!model && !effort) return null;
  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

/** 结构化比较两份 AGY 选项是否一致，用于后台重校验时避免无变更重复广播。 */
export function areAgySessionOptionsEqual(
  left: AgySessionOptions | null | undefined,
  right: AgySessionOptions | null | undefined,
): boolean {
  const a = normalizeAgySessionOptions(left);
  const b = normalizeAgySessionOptions(right);
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 将会话已保存的选择叠加到默认选项上，用于旧会话尚无 agyOptionsSnapshot 时的首帧预览。 */
export function projectFallbackAgyOptions(
  defaultOptions: AgySessionOptions | null | undefined,
  selection: AgyOptionsSelection | undefined,
): AgySessionOptions | null {
  const base = normalizeAgySessionOptions(defaultOptions);
  const result: AgySessionOptions = base ?? {};
  // 老会话即使在首次预热完成前也可显示已保存值。未知值不加入可选列表。
  for (const kind of ['model', 'effort'] as const) {
    const value = selection?.[kind];
    if (typeof value !== 'string' || !value.trim()) continue;
    if (kind === 'model' && value !== result.model?.current) {
      // 强度目录随模型变化，不能套用默认模型的档位。
      delete result.effort;
    }
    result[kind] = { current: value.trim(), choices: result[kind]?.choices ?? [] };
  }
  return result.model || result.effort ? result : null;
}

export type AgyCacheWarning = (stage: string, error: unknown, sessionId?: string) => void;

/** 仅记录错误类型、系统/协议码和源码位置，避免落盘原始 ACP 消息、参数或绝对路径。 */
export function agyCacheErrorChain(error: unknown) {
  const chain: { name: string; code?: string; location?: string }[] = [];
  while (error instanceof Error && chain.length < 4) {
    const { code, cause } = error as Error & { code?: unknown; cause?: unknown };
    const location = error.stack?.match(/\n\s+at .*?[/\\]([\w.-]+\.[cm]?[jt]s:\d+:\d+)/)?.[1];
    chain.push({
      name: /^[a-zA-Z]+Error$/.test(error.name) ? error.name : 'Error',
      code: /^-?[0-9]+$|^[A-Z][A-Z0-9_]{1,40}$/.test(String(code)) ? String(code) : undefined,
      location,
    });
    error = cause;
  }
  return chain;
}

/** 默认目录按 CLI、配置根与项目隔离，只落盘摘要及选项，不保存环境变量原文。 */
export function createAgyDefaultCache(cachePath?: string, warn?: AgyCacheWarning) {
  const entries = new Map<string, DefaultEntry>();
  const scope = (cwd: string) => createHash('sha256').update(JSON.stringify([
    process.env.WEBCODING_AGY_COMMAND || 'agy', process.env.HOME, process.env.XDG_CONFIG_HOME, path.resolve(cwd),
  ])).digest('hex');
  if (cachePath && fs.existsSync(cachePath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      // 已知旧版的全局选项没有作用域，等待预热替换。
      const records = Array.isArray(saved.entries) ? saved.entries : normalizeAgySessionOptions(saved.options) ? [] : null;
      if (!records) throw new TypeError('默认目录格式无效');
      for (const item of records.slice(-128)) {
        const options = normalizeAgySessionOptions(item.options);
        if (options && typeof item.scope === 'string') entries.set(item.scope, { options, updatedAt: 0 });
      }
    } catch (error) {
      warn?.('defaults_read', error);
    }
  }
  return {
    get(cwd: string) { return entries.get(scope(cwd)); },
    set(cwd: string, options: AgySessionOptions, updatedAt: number) {
      const id = scope(cwd);
      entries.delete(id);
      entries.set(id, { options, updatedAt });
      if (entries.size > 128) entries.delete(entries.keys().next().value);
      if (!cachePath) return;
      const tmp = cachePath + '.' + process.pid + '.tmp';
      try {
        fs.mkdirSync(path.dirname(cachePath), { recursive: true });
        const data = Array.from(entries, ([scope, value]) => ({ scope, ...value }));
        fs.writeFileSync(tmp, JSON.stringify({ entries: data }), { mode: 0o600 });
        fs.renameSync(tmp, cachePath);
      } catch (error) {
        warn?.('defaults_write', error);
        // 缓存写失败不影响原生回合。
        try { fs.rmSync(tmp, { force: true }); } catch { /* 目录不可写 */ }
      }
    },
  };
}
