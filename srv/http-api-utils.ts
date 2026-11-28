// 会话 HTTP API 的公共响应工具：鉴权、ETag 和安全响应头必须走同一条边界。
import crypto from 'node:crypto';

export type ApiRequestLike = {
  headers: Record<string, unknown>;
};

export type ApiResponseLike = {
  end: (body?: string) => void;
};

export type WriteHeadWithSecurity = (
  res: any,
  statusCode: number,
  headers?: Record<string, unknown>,
) => void;

export type HttpApiResponder = {
  sendJson: (
    res: any,
    statusCode: number,
    payload: unknown,
    headers?: Record<string, unknown>,
  ) => void;
  sendNoContent: (res: any, headers?: Record<string, unknown>) => void;
};

/** 只接受本服务签发的 Bearer token；GET API 也不能匿名读取会话数据。 */
export function readBearerToken(req: ApiRequestLike) {
  const match = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

/** 对 canonical JSON 生成 weak ETag，避免字节顺序差异被误判为内容变化。 */
export function createWeakEtag(value: unknown) {
  return `W/"${crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')}"`;
}

/** 比较 If-None-Match；客户端带不带 W/ 前缀和引号都可以按同一签名比较。 */
export function etagMatches(requestValue: unknown, serverEtag: string) {
  const normalize = (value: unknown) => String(value || '').replace(/^W\//, '').replace(/^"|"$/g, '');
  if (Array.isArray(requestValue)) return requestValue.some((value) => normalize(value) === normalize(serverEtag));
  return normalize(requestValue) === normalize(serverEtag);
}

/** 所有新增会话 JSON API 都从这里写响应，避免绕过统一安全响应头。 */
export function createHttpApiResponder(deps: { writeHeadWithSecurity: WriteHeadWithSecurity }): HttpApiResponder {
  function sendJson(
    res: any,
    statusCode: number,
    payload: unknown,
    headers: Record<string, unknown> = {},
  ) {
    deps.writeHeadWithSecurity(res, statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      ...headers,
    });
    res.end(JSON.stringify(payload));
  }

  function sendNoContent(res: any, headers: Record<string, unknown> = {}) {
    deps.writeHeadWithSecurity(res, 304, headers);
    res.end();
  }

  return { sendJson, sendNoContent };
}
