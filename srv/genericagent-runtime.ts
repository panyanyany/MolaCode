// @ts-nocheck

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeGenericAgentReplyText,
  parseGenericAgentStructuredText,
  parseGenericAgentToolResult,
  parseGenericAgentToolStart,
  shouldBufferGenericAgentChunk,
} from './genericagent-event-normalizer.ts';
import { emitRuntimeActivity } from './runtime-activity.ts';
import { sendAgentRuntimeMessage } from './runtime-message-sender.ts';
import { appendAttachmentPromptContext } from './attachment-prompt';


const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

function resolveWorkingDir(session, processEnv) {
  return session?.cwd || processEnv.HOME || processEnv.USERPROFILE || process.cwd();
}

function genericAgentRuntimeFingerprint() {
  return JSON.stringify({ mode: 'local', kind: 'genericagent' });
}

function sanitizeChildEnv(processEnv, extra = {}) {
  const allow = new Set([
    'PATH', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'SHELL',
    'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'WINDIR',
    'APPDATA', 'LOCALAPPDATA', 'NO_COLOR', 'COLORTERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'GA_LANG', 'PYTHONPATH',
  ]);
  const env = {};
  for (const key of Object.keys(processEnv || {})) {
    if (allow.has(key) || key.startsWith('LC_')) {
      const value = processEnv[key];
      if (value !== undefined && value !== null) env[key] = String(value);
    }
  }
  for (const [key, value] of Object.entries(extra || {})) {
    if (value === undefined || value === null) delete env[key];
    else env[key] = String(value);
  }
  return env;
}

function appendGenericAgentText(entry, sessionId, text, phase = 'final') {
  const cleanText = phase === 'process' ? String(text || '') : normalizeGenericAgentReplyText(text);
  if (!cleanText.trim()) return;
  if (!entry.firstResponseAt) entry.firstResponseAt = new Date().toISOString();
  entry.lastAppendedAt = new Date().toISOString();
  if (phase === 'final') entry.fullText = `${entry.fullText || ''}${cleanText}`;
  if (!Array.isArray(entry.segments)) entry.segments = [];
  const last = entry.segments[entry.segments.length - 1];
  if (last?.type === 'text' && last.phase === phase) last.text = `${last.text || ''}${cleanText}`;
  else entry.segments.push({ type: 'text', text: cleanText, phase });
  sendAgentRuntimeMessage(entry, sessionId, { type: 'text_delta', sessionId, text: cleanText, phase }, (socket, payload) => socket?.send?.(JSON.stringify(payload)));
}

function appendGenericAgentSummary(entry, sessionId, summaryItem) {
  if (!summaryItem?.text) return;
  appendGenericAgentText(entry, sessionId, `摘要：${summaryItem.text}\n`, 'process');
}

function mapGenericAgentProcessItemToRuntimeActivity(sessionId, item) {
  if (!sessionId || !item) return null;
  if (item.type === 'turn') {
    const turn = Number(item.turn || 0) || 0;
    return {
      sessionId,
      agent: 'genericagent',
      activityId: `ga-turn-${String(turn || '0')}`,
      kind: 'status',
      title: `LLM Running (Turn ${String(turn || '0')})`,
      detail: '',
      status: 'running',
      sourceEventType: 'ga:turn',
      meta: { turn: turn || null },
    };
  }
  if (item.type === 'stage') {
    const turn = Number(item.turn || 0) || 0;
    const normalizedStage = String(item.text || '').trim() || 'stage';
    const safeStageKey = normalizedStage.replace(/\s+/g, '-').slice(0, 48);
    return {
      sessionId,
      agent: 'genericagent',
      activityId: turn ? `ga-turn-${turn}-stage-${safeStageKey}` : `ga-stage-${safeStageKey}`,
      kind: 'status',
      title: item.text || '当前阶段',
      detail: turn ? `Turn ${turn}` : '',
      status: 'running',
      sourceEventType: 'ga:stage',
      meta: { turn: turn || null },
    };
  }
  return null;
}

function emitGenericAgentRuntimeActivity(entry, itemPayload) {
  if (!entry || !itemPayload) return;
  emitRuntimeActivity((ws, message) => ws?.send?.(JSON.stringify(message)), entry, itemPayload);
}

function startGenericAgentTool(entry, sessionId, tool) {
  if (!tool?.name) return;
  if (!Array.isArray(entry.toolCalls)) entry.toolCalls = [];
  if (!Array.isArray(entry.segments)) entry.segments = [];
  const id = `ga_tool_${entry.toolCalls.length + 1}`;
  const toolCall = { id, name: tool.name, input: tool.input, done: false, kind: 'genericagent_tool' };
  entry.toolCalls.push(toolCall);
  entry.segments.push({ type: 'tool_call', ...toolCall });
  entry.genericAgentActiveToolId = id;
  sendAgentRuntimeMessage(entry, sessionId, { type: 'tool_start', sessionId, toolUseId: id, name: tool.name, input: tool.input, kind: 'genericagent_tool' }, (socket, payload) => socket?.send?.(JSON.stringify(payload)));
}

function finishGenericAgentTool(entry, sessionId, result) {
  const id = entry?.genericAgentActiveToolId;
  if (!id || !result) return false;
  const toolCall = Array.isArray(entry.toolCalls) ? entry.toolCalls.find((tool) => tool.id === id) : null;
  if (toolCall) {
    toolCall.done = true;
    toolCall.result = result;
  }
  const segment = Array.isArray(entry.segments) ? entry.segments.find((item) => item?.type === 'tool_call' && item.id === id) : null;
  if (segment) {
    segment.done = true;
    segment.result = result;
  }
  entry.genericAgentActiveToolId = null;
  sendAgentRuntimeMessage(entry, sessionId, { type: 'tool_end', sessionId, toolUseId: id, result, kind: 'genericagent_tool' }, (socket, payload) => socket?.send?.(JSON.stringify(payload)));
  return true;
}

