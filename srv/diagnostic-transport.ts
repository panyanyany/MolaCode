import type { DiagnosticSocket } from './client-diagnostics-broker';

/** 诊断通道必须确认入发送队列；普通广播的静默发送器不能作为此接口的适配。 */
export function sendDiagnosticFrame(socket: DiagnosticSocket, frame: Record<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.readyState !== 1 || typeof socket.send !== 'function') {
      reject(new Error('diagnostic socket unavailable'));
      return;
    }
    // Promise 同时保留同步抛错和 ws callback 报告的异步发送原因，不声称已被页面接收。
    socket.send(JSON.stringify(frame), error => error ? reject(error) : resolve());
  });
}
