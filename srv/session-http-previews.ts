// 侧边栏 HTTP 批量预览：低优先级数据不再占用用户 WebSocket 命令队列。
import {
  createWeakEtag,
  etagMatches,
  readBearerToken,
  type ApiRequestLike,
  type HttpApiResponder,
} from './http-api-utils';

type PreviewDeps = {
  hasActiveToken: (token: string) => boolean;
  buildSessionPreview: (sessionId: string, limit?: number) => Record<string, any> | null;
  api: HttpApiResponder;
  plog?: (level: 'INFO' | 'WARN', event: string, payload?: Record<string, unknown>) => void;
};

export function setupSessionHttpPreviews(deps: PreviewDeps) {
  function handleSessionPreviewsRequest(
    req: ApiRequestLike,
    res: any,
    url: URL,
  ) {
    const token = readBearerToken(req);
    if (!token || !deps.hasActiveToken(token)) {
      deps.api.sendJson(res, 401, { ok: false, message: 'Not authenticated' });
      return;
    }
    if (url.pathname !== '/api/sessions/previews') {
      deps.api.sendJson(res, 400, { ok: false, message: 'Invalid preview path' });
      return;
    }

    const requestedLimit = Number(url.searchParams.get('limit'));
    const limit = Number.isInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, 5)
      : 3;
    // 50 个 UUID 的 query 仍远低于常见 URL 上限；超过说明调用方有 bug，直接拒绝。
    const ids = String(url.searchParams.get('ids') || '')
      .split(',').map((id) => id.trim()).filter(Boolean);
    if (ids.length === 0 || ids.length > 50 || ids.some((id) => !/^[a-zA-Z0-9-]+$/.test(id))) {
      deps.api.sendJson(res, 400, { ok: false, message: 'Invalid preview ids' });
      return;
    }

    const previews: Record<string, any>[] = [];
    const missing: string[] = [];
    const failures: Array<{ sessionId: string; reason: 'error' }> = [];
    for (const sessionId of ids) {
      try {
        const preview = deps.buildSessionPreview(sessionId, limit);
        if (preview) previews.push(preview);
        else missing.push(sessionId);
      } catch (error) {
        // 错误示范：一个会话文件损坏时让整批 preview 抛出，会把 23 个无关会话一起打挂。
        failures.push({ sessionId, reason: 'error' });
        deps.plog?.('WARN', 'http_session_preview_failed', {
          sessionId,
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : null,
        });
      }
    }
    const payload = { ok: true, previews, missing, failures };
    const etag = createWeakEtag(payload);
    const requestEtag = req.headers['if-none-match'];
    const notChanged = etagMatches(requestEtag, etag);

    const cacheHeaders = {
      'Cache-Control': 'private, no-cache',
      ETag: etag,
      'X-Session-Snapshot-Transport': 'http',
    };
    if (notChanged) {
      deps.plog?.('INFO', 'http_session_previews_not_changed', {
        count: previews.length,
        failedCount: failures.length,
        status: 304,
      });
      deps.api.sendNoContent(res, cacheHeaders);
      return;
    }

    deps.plog?.('INFO', 'http_session_previews_sent', {
      count: previews.length,
      missingCount: missing.length,
      failedCount: failures.length,
      payloadBytes: Buffer.byteLength(JSON.stringify(payload)),
    });
    deps.api.sendJson(res, 200, payload, cacheHeaders);
  }

  return { handleSessionPreviewsRequest };
}
