// OpenCode Provider 目录：把本机 opencode 配置只读投影成 provider + 模型清单。
// 投影结果不含 baseURL、apiKey 等任何敏感字段，密钥由 opencode 自己的凭据库管理。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getOpencodeProviders } from '../src/shared/opencode-directory';
import type { OpencodeProvider } from '../src/shared/opencode-directory';

export type OpencodeProviderDirectory = {
  configPath: string;
  exists: boolean;
  defaultModel: string | null;
  providers: OpencodeProvider[];
  modelVariants: Record<string, string[]>;
  readError: { code?: string | null; message: string } | null;
};

/** OPENCODE_CONFIG 优先；否则遵循 XDG_CONFIG_HOME，与 opencode CLI 的查找顺序一致。 */
export function defaultOpencodeConfigPath(
  env: Record<string, string | undefined> = process.env,
  homedir: string = os.homedir(),
): string {
  const explicit = String(env?.OPENCODE_CONFIG || '').trim();
  if (explicit) return explicit;
  const xdgConfigHome = String(env?.XDG_CONFIG_HOME || '').trim();
  const base = xdgConfigHome || path.join(homedir, '.config');
  return path.join(base, 'opencode', 'opencode.json');
}

function emptyDirectory(configPath: string, exists = false): OpencodeProviderDirectory {
  return { configPath, exists, defaultModel: null, providers: [], modelVariants: {}, readError: null };
}

/** 配置里的 provider 是「ID → 定义」对象，这里按声明顺序转成列表再交给共享规则清洗。 */
function projectProviders(parsed: unknown): { providers: OpencodeProvider[]; modelVariants: Record<string, string[]> } {
  const rawProviders = (parsed as { provider?: unknown } | null | undefined)?.provider;
  if (!rawProviders || typeof rawProviders !== 'object') return { providers: [], modelVariants: {} };
  const modelVariants: Record<string, string[]> = {};
  const rawModelsById = new Map<string, unknown>();
  const list = Object.entries(rawProviders as Record<string, unknown>).map(([id, providerDefinition]) => {
    const record = providerDefinition && typeof providerDefinition === 'object'
      ? providerDefinition as { name?: unknown; models?: unknown }
      : {};
    const models = record.models && typeof record.models === 'object'
      ? Object.keys(record.models as Record<string, unknown>)
      : [];
    rawModelsById.set(id, record.models);
    return { id, name: record.name, models };
  });
  const providers = getOpencodeProviders({ providers: list });
  // 只投影 variants 的键名：思考强度需要判断「该模型声明了哪些变体」，
  // 值里的 reasoningEffort 等参数属于 opencode 自己的执行细节，不进入本服务的契约。
  // 键必须用清洗后的 provider/model，与查询侧同一规则；否则带空白的非法 id 会产生永远匹配不上的键。
  for (const provider of providers) {
    const rawModels = rawModelsById.get(provider.id);
    if (!rawModels || typeof rawModels !== 'object') continue;
    for (const model of provider.models) {
      const modelDefinition = (rawModels as Record<string, unknown>)[model];
      const variants = modelDefinition && typeof modelDefinition === 'object'
        ? (modelDefinition as { variants?: unknown }).variants
        : null;
      if (!variants || typeof variants !== 'object') continue;
      modelVariants[`${provider.id}/${model}`] = Object.keys(variants as Record<string, unknown>);
    }
  }
  return { providers, modelVariants };
}

export function readOpencodeProviderDirectory(
  configPath: string = defaultOpencodeConfigPath(),
): OpencodeProviderDirectory {
  let text: string;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    // 文件不存在是预期内的「本机没有 opencode 配置」；权限、I/O 失败必须保留诊断信息。
    const code = (error as { code?: string } | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return emptyDirectory(configPath);
    return {
      ...emptyDirectory(configPath),
      readError: { code: code || null, message: (error as Error)?.message || String(error) },
    };
  }

  try {
    const parsed = JSON.parse(text) as { model?: unknown } | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ...emptyDirectory(configPath, true),
        readError: { code: null, message: 'OpenCode 配置根节点必须是 JSON 对象' },
      };
    }
    const defaultModel = String(parsed.model ?? '').trim() || null;
    const projected = projectProviders(parsed);
    return {
      configPath,
      exists: true,
      defaultModel,
      providers: projected.providers,
      modelVariants: projected.modelVariants,
      readError: null,
    };
  } catch (error) {
    return {
      ...emptyDirectory(configPath, true),
      readError: { code: null, message: `OpenCode 配置解析失败: ${(error as Error)?.message || String(error)}` },
    };
  }
}
