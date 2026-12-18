import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHttpApiResponder, readBearerToken, type WriteHeadWithSecurity } from './http-api-utils';
import { createUsageScanner } from './model-usage-service';
import { createModelUsageBackground } from './model-usage-background';
import type { SessionRuntimeRef } from './session-sqlite-store';
import type { ModelUsageUpdate } from '../src/shared/model-usage';

interface Options {
  configDir?: string;
  hasActiveToken: (token: string) => boolean;
  listRefs: () => SessionRuntimeRef[];
  writeHeadWithSecurity: WriteHeadWithSecurity;
  reportFailure?: (stage: string, error: unknown) => void;
  scanner?: ReturnType<typeof createUsageScanner>;
  quota?: Parameters<typeof createModelUsageBackground>[0]['readQuota'];
  notifyUpdate?: (update: ModelUsageUpdate) => void;
}

/** 用量路由只读取后台内存快照；请求参数不触发本机扫描、文件或 CLI I/O。 */
export function createModelUsageRoutes(options: Options) {
  const scanner = options.scanner ?? createUsageScanner(options.configDir);
  const background = createModelUsageBackground({
    configDir: options.configDir,
    listRefs: options.listRefs,
    scanner,
    readQuota: options.quota,
    reportFailure: options.reportFailure,
    notifyUpdate: options.notifyUpdate,
  });
  const api = createHttpApiResponder(options);
  function handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    if (url.pathname !== '/api/model-usage' && url.pathname !== '/api/model-usage/quota') return false;
    const token = readBearerToken(req);
    function send(status: number, data: unknown) {
      if (res.destroyed || res.writableEnded) return;
      api.sendJson(res, status, data, { 'Cache-Control': 'private, no-store' });
    }
    async function respond() {
      if (!token || !options.hasActiveToken(token)) return send(401, { error: '请重新登录' });
      if (req.method !== 'GET') return send(405, { error: '只支持 GET' });
      const params = url.searchParams;
      if (url.pathname.endsWith('/quota')) {
        const agent = params.get('agent');
        if (agent !== 'codex' && agent !== 'agy') return send(400, { error: '未知代理' });
        // refresh 参数仅为兼容旧客户端保留，绝不从 HTTP 请求触发 CLI。
        const result = background.getQuota(agent);
        if (!options.hasActiveToken(token)) return send(401, { error: '请重新登录' });
        return send(200, result);
      }
      const scope = params.get('scope');
      if (scope !== 'session' && scope !== 'project' && scope !== 'all') return send(400, { error: '未知统计范围' });
      const result = background.getUsage(scope, params.get('sessionId') || '');
      if (!options.hasActiveToken(token)) return send(401, { error: '请重新登录' });
      send(200, result);
    }
    void respond().catch(() => send(503, { error: '用量暂时不可用，请稍后刷新' }));
    return true;
  }
  return { handle, start: background.start, close: background.close };
}
