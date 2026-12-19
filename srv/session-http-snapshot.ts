// 会话 HTTP 快照路由：把权威数据读取从 WebSocket 大包路径中分离出来。
import {
  createWeakEtag,
  etagMatches,
  readBearerToken,
  type ApiRequestLike,
  type HttpApiResponder,
} from './http-api-utils';

type SessionSnapshotDeps = {
  /** 默认尾部窗口大小，与 WebSocket 权威加载保持一致。 */
  initialHistoryCount: number;
  hasActiveToken: (token: string) => boolean;
  loadSession: (sessionId: string) => Record<string, any> | null;
  /** 可选尾窗快路径：直接从 SQLite 读取最近 N+1 条消息，跳过整会话反序列化。 */
  loadSessionTailWindow?: (
    sessionId: string,
    recentCount?: number,
  ) => { session: Record<string, any>; messages: unknown[]; totalCount: number } | null;
  buildSessionSnapshot: (
    session: Record<string, any>,
    overrides?: Record<string, unknown>,
  ) => Record<string, any>;
  buildSessionMessages: (
    session: Record<string, any>,
    recentCount?: number,
  ) => { messages: unknown[]; totalCount: number };
  /** 统一 JSON/304 响应器，保证新 API 不绕过安全响应头。 */
  api: HttpApiResponder;
  plog?: (level: 'INFO' | 'WARN' | 'ERROR', event: string, payload?: Record<string, unknown>) => void;
};

function sanitizeSessionId(value: unknown) {
  return String(value || '').replace(/[^a-zA-Z0-9-]/g, '');
}

