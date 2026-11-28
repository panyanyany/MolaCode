/** 回合的模型归属，和会话为下次发送保存的设置独立。 */
export type TurnModelSource = 'requested' | 'confirmed' | 'unknown';

export type TurnModel = {
  model: string;
  displayModel: string;
  modelSource?: TurnModelSource;
};