function processGenericAgentTextChunk(entry, sessionId, text) {
  entry.genericAgentTextBuffer = `${entry.genericAgentTextBuffer || ''}${text || ''}`;
  const bufferedText = entry.genericAgentTextBuffer;

  // GA 的 ACP chunk 可能把 <summary> 或工具 markdown 块拆成多段；这里先等完整块再分类，避免半截思考/工具文本进入普通回复。
  if (shouldBufferGenericAgentChunk(bufferedText)) {
    return;
  }

  entry.genericAgentTextBuffer = '';
  const structured = parseGenericAgentStructuredText(bufferedText);
  if (Array.isArray(structured.summaries) && structured.summaries.length > 0) {
    for (const summary of structured.summaries) appendGenericAgentSummary(entry, sessionId, summary);
  }
  if (Array.isArray(structured.activities) && structured.activities.length > 0) {
    for (const item of structured.activities) {
      emitGenericAgentRuntimeActivity(entry, mapGenericAgentProcessItemToRuntimeActivity(sessionId, item));
    }
  }
  const tool = parseGenericAgentToolStart(bufferedText);
  if (tool) {
    startGenericAgentTool(entry, sessionId, tool);
    return;
  }
  const toolResult = parseGenericAgentToolResult(bufferedText);
  if (finishGenericAgentTool(entry, sessionId, toolResult)) return;
  if (entry.genericAgentActiveToolId && bufferedText.includes('[Action]')) return;
  appendGenericAgentText(entry, sessionId, bufferedText);
}

export function setupGenericAgentRuntime(deps) {
  const {
    processEnv = process.env,
    GENERICAGENT_BRIDGE_PATH = processEnv.GENERICAGENT_BRIDGE_PATH || './GenericAgent/frontends/genericagent_acp_bridge.py',
    GENERICAGENT_PYTHON = processEnv.GENERICAGENT_PYTHON || 'python3',
    getRuntimeSessionState,
    getRuntimeSessionId,
    setRuntimeSessionState,
    loadSession,
    saveSession,
  } = deps || {};

  function buildGenericAgentSpawnSpec(session, options = {}) {
    const cwd = resolveWorkingDir(session, processEnv);
    const currentState = typeof getRuntimeSessionState === 'function'
      ? getRuntimeSessionState(session, { agent: 'genericagent' })
      : null;
    const runtimeId = currentState?.entry?.runtimeId || getRuntimeSessionId?.(session, { agent: 'genericagent' }) || null;
    const runtimeFingerprint = genericAgentRuntimeFingerprint();
    const prompt = appendAttachmentPromptContext(String(options.inputText || ''), options.attachments || []);
    const input = `${JSON.stringify({ cwd, prompt, runtimeId })}\n`;
    return {
      command: process.execPath,
      args: [path.join(MODULE_DIR, 'genericagent-turn-runner.mjs')],
      env: sanitizeChildEnv(processEnv, { GA_PROJECT_ROOT: cwd, GENERICAGENT_BRIDGE_PATH, GENERICAGENT_PYTHON }),
      cwd,
      parser: 'genericagent',
      mode: session?.permissionMode || 'yolo',
      resume: !!runtimeId,
      runtimeFingerprint,
      channelKey: currentState?.key || null,
      channelDescriptor: currentState?.descriptor || null,
      inputText: input,
      warningMessage: null,
      threadReset: null,
      useShell: false,
    };
  }

  function persistRuntimeSessionId(entry, sessionId, nativeId) {
    if (!entry || !sessionId || !nativeId || entry.persistedGenericAgentSessionId === nativeId) return;
    const session = loadSession?.(sessionId);
    if (!session) return;
    setRuntimeSessionState?.(session, {
      runtimeId: nativeId,
      runtimeFingerprint: entry.genericAgentRuntimeFingerprint || genericAgentRuntimeFingerprint(),
      channelDescriptor: entry.runtimeChannelDescriptor || null,
    }, { agent: 'genericagent', channelKey: entry.runtimeChannelKey || null, channelDescriptor: entry.runtimeChannelDescriptor || null });
    saveSession?.(session);
    entry.persistedGenericAgentSessionId = nativeId;
  }

  function processGenericAgentEvent(entry, event, sessionId) {
    if (!entry || !event) return;
    if (event.error) {
      entry.lastError = event.error?.message || 'GenericAgent 任务失败';
      return;
    }
    const params = event.params || {};
    if ((event.id === 2 || event.id === 4) && event.result?.sessionId) {
      entry.genericAgentRuntimeSessionId = event.result.sessionId;
      persistRuntimeSessionId(entry, sessionId, event.result.sessionId);
      return;
    }
    if (event.method === 'session/update' && params.sessionId) {
      entry.genericAgentRuntimeSessionId = params.sessionId;
      persistRuntimeSessionId(entry, sessionId, params.sessionId);
      const update = params.update || {};
      const text = update.content?.text || '';
      if (update.sessionUpdate === 'agent_message_chunk' && text) {
        processGenericAgentTextChunk(entry, sessionId, text);
      }
      return;
    }
    if (event.id === 3 && event.result?.stopReason) return;
  }

  return {
    buildGenericAgentSpawnSpec,
    processGenericAgentEvent,
  };
}
