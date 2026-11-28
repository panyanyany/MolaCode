// 会话事件传输辅助：区分“支持且已确认权威事件”的连接与旧式 session_info 兼容连接。

type SessionEventViewer = {
  /** 每个连接独立保存已确认的会话序号，避免把一个页面的确认当成其他连接的送达凭证。 */
  sessionEventAcks: Map<string, number>;
};

/**
 * 记录客户端返回的 session_event ack。
 * 返回 true 表示写入了有效确认；非法 sessionId/序号必须忽略，不能污染传输状态。
 */
export function rememberSessionEventAck(viewer: SessionEventViewer, msg: any): boolean {
  const sessionId = String(msg?.sessionId || '').trim();
  const sequence = Number(msg?.lastAppliedSeq);
  if (!sessionId || !Number.isInteger(sequence) || sequence <= 0) return false;
  viewer.sessionEventAcks.set(sessionId, sequence);
  return true;
}

/**
 * 判断是否还需要发送旧式 session_info 回退。
 * 有序事件缺失时必须回退；已 ack 过的连接不再接受短窗口追尾。
 * 实际送达由 ordered event 后续 ack 或重连同步保证，本函数不模拟发送结果。
 * 防止完整快照后被旧窗口/旧缓存替换，导致运行中 agent 气泡消失。
 */
export function shouldSendLegacySessionSnapshot(
  viewer: SessionEventViewer,
  sessionId: string,
  orderedEvent: unknown,
): boolean {
  if (!orderedEvent) return true;
  const acknowledgedSequence = viewer.sessionEventAcks.get(String(sessionId || '')) || 0;
  return acknowledgedSequence <= 0;
}
