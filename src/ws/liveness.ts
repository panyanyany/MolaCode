// 连接活性判定（纯函数，无副作用）：服务端已 terminate 但浏览器仍认为 OPEN 的「半开连接」，
// WebSocket 的 close 事件在弱网下可能几分钟都不来，只能靠主动探测推断。
//
// 探测走的是同一条 WebSocket（不是 HTTP）：HTTP 请求走另一条连接，它能通不代表这条 WS 还活着。
// 浏览器会自动回协议层 pong，但前端 JS 看不到，所以这里用应用层 {type:'ping'} / {type:'pong'}。

/** 前台可见时的探测间隔：3 秒一次（包很小，但只有用户真的在看页面时才这么勤）。 */
export const WS_PROBE_INTERVAL_MS = 3_000;
/** 连续多少次探测没有收到任何回复就判定连接已死。 */
export const WS_PROBE_MAX_MISSED = 2;

/**
 * 纯决策，便于单测：本轮该继续探测还是直接重连。
 * 错误示范：等 onclose——半开连接下 close 可能几分钟都不触发，页面会「看着连着但永远不更新」。
 */
export function decideProbeAction(
  pendingProbes: number,
  maxMissed = WS_PROBE_MAX_MISSED,
): 'probe' | 'reconnect' {
  return Number(pendingProbes || 0) >= maxMissed ? 'reconnect' : 'probe';
}
