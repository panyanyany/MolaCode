import type { Server as HTTPServer } from 'node:http';
import { WebSocketServer } from 'ws';

type WebSocketServerOptions = ConstructorParameters<typeof WebSocketServer>[0];

// 只压缩大快照/历史块；小命令、心跳和调试消息不值得承担压缩 CPU。
export const WS_PERMESSAGE_DEFLATE_THRESHOLD_BYTES = 32 * 1024;
export const WS_PERMESSAGE_DEFLATE_CONCURRENCY = 10;
export const WS_PERMESSAGE_DEFLATE_LEVEL = 6;

export function createWebSocketServerOptions(
  server: HTTPServer,
  verifyClient: WebSocketServerOptions['verifyClient'],
): WebSocketServerOptions {
  return {
    server,
    perMessageDeflate: {
      threshold: WS_PERMESSAGE_DEFLATE_THRESHOLD_BYTES,
      concurrencyLimit: WS_PERMESSAGE_DEFLATE_CONCURRENCY,
      zlibDeflateOptions: { level: WS_PERMESSAGE_DEFLATE_LEVEL },
    },
    verifyClient,
  };
}
