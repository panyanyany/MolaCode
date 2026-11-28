import { connectionState, composeState, sessionState } from '../../src/state';
import * as manager from '../../src/session/manager';
import { cacheSessionSnapshot, normalizeSessionSnapshot, getSessionCacheDisposition, invalidateSessionCache } from '../../src/session/cache';
import { handleServerMessage, setupMessageHandlers } from '../../src/ws/handlers';
import { resetHttpSessionSnapshotCache } from '../../src/session/http-session-loader';
import { readPersistedSessionCache } from '../../src/session/session-cache-persistence';

let scenario = '';
const sent: Record<string, unknown>[] = [];
let generationFinishes = 0;
const noOp = () => {};
const messages = document.getElementById('messages')!;

/** 只替换消息内容渲染及 socket 传输，保留真实 manager/handler/HTTP/遮罩和输入控件。 */
manager.setupSessionManager({ updateCwdBadge: noOp, renderWorkspaceInsights: noOp, updateAgentScopedUI: noOp,
  setSelectedAgent: noOp, setCurrentAgent: agent => { sessionState.currentAgent = agent; },
  getSavedModeForAgent: () => 'yolo', renderPendingAttachments: noOp, highlightActiveSession: noOp,
  renderSessionList: noOp, closeSidebar: noOp, scrollToBottom: noOp, buildWelcomeMarkup: () => '',
  setStatsDisplay: noOp, getVisibleSessions: () => [], getSessionUpdatedTimestamp: () => 0,
  incrementRenderEpoch: noOp, clearPreviewCode: noOp, getSelectedAgent: () => 'codex', ensureStreamingPlaceholderVisible: noOp,
  renderMessages(items) {
    if (scenario === 'render-error') throw new Error('fixture render failed');
    messages.replaceChildren(...items.map(item => {
      const node = document.createElement('div'); node.className = 'msg assistant';
      // 大正文验收只替换内容视图，不把 23MB 工具结果绘成无关的巨型文本 DOM。
      node.textContent = String(item.content || '').slice(0, 100); return node;
    }));
  },
});
setupMessageHandlers({ sessionState, composeState, ...manager,
  appendError(message) { const node = document.createElement('div'); node.className = 'fixture-error'; node.textContent = message; messages.append(node); },
  finishGenerating: () => { generationFinishes++; },
} as Parameters<typeof setupMessageHandlers>[0]);

/** 所有消息均在隔离页面内回送，不建立生产 WebSocket、不启动 Agent。 */
connectionState.ws = { readyState: WebSocket.OPEN, send(raw: string) {
  const message = JSON.parse(raw); sent.push(message);
  queueMicrotask(() => {
    if (message.type === 'focus_session' && scenario !== 'focus-timeout') {
      handleServerMessage({ type: 'session_focused', sessionId: message.sessionId, loadRequestId: message.loadRequestId });
    } else if (message.type === 'load_session') {
      handleServerMessage({ ...payload(message.sessionId), type: 'session_info', loadRequestId: message.loadRequestId });
    }
  });
} } as unknown as WebSocket;

function payload(sessionId: string) {
  return { sessionId, agent: 'codex', authoritative: true, isRunning: false, historyPending: false,
    messages: [{ role: 'assistant', content: 'fixture complete body' }], historyTotal: 1, historyBuffered: 1 };
}

/** 每种场景都从真正的 openSession 发起，失败时可直接检查页面状态。 */
export function run(name: string): void {
  resetHttpSessionSnapshotCache(); manager.clearSessionLoading();
  scenario = name; sent.length = 0; generationFinishes = 0;
  sessionState.sessionCache.clear();
  Object.assign(sessionState, { currentSessionId: null, currentAgent: 'codex', sessions: [{ id: name, agent: 'codex', title: name }] });
  composeState.isGenerating = false;
  connectionState.authToken = 'fixture-token';
  messages.replaceChildren();
  if (name === '304') cacheSessionSnapshot(normalizeSessionSnapshot(payload(name)));
  manager.openSession(name, { forceSync: true });
}

export function inspect() {
  return { loading: !!sessionState.activeSessionLoad, requestId: sessionState.activeSessionLoad?.loadRequestId,
    sent, generationFinishes, currentSessionId: sessionState.currentSessionId,
    cacheDisposition: getSessionCacheDisposition('large'),
    largeVersion: (sessionState.sessionCache.get('large') as any)?.version,
    historyBuffered: sessionState.currentHistoryBuffered, historyTotal: sessionState.currentHistoryTotal,
    historyPending: sessionState.currentHistoryPending };
}

/** 大会话走原始 HTTP → handler → 缓存 → 本地恢复链；不读取生产登录凭据。 */
export function openLargeSession(id: string): void {
  manager.openSession(id, { focusComposer: true, closeSidebarOnApply: true });
}
export function clearMemory(): void { sessionState.sessionCache.clear(); }
export function deleteLargeSession(): void { invalidateSessionCache('large'); }
/** 凭据变更走生产 setter，验证旧 HTTP 取消及对应加载 UI 的同步收尾。 */
export function rotateCredentials(): void { connectionState.authToken = 'rotated-fixture-token'; }
export async function waitForStorage(): Promise<void> { await readPersistedSessionCache('large'); }

const selectedScenario = new URLSearchParams(location.search).get('scenario') || '200';
if (selectedScenario === 'large-cache') {
  connectionState.authToken = 'fixture-token';
  sessionState.sessions = [{ id: 'large', agent: 'codex', updated: 'v1' }, { id: 'small', agent: 'codex', updated: 'v1' }];
  scenario = selectedScenario;
}

document.getElementById('app')!.hidden = false;
if (selectedScenario !== 'large-cache') run(selectedScenario);
