import { createHash } from 'node:crypto';
import { extractToolInputSubtitle, isToolDetailRef } from '../src/shared/tool-details';
import { isAskQuestionToolName } from '../src/shared/ask-question-tool';
import { isImageGenerationKind } from '../src/shared/generated-images';
import { readBearerToken, type HttpApiResponder } from './http-api-utils';

const DEFER_TOOL_COUNT = 128;
/** 单条工具输入/输出超过 2 KB 或单条消息工具总载荷超过 16 KB 时，默认投影为轻量摘要按需水合。 */
const DEFER_TOOL_INLINE_BYTES = 2048;
const DEFER_MESSAGE_TOOL_BYTES = 16384;
type RecordValue = Record<string, any>;

function estimateValueBytes(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'string') return value.length;
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
}

function estimateToolPayloadBytes(tool: RecordValue): number {
  return estimateValueBytes(tool?.input) + estimateValueBytes(tool?.result);
}

function isDeferrableTool(tool: RecordValue): boolean {
  // 交互问题和图片是可见产物，必须保持原来的即时展示；无稳定 ID 或运行中不生成引用。
  return !isToolDetailRef(tool?.detailRef)
    && typeof tool?.id === 'string'
    && !!tool.id
    && tool.id.length <= 512
    && tool.done !== false
    && !isAskQuestionToolName(tool.name)
    && !isImageGenerationKind(tool.kind || tool.meta?.kind);
}

function serializeToolForRevision(tool: RecordValue): string {
  const payload = { ...tool };
  delete payload.type;
  return JSON.stringify(payload);
}

/** 内容版本仅绑定这一条工具，不随其他增量变化；避免展开旧摘要时悄悄显示新结果。 */
export function toolDetailRevision(tool: RecordValue): string {
  return createHash('sha256').update(serializeToolForRevision(tool)).digest('hex');
}

/** 克隆前投影，避免先复制数十 MB 再丢弃；原始会话和导出路径不改变。 */
export function projectMessageToolDetails(message: RecordValue, sessionId: string): RecordValue {
  if (message?.role !== 'assistant' || typeof message.messageId !== 'string' || !message.messageId
    || message.messageId.length > 512 || !/^[\w-]{1,256}$/.test(sessionId)) return message;
  const tools = Array.isArray(message.toolCalls) ? message.toolCalls : [];
  const segments = Array.isArray(message.segments) ? message.segments : [];
  const segmentTools = segments.filter((item: RecordValue) => item?.type === 'tool_call');
  const toolCount = Math.max(tools.length, segmentTools.length);
  if (toolCount === 0) return message;

  const deferAllByCount = toolCount >= DEFER_TOOL_COUNT;
  let totalPayloadBytes = 0;
  const payloadSizes = new Map<RecordValue, number>();
  if (!deferAllByCount) {
    // SQLite JSON.parse 反序列化后 toolCalls 与 segments 为独立对象引用；按 tool.id 取最大净体积避免双倍计数。
    const maxBytesById = new Map<string, number>();
    for (const tool of [...tools, ...segmentTools]) {
      if (!tool || payloadSizes.has(tool) || !isDeferrableTool(tool)) continue;
      const size = estimateToolPayloadBytes(tool);
      payloadSizes.set(tool, size);
      const prev = maxBytesById.get(tool.id) ?? 0;
      if (size > prev) maxBytesById.set(tool.id, size);
    }
    let hasHeavyTool = false;
    for (const size of maxBytesById.values()) {
      totalPayloadBytes += size;
      if (size > DEFER_TOOL_INLINE_BYTES) hasHeavyTool = true;
    }
    if (totalPayloadBytes <= DEFER_MESSAGE_TOOL_BYTES && !hasHeavyTool) return message;
  }

  const deferAll = deferAllByCount || totalPayloadBytes > DEFER_MESSAGE_TOOL_BYTES;
  const summariesByRef = new Map<RecordValue, RecordValue>();
  // 同 ID 且序列化内容一致的克隆对象（toolCalls 与 segments 各一份）复用同一次 SHA-256 与摘要构建。
  const summariesById = new Map<string, { serialized: string; summary: RecordValue }>();
  let deferredAny = false;
  const summarize = (tool: RecordValue) => {
    if (!isDeferrableTool(tool)) return tool;
    if (!deferAll && (payloadSizes.get(tool) ?? estimateToolPayloadBytes(tool)) <= DEFER_TOOL_INLINE_BYTES) return tool;
    if (summariesByRef.has(tool)) return summariesByRef.get(tool)!;
    const serialized = serializeToolForRevision(tool);
    const cachedById = summariesById.get(tool.id);
    if (cachedById && cachedById.serialized === serialized) {
      summariesByRef.set(tool, cachedById.summary);
      deferredAny = true;
      return cachedById.summary;
    }
    const meta: RecordValue = {};
    for (const key of ['kind', 'title', 'subtitle', 'exitCode', 'status']) {
      const value = tool.meta?.[key];
      if (typeof value === 'number' || typeof value === 'boolean') meta[key] = value;
      else if (typeof value === 'string') meta[key] = value.slice(0, 512);
    }
    if (!meta.subtitle) {
      if ((tool.kind || meta.kind) === 'command_execution' && typeof tool.input?.command === 'string') {
        meta.subtitle = tool.input.command.slice(0, 512);
      } else if (!deferAllByCount) {
        // 常规体积消息（< 128 条工具）复用共享副标题提取；超大轨迹（>= 128 条）避免叠加数 MB 副标题。
        const extracted = extractToolInputSubtitle(tool.input);
        if (extracted) meta.subtitle = extracted;
      }
    }
    const revision = createHash('sha256').update(serialized).digest('hex');
    const summary = { type: 'tool_call', id: tool.id, name: tool.name, kind: tool.kind, done: tool.done, meta,
      detailRef: { sessionId, messageId: message.messageId, revision } };
    summariesByRef.set(tool, summary);
    if (!cachedById) summariesById.set(tool.id, { serialized, summary });
    deferredAny = true;
    return summary;
  };
  const nextToolCalls = tools.map(summarize);
  const nextSegments = segments.map((item: RecordValue) => item?.type === 'tool_call' ? summarize(item) : item);
  if (!deferredAny) return message;
  return { ...message, toolDetailsDeferred: true, toolCalls: nextToolCalls, segments: nextSegments };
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
