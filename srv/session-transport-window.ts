import { buildSessionMessageWindow } from './session-message-window';
import { projectMessageToolDetails } from './session-tool-details';

/** 有限网络窗口共用预算、连续尾窗及投影顺序；全量导出/显式完整快照由调用方保留原语义。 */
export function buildSessionTransportWindow(sessionId: string, session: { messages?: unknown }, options: {
  recentCount: number;
  runningAssistant?: unknown;
  beforeAttach?: (messages: unknown[]) => void;
}) {
  // 错误示范：加载限制工具预算、广播只 slice 条数，会在下一次同步重新填回旧大轨迹。
  return buildSessionMessageWindow(session, {
    ...options,
    toolCountBudget: 256,
    projectMessage: message => projectMessageToolDetails(message, sessionId),
  });
}
