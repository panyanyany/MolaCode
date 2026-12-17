// 会话相关 HTTP 路由装配层：http-handlers 只需调用一个统一入口。
import { createToolDetailsHandler } from './session-tool-details';
import { setupSessionHttpSnapshot } from './session-http-snapshot';
import { setupSessionHttpPreviews } from './session-http-previews';
import { createHttpApiResponder, readBearerToken } from './http-api-utils';

type SessionHttpRouteDeps = {
  initialHistoryCount: number;
  loadExportHistory?: (sessionId: string, before: number) => Record<string, unknown> | null;
  hasActiveToken: (token: string) => boolean;
  loadSession: (sessionId: string) => Record<string, any> | null;
  loadSessionTailWindow?: (
    sessionId: string,
    recentCount?: number,
  ) => { session: Record<string, any>; messages: unknown[]; totalCount: number } | null;
  buildSessionSnapshot: (
    session: Record<string, any>,
    overrides?: Record<string, unknown>,
  ) => Record<string, any>;
  buildSessionMessagesForClient: (
    session: Record<string, any>,
    recentCount?: number,
  ) => { messages: unknown[]; totalCount: number };
  resolveMessageForToolDetails: (session: Record<string, any>, messageId: string) => Record<string, any> | null;
  resolveSessionToolMessage?: (
    sessionId: string,
    messageId: string,
  ) => { sessionExists: boolean; message: Record<string, any> | null };
  buildSessionPreview: (sessionId: string, limit?: number) => Record<string, any> | null;
  writeHeadWithSecurity: (res: any, statusCode: number, headers?: Record<string, unknown>) => void;
  plog?: (...args: unknown[]) => void;
};

export function createSessionHttpRoutes(deps: SessionHttpRouteDeps) {
  // 安全响应头必须由 server 装配层传入；会话 API 不能绕过全站统一策略。
  const api = createHttpApiResponder({ writeHeadWithSecurity: deps.writeHeadWithSecurity });
  const snapshots = setupSessionHttpSnapshot({
    initialHistoryCount: deps.initialHistoryCount,
    hasActiveToken: deps.hasActiveToken,
    loadSession: deps.loadSession,
    loadSessionTailWindow: deps.loadSessionTailWindow,
    buildSessionSnapshot: deps.buildSessionSnapshot,
    buildSessionMessages: deps.buildSessionMessagesForClient,
    api,
    plog: deps.plog as any,
  });
  const details = createToolDetailsHandler({
    ...deps,
    api,
    resolveMessageForToolDetails: deps.resolveMessageForToolDetails,
    resolveSessionToolMessage: deps.resolveSessionToolMessage,
  });
  const previews = setupSessionHttpPreviews({
    hasActiveToken: deps.hasActiveToken,
    buildSessionPreview: deps.buildSessionPreview,
    api,
    plog: deps.plog as any,
  });

  /** 统一判断会话 API；返回 true 表示响应已完成。 */
  function handleSessionHttpRequest(req: any, res: any, url: URL): boolean {
    if (req.method !== 'GET') return false;
    const history = url.pathname.match(/^\/api\/sessions\/([a-zA-Z0-9-]+)\/export-history$/);
    if (history && deps.loadExportHistory) {
      const token = readBearerToken(req);
      const before = Number(url.searchParams.get('before'));
      if (!token || !deps.hasActiveToken(token)) api.sendJson(res, 401, { ok: false });
      else if (!Number.isSafeInteger(before) || before < 1) api.sendJson(res, 400, { ok: false });
      else {
        try {
          const page = deps.loadExportHistory(history[1], before);
          api.sendJson(res, page ? 200 : 404, page || { ok: false }, { 'Cache-Control': 'private, no-store' });
        } catch (error) {
          deps.plog?.('ERROR', 'export_history_failed', { sessionId: history[1], message: String(error) });
          api.sendJson(res, 500, { ok: false });
        }
      }
      return true;
    }
    if (/^\/api\/sessions\/[^/]+\/tool-details$/.test(url.pathname)) {
      details(req, res, url);
      return true;
    }
    if (url.pathname === '/api/sessions/previews') {
      previews.handleSessionPreviewsRequest(req, res, url);
      return true;
    }
    if (url.pathname.startsWith('/api/sessions/') && url.pathname.endsWith('/snapshot')) {
      snapshots.handleSessionSnapshotRequest(req, res, url);
      return true;
    }
    return false;
  }

  return { handleSessionHttpRequest };
}
