// 思考强度共享规则：前端控件与服务端校验共用同一份档位定义，避免两侧漂移。
// 只做「存什么发什么」的透传，不做档位映射——DeepSeek 的 minimal→low 等别名由服务端自己解析。
//
// 错误示范：为了「统一成四档」把 Medium 映射成 High 再存。会话里会留下一个用户没选过的值，
// 之后换 Agent（codex Medium ↔ opencode High）无法还原，排查时看到的历史与操作对不上。

export type AgentReasoningEffort = 'low' | 'medium' | 'high' | 'max';
export interface ReasoningEffortOption {
  value: AgentReasoningEffort | null;
  label: string;
  /** 选中该档位前需要用户在 opencode.json 里显式声明，用于面板置灰提示。 */
  requiresConfig?: boolean;
  /** 当前模型不支持该档位时置灰，避免「点了没反应」。 */
  disabled?: boolean;
}

/** null 表示 Default：不向运行时传参数，由模型/运行时自己的默认值决定。 */
const EFFORT_TIERS: Record<string, readonly (AgentReasoningEffort | null)[]> = {
  // Codex 原生只支持三档，保持不变。
  codex: [null, 'low', 'medium', 'high'],
  // OpenCode 走 `--variant`；low/high 是已验证的内置变体，max 需要在模型上显式声明 variants.max。
  opencode: [null, 'low', 'high', 'max'],
};

const EFFORT_LABELS: Record<AgentReasoningEffort, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  max: 'Max',
};

/** OpenCode 内置且不依赖用户配置的变体；max 必须由 `variants.max` 声明后才生效。 */
export const OPENCODE_BUILTIN_EFFORTS = ['low', 'high'] as const;

function tiersOf(agent: unknown): readonly (AgentReasoningEffort | null)[] {
  return EFFORT_TIERS[String(agent ?? '').trim()] || [];
}

/** 该 Agent 是否支持会话级思考强度。 */
export function agentSupportsReasoningEffort(agent: unknown): boolean {
  return tiersOf(agent).length > 0;
}

/** 面板档位；未知 Agent 返回空数组，由调用方显示「不支持」。 */
export function reasoningEffortOptions(agent: unknown): ReasoningEffortOption[] {
  return tiersOf(agent).map((value) => (
    value === null
      ? { value: null, label: 'Default' }
      : { value, label: EFFORT_LABELS[value], ...(value === 'max' ? { requiresConfig: true } : {}) }
  ));
}

/** 把任意输入规范化成小写档位；空值、Default、null 统一表示「不传」。 */
export function canonicalReasoningEffort(value: unknown): string | null {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'default' || normalized === 'null') return null;
  return normalized;
}

/** 读取会话字段时使用：不属于该 Agent 的值按 Default 处理，避免把脏数据下发给运行时。 */
export function normalizeReasoningEffort(value: unknown, agent: unknown = 'codex'): AgentReasoningEffort | null {
  const canonical = canonicalReasoningEffort(value);
  if (!canonical) return null;
  return tiersOf(agent).includes(canonical as AgentReasoningEffort) ? canonical as AgentReasoningEffort : null;
}

/** 校验原始输入：Default 合法；其余必须是该 Agent 的档位，否则由调用方报错而不是静默降级。 */
export function isReasoningEffortInput(value: unknown): boolean {
  const canonical = canonicalReasoningEffort(value);
  if (!canonical) return true;
  return Object.values(EFFORT_TIERS).some((tiers) => tiers.includes(canonical as AgentReasoningEffort));
}

/** 单个档位的展示名；未知值按 Default 处理，保持按钮文案稳定。 */
export function reasoningEffortLabel(value: unknown, agent: unknown = 'codex'): string {
  const normalized = normalizeReasoningEffort(value, agent);
  return reasoningEffortOptions(agent).find((option) => option.value === normalized)?.label || 'Default';
}

/** 该 Agent 的合法值文案，用于错误提示与按钮 title。 */
export function reasoningEffortLabelList(agent: unknown): string {
  return reasoningEffortOptions(agent).map((option) => option.label).join('、');
}

/**
 * 非法输入时的提示文案。
 * 错误示范：这里只回「值无效」——用户在面板外（例如手改会话）排查时不知道能填什么，
 * 于是只能翻源码。文案至少列出全部合法档位的并集。
 */
export function reasoningEffortInputHint(): string {
  const labels = new Set<string>();
  for (const tiers of Object.values(EFFORT_TIERS)) {
    for (const value of tiers) labels.add(value === null ? 'Default' : EFFORT_LABELS[value]);
  }
  return `思考强度仅支持 ${[...labels].join('、')}`;
}

/** OpenCode 某个值是否真的会生效：内置变体或模型显式声明的 variants 之一。 */
export function isOpencodeEffortAvailable(value: string, declaredVariants: readonly string[] = []): boolean {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized) return true;
  const declared = declaredVariants.map((item) => String(item ?? '').trim().toLowerCase());
  return OPENCODE_BUILTIN_EFFORTS.includes(normalized as typeof OPENCODE_BUILTIN_EFFORTS[number])
    || declared.includes(normalized);
}
