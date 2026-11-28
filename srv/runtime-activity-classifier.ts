// @ts-nocheck

import { emitRuntimeActivity as emitTsRuntimeActivity, sampleUnknownEvent as sampleTsUnknownEvent } from './runtime-activity.ts';

const CODEX_TOOL_RENDERED_ITEM_TYPES = new Set([
  'command_execution',
  'mcp_tool_call',
  'file_change',
  'reasoning',
  'web_search',
  'imageGeneration',
  'image_generation',
]);

function readableValue(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (!value || typeof value !== 'object') return '';
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

export function classifyOpenCodeRuntimeActivity(entry: any, event: any, sessionId: string, deps: any = {}) {
  const { plog, wsSend } = deps;
  const eventType = String(event?.type || '').trim().toLowerCase();
  if (!eventType || eventType === 'text' || eventType === 'tool_use' || eventType === 'step_finish' || eventType === 'error') {
    return null;
  }
  sampleTsUnknownEvent(plog, entry, {
    agent: 'opencode',
    sessionId,
    event,
  });
  const title = readableValue(event?.part?.title || event?.part?.tool || event?.title || eventType);
  const statusRaw = readableValue(event?.part?.status || event?.status || '').toLowerCase();
  return emitTsRuntimeActivity(wsSend, entry, {
    sessionId,
    agent: 'opencode',
    activityId: String(event?.part?.id || event?.part?.callID || event?.id || `opencode:${eventType}`),
    parentActivityId: String(event?.parentId || event?.part?.parentID || '').trim() || null,
    kind: /agent|subagent/.test(eventType) ? 'subagent' : 'background_task',
    title: title || 'OpenCode 后台任务',
    detail: readableValue(event?.part?.text || event?.message || event?.part?.metadata?.summary || ''),
    status: statusRaw === 'completed' || /finish|done|complete/.test(eventType)
      ? 'completed'
      : statusRaw === 'failed' || /fail|error/.test(eventType)
        ? 'failed'
        : statusRaw === 'queued'
          ? 'queued'
          : 'running',
    sourceEventType: eventType,
    meta: {
      partType: event?.part?.type || null,
    },
  });
}

export function classifyAgentRuntimeActivity(entry: any, event: any, sessionId: string, deps: any = {}) {
  const { plog, wsSend, sampleUnknownEvent } = deps;
  const eventType = String(event?.type || '').trim();
  if (!eventType) return null;
  if (entry?.agent === 'codex') {
    if (eventType === 'item.started' || eventType === 'item.completed') {
      const itemType = readableValue(event?.item?.type || '');
      if (!itemType || itemType === 'agent_message' || itemType === 'error') return null;
      if (CODEX_TOOL_RENDERED_ITEM_TYPES.has(itemType)) return null;
    } else {
      return null;
    }
  } else if (entry?.agent === 'claude') {
    if (eventType === 'system' || eventType === 'assistant' || eventType === 'result' || eventType === 'user') return null;
  } else {
    return null;
  }

  if (typeof sampleUnknownEvent === 'function') {
    sampleUnknownEvent(plog, entry, {
      agent: entry?.agent,
      sessionId,
      event,
    });
  }

  const eventItem = event?.item || null;
  const itemType = readableValue(eventItem?.type || '').toLowerCase();
  const detail = readableValue(
    eventItem?.title
    || eventItem?.text
    || eventItem?.status
    || event?.message
    || event?.body
    || '',
  );
  const message = {
    type: 'runtime_activity',
    sessionId,
    agent: entry?.agent,
    activityId: readableValue(eventItem?.id || event?.id || `${entry?.agent}:${eventType}:${itemType || 'event'}`),
    parentActivityId: readableValue(eventItem?.parent_id || '') || null,
    kind: /agent|subagent/.test(itemType) ? 'subagent' : itemType === 'reasoning' ? 'reasoning' : 'status',
    title: readableValue(eventItem?.title || eventItem?.name || itemType || eventType) || `${entry?.agent} 活动`,
    detail,
    status: eventType === 'item.completed' ? 'completed' : 'running',
    sourceEventType: itemType ? `${eventType}:${itemType}` : eventType,
    timestamp: new Date().toISOString(),
    meta: {
      itemType: itemType || null,
    },
  };
  // 回复活动与文本共用助手身份，前端就能识别终态后的在途帧。
  if (typeof entry.sendRuntimeMessage === 'function') return entry.sendRuntimeMessage(message);
  return typeof wsSend === 'function' ? wsSend(entry.ws, message) : null;
}
