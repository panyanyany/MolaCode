import { connectionState, subscribeAuthToken } from '../../state';
import { isToolDetailRef } from '../../shared/tool-details';
import { createRecordedFetch } from '../../diagnostics/recording-http';
import { recordTraffic } from '../../diagnostics/session-recorder';
import type { ToolCallSegment } from './types';
import { ToolDetailRequestError } from './tool-detail-errors';

type DetailResponse = { ok: boolean; sessionId: string; messageId: string; toolId?: string; revision?: string;
  tool?: ToolCallSegment; entries?: { revision: string; tool: ToolCallSegment }[] };

/** 共用认证、录制和有界请求；只拼接固定同源 API，不使用引用中的任意 URL。 */
async function requestToolDetails(sessionId: string, query: URLSearchParams, record = true): Promise<DetailResponse> {
  const token = connectionState.authToken;
  if (!token) throw new Error('Tool detail authentication required');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Tool detail request timed out')), 15_000);
  const unsubscribe = subscribeAuthToken(() => controller.abort(new Error('Tool detail response identity mismatch')));
  try {
    // 文件导出是独立 I/O，不改变会话状态；与既有文件下载一样不加入会话回放。
    const fetcher = record ? createRecordedFetch(fetch, { sessionId }) : fetch;
    const response = await fetcher(
      `/api/sessions/${encodeURIComponent(sessionId)}/tool-details?${query}`,
      { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
    controller.signal.throwIfAborted();
    if (connectionState.authToken !== token) throw new Error('Tool detail response identity mismatch');
    if (!response.ok) {
      let code: string | undefined, cause: unknown;
      try {
        const errorBody = await response.json();
        if (typeof errorBody?.code === 'string') code = errorBody.code;
      } catch (error) { cause = error; }
      controller.signal.throwIfAborted();
      if (connectionState.authToken !== token) throw new Error('Tool detail response identity mismatch');
      throw new ToolDetailRequestError(response.status, code, cause);
    }
    const payload: DetailResponse = await response.json();
    controller.signal.throwIfAborted();
    if (payload.ok !== true || connectionState.authToken !== token || payload.sessionId !== sessionId
      || payload.messageId !== query.get('messageId')) throw new Error('Tool detail response identity mismatch');
    return payload;
  } finally { clearTimeout(timer); unsubscribe(); }
}

/** 展开只取一条工具，并验证返回的身份和版本。 */
export async function loadToolDetail(tool: ToolCallSegment): Promise<ToolCallSegment> {
  const ref = tool.detailRef;
  if (!isToolDetailRef(ref) || !tool.id) throw new Error('Invalid tool detail reference');
  const payload = await requestToolDetails(ref.sessionId,
    new URLSearchParams({ messageId: ref.messageId, toolId: tool.id, revision: ref.revision }));
  if (payload.toolId !== tool.id || payload.revision !== ref.revision || payload.tool?.id !== tool.id) {
    throw new Error('Tool detail response identity mismatch');
  }
  return payload.tool;
}

/** 显式导出按消息批量取回，逐条核对旧引用，不能下载到混合版本的完整文件。 */
export async function loadMessageToolDetails(tools: ToolCallSegment[]): Promise<Map<string, ToolCallSegment>> {
  const first = tools[0]?.detailRef;
  if (!isToolDetailRef(first)) throw new Error('Invalid export tool detail reference');
  const payload = await requestToolDetails(first.sessionId, new URLSearchParams({ messageId: first.messageId, scope: 'message' }), false);
  if (!Array.isArray(payload.entries)) throw new Error('Invalid export tool detail response');
  const entries = new Map<string, { revision: string; tool: ToolCallSegment }>();
  for (const entry of payload.entries) {
    if (typeof entry?.tool?.id !== 'string' || typeof entry.revision !== 'string' || entries.has(`${entry.tool.id}:${entry.revision}`)) throw new Error('Invalid export tool identity');
    entries.set(`${entry.tool.id}:${entry.revision}`, entry);
  }
  const result = new Map<string, ToolCallSegment>();
  for (const tool of tools) {
    const ref = tool.detailRef, entry = entries.get(`${tool.id}:${ref?.revision}`);
    if (!isToolDetailRef(ref) || ref.sessionId !== first.sessionId || ref.messageId !== first.messageId
      || !entry || entry.revision !== ref.revision) throw new Error('Export tool detail version changed; reload session');
    result.set(`${tool.id}:${ref.revision}`, entry.tool);
  }
  return result;
}

/** 请求动作显式录制，HTTP 事件才能在真实页面回放中被相同入口消费。 */
export function recordToolDetailOpen(tool: ToolCallSegment): void {
  if (isToolDetailRef(tool.detailRef)) recordTraffic('action', { name: 'openToolDetail', toolId: tool.id },
    { sessionId: tool.detailRef.sessionId });
}
