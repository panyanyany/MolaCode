import { connectionState } from '../state';

type PendingCreations = { pending: number; expired: number };

const creationsBySocket = new WeakMap<WebSocket, PendingCreations>();

function getCreations(socket: WebSocket): PendingCreations {
  let state = creationsBySocket.get(socket);
  if (!state) {
    state = { pending: 0, expired: 0 };
    creationsBySocket.set(socket, state);
  }
  return state;
}

/** 仅在 new_session 已成功写入当前连接后记录，回执按服务端同连接顺序消费。 */
export function recordPendingSessionCreation(socket: WebSocket): void {
  const state = getCreations(socket);
  // 连续点击新建时，只有最新请求有权导航；旧回执仍按顺序消费并解除绑定。
  state.expired += state.pending;
  state.pending = 1;
}

/** 首页导航使当前连接上尚未回执的创建失去抢占视图的资格。 */
export function invalidatePendingSessionCreations(): boolean {
  const socket = connectionState.ws;
  if (!socket) return false;
  const state = creationsBySocket.get(socket);
  if (!state || state.pending === 0) return false;
  state.expired += state.pending;
  state.pending = 0;
  return true;
}

/** 回执无匹配请求时返回 null，保留旧协议行为；过期回执需解除服务端视图绑定。 */
export function consumeSessionCreationIntent(socket: WebSocket | null): 'expired' | 'current' | null {
  if (!socket) return null;
  const state = creationsBySocket.get(socket);
  if (!state) return null;
  if (state.expired > 0) {
    state.expired -= 1;
    return 'expired';
  }
  if (state.pending > 0) {
    state.pending -= 1;
    return 'current';
  }
  return null;
}
