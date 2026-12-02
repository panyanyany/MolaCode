// @ts-nocheck

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendAgentRuntimeMessage } from './runtime-message-sender';
import { appendAttachmentPromptContext } from './attachment-prompt';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

function resolveWorkingDir(session, processEnv) {
  return session?.cwd || processEnv.HOME || processEnv.USERPROFILE || process.cwd();
}

function hermesRuntimeFingerprint() {
  return JSON.stringify({ mode: 'local', kind: 'hermes' });
}

function sanitizeChildEnv(processEnv, extra = {}) {
  const allow = new Set([
    'PATH', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'SHELL',
    'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'WINDIR',
    'APPDATA', 'LOCALAPPDATA', 'NO_COLOR', 'COLORTERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'PYTHONPATH', 'HERMES_AGENT_ROOT', 'HERMES_PYTHON',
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

function touchEntry(entry) {
  const nowIso = new Date().toISOString();
  if (!entry.firstResponseAt) entry.firstResponseAt = nowIso;
  entry.lastAppendedAt = nowIso;
}

function appendText(entry, text) {
  if (!text) return;
  touchEntry(entry);
  entry.fullText = `${entry.fullText || ''}${text}`;
  if (!Array.isArray(entry.segments)) entry.segments = [];
  const last = entry.segments[entry.segments.length - 1];
  if (last?.type === 'text') last.text = `${last.text || ''}${text}`;
  else entry.segments.push({ type: 'text', text });
}

function ensureTool(entry, payload = {}) {
  if (!Array.isArray(entry.toolCalls)) entry.toolCalls = [];
  if (!Array.isArray(entry.segments)) entry.segments = [];
  const rawId = String(payload.tool_id || payload.id || '').trim();
  const name = String(payload.name || payload.tool_name || 'HermesTool');
  // 中文注释：Hermes 某些工具事件可能缺少 tool_id；优先复用同名未完成工具，保证 complete 能更新 start 创建的卡片。
  const fallbackTool = rawId ? null : entry.toolCalls.find((item) => item?.kind === 'hermes_tool' && item.name === name && !item.done);
  const id = rawId || fallbackTool?.id || `hermes-tool-${entry.toolCalls.length + 1}`;
  let tool = entry.toolCalls.find((item) => item.id === id);
  if (!tool) {
    tool = {
      id,
      name,
      input: payload.input ?? payload.args ?? null,
      result: '',
      kind: 'hermes_tool',
      meta: { status: 'running', context: payload.context || payload.preview || '' },
      done: false,
    };
    entry.toolCalls.push(tool);
    entry.segments.push({
      type: 'tool_call',
      id: tool.id,
      name: tool.name,
      input: tool.input,
      result: tool.result,
      kind: tool.kind,
      meta: tool.meta,
      done: tool.done,
    });
  }
  return tool;
}

function shouldEmitHermesError(entry, message, code = '') {
  const now = Date.now();
  const key = `${code || 'error'}:${String(message || '').trim()}`;
  const recent = Array.isArray(entry.hermesRecentErrors) ? entry.hermesRecentErrors : [];
  entry.hermesRecentErrors = recent.filter((item) => now - Number(item.at || 0) < 5000);
  if (entry.hermesRecentErrors.some((item) => item.key === key)) return false;
  entry.hermesRecentErrors.push({ key, at: now });
  return true;
}

function emitHermesError(entry, sessionId, message, code, wsSend) {
  entry.lastError = message || 'Hermes runtime error';
  if (shouldEmitHermesError(entry, entry.lastError, code)) {
    wsSend?.(entry.ws, { type: 'error', sessionId, message: entry.lastError });
  }
}

function updateToolSegment(entry, tool) {
  const segment = Array.isArray(entry.segments) ? entry.segments.find((item) => item?.type === 'tool_call' && item.id === tool.id) : null;
  if (!segment) return;
  segment.result = tool.result;
  segment.meta = tool.meta;
  segment.done = tool.done;
}

export function setupHermesRuntime(deps) {
  const {
    processEnv = process.env,
    HERMES_AGENT_ROOT = processEnv.HERMES_AGENT_ROOT || './hermes-agent',
    HERMES_PYTHON = processEnv.HERMES_PYTHON || '',
    wsSend,
    getRuntimeSessionState,
    getRuntimeSessionId,
    setRuntimeSessionState,
    loadSession,
    saveSession,
  } = deps || {};

  function buildHermesSpawnSpec(session, options = {}) {
    const cwd = resolveWorkingDir(session, processEnv);
    const currentState = getRuntimeSessionState?.(session, { agent: 'hermes' }) || null;
    const runtimeId = currentState?.entry?.runtimeId || getRuntimeSessionId?.(session, { agent: 'hermes' }) || null;
    const payload = {
      cwd,
      prompt: appendAttachmentPromptContext(String(options.inputText || ''), options.attachments || []),
      runtimeId,
      cols: 100,
      hermesRoot: HERMES_AGENT_ROOT,
      hermesPython: HERMES_PYTHON,
    };
    return {
      command: process.execPath,
      args: [path.join(MODULE_DIR, 'hermes-turn-runner.mjs')],
      env: sanitizeChildEnv(processEnv, { HERMES_AGENT_ROOT, HERMES_PYTHON }),
      cwd,
      parser: 'hermes',
      mode: session?.permissionMode || 'yolo',
      resume: !!runtimeId,
      runtimeFingerprint: hermesRuntimeFingerprint(),
      channelKey: currentState?.key || null,
      channelDescriptor: currentState?.descriptor || null,
      inputText: `${JSON.stringify(payload)}\n`,
      warningMessage: null,
      threadReset: null,
      useShell: false,
    };
  }

  function persistRuntimeSessionId(entry, sessionId, nativeId) {
    if (!entry || !sessionId || !nativeId || entry.persistedHermesSessionId === nativeId) return;
    const session = loadSession?.(sessionId);
    if (!session) return;
    setRuntimeSessionState?.(session, {
      runtimeId: nativeId,
      runtimeFingerprint: entry.hermesRuntimeFingerprint || hermesRuntimeFingerprint(),
      channelDescriptor: entry.runtimeChannelDescriptor || null,
    }, { agent: 'hermes', channelKey: entry.runtimeChannelKey || null, channelDescriptor: entry.runtimeChannelDescriptor || null });
    saveSession?.(session);
    entry.persistedHermesSessionId = nativeId;
  }

  function processGatewayEvent(entry, gatewayEvent, sessionId) {
    const payload = gatewayEvent?.payload || {};
    if (gatewayEvent?.type === 'message.delta') {
      const text = String(payload.text || '');
      appendText(entry, text);
      if (text) sendAgentRuntimeMessage(entry, sessionId, { type: 'text_delta', sessionId, text }, (socket, payload) => wsSend?.(socket, payload));
      return;
    }
    if (gatewayEvent?.type === 'message.complete') {
      const finalText = String(payload.text || '');
      if (finalText && finalText !== entry.fullText) {
        // 中文注释：Hermes 可能只在 complete 里给最终文本；补差后也要发 delta，避免前端等到进程结束才显示内容。
        const delta = finalText.startsWith(entry.fullText || '') ? finalText.slice(String(entry.fullText || '').length) : finalText;
        appendText(entry, delta);
        if (delta) sendAgentRuntimeMessage(entry, sessionId, { type: 'text_delta', sessionId, text: delta }, (socket, payload) => wsSend?.(socket, payload));
      }
      if (payload.usage) entry.lastUsage = payload.usage;
      return;
    }
    if (gatewayEvent?.type === 'tool.start') {
      touchEntry(entry);
      const tool = ensureTool(entry, payload);
      sendAgentRuntimeMessage(entry, sessionId, { type: 'tool_start', sessionId, name: tool.name, toolUseId: tool.id, input: tool.input, kind: tool.kind, meta: tool.meta }, (socket, payload) => wsSend?.(socket, payload));
      return;
    }
    if (gatewayEvent?.type === 'tool.complete') {
      touchEntry(entry);
      const tool = ensureTool(entry, payload);
      tool.done = true;
      tool.result = payload.summary || payload.result || payload.output || '';
      tool.meta = { ...(tool.meta || {}), status: payload.error ? 'error' : 'completed', duration_s: payload.duration_s || null };
      updateToolSegment(entry, tool);
      sendAgentRuntimeMessage(entry, sessionId, { type: 'tool_end', sessionId, toolUseId: tool.id, result: tool.result, kind: tool.kind, meta: tool.meta }, (socket, payload) => wsSend?.(socket, payload));
      return;
    }
    if (gatewayEvent?.type === 'error') {
      emitHermesError(entry, sessionId, payload.message || 'Hermes runtime error', payload.code || '', wsSend);
    }
  }

  function processHermesEvent(entry, runnerEvent, sessionId) {
    if (!entry || !runnerEvent) return;
    if (runnerEvent.type === 'hermes_session' && runnerEvent.sessionId) {
      entry.hermesRuntimeSessionId = runnerEvent.sessionId;
      persistRuntimeSessionId(entry, sessionId, runnerEvent.sessionId);
      if (runnerEvent.resumed === false && entry.resume) wsSend?.(entry.ws, { type: 'system_message', sessionId, message: 'Hermes 原会话不可续接，已新建会话。' });
      return;
    }
    if (runnerEvent.type === 'hermes_session_persisted' && runnerEvent.sessionId) {
      entry.hermesRuntimeSessionId = runnerEvent.sessionId;
      persistRuntimeSessionId(entry, sessionId, runnerEvent.sessionId);
      return;
    }
    if (runnerEvent.type === 'hermes_resume_failed') {
      wsSend?.(entry.ws, { type: 'system_message', sessionId, message: 'Hermes 原会话不可续接，正在新建会话。' });
      return;
    }
    if (runnerEvent.type === 'hermes_event') return processGatewayEvent(entry, runnerEvent.event, sessionId);
    if (runnerEvent.type === 'hermes_done') {
      if (runnerEvent.usage) entry.lastUsage = runnerEvent.usage;
      return;
    }
    if (runnerEvent.type === 'hermes_error') {
      emitHermesError(entry, sessionId, runnerEvent.message || 'Hermes runtime failed', runnerEvent.raw?.code || '', wsSend);
    }
  }

  return { buildHermesSpawnSpec, processHermesEvent };
}
