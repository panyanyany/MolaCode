type ListSocket = {
  readyState?: number;
};

type BroadcastPrebuiltSessionListInput<T extends ListSocket> = {
  /** collectLiveSessionViewers 和 authenticated clients 可能重叠；去重逻辑集中在这里。 */
  targetViewers: T[];
  authenticatedClients: T[];
  sessions: unknown[] | null;
  sendSessionList: (socket: T, options: { sessions: unknown[] | null }) => void;
};

export type BroadcastPrebuiltSessionListResult = {
  /** 去重后实际收到的 socket 数。 */
  uniqueClientCount: number;
};

const OPEN_WS_READY_STATE = 1;

/**
 * 预构建列表只允许分发一次构建结果。
 * 错误示范：在 per-client 循环里传 forceRefresh，一旦缺少 sessions 就会按客户端数量重建全量列表。
 */
export function broadcastPrebuiltSessionList<T extends ListSocket>({
  targetViewers,
  authenticatedClients,
  sessions,
  sendSessionList,
}: BroadcastPrebuiltSessionListInput<T>): BroadcastPrebuiltSessionListResult {
  const sent = new Set<T>();
  for (const socket of [...targetViewers, ...authenticatedClients]) {
    if (socket?.readyState !== OPEN_WS_READY_STATE || sent.has(socket)) continue;
    sent.add(socket);
    sendSessionList(socket, { sessions });
  }
  return { uniqueClientCount: sent.size };
}
