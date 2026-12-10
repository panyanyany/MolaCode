import { createHash } from 'node:crypto';
import { isToolDetailRef } from '../src/shared/tool-details';
import { isImageGenerationKind } from '../src/shared/generated-images';
import { readBearerToken, type HttpApiResponder } from './http-api-utils';

const DEFER_TOOL_COUNT = 128;
type RecordValue = Record<string, any>;

/** 内容版本仅绑定这一条工具，不随其他增量变化；避免展开旧摘要时悄悄显示新结果。 */
export function toolDetailRevision(tool: RecordValue): string {
  const payload = { ...tool };
  delete payload.type;
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/** 克隆前投影，避免先复制数十 MB 再丢弃；原始会话和导出路径不改变。 */
export function projectMessageToolDetails(message: RecordValue, sessionId: string): RecordValue {
  if (message?.role !== 'assistant' || typeof message.messageId !== 'string' || !message.messageId
    || message.messageId.length > 512 || !/^[\w-]{1,256}$/.test(sessionId)) return message;
  const tools = Array.isArray(message.toolCalls) ? message.toolCalls : [];
  const segments = Array.isArray(message.segments) ? message.segments : [];
  if (Math.max(tools.length, segments.filter((item: RecordValue) => item?.type === 'tool_call').length) < DEFER_TOOL_COUNT) return message;
  const summaries = new Map<RecordValue, RecordValue>();
  const summarize = (tool: RecordValue) => {
    // 交互问题和图片是可见产物，必须保持原来的即时展示；无稳定 ID 不生成无法取回的引用。
    if (isToolDetailRef(tool?.detailRef) || typeof tool?.id !== 'string' || !tool.id || tool.id.length > 512 || tool.done === false || tool.name === 'AskUserQuestion' || isImageGenerationKind(tool.kind || tool.meta?.kind)) return tool;
    if (summaries.has(tool)) return summaries.get(tool)!;
    const meta: RecordValue = {};
    for (const key of ['kind', 'title', 'subtitle', 'exitCode', 'status']) {
      const value = tool.meta?.[key];
      if (typeof value === 'number' || typeof value === 'boolean') meta[key] = value;
      else if (typeof value === 'string') meta[key] = value.slice(0, 512);
    }
    if (!meta.subtitle && (tool.kind || meta.kind) === 'command_execution' && typeof tool.input?.command === 'string') {
      meta.subtitle = tool.input.command.slice(0, 512);
    }
    const summary = { type: 'tool_call', id: tool.id, name: tool.name, kind: tool.kind, done: tool.done, meta,
      detailRef: { sessionId, messageId: message.messageId, revision: toolDetailRevision(tool) } };
    summaries.set(tool, summary);
    return summary;
  };
  return { ...message, toolDetailsDeferred: true, toolCalls: tools.map(summarize),
    segments: segments.map((item: RecordValue) => item?.type === 'tool_call' ? summarize(item) : item) };
}

/** 鉴权、查找和版本校验集中在同一个 HTTP 边界；详情从原历史读取，不维护第二份存储。 */
export function createToolDetailsHandler(deps: {
  hasActiveToken: (token: string) => boolean;
  loadSession: (sessionId: string) => RecordValue | null;
  resolveMessageForToolDetails: (session: RecordValue, messageId: string) => RecordValue | null;
  /** 可选单行索引直查快路径：仅读取目标 messageId 一行，避免全量反序列化大历史。 */
  resolveSessionToolMessage?: (sessionId: string, messageId: string) => { sessionExists: boolean; message: RecordValue | null };
  api: HttpApiResponder;
  plog?: (...args: any[]) => void;
}) {
  return (req: any, res: any, url: URL) => {
    const headers = { 'Cache-Control': 'private, no-store' };
    const fail = (status: number, code: string) => deps.api.sendJson(res, status, { ok: false, code }, headers);
    if (!deps.hasActiveToken(readBearerToken(req))) return fail(401, 'unauthorized');
    const sessionId = url.pathname.split('/')[3] || '';
    const messageId = url.searchParams.get('messageId') || '', toolId = url.searchParams.get('toolId') || '';
    const revision = url.searchParams.get('revision') || '';
    const exportMessage = url.searchParams.get('scope') === 'message';
    if (!/^[\w-]{1,256}$/.test(sessionId) || !messageId || messageId.length > 512
      || (!exportMessage && (!toolId || toolId.length > 512 || !/^[a-f0-9]{64}$/.test(revision)))) {
      return fail(400, 'invalid_tool_reference');
    }
    try {
      let message: RecordValue | null = null;
      if (typeof deps.resolveSessionToolMessage === 'function') {
        const direct = deps.resolveSessionToolMessage(sessionId, messageId);
        if (!direct.sessionExists) return fail(404, 'session_not_found');
        message = direct.message;
      } else {
        const session = deps.loadSession(sessionId);
        if (!session) return fail(404, 'session_not_found');
        message = deps.resolveMessageForToolDetails(session, messageId);
      }
      if (!message) return fail(404, 'message_not_found');
      const tools = [...(Array.isArray(message.toolCalls) ? message.toolCalls : []),
        ...(Array.isArray(message.segments) ? message.segments.filter((item: RecordValue) => item?.type === 'tool_call') : [])];
      if (exportMessage) {
        // 仅显式完整导出走整条消息的工具读取；单次请求避免数千次网络往返。
        const unique = new Map<string, { revision: string; tool: RecordValue }>();
        for (const tool of tools) {
          if (typeof tool?.id !== 'string') continue;
          const revision = toolDetailRevision(tool);
          unique.set(`${tool.id}:${revision}`, { revision, tool });
        }
        return deps.api.sendJson(res, 200, { ok: true, sessionId, messageId, entries: [...unique.values()] }, headers);
      }
      const candidates = tools.filter(tool => tool?.id === toolId);
      if (!candidates.length) return fail(404, 'tool_not_found');
      // 两种历史表示可能含不同结果；必须返回产生该引用的版本，不能固定取 toolCalls 第一项。
      const tool = candidates.find(tool => toolDetailRevision(tool) === revision);
      if (!tool) return fail(409, 'tool_changed');
      deps.api.sendJson(res, 200, { ok: true, sessionId, messageId, toolId, revision, tool }, headers);
    } catch (error) {
      deps.plog?.('ERROR', 'session_tool_details_failed', { sessionId, messageId, toolId,
        message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined });
      fail(500, 'tool_details_internal_error');
    }
  };
}
