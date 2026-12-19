// 消息接收结果不代表 Agent 已执行成功；落库后启动失败由现有运行生命周期处理。
export type MessageSubmissionResult =
  | { accepted: true; sessionId: string }
  | { accepted: false; persisted: boolean; reason: string; cancelled?: boolean };
