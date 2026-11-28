import 'fake-indexeddb/auto';
import { createRecordingStorage } from '../../src/diagnostics/recording-storage';
import { createSessionRecorder, installSessionRecorder } from '../../src/diagnostics/session-recorder';
import { createSessionTrafficReplay } from './session-traffic-transport';
import { runSessionTrafficReplay } from './session-traffic-driver';
import { createReplayHandlerUi, createReplayManagerUi } from './session-traffic-adapters';
import { createMessageRenderFingerprint } from '../../src/ui/chat/render-performance-policy';
import type { SnapshotStreamingEnd } from '../../src/ui/chat/streaming-diagnostics';
import type { SessionRenderOptions } from '../../src/types';
import { hasSnapshotRequest } from '../../src/session/http-session-lifecycle';
import { waitForFrontend } from './session-traffic-waits';

/** 只替换浏览器元素及绘制回调；状态、缓存、同步器、manager 和消息处理仍使用生产实现。 */
export async function createFrontendTrafficHarness(options: { onRender?: (options: SessionRenderOptions) => void; onStreamingSummary?: (source: string, snapshot?: SnapshotStreamingEnd) => void } = {}) {
  const keys = ['document', 'window', 'location', 'localStorage', 'CustomEvent', 'HTMLElement', 'WebSocket', 'requestAnimationFrame', 'cancelAnimationFrame', 'fetch'];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const frames = new Set<ReturnType<typeof setTimeout>>();
  class Element {
    hidden = true; disabled = false; textContent = ''; value = ''; children: Element[] = []; dataset: Record<string, string> = {};
    scrollTop = 0; scrollHeight = 100; clientHeight = 100; attributes = new Map<string, string>(); style = {};
    classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
    setAttribute(key: string, value: string) { this.attributes.set(key, value); }
    getAttribute(key: string) { return this.attributes.get(key) ?? null; }
    querySelectorAll() { return this.children; } querySelector() { return null; }
    appendChild(child: Element) { this.children.push(child); return child; }
    remove() {}
    focus() {} addEventListener() {} removeEventListener() {}
  }
  const nodes = new Map(['messages', 'session-loading-overlay', 'session-loading-label', 'session-sync-hint', 'session-sync-hint-label', 'msg-input', 'mode-select', 'send-btn', 'abort-btn', 'chat-title']
    .map(id => [id, new Element()]));
  const location = { protocol: 'http:', host: 'localhost', href: 'http://localhost/', search: '' };
  const globals = { HTMLElement: Element, WebSocket: class { static OPEN = 1; }, location,
    localStorage: { getItem: (key: string) => key.startsWith('webcoding-debug-') ? 'false' : null, setItem() {}, removeItem() {} },
    document: { createElement: () => new Element(), readyState: 'loading', visibilityState: 'hidden', activeElement: null, addEventListener() {}, dispatchEvent() {},
      querySelectorAll: () => [], querySelector: () => null, getElementById: (id: string) => nodes.get(id) ?? null,
      body: new Element() }, window: { location, addEventListener() {} },
    CustomEvent: class { constructor(public type: string, public detail?: unknown) {} },
    requestAnimationFrame: (callback: () => void) => { const timer = setTimeout(() => { frames.delete(timer); callback(); }, 0); frames.add(timer); return timer; },
    cancelAnimationFrame: (timer: ReturnType<typeof setTimeout>) => { frames.delete(timer); clearTimeout(timer); } };
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const state = await import('../../src/state');
  const manager = await import('../../src/session/manager');
  const handlers = await import('../../src/ws/handlers');
  const connection = await import('../../src/ws/connection');
  const runtime = await import('../../src/diagnostics/recording-runtime-state');
  const { installTrafficCacheReplay } = await import('../../src/diagnostics/recording-cache');
  const { recordWsFrame, isSessionWsFrame } = await import('../../src/diagnostics/recording-ws');
  const { resetHttpSessionSnapshotCache } = await import('../../src/session/http-session-loader');
  const { sendRuntimeSteeringMessage } = await import('../../src/ui/codex-steering');
  const errors: string[] = [];
  let rendered: any[] = [], peer: (frame: any) => void = () => {};
  const socket = { readyState: 1, send: (text: string) => peer(JSON.parse(text)), close() {} };
  state.connectionState.ws = socket as WebSocket;
  state.connectionState.authToken = 'isolated-token';
  state.sessionState.currentAgent = 'codex';
  const noOp = () => {};
  let localSequence = 0, segments: unknown[] = [];
  /** 绘制替身也保留生产 DOM 的稳定身份，供真实恢复策略核对用户气泡。 */
  const renderIdentities = (messages: any[]) => {
    nodes.get('messages')!.children = messages.map(message => {
      const node = new Element();
      const identity = String(message.clientMessageId || message.timestamp || '').trim();
      if (identity) node.setAttribute('data-message-identity', identity);
      return node;
    });
  };
  const renderCache = () => { const messages = state.sessionState.sessionCache.get(state.sessionState.currentSessionId!)?.snapshot.messages;
    if (messages) { rendered = structuredClone(messages); renderIdentities(messages); } };
  const steer = (text: string) => sendRuntimeSteeringMessage(state.sessionState.currentSessionId!, text, {
    nextLocalId: prefix => `${prefix}-replay-${++localSequence}`, appendUserMessage: renderCache, send: connection.send,
  });
  manager.setupSessionManager({ ...createReplayManagerUi(),
    finishStreamingPerformanceTurn: options.onStreamingSummary,
    renderMessages: (messages: any[], renderOptions: SessionRenderOptions) => { options.onRender?.(renderOptions); rendered = structuredClone(messages); const node = nodes.get('messages')!;
      renderIdentities(messages); node.dataset.renderSessionId = state.sessionState.currentSessionId!;
      node.dataset.renderSnapshotKey = createMessageRenderFingerprint(messages); node.dataset.renderComplete = 'true'; },
    getSelectedAgent: () => 'codex', setCurrentAgent: (agent: string) => { state.sessionState.currentAgent = agent; },
    getSavedModeForAgent: () => 'yolo', getVisibleSessions: () => state.sessionState.sessions,
  });
  handlers.setupMessageHandlers({ ...createReplayHandlerUi(), ...manager, ...state, chatTitle: nodes.get('chat-title') as unknown as HTMLElement,
    msgInput: nodes.get('msg-input') as unknown as HTMLTextAreaElement, modeSelect: nodes.get('mode-select') as unknown as HTMLSelectElement,
    sendBtn: nodes.get('send-btn') as unknown as HTMLElement, abortBtn: nodes.get('abort-btn') as unknown as HTMLElement,
    appendError: (text: string) => { errors.push(text); }, getSelectedAgent: () => 'codex',
    startGenerating: () => { state.composeState.isGenerating = true; state.composeState.pendingText = ''; state.composeState.activeToolCalls.clear(); manager.setCurrentSessionRunningState(true); },
    finishGenerating: () => { state.composeState.isGenerating = false; state.composeState.pendingText = ''; state.composeState.activeToolCalls.clear(); manager.setCurrentSessionRunningState(false); },
    renderStreamingSegments: (value: unknown[]) => { segments = structuredClone(value); renderCache(); },
    scheduleRender: renderCache, flushRender: () => { renderCache(); state.composeState.pendingText = ''; }, appendToolCall: renderCache, updateToolCall: renderCache,
    getProjects: () => [], getPendingAuthPassword: () => null,
  });
  const baseline = structuredClone(runtime.captureTrafficRuntimeState());
  const storage = createRecordingStorage({ name: `frontend-replay-${crypto.randomUUID()}`, now: () => Date.now() });
  const inbound = (frame: any) => { recordWsFrame('receive', frame); handlers.handleServerMessage(frame); };
  const reset = () => { resetHttpSessionSnapshotCache(); manager.clearSessionLoading(); runtime.restoreTrafficRuntimeState(structuredClone(baseline));
    rendered = []; segments = []; errors.length = 0; nodes.get('messages')!.children = []; nodes.get('messages')!.dataset = {}; };
  return { ...state, manager, handlers, connection, nodes, errors, inbound, reset, steer,
    /** 包括磁盘恢复、真实渲染收尾和 focus 确认，不能只等当前 loading 碰巧为 null。 */
    async waitForIdle(sessionId: string) {
      await waitForFrontend(() => state.sessionState, value => value.currentSessionId === sessionId
        && value.loadedHistorySessionId === sessionId && !value.activeSessionLoad && !hasSnapshotRequest(sessionId),
      `session ${sessionId}`);
    },
    get streamingSegments() { return segments; },
    get rendered() { return rendered; }, setPeer: (callback: typeof peer) => { peer = callback; },
    async capture(work: () => Promise<void>) {
      const recorder = createSessionRecorder({ storage, sourceId: 'frontend', getInitialState: () => JSON.parse(JSON.stringify(runtime.captureTrafficRuntimeState())) });
      await recorder.setOwnerToken('recording-owner'); installSessionRecorder(recorder);
      try { await work(); const sample = await recorder.exportSample(); return sample; }
      finally { installSessionRecorder(null); await recorder.dispose(); }
    },
    async replay(sample: unknown, timing: { waitUntil?: (at: number) => Promise<void>; flush?: () => Promise<void> } = {}) {
      const replay = createSessionTrafficReplay(sample, { onWsMessage: handlers.handleServerMessage, onConnection: noOp });
      globalThis.fetch = replay.fetch; peer = frame => { if (isSessionWsFrame('send', frame)) replay.send(frame); };
      installTrafficCacheReplay(replay.readCache);
      try { await runSessionTrafficReplay(replay, { restoreInitialState: (initial) => runtime.restoreTrafficRuntimeState(initial as any),
        waitUntil: timing.waitUntil,
        onCheckpoint: (data: any) => { if (data.name !== 'authenticated') throw new Error('unsupported harness checkpoint');
          handlers.handleServerMessage({ type: 'auth_result', success: true, token: 'isolated-replay-token', mustChangePassword: data.mustChangePassword }); },
        onAction: (data: any) => { if (data.name === 'openSession') manager.openSession(data.sessionId, data.options);
          else if (data.name === 'steer' && data.sessionId === state.sessionState.currentSessionId) steer(data.text);
          else throw new Error('unsupported harness action'); } });
      if (timing.flush) await timing.flush(); else await new Promise(resolve => setTimeout(resolve, 0));
      } finally { installTrafficCacheReplay(null); }
    },
    async dispose() { installSessionRecorder(null); reset(); state.connectionState.authToken = null; await storage.close();
      for (const timer of frames) clearTimeout(timer);
      for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } },
  };
}
