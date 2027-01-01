import { WebSocketServer, WebSocket } from 'ws';

export type HeartbeatSocket = WebSocket & {
  wsId?: string;
  /** 连续错过 pong 的次数；收到 pong 立即归零。 */
  missedHeartbeats?: number;
  heartbeatTimedOut?: boolean;
  /** 每个 WebSocket 独立保存已确认的会话事件序号；连接建立时初始化。 */
  sessionEventAcks: Map<string, number>;
};

type PlogFn = (level: string, event: string, payload?: Record<string, unknown>) => void;

const WS_HEARTBEAT_INTERVAL_MS = 25_000;
/** 连续错过多少次 pong 才判定连接已死：弱网丢一次 pong 不应该直接断开。 */
export const WS_HEARTBEAT_MAX_MISSED = 2;

/**
 * 纯决策，便于单测：本轮该继续探活还是判定死亡。
 * 错误示范：一次没 pong 就 terminate——移动网络/代理下会频繁误杀，而客户端可能仍是半开状态。
 */
export function decideHeartbeatAction(
  missedHeartbeats: number,
  maxMissed = WS_HEARTBEAT_MAX_MISSED,
): 'ping' | 'terminate' {
  return Number(missedHeartbeats || 0) >= maxMissed ? 'terminate' : 'ping';
}

export function setupWsHeartbeat(wss: WebSocketServer, plog: PlogFn): () => void {
  wss.on('connection', (ws: HeartbeatSocket) => {
    ws.missedHeartbeats = 0;
    ws.on('pong', () => {
      ws.missedHeartbeats = 0;
    });
  });

  const timer = setInterval(() => {
    wss.clients.forEach((ws) => {
      const heartbeatWs = ws as HeartbeatSocket;
      if (heartbeatWs.readyState !== WebSocket.OPEN) return;
      if (decideHeartbeatAction(Number(heartbeatWs.missedHeartbeats || 0)) === 'terminate') {
        heartbeatWs.heartbeatTimedOut = true;
        plog('INFO', 'ws_heartbeat_timeout', {
          wsId: heartbeatWs.wsId ?? null,
          missedHeartbeats: Number(heartbeatWs.missedHeartbeats || 0),
        });
        heartbeatWs.terminate();
        return;
      }
      heartbeatWs.missedHeartbeats = Number(heartbeatWs.missedHeartbeats || 0) + 1;
      try {
        heartbeatWs.ping();
        // 应用层 keepalive：浏览器层的 pong 客户端 JS 看不到，
        // 这条帧让前端能判断「连接还活着」还是「已经僵死」，从而主动重连。
        heartbeatWs.send(JSON.stringify({ type: 'heartbeat', ts: Date.now() }));
      } catch (error) {
        plog('WARN', 'ws_heartbeat_send_failed', {
          wsId: heartbeatWs.wsId ?? null,
          message: error instanceof Error ? error.message : String(error || 'unknown error'),
        });
      }
    });
  }, WS_HEARTBEAT_INTERVAL_MS);

  return () => clearInterval(timer);
}

/**
 * 客户端探针：收到 `{type:'ping'}` 立刻在同一连接上回 `{type:'pong'}`。
 * 为什么放在认证之前：这是传输层探活，不带任何数据，未登录也必须能回——
 * 否则客户端登录期间会判「连不通」并反复重连。
 * 错误示范：用 HTTP 探测连接死活——HTTP 走另一条连接，它通不代表这条 WebSocket 还活着。
 */
export function handleClientProbe(ws: { send: (payload: string) => void }, msg: unknown): boolean {
  const probe = msg as { type?: unknown; ts?: unknown } | null;
  if (String(probe?.type || '') !== 'ping') return false;
  try {
    ws.send(JSON.stringify({ type: 'pong', serverTime: Date.now(), ts: probe?.ts ?? null }));
  } catch {
    // 发送失败说明连接已断，交给 close 清理。
  }
  return true;
}
