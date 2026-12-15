/** 回合的模型归属，和会话为下次发送保存的设置独立。 */
export type TurnModelSource = 'requested' | 'confirmed' | 'unknown';

export type TurnModel = {
  model: string;
  displayModel: string;
  modelSource?: TurnModelSource;
};

/**
 * 会话级展示模型的单一派生 selector：
 * 显式 `model` 永远是规范真源，不得被缓存中残留的旧 `displayModel` / `activeRuntime.displayModel` 压过；
 * 仅当 `model` 为空（使用默认模型）时，才回退到 runtime 默认模型或历史 `displayModel`。
 */
export function resolveSessionDisplayModel(snapshot: {
  model?: unknown;
  displayModel?: unknown;
  activeRuntime?: {
    model?: unknown;
    displayModel?: unknown;
    defaultModel?: unknown;
    [key: string]: unknown;
  } | null;
} | null | undefined): string {
  const explicitModel = typeof snapshot?.model === 'string' ? snapshot.model.trim() : '';
  if (explicitModel) return explicitModel;
  const runtimeDefault = typeof snapshot?.activeRuntime?.defaultModel === 'string'
    ? snapshot.activeRuntime.defaultModel.trim()
    : '';
  if (runtimeDefault) return runtimeDefault;
  const runtimeDisplay = typeof snapshot?.activeRuntime?.displayModel === 'string'
    ? snapshot.activeRuntime.displayModel.trim()
    : '';
  if (runtimeDisplay) return runtimeDisplay;
  const runtimeModel = typeof snapshot?.activeRuntime?.model === 'string'
    ? snapshot.activeRuntime.model.trim()
    : '';
  if (runtimeModel) return runtimeModel;
  return typeof snapshot?.displayModel === 'string' ? snapshot.displayModel.trim() : '';
}

/**
 * 解析流式气泡的模型展示值：
 * 优先认服务端权威回合模型 `turnModel`；在服务端 `turnModel` 尚未到达前，
 * 统一回退到 `resolveSessionDisplayModel`，避免旧 `displayModel` 覆盖已切换的新模型。
 */
export function resolveStreamingDisplayModel(snapshot: {
  turnModel?: TurnModel | null;
  model?: unknown;
  displayModel?: unknown;
  activeRuntime?: {
    model?: unknown;
    displayModel?: unknown;
    defaultModel?: unknown;
    [key: string]: unknown;
  } | null;
} | null | undefined): string {
  if (snapshot?.turnModel) {
    return String(snapshot.turnModel.displayModel || snapshot.turnModel.model || '').trim();
  }
  return resolveSessionDisplayModel(snapshot);
}
