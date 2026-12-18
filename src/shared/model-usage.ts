// 用量只传统计数字和代理标签，不向浏览器传递本机路径、凭据或消息内容。
export type UsageAgent = 'codex' | 'agy';
export type UsageScope = 'session' | 'project' | 'all';

/** 用量快照更新通知只标记失效资源，不携带快照数据。 */
export type ModelUsageUpdate =
  | { type: 'model_usage_updated'; resource: 'quota'; agent: UsageAgent }
  | { type: 'model_usage_updated'; resource: 'usage' };

export interface UsageRow {
  agent: UsageAgent;
  id: string;
  name: string;
  role: 'main' | 'child';
  model: string;
  /** 不含缓存命中的输入。 */
  input: number;
  cached: number;
  /** 输出包含推理，推理字段仅供拆分查看。 */
  output: number;
  reasoning: number;
}

export interface NativeUsage {
  rows: UsageRow[];
  missing: number;
}

export interface UsageResult extends NativeUsage {
  checkedAt: number;
  errors: string[];
  /** 后台尚未完成首次统计时返回；checkedAt 为 0。 */
  pending?: boolean;
  /** 当前结果是上次成功读取的缓存，后台本次刷新失败。 */
  stale?: boolean;
}

export interface QuotaWindow {
  group: string;
  label: string;
  remainingPercent: number;
  resetsAt: number | null;
}

export interface QuotaResult {
  agent: UsageAgent;
  windows: QuotaWindow[];
  error?: string;
  checkedAt: number;
  /** 后台尚未完成首次读取时返回；checkedAt 为 0。 */
  pending?: boolean;
  /** 当前额度是上次成功读取的缓存，后台本次刷新失败。 */
  stale?: boolean;
}
