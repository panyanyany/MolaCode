import { connectionState } from '../../state';
import { loadMessageToolDetails } from './tool-detail-loader';
import type { ChatMessage, ToolCallSegment } from './types';

/** 保留导出原来的窗口/顺序，只在用户勾选工具时补齐详情；不把大正文写回页面缓存。 */
export async function hydrateExportToolDetails<T extends { messages?: ChatMessage[] }>(snapshot: T): Promise<T> {
  const owner = connectionState.authToken;
  const messages: ChatMessage[] = [];
  for (const message of snapshot.messages || []) {
    const segments = message.segments || [];
    const tools = [...(message.toolCalls || []), ...segments.filter(
      (segment): segment is ToolCallSegment => segment.type === 'tool_call')];
    const deferred = tools.filter(tool => tool.detailRef);
    if (!deferred.length) { messages.push(message); continue; }
    if (connectionState.authToken !== owner) throw new Error('Export identity changed');
    const full = await loadMessageToolDetails(deferred);
    if (connectionState.authToken !== owner) throw new Error('Export identity changed');
    const hydrate = (tool: ToolCallSegment): ToolCallSegment => {
      if (!tool.detailRef) return tool;
      const details = full.get(`${tool.id}:${tool.detailRef.revision}`);
      if (!details) throw new Error('Export tool details missing');
      return { ...details };
    };
    const next = { ...message, toolCalls: message.toolCalls?.map(hydrate),
      segments: message.segments?.map(segment => segment.type === 'tool_call'
        ? { ...hydrate(segment), type: 'tool_call' as const } : segment) };
    delete next.toolDetailsDeferred;
    messages.push(next);
  }
  return { ...snapshot, messages };
}
