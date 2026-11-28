// OpenCode Provider 目录纯规则：前后端共用；禁止在这里引入 Node 或 DOM I/O。

export type OpencodeProvider = {
  id: string;
  name: string;
  models: string[];
};

export type OpencodeProviderDirectory = {
  providers?: readonly unknown[];
  defaultModel?: string | null;
  /** `provider/model` → 该模型在 opencode.json 里声明的 variants 名称；未声明时缺省。 */
  modelVariants?: Record<string, string[]>;
  readError?: { message?: string } | null;
} | null | undefined;

/** Provider ID 必须能直接拼进 `provider/model`：非空、无空白、无斜杠。 */
function normalizeProviderId(value: unknown): string {
  const id = String(value ?? '').trim();
  if (!id || /[\s/]/.test(id)) return '';
  return id;
}

/**
 * 把任意来源的目录投影成稳定形状。
 * 没有声明模型或 ID 非法的 provider 直接丢弃：控件需要靠模型拼出 `provider/model`。
 */
export function getOpencodeProviders(directory: OpencodeProviderDirectory): OpencodeProvider[] {
  const raw = (directory as { providers?: unknown } | null | undefined)?.providers;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const providers: OpencodeProvider[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = normalizeProviderId((item as { id?: unknown }).id);
    if (!id || seen.has(id)) continue;
    const rawModels = (item as { models?: unknown }).models;
    const models = Array.isArray(rawModels)
      ? [...new Set(rawModels.map((model) => String(model ?? '').trim()).filter(Boolean))]
      : [];
    if (models.length === 0) continue;
    const name = String((item as { name?: unknown }).name ?? '').trim();
    seen.add(id);
    providers.push({ id, name: name || id, models });
  }
  return providers;
}

/**
 * 解析 `provider/model` 引用。
 * 按第一个斜杠拆分：opencode 的模型 ID 允许再带斜杠（如 `openrouter/anthropic/claude`）。
 */
export function normalizeOpencodeModelRef(value: unknown): { provider: string; model: string } | null {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const slash = raw.indexOf('/');
  if (slash <= 0) return null;
  const provider = raw.slice(0, slash).trim();
  const model = raw.slice(slash + 1).trim();
  if (!provider || !model) return null;
  return { provider, model };
}

/** 拼接 `provider/model`；任一侧为空时返回 null，避免写入半截模型值。 */
export function formatOpencodeModelRef(provider: unknown, model: unknown): string | null {
  const id = normalizeProviderId(provider);
  const modelId = String(model ?? '').trim();
  if (!id || !modelId) return null;
  return `${id}/${modelId}`;
}

/** 解析会话实际使用的模型：会话未指定时回落到 opencode 配置里的默认模型。 */
export function resolveOpencodeModelRef(
  sessionModel: unknown,
  directory: OpencodeProviderDirectory,
): { provider: string; model: string } | null {
  return normalizeOpencodeModelRef(sessionModel) || normalizeOpencodeModelRef(directory?.defaultModel);
}

/**
 * 某模型显式声明的 variants 名称。
 * 读取失败或未声明时返回空数组，调用方据此判断「只有内置变体可用」。
 */
export function getOpencodeModelVariants(directory: OpencodeProviderDirectory, modelRef: unknown): string[] {
  const map = (directory as { modelVariants?: unknown } | null | undefined)?.modelVariants;
  if (!map || typeof map !== 'object') return [];
  const ref = normalizeOpencodeModelRef(modelRef);
  if (!ref) return [];
  const variants = (map as Record<string, unknown>)[`${ref.provider}/${ref.model}`];
  return Array.isArray(variants) ? variants.map((item) => String(item ?? '').trim()).filter(Boolean) : [];
}

/**
 * 会话真正生效的模型所声明的 variants。
 * 错误示范：直接用 `session.model` 查表——会话选「跟随默认」时 model 为空，
 * 查表必然得到空数组，于是前端允许 Max、服务端却拒绝保存（同一份规则出现两种结论）。
 * 前端控件、保存校验、换模型回退、spawn 校验必须都走这个入口。
 */
export function getOpencodeEffortVariants(directory: OpencodeProviderDirectory, sessionModel: unknown): string[] {
  const ref = resolveOpencodeModelRef(sessionModel, directory);
  const modelRef = ref ? formatOpencodeModelRef(ref.provider, ref.model) : null;
  return modelRef ? getOpencodeModelVariants(directory, modelRef) : [];
}

/** 模型列表共用的投影项；value 与 desc 只在这里定义一次，避免多处消费端格式分叉。 */
export type OpencodeModelRef = {
  value: string;
  model: string;
  providerName: string;
  desc: string;
};

/** 把目录投影成模型列表条目：模型选择器、`/model` 列表等消费端共用。 */
export function listOpencodeModelRefs(directory: OpencodeProviderDirectory): OpencodeModelRef[] {
  const refs: OpencodeModelRef[] = [];
  for (const provider of getOpencodeProviders(directory)) {
    for (const model of provider.models) {
      refs.push({
        value: `${provider.id}/${model}`,
        model,
        providerName: provider.name,
        desc: `${provider.name} · Provider 模型`,
      });
    }
  }
  return refs;
}
