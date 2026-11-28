import { createSessionTrafficReplay } from '../replay/session-traffic-transport';
import { runSessionTrafficReplay } from '../replay/session-traffic-driver';
import { restoreTrafficRuntimeState } from '../../src/diagnostics/recording-runtime-state';
import { installTrafficCacheReplay } from '../../src/diagnostics/recording-cache';
import { getSessionDiagnosticsRuntime } from '../../src/diagnostics/session-diagnostics-runtime';
import { isSessionWsFrame } from '../../src/diagnostics/recording-ws';
import { connectionState, composeState, sessionState } from '../../src/state';
import { handleServerMessage } from '../../src/ws/handlers';
import { openRecordedToolDetail, showRecordedToolGroupBatch } from '../../src/ui/chat/tool-elements';
import { openSession } from '../../src/session/manager';
import { renderMessages, renderComposerRunState } from '../../src/ui/chat';
import { forceReconnect, restoreConnectionCheckpoint } from '../../src/ws/connection';
import { resetSnapshotRequests } from '../../src/session/http-session-lifecycle';

/** App 启动之前替换 Fetch/WebSocket/IDB 外部输入；全部页面渲染仍用生产实现。 */
export async function bootstrapReplay(startApp: () => Promise<unknown>) {
  const artifact = new URLSearchParams(location.search).get('artifact');
  const sample = await (await fetch(`/api/diagnostics/artifacts/${artifact}`, { headers: { Authorization: 'Bearer fixture-agent-token' } })).json();
  const mutation = new URLSearchParams(location.search).get('mutation');
  let visibility = sample.initialState.connection?.visibilityState ?? document.visibilityState;
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  if (mutation === 'missing') sample.events = sample.events.filter((event: { kind: string }) => event.kind !== 'http-end');
  if (mutation === 'connection') sample.events = sample.events.filter((event: any) => event.kind !== 'connection' || event.data.state !== 'close');
  if (mutation === 'resync') sample.events = sample.events.filter((event: any) => event.kind !== 'http-chunk');
  if (mutation === 'identity') for (const event of sample.events) {
    if (event.kind === 'http-chunk') event.data.text = event.data.text.replaceAll('fixture-assistant-1', 'wrong-assistant');
    if (event.kind === 'ws-receive' && event.data.type === 'session_info') event.data = JSON.parse(JSON.stringify(event.data).replaceAll('fixture-assistant-1', 'wrong-assistant'));
  }
  let socket: ReplaySocket | undefined, socketCount = 0;
  const sent: unknown[] = [];
  const replay = createSessionTrafficReplay(sample, { onWsMessage: frame => socket?.onmessage?.({ data: JSON.stringify(frame) }),
    onConnection: value => {
      const { state, reason, visibilityState } = value as { state: string; reason?: string; visibilityState?: string };
      if (state === 'visibility') { visibility = visibilityState; document.dispatchEvent(new Event('visibilitychange')); return; }
      if (state === 'close' && reason?.startsWith('forced-reconnect:')) { forceReconnect(reason.slice('forced-reconnect:'.length)); return; }
      if (!socket || (state === 'open' && socket.readyState !== 0)) throw new Error('connection lifecycle mismatch');
      socket.readyState = state === 'open' ? 1 : 3;
      if (state === 'open') socket.onopen?.(); else if (state === 'error') socket.onerror?.(); else socket.onclose?.();
    } });
  class ReplaySocket {
    static OPEN = 1; static CLOSED = 3; static CONNECTING = 0;
    readyState = 0; onopen?: () => void; onclose?: () => void; onerror?: () => void; onmessage?: (event: { data: string }) => void;
    constructor() {
      // 外部入站回调必须绑定当前连接实例，保留生产连接器的旧 socket 身份检查。
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      socket = this;
      if (++socketCount === 1) queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }
    send(raw: string) { const frame = JSON.parse(raw); if (isSessionWsFrame('send', frame)) { sent.push(frame); replay.send(frame); } }
    close() { this.readyState = 3; }
  }
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.pathname.startsWith('/api/sessions/')) return replay.fetch(input, init);
    // 文件浏览不属于录制会话输入；显式隔离为空目录，绝不退回真实网络。
    if (url.pathname === '/api/files/list') return Promise.resolve(Response.json({ ok: true, listing: { path: url.searchParams.get('path'), directory: { name: 'fixture', path: '/tmp/traffic-fixture', identityPath: '/tmp/traffic-fixture', kind: 'directory', isDirectory: true, size: 0 }, entries: [], truncated: false } }));
    return Promise.reject(new Error(`unsupported isolated fetch ${url.pathname}`));
  };
  globalThis.WebSocket = ReplaySocket as unknown as typeof WebSocket;
  installTrafficCacheReplay(replay.readCache);
  try {
    await startApp();
    // 认证是隔离环境初态，经过真实 handler 打开生产页面；不从未来消息补正文。
    handleServerMessage({ type: 'auth_result', success: true, token: 'fixture-page-token' });
    await getSessionDiagnosticsRuntime()?.dispose();
    await runSessionTrafficReplay(replay, {
      restoreInitialState(state) {
        restoreTrafficRuntimeState(state as Parameters<typeof restoreTrafficRuntimeState>[0]);
        const messages = sessionState.sessionCache.get(sessionState.currentSessionId ?? '')?.snapshot.messages ?? [];
        renderMessages(messages); renderComposerRunState(composeState.isGenerating);
      },
      onCheckpoint(data) { if ((data as { name?: string }).name !== 'authenticated') throw new Error('unsupported checkpoint'); handleServerMessage({ type: 'auth_result', success: true, token: 'fixture-page-token' }); },
      onAction(value) {
        const action = value as { name: string; sessionId: string; options?: unknown; text: string; toolId: string; firstToolId?: string; groupId?: string };
        if (action.name === 'openSession') openSession(action.sessionId, action.options);
        else if (action.name === 'openToolDetail') return openRecordedToolDetail(action.toolId);
        else if (action.name === 'showToolGroupBatch') showRecordedToolGroupBatch(action);
        else if (action.name === 'submit' || action.name === 'steer') {
          const input = document.getElementById('msg-input') as HTMLTextAreaElement; input.value = action.text;
          document.getElementById('send-btn')!.click();
        } else if (action.name === 'abort') document.getElementById('abort-btn')!.click();
        else throw new Error(`unsupported recorded action ${action.name}`);
      },
    });
    const messages = sessionState.sessionCache.get('traffic-other')?.snapshot.messages ?? [];
    if (new URLSearchParams(location.search).get('contract') === 'legacy-tool-groups') {
      const groups = Array.from(document.querySelectorAll('.tool-group'));
      if (groups.length !== 2 || groups.some(group => group.querySelectorAll('.tool-call').length !== 128)
        || messages.find(message => message.messageId === 'synthetic-assistant')?.toolCalls?.length !== 256) {
        throw new Error('replay legacy tool groups/DOM contract failed');
      }
      groups.forEach((group, index) => {
        const names = Array.from(group.querySelectorAll('.tool-call-label')).map(label => label.textContent);
        const expected = Array.from({ length: 128 }, (_, offset) => `SyntheticLegacyTool ${index * 128 + offset}`);
        if (JSON.stringify(names) !== JSON.stringify(expected)) throw new Error('replay legacy tool order contract failed');
      });
      return { ok: true, groups: 2, tools: 256 };
    }
    if (new URLSearchParams(location.search).get('contract') === 'tool-details') {
      const assistant = messages.find(message => message.messageId === 'synthetic-assistant');
      if (!assistant || assistant.content !== '完整合成回答' || assistant.toolCalls?.length !== 128
        || !document.getElementById('tool-synthetic-tool-0')?.textContent?.includes('synthetic detail 0:')) {
        throw new Error('replay deferred tool detail/DOM contract failed');
      }
      return { ok: true, tools: assistant.toolCalls.length, detailLoaded: true };
    }
    // 场景字面预期独立于录制响应；逐项核对身份、正文、工具及顺序。
    const isReconnect = sample.events.some((event: any) => event.kind === 'connection' && event.data.state === 'close');
    const expected = [{ role: 'assistant', messageId: 'traffic-other-welcome', content: 'traffic-other 初始正文' },
      { role: 'user', content: '浏览器原始问题' }, { role: 'user', content: '追加要求' },
      { role: 'assistant', messageId: 'fixture-assistant-1', content: '回复前缀。追加后正文。',
        toolCalls: [{ id: 'fixture-tool', name: 'Read', input: {}, result: '工具结果', done: true }] },
      ...(isReconnect ? [{ role: 'assistant', messageId: 'fixture-reconnect-1', content: '重连同步正文' }] : [])];
    const projection = (rows: any) => rows.map((row: any) => ({ role: row.role, messageId: row.messageId ?? null, content: row.content, toolCalls: row.toolCalls ?? null }));
    if (!expected || JSON.stringify(projection(messages)) !== JSON.stringify(projection(expected))) throw new Error('replay message order/identity contract failed');
    const assistant = messages.find((message: any) => message.messageId === 'fixture-assistant-1');
    if (!assistant || assistant.content !== '回复前缀。追加后正文。' || composeState.isGenerating
      || !document.getElementById('messages')!.textContent!.includes('追加后正文。')) throw new Error('replay state/DOM contract failed');
    if (isReconnect && (socketCount !== 2 || messages.at(-1)?.messageId !== 'fixture-reconnect-1'
      || !document.getElementById('messages')!.textContent!.includes('重连同步正文'))) throw new Error('reconnect state/DOM contract failed');
    if (!document.getElementById('send-btn')!.getBoundingClientRect().width || document.getElementById('abort-btn')!.getBoundingClientRect().width) throw new Error('replay button contract failed');
    return { ok: true, messages, running: composeState.isGenerating, socket: connectionState.ws?.readyState };
  } catch (error) { throw new Error(`${String(error)}; sent=${JSON.stringify(sent)}`); }
  finally {
    // 测试完成或负向失败后撤销真实请求与计时器，不能让迟到 focus/心跳继续运行。
    socket?.close(); resetSnapshotRequests();
    restoreConnectionCheckpoint({ version: 1, watching: false, probeInMs: 3000, pendingProbes: 0, visibilityState: visibility });
    if (connectionState.reconnectTimer) clearTimeout(connectionState.reconnectTimer);
    connectionState.reconnectTimer = null; connectionState.ws = null;
    installTrafficCacheReplay(null);
  }
}
