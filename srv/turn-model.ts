import type { TurnModel, TurnModelSource } from '../src/shared/turn-model';

/** 适配器确认模型信息后，通过同一入口更新本轮运行记录。 */
export function setTurnModel(target: Partial<TurnModel>, source: TurnModelSource, model = '', displayModel = model): void {
  Object.assign(target, { model, displayModel, modelSource: source });
}

/** 实时快照、收尾和 checkpoint 共用投影，兼容未记录来源的旧运行条目。 */
export function projectTurnModel(entry?: Partial<TurnModel> | null): TurnModel {
  return {
    model: entry?.model || '',
    displayModel: entry?.displayModel || '',
    ...(entry?.modelSource ? { modelSource: entry.modelSource } : {}),
  };
}
