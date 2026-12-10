// @ts-nocheck

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { bindSessionView } from './session-view';

export function setupImportHandlers(deps) {
  const {
    claudeProjectsDir,
    codexSessionsDir,
    sessionsDir,
    codexRollouts,
    loadSession,
    saveSession,
    sessionModelLabel,
    getSessionAgent,
    buildSessionRuntimeMeta,
    sendSessionList,
    wsSessionMap,
    wsSend,
    ensureProjectForPath,
  } = deps;

  /** 导入参数是原生 ID，必须先解析已有 Webcoding 会话再检查互斥，禁止覆盖清理中的正文。 */
  function rejectClearingImport(ws, session) {
    if (!session || !deps.isSessionClearing?.(session.id)) return false;
    wsSend(ws, { type: 'error', sessionId: session.id, message: '会话正在清理，请稍后再导入。' });
    return true;
  }

  function sanitizeId(id) {
    return String(id || '').replace(/[^a-zA-Z0-9\-]/g, '');
  }

  function listLocalSessions() {
    if (typeof deps.listSessionRuntimeRefs === 'function') {
      return deps.listSessionRuntimeRefs();
    }
    try {
      return fs.readdirSync(sessionsDir)
        .filter((file) => file.endsWith('.json'))
        .map((file) => loadSession(file.replace(/\.json$/, '')))
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  function getRuntimeIds(session, agent) {
    const values = new Set();
    if (!session) return [];
    if (agent === 'claude') {
      if (session.claudeSessionId) values.add(String(session.claudeSessionId));
      const contexts = session.runtimeContexts?.claude || {};
      for (const value of Object.values(contexts)) {
        if (value?.runtimeId) values.add(String(value.runtimeId));
      }
    } else if (agent === 'codex') {
      if (session.codexThreadId) values.add(String(session.codexThreadId));
      const contexts = session.runtimeContexts?.codex || {};
      for (const value of Object.values(contexts)) {
        if (value?.runtimeId) values.add(String(value.runtimeId));
      }
    }
    return Array.from(values);
  }

  function findExistingImportedSession(agent, runtimeId) {
    const target = String(runtimeId || '').trim();
    if (!target) return null;
    for (const ref of listLocalSessions()) {
      if (getRuntimeIds(ref, agent).includes(target)) {
        // 命中后再按 ID 加载完整会话，扫描阶段不反序列化全量消息体。
        return Array.isArray(ref.messages) ? ref : loadSession(ref.id);
      }
    }
    return null;
  }

  /**
   * 会话必绑定项目：无 cwd 不允许导入（D6）。
   * 错误示范：不要静默跳过无 cwd 的会话——那会凭空造出无法归属项目的孤儿会话。
   * 返回可用 cwd；为空时发错并返回 null，调用方据此提前返回。
   */
  function assertImportableCwd(ws, cwd) {
    const effectiveCwd = cwd || null;
    if (!effectiveCwd) {
      wsSend(ws, { type: 'error', message: '该会话没有工作目录（cwd），无法导入。' });
      return null;
    }
    return effectiveCwd;
  }

  function getImportedClaudeSessionIds() {
    const imported = new Set();
    for (const session of listLocalSessions()) {
      for (const runtimeId of getRuntimeIds(session, 'claude')) imported.add(runtimeId);
    }
    return imported;
  }

  function parseJsonlToMessages(lines) {
    const messages = [];
    for (const line of lines) {
      const trimmed = String(line || '').trim();
      if (!trimmed) continue;
      let entry;
      try { entry = JSON.parse(trimmed); } catch { continue; }
      if (entry.type === 'user') {
        const raw = entry.message?.content;
        let content = '';
        if (typeof raw === 'string') {
          content = raw;
        } else if (Array.isArray(raw)) {
          content = raw.filter((block) => block.type === 'text').map((block) => block.text || '').join('');
        }
        if (content.trim()) {
          messages.push({ role: 'user', content, timestamp: entry.timestamp || null });
        }
        continue;
      }
      if (entry.type !== 'assistant') continue;
      const blocks = entry.message?.content;
      if (!Array.isArray(blocks)) continue;
      let content = '';
      const toolCalls = [];
      const segments = [];
      for (const block of blocks) {
        if (block.type === 'text' && block.text) {
          content += block.text;
          const last = segments[segments.length - 1];
          if (last && last.type === 'text') last.text = `${last.text || ''}${block.text}`;
          else segments.push({ type: 'text', text: block.text });
          continue;
        }
        if (block.type === 'tool_use') {
          const tc = { name: block.name, id: block.id, input: block.input, done: true };
          toolCalls.push(tc);
          segments.push({ type: 'tool_call', ...tc });
          continue;
        }
        if (block.type === 'tool_result') {
          const resultText = typeof block.content === 'string'
            ? block.content
            : Array.isArray(block.content)
              ? block.content.map((item) => item.text || '').join('\n')
              : JSON.stringify(block.content || '');
          const tc = toolCalls.find((item) => item.id === block.tool_use_id);
          if (tc) tc.result = resultText.slice(0, 2000);
          const segment = segments.find((item) => item.type === 'tool_call' && item.id === block.tool_use_id);
          if (segment) segment.result = resultText.slice(0, 2000);
        }
      }
      if (content.trim() || toolCalls.length > 0) {
        messages.push({ role: 'assistant', content, toolCalls, segments, timestamp: entry.timestamp || null });
      }
    }
    return messages;
  }

  function readFileSliceUtf8(filePath, start, length) {
    const safeStart = Math.max(0, Number(start) || 0);
    const safeLength = Math.max(0, Number(length) || 0);
    if (safeLength <= 0) return '';
    const fd = fs.openSync(filePath, 'r');
    try {
      const buffer = Buffer.alloc(safeLength);
      const bytesRead = fs.readSync(fd, buffer, 0, safeLength, safeStart);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  }

  function extractNativeSessionHeadMeta(filePath, sessionId) {
    const fallbackTitle = sessionId.slice(0, 20);
    const headText = readFileSliceUtf8(filePath, 0, 128 * 1024);
    const lines = headText.split('\n');
    let title = fallbackTitle;
    let cwd = null;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed);
        if (entry.type !== 'user') continue;
        if (!cwd) cwd = entry.cwd || null;
        const raw = entry.message?.content;
        let text = '';
        if (typeof raw === 'string') text = raw;
        else if (Array.isArray(raw)) text = raw.filter((block) => block.type === 'text').map((block) => block.text || '').join('');
        if (text.trim()) {
          title = text.trim().slice(0, 80).replace(/\n/g, ' ');
          break;
        }
      } catch {}
    }
    return { title, cwd };
  }

  function extractNativeSessionUpdatedAt(filePath, fileSize, fallbackIso) {
    const size = Number(fileSize) || 0;
    if (size <= 0) return fallbackIso || null;
    const readBytes = Math.min(size, 128 * 1024);
    const start = size - readBytes;
    const tailText = readFileSliceUtf8(filePath, start, readBytes);
    const lines = tailText.split('\n');
    if (start > 0 && lines.length > 0) lines.shift();
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const trimmed = String(lines[i] || '').trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed);
        if (entry?.timestamp) return entry.timestamp;
      } catch {}
    }
    return fallbackIso || null;
  }

  function sendImportedSession(ws, session) {
    bindSessionView(wsSessionMap, deps.activeProcesses, ws, session.id);
    wsSend(ws, {
      type: 'session_info',
      sessionId: session.id,
      messages: session.messages,
      title: session.title,
      mode: session.permissionMode,
      model: sessionModelLabel(session),
      agent: getSessionAgent(session),
      cwd: session.cwd || null,
      totalCost: session.totalCost || 0,
      totalUsage: session.totalUsage || null,
      updated: session.updated,
      hasUnread: false,
      historyPending: false,
      isRunning: false,
      ...buildSessionRuntimeMeta(session),
    });
    sendSessionList(ws);
  }

  function handleListNativeSessions(ws) {
    const groups = [];
    try {
      const imported = getImportedClaudeSessionIds();
      const dirs = fs.readdirSync(claudeProjectsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory());
      const mergedMap = new Map();
      for (const dirEntry of dirs) {
        const dir = dirEntry.name;
        const dirPath = path.join(claudeProjectsDir, dir);
        let decodedKey = dir;
        if (dir.startsWith('-') && !dir.includes('/') && !dir.includes('\\')) {
          decodedKey = '/' + dir.split('-').filter(Boolean).join('/');
        }
        const sessionItems = [];
        let files = [];
        try {
          files = fs.readdirSync(dirPath, { withFileTypes: true })
            .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'));
        } catch {}
        for (const fileEntry of files) {
          const sessionId = fileEntry.name.replace(/\.jsonl$/, '');
          const filePath = path.join(dirPath, fileEntry.name);
          try {
            const stat = fs.statSync(filePath);
            const fallbackUpdatedAt = stat.mtime ? stat.mtime.toISOString() : null;
            const meta = extractNativeSessionHeadMeta(filePath, sessionId);
            const updatedAt = extractNativeSessionUpdatedAt(filePath, stat.size, fallbackUpdatedAt);
            sessionItems.push({
              sessionId,
              title: meta.title,
              cwd: meta.cwd,
              updatedAt,
              alreadyImported: imported.has(sessionId),
            });
          } catch {}
        }
        if (sessionItems.length === 0) continue;
        if (!mergedMap.has(decodedKey)) mergedMap.set(decodedKey, { dir, sessions: [] });
        mergedMap.get(decodedKey).sessions.push(...sessionItems);
      }
      for (const value of mergedMap.values()) {
        value.sessions.sort((a, b) => +new Date(b.updatedAt || 0) - +new Date(a.updatedAt || 0));
        groups.push(value);
      }
    } catch {}
    wsSend(ws, { type: 'native_sessions', groups });
  }

  function handleImportNativeSession(ws, msg) {
    const sessionId = String(msg?.sessionId || '').trim();
    const projectDir = String(msg?.projectDir || '').trim();
    if (!sessionId || !projectDir) {
      return wsSend(ws, { type: 'error', message: '缺少 sessionId 或 projectDir' });
    }
    const filePath = path.join(claudeProjectsDir, projectDir, `${sanitizeId(sessionId)}.jsonl`);
    if (!filePath.startsWith(claudeProjectsDir)) {
      return wsSend(ws, { type: 'error', message: '非法路径' });
    }
    let content = '';
    try { content = fs.readFileSync(filePath, 'utf8'); } catch {
      return wsSend(ws, { type: 'error', message: '无法读取会话文件' });
    }
    const lines = content.split('\n');
    const messages = parseJsonlToMessages(lines);
    const existingSession = findExistingImportedSession('claude', sessionId);
    if (rejectClearingImport(ws, existingSession)) return;

    let title = sessionId.slice(0, 20);
    let cwd = null;
    for (const line of lines) {
      const trimmed = String(line || '').trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed);
        if (entry.type !== 'user') continue;
        if (!cwd) cwd = entry.cwd || null;
        const raw = entry.message?.content;
        let text = '';
        if (typeof raw === 'string') text = raw;
        else if (Array.isArray(raw)) text = raw.filter((block) => block.type === 'text').map((block) => block.text || '').join('');
        if (text.trim()) {
          title = text.trim().slice(0, 60).replace(/\n/g, ' ');
          break;
        }
      } catch {}
    }

    // 会话必绑定项目：无 cwd 不允许导入（D6）。
    const effectiveCwd = assertImportableCwd(ws, cwd || existingSession?.cwd || null);
    if (!effectiveCwd) return;
    const id = existingSession ? existingSession.id : crypto.randomUUID();
    const session = {
      id,
      title,
      created: existingSession?.created || new Date().toISOString(),
      updated: new Date().toISOString(),
      agent: 'claude',
      claudeSessionId: sessionId,
      codexThreadId: null,
      runtimeContexts: existingSession?.runtimeContexts || { claude: {}, codex: {} },
      importedFrom: projectDir,
      model: existingSession?.model || null,
      permissionMode: existingSession?.permissionMode || 'yolo',
      totalCost: existingSession?.totalCost || 0,
      totalUsage: existingSession?.totalUsage || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages,
      cwd: effectiveCwd,
      projectId: existingSession?.projectId || ensureProjectForPath?.(effectiveCwd)?.project?.id || null,
    };
    saveSession(session);
    sendImportedSession(ws, session);
  }

  function handleListCodexSessions(ws) {
    const imported = codexRollouts.getImportedCodexThreadIds();
    const groupMap = new Map();
    const seen = new Set();
    for (const filePath of codexRollouts.getCodexRolloutFiles()) {
      const parsed = codexRollouts.parseCodexRolloutFile(filePath);
      if (!parsed?.meta?.threadId) continue;
      if (seen.has(parsed.meta.threadId)) continue;
      seen.add(parsed.meta.threadId);
      const cwd = parsed.meta.cwd || '';
      const groupKey = cwd || '__unknown__';
      if (!groupMap.has(groupKey)) groupMap.set(groupKey, { dir: cwd, sessions: [], latestUpdatedAt: null });
      const group = groupMap.get(groupKey);
      group.sessions.push({
        threadId: parsed.meta.threadId,
        title: parsed.meta.title || parsed.meta.threadId.slice(0, 20),
        cwd: cwd || null,
        updatedAt: parsed.meta.updatedAt || null,
        cliVersion: parsed.meta.cliVersion || '',
        source: parsed.meta.source || '',
        rolloutPath: filePath,
        alreadyImported: imported.has(parsed.meta.threadId),
      });
      const sessionUpdatedAt = parsed.meta.updatedAt || null;
      if (sessionUpdatedAt && (!group.latestUpdatedAt || +new Date(sessionUpdatedAt) > +new Date(group.latestUpdatedAt))) {
        group.latestUpdatedAt = sessionUpdatedAt;
      }
    }
    const groups = Array.from(groupMap.values())
      .map((group) => {
        group.sessions.sort((a, b) => +new Date(b.updatedAt || 0) - +new Date(a.updatedAt || 0));
        return {
          dir: group.dir,
          updatedAt: group.latestUpdatedAt,
          sessions: group.sessions,
        };
      })
      .sort((a, b) => {
        const timeDelta = +new Date(b.updatedAt || 0) - +new Date(a.updatedAt || 0);
        if (timeDelta !== 0) return timeDelta;
        return String(a.dir || '').localeCompare(String(b.dir || ''));
      });
    const sessions = groups.flatMap((group) => Array.isArray(group.sessions) ? group.sessions : []);
    wsSend(ws, { type: 'codex_sessions', groups, sessions });
  }

  function handleImportCodexSession(ws, msg) {
    const threadId = String(msg?.threadId || '').trim();
    if (!threadId) {
      return wsSend(ws, { type: 'error', message: '缺少 threadId' });
    }

    let parsed = null;
    const requestedPath = msg?.rolloutPath ? path.resolve(String(msg.rolloutPath)) : '';
    if (requestedPath && requestedPath.startsWith(codexSessionsDir) && fs.existsSync(requestedPath)) {
      parsed = codexRollouts.parseCodexRolloutFile(requestedPath);
    }
    if (!parsed) {
      for (const filePath of codexRollouts.getCodexRolloutFiles()) {
        const candidate = codexRollouts.parseCodexRolloutFile(filePath);
        if (candidate?.meta?.threadId === threadId) {
          parsed = candidate;
          break;
        }
      }
    }
    if (!parsed || parsed.meta.threadId !== threadId) {
      return wsSend(ws, { type: 'error', message: '未找到对应的 Codex 会话文件' });
    }

    const existingSession = findExistingImportedSession('codex', threadId);
    if (rejectClearingImport(ws, existingSession)) return;
    // 会话必绑定项目：无 cwd 不允许导入（D6）。
    const effectiveCwd = assertImportableCwd(ws, parsed.meta.cwd || existingSession?.cwd || null);
    if (!effectiveCwd) return;
    const id = existingSession ? existingSession.id : crypto.randomUUID();
    const session = {
      id,
      title: parsed.meta.title || existingSession?.title || threadId.slice(0, 20),
      created: existingSession?.created || new Date().toISOString(),
      updated: new Date().toISOString(),
      agent: 'codex',
      claudeSessionId: null,
      codexThreadId: threadId,
      runtimeContexts: existingSession?.runtimeContexts || { claude: {}, codex: {} },
      importedFrom: 'codex',
      importedRolloutPath: parsed.filePath,
      model: existingSession?.model || null,
      permissionMode: existingSession?.permissionMode || 'yolo',
      totalCost: existingSession?.totalCost || 0,
      totalUsage: parsed.totalUsage || existingSession?.totalUsage || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: parsed.messages,
      cwd: effectiveCwd,
      projectId: existingSession?.projectId || ensureProjectForPath?.(effectiveCwd)?.project?.id || null,
    };
    saveSession(session);
    sendImportedSession(ws, session);
  }

  return {
    handleImportCodexSession,
    handleImportNativeSession,
    handleListCodexSessions,
    handleListNativeSessions,
  };
}
