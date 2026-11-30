import { waitForSessionFocus } from './session-focus-attempts';
import type { HttpSessionSnapshotOptions } from './http-session-loader';
import type { SnapshotRequest } from './http-session-lifecycle';

/** HTTP 和 focus 是独立结果；两个结果齐备后才允许恢复或释放请求归属。 */
export function startSnapshotFocus(
  options: HttpSessionSnapshotOptions,
  request: SnapshotRequest,
  commonFields: Record<string, unknown>,
  application: (phase: string, callback: () => void) => boolean,
  onAcknowledged?: (ack: unknown) => void,
) {
  const log = options.log || (() => {});
  let snapshotApplied = false;
  let focusResult: 'pending' | 'acknowledged' | 'failed' = 'pending';
  let recovered = false;
  let generation = 0;
  const settle = () => {
    if (!request.isLive() || !snapshotApplied || focusResult === 'pending') return;
    if (focusResult === 'failed' && !recovered) {
      recovered = true;
      application('onFocusFailure', () => options.onFocusFailure?.({
        sessionId: options.sessionId, loadRequestId: options.loadRequestId,
      }));
    }
    request.finish();
  };

  const run = async (current: number) => {
    const live = () => request.isLive() && current === generation;
    try {
      if (!options.waitForFocusAck) { focusResult = 'acknowledged'; settle(); return; }
      const result = await waitForSessionFocus({
        sessionId: options.sessionId, loadRequestId: options.loadRequestId,
        timeoutMs: Math.min(options.timeoutMs ?? 5000, 1000), fields: commonFields,
        isCurrent: live, canSend: options.canSendFocus, wait: options.waitForFocusAck, send: options.sendFocus,
        onTimeout: timing => log('http-session-snapshot:focus-timeout', {
          sessionId: options.sessionId, loadRequestId: options.loadRequestId, ...timing,
        }),
        onAcknowledged: timing => log('http-session-snapshot:focus-ack', {
          sessionId: options.sessionId, loadRequestId: options.loadRequestId, ...timing,
        }),
      });
      if (result.status === 'cancelled') return;
      if (result.status === 'acknowledged') {
        focusResult = 'acknowledged'; onAcknowledged?.(result.value); settle(); return;
      }
      focusResult = 'failed';
      log('http-session-snapshot:focus-retry-failed', {
        sessionId: options.sessionId, loadRequestId: options.loadRequestId,
      });
      settle();
    } catch (error) {
      if (live()) application('focus', () => { throw error; });
    }
  };
  void run(generation);

  return {
    /** 重连只重绑 viewer，旧连接迟到的 ack/超时不能覆盖新连接的确认结果。 */
    restart() { focusResult = 'pending'; void run(++generation); },
    applied() {
      // 错误示范：HTTP 200 时 abort 控制器，会让迟到的 focus 超时永远无法重试。
      snapshotApplied = true;
      request.clearDeadline();
      settle();
    },
  };
}