/** URL 编码可能包含非法 % 序列；先安全解码再清洗，避免 handler 抛未处理异常。 */
function decodePathSegment(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function setupSessionHttpSnapshot(deps: SessionSnapshotDeps) {
  const maxLimit = Number(process.env.CC_WEB_SESSION_SNAPSHOT_MAX_MESSAGES || 200);
  const normalizedMaxLimit = Number.isInteger(maxLimit) && maxLimit > 0 ? maxLimit : 200;

  function handleSessionSnapshotRequest(
    req: ApiRequestLike,
    res: any,
    url: URL,
  ) {
    const startedAt = Date.now();
    const loadRequestId = String(url.searchParams.get('loadRequestId') || '') || null;
    const token = readBearerToken(req);
    if (!token || !deps.hasActiveToken(token)) {
      deps.api.sendJson(res, 401, { ok: false, message: 'Not authenticated' });
      return;
    }

    const match = url.pathname.match(/^\/api\/sessions\/([^/]+)\/snapshot$/);
    const sessionId = sanitizeSessionId(match?.[1] ? decodePathSegment(match[1]) : '');
    if (!match || !sessionId) {
      deps.api.sendJson(res, 400, { ok: false, message: 'Invalid session id' });
      return;
    }

    // 到达时间用于与代理、浏览器同 requestId 对齐；不记录凭据、URL 查询串或正文。
    deps.plog?.('INFO', 'http_session_snapshot_received', { sessionId, loadRequestId });
    try {
      const requestedLimit = Number(url.searchParams.get('limit'));
      // 上限由环境配置约束，避免一个恶意 URL 把历史文件一次性序列化到响应。
      const limit = Number.isInteger(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, normalizedMaxLimit)
        : deps.initialHistoryCount;
      let session: Record<string, any> | null = null;
      let messageWindow: { messages: unknown[]; totalCount: number } | null = null;
      if (typeof deps.loadSessionTailWindow === 'function') {
        const tail = deps.loadSessionTailWindow(sessionId, limit);
        if (tail) {
          session = tail.session;
          messageWindow = { messages: tail.messages, totalCount: tail.totalCount };
        }
      } else {
        session = deps.loadSession(sessionId);
        if (session) messageWindow = deps.buildSessionMessages(session, limit);
      }
      if (!session || !messageWindow) {
        deps.api.sendJson(res, 404, { ok: false, message: 'Session not found' });
        return;
      }
      // canonical snapshot 不包含 loadRequestId / transport，这两项只是本次请求的包装信息。
      const canonicalSnapshot = deps.buildSessionSnapshot(session, {
        messages: messageWindow.messages,
        historyTotal: messageWindow.totalCount,
        historyBuffered: messageWindow.messages.length,
        historyPending: messageWindow.totalCount > messageWindow.messages.length,
        authoritative: true,
        replaceMessages: true,
      });
      // 已读推进不改变正文；通知版参与验证器，确保新增提醒能刷新快照而读回执无需重复下载。
      const { readVersion: _readVersion, hasUnread: _hasUnread, ...etagSnapshot } = canonicalSnapshot;
      const etag = createWeakEtag(etagSnapshot);
      const requestEtag = req.headers['if-none-match'];
      const notChanged = etagMatches(requestEtag, etag);

      const cacheHeaders = {
        'Cache-Control': 'private, no-cache',
        ETag: etag,
        'X-Session-Snapshot-Transport': 'http',
        // 让浏览器调试面板直接看到服务端构建耗时，不依赖另行导出 process.log。
        'Server-Timing': `snapshot;dur=${Date.now() - startedAt}`,
      };

      if (notChanged) {
        observeSnapshotResponse(res, deps.plog, { sessionId, loadRequestId, status: 304 }, startedAt);
        deps.plog?.('INFO', 'http_session_snapshot_not_changed', {
          sessionId,
          loadRequestId,
          status: 304,
          durationMs: Date.now() - startedAt,
        });
        deps.api.sendNoContent(res, cacheHeaders);
        return;
      }

      const snapshot = {
        ...canonicalSnapshot,
        // 请求原因属于传输上下文，不是正文版本；否则后台预取后的导航必定重下载。
        loadSource: url.searchParams.get('reason') || 'session_navigation',
        loadKind: url.searchParams.get('reason') || 'session_navigation',
        loadScope: 'in_session',
        transport: 'http',
        ...(loadRequestId ? { loadRequestId } : {}),
      };
      const payloadBytes = Buffer.byteLength(JSON.stringify(snapshot));
      // 信封只新增字段名和轻量元数据；复用快照字节数，避免为了日志再序列化一次大正文。
      const responseBodyBytes = payloadBytes + Buffer.byteLength(JSON.stringify({ ok: true, etag }))
        + Buffer.byteLength(',"snapshot":');
      // ready 仅表示可写响应；finish 也只表示交给本机传输栈，均不证明浏览器收到了正文。
      observeSnapshotResponse(res, deps.plog, { sessionId, loadRequestId, status: 200, responseBodyBytes }, startedAt);
      deps.plog?.('INFO', 'http_session_snapshot_prepared', {
        sessionId,
        loadRequestId,
        status: 200,
        messageCount: messageWindow.messages.length,
        historyTotal: messageWindow.totalCount,
        historyPending: messageWindow.totalCount > messageWindow.messages.length,
        payloadBytes,
        payloadBytesKind: 'snapshot_json_utf8',
        responseBodyBytes,
        durationMs: Date.now() - startedAt,
      });
      deps.api.sendJson(res, 200, { ok: true, etag, snapshot }, cacheHeaders);
    } catch (error) {
      // 错误示范：在这里把异常静默吞掉；损坏会话会让用户只看到空页面且服务端没有 stack。
      if (!res.headersSent) {
        deps.plog?.('ERROR', 'http_session_snapshot_failed', {
          sessionId,
          loadRequestId,
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : null,
          durationMs: Date.now() - startedAt,
        });
        deps.api.sendJson(res, 500, {
          ok: false,
          code: 'snapshot_internal_error',
          message: '会话快照加载失败',
        });
        return;
      }
      deps.plog?.('ERROR', 'http_session_snapshot_response_failed', {
        sessionId,
        loadRequestId,
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : null,
      });
    }
  }

  return {
    handleSessionSnapshotRequest,
  };
}

/** 区分响应准备、正常写出与提前断开；不把本机 finish 解释成客户端下载完成。 */
function observeSnapshotResponse(
  res: any,
  plog: SessionSnapshotDeps['plog'],
  identity: Record<string, unknown>,
  startedAt: number,
) {
  if (typeof res.once !== 'function') return;
  const readyAt = Date.now();
  let finished = false;
  res.once('finish', () => {
    finished = true;
    plog?.('INFO', 'http_session_snapshot_response_finished', {
      ...identity, writeDurationMs: Date.now() - readyAt, durationMs: Date.now() - startedAt,
      completionScope: 'local_response_stream',
    });
  });
  res.once('close', () => {
    if (finished) return;
    plog?.('WARN', 'http_session_snapshot_response_closed', {
      ...identity, writeDurationMs: Date.now() - readyAt, durationMs: Date.now() - startedAt,
      completionScope: 'closed_before_finish',
    });
  });
}
