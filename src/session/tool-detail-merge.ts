import { isToolDetailRef } from '../shared/tool-details';
import type { ChatMessage, ToolCallSegment } from '../ui/chat/types';

/** 以权威引用替换旧工具正文，再沿用流式合并；较新的文字/工具不能随详情一起被丢弃。 */
export function alignCachedToolDetails(target: ChatMessage, cached: ChatMessage): ChatMessage {
  if (target.toolDetailsDeferred !== true) return cached;
  const segmentTools = (target.segments || []).filter(
    (segment): segment is ToolCallSegment => segment.type === 'tool_call');
  const calls = target.toolCalls || [];
  const references = (tools: ToolCallSegment[]) => {
    const refs = new Map<string, ToolCallSegment>();
    for (const tool of tools) if (tool.id && isToolDetailRef(tool.detailRef)) refs.set(tool.id, tool);
    return refs;
  };
  // 同 ID 的两种表示可能保留不同结果；各自的权威版本优先，缺失时才跨表示补引用。
  const callRefs = references([...segmentTools, ...calls]);
  const segmentRefs = references([...calls, ...segmentTools]);
  const align = (tool: ToolCallSegment, refs: Map<string, ToolCallSegment>) => refs.get(tool.id || '') || tool;
  // 错误示范：直接 return 跳过所有 segments 合并，会丢掉比 HTTP 更新的文字 delta。
  return { ...cached,
    toolCalls: cached.toolCalls?.map(tool => align(tool, callRefs)),
    segments: cached.segments?.map(segment => segment.type === 'tool_call' ? align(segment, segmentRefs) : segment),
  };
}
