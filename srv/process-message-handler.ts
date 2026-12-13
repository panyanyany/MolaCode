// Message handler：负责普通消息、系统指令、附件校验、runtime 输入准备和进程启动。

import crypto from 'node:crypto';
import { normalizeServerAgent } from './agent-registry';
import type { MessageSubmissionResult } from './message-submission';
import { createSkillCheckQueue, type PreparedSkills, type SkillMenuService } from './skill-menu-handler';
import type { CodexTurnRequest } from './codex-turn-input';
import { bindSessionView, detachSessionView } from './session-view';
import { createMessageId } from './message-identity';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isSystemCommandPayload } from '../src/command-origin';
import { createEmptyRuntimeContexts } from './runtime-contexts';
import {
  summarizeReplyHistoryMessages,
  summarizeRuntimeArgs,
} from './reply-history-debug';
import {
  consumePendingThreadCarryover,
  peekPendingThreadCarryover,
} from './session-thread-carryover';
import { buildThreadCarryoverNotice, buildThreadCarryoverPayload } from './codex-carryover';
import { collectStoppedQuestionContext, prependStoppedQuestionContext } from './session-question-context';
import { appendAttachmentPromptContext, partitionAttachmentsByKind } from './attachment-prompt';
import type { PlogFn, RuntimeEntryLike, SessionLike, ViewerLike } from './process-runner-types';

type MessageHandlerDeps = {
  skillMenu?: SkillMenuService;
  activeProcesses: Map<string, RuntimeEntryLike>;
  pendingSlashCommands: Map<string, Record<string, any>>;
  pendingCompactRetries: Map<string, Record<string, any>>;
  maxMessageAttachments: number;
  wsSessionMap: Map<ViewerLike, string>;
  loadSession: (sessionId: string) => SessionLike | null;
  saveSession: (session: SessionLike) => void;
  sendSessionList: (viewer: ViewerLike, options?: Record<string, any>) => void;
  getSessionAgent: (session: SessionLike) => string;
  sessionModelLabel: (session: SessionLike) => string;
  buildSessionRuntimeMeta: (session: SessionLike) => Record<string, any>;
  getRuntimeSessionId: (session: SessionLike) => string | null;
  plog?: PlogFn;
  wsSend: (viewer: ViewerLike, message: Record<string, any>) => void;
  normalizeMessageAttachments: (attachments: any[]) => any[];
  resolveMessageAttachments: (attachments: any[]) => any[];
  runDir: (sessionId: string) => string;
  outputPath: (sessionId: string) => string;
  errorPath: (sessionId: string) => string;
  pidPath: (sessionId: string) => string;
  addViewer: (entry: RuntimeEntryLike, viewer: ViewerLike) => void;
  broadcastSessionSnapshot: (session: SessionLike, entry: RuntimeEntryLike | null, overrides?: Record<string, any>) => void;
  broadcastSessionListForSession: (sessionId: string, entry?: RuntimeEntryLike | null, options?: Record<string, any>) => void;
  broadcastRunningSessionStart: (session: SessionLike, entry?: RuntimeEntryLike | null, overrides?: Record<string, any>) => void;
  handleSlashCommand: (...args: any[]) => any;
  isSessionClearing?: (sessionId: string) => boolean;
  buildSpawnSpecForAgent: (agent: string, session: SessionLike, inputText: string, attachments: any[]) => Record<string, any>;
  /** 启动前的运行参数校验（例如 OpenCode 档位在当前模型未声明）；返回错误文案则拒绝本次发送。 */
  describeSpawnInputError?: (agent: string, session: SessionLike) => string | null;
  startCodexAppServerTurn: (
    viewer: ViewerLike,
    session: SessionLike,
    spawnSpec: Record<string, any>,
    request: CodexTurnRequest,
    onStarted?: () => void,
  ) => boolean;
  startOpenCodeTurn?: (viewer: ViewerLike, session: SessionLike, spec: Record<string, any>, onStarted: () => void) => void;
  startAgyTurn?: (viewer: ViewerLike, session: SessionLike, spec: { cwd: string }, text: string, onStarted: () => void, attachments?: { path: string; mime: string }[]) => Promise<void>;
  runtimeConsumesPreparedInput: (agent: string) => boolean;
  startOutputPolling: (entry: RuntimeEntryLike) => void;
  finalizeProcess: (...args: any[]) => void;
  logReplyHistoryServer: (event: string, payload: Record<string, any>) => void;
  compactStartMessage: (agent: string) => string;
  buildStreamingEntry: (
    viewer: ViewerLike,
    session: SessionLike,
    spawnSpec: Record<string, any>,
    proc: any,
  ) => RuntimeEntryLike;
  collectLiveSessionViewers: (sessionId: string, entry?: RuntimeEntryLike | null) => ViewerLike[];
  /** 确保 cwd 对应项目存在并返回项目（会话必绑定项目）。 */
  ensureProjectForPath?: (rawPath: unknown) => { project?: { id?: unknown } } | null | undefined;
};

export function createProcessMessageHandler(deps: MessageHandlerDeps) {
  const {
    activeProcesses,
    pendingSlashCommands,
    pendingCompactRetries,
    maxMessageAttachments,
    wsSessionMap,
    loadSession,
    saveSession,
    sendSessionList,
    getSessionAgent,
    sessionModelLabel,
    buildSessionRuntimeMeta,
    getRuntimeSessionId,
    plog,
    wsSend,
    normalizeMessageAttachments,
    resolveMessageAttachments,
    runDir,
    outputPath,
    errorPath,
    addViewer,
    broadcastSessionSnapshot,
    broadcastSessionListForSession,
    broadcastRunningSessionStart,
    handleSlashCommand,
    buildSpawnSpecForAgent,
    describeSpawnInputError,
    startCodexAppServerTurn,
    runtimeConsumesPreparedInput,
    startOutputPolling,
    finalizeProcess,
    logReplyHistoryServer,
    compactStartMessage,
    pidPath,
    buildStreamingEntry,
    collectLiveSessionViewers,
    ensureProjectForPath,
  } = deps;

  function handleMessage(
    ws: ViewerLike,
    msg: Record<string, any>,
    options: {
      requireExistingSession?: boolean;
      prepared?: PreparedSkills;
      expectedSettingsRevision?: number;
      subscribeToSession?: boolean;
      hideInHistory?: boolean;
      forceThreadCarryover?: boolean;
      threadResetReason?: string | null;
      carryoverHistoryMessages?: any[] | null;
    } = {},
  ) {
    const skills = options.prepared?.skills;
    let persisted = false;
    // 对外仍发送原协议消息，内部调用直接读取相同拒绝原因。
    const rejectMessage = (viewer: ViewerLike, payload: Record<string, any>): MessageSubmissionResult => {
      wsSend(viewer, skills?.length && msg.clientMessageId ? {
        ...payload, type: 'error', code: 'skill_rejected', clientMessageId: msg.clientMessageId,
      } : payload);
      return { accepted: false, persisted, reason: payload.message };
    };
    const {
      hideInHistory = false,
      forceThreadCarryover = false,
      threadResetReason = null,
      carryoverHistoryMessages = null,
    } = options;
    const textValue = typeof msg?.text === 'string' ? msg.text : '';
    const clientMessageId = typeof msg?.clientMessageId === 'string' ? msg.clientMessageId.trim() : '';
    const attachments = Array.isArray(msg?.attachments) ? msg.attachments.slice(0, maxMessageAttachments) : [];
    const normalizedAttachments = normalizeMessageAttachments(attachments);
    if (attachments.length > 0 && normalizedAttachments.some((attachment) => attachment.storageState !== 'available')) {
      return rejectMessage(ws, { type: 'error', message: '附件已过期或不可用，请重新上传后再试。', sessionId: String(msg?.sessionId || '').trim() || undefined });
    }
    const resolvedAttachments = resolveMessageAttachments(attachments);
    const normalizedText = textValue.trim();
    const isSystemCommand = isSystemCommandPayload(msg);
    if (!normalizedText && resolvedAttachments.length === 0) return { accepted: false, persisted, reason: '消息不能为空' };

    const incomingSessionId = String(msg?.sessionId || '').trim();
    if (deps.isSessionClearing?.(incomingSessionId || String(wsSessionMap.get(ws) || ''))) {
      return rejectMessage(ws, { type: 'system_message', sessionId: incomingSessionId || wsSessionMap.get(ws), message: '会话正在重置或清理，请稍后再发送消息或执行指令。' });
    }
    let session = incomingSessionId ? loadSession(incomingSessionId) : null;
    let sessionId = incomingSessionId;

    if (!incomingSessionId && isSystemCommand) {
      sessionId = String(wsSessionMap.get(ws) || '').trim();
      session = sessionId ? loadSession(sessionId) : null;
    }

    if (isSystemCommand && !session) {
      return rejectMessage(ws, { type: 'error', message: '请先发送一条普通消息创建会话，再执行指令。' });
    }

    if (!session && options.requireExistingSession) return rejectMessage(ws, { type: 'error', message: '会话不存在或已删除', sessionId });
    if (options.expectedSettingsRevision !== undefined && (session?.settingsRevision ?? 0) !== options.expectedSettingsRevision) {
      return rejectMessage(ws, { type: 'error', message: '会话设置已改变，请确认后重新发送。', sessionId });
    }
    if (skills?.length && (!session || getSessionAgent(session) !== options.prepared.agent)) {
      return rejectMessage(ws, { type: 'error', message: '会话已变更，请重新确认技能来源。', sessionId });
    }
    if (!session) {
      const firstAttachment = resolvedAttachments[0];
      const titlePrefix = firstAttachment?.kind === 'file' ? '文件' : '图片';
      const derivedTitle = normalizedText
        ? textValue.slice(0, 60).replace(/\n/g, ' ')
        : `${titlePrefix}: ${firstAttachment?.filename || (firstAttachment?.kind === 'file' ? 'file' : 'image')}`;
      const agent = normalizeServerAgent(msg?.agent);
      session = {
        id: crypto.randomUUID(),
        title: derivedTitle,
        created: new Date().toISOString(),
        updated: new Date().toISOString(),
        agent,
        claudeSessionId: null,
        claudeRuntimeFingerprint: null,
        codexThreadId: null,
        codexRuntimeFingerprint: null,
        runtimeContexts: createEmptyRuntimeContexts(),
        model: null,
        permissionMode: agent === 'agy' ? 'default' : (msg?.mode || 'yolo'),
        totalCost: 0,
        totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
        messages: [],
        cwd: agent === 'claude'
          ? (process.env.HOME || process.env.USERPROFILE || process.cwd())
          : (msg?.cwd || process.cwd()),
        // 会话必绑定项目：首条消息自动建的会话也按 cwd 归属（无 cwd 时保持 null，由后续 normalizeSession 兜底）。
        projectId: null,
      };
      const ensuredProjectId = ensureProjectForPath?.(session.cwd)?.project?.id;
      session.projectId = ensuredProjectId ? String(ensuredProjectId) : null;
      sessionId = session.id;
    }

    if (isSystemCommand && normalizedText.startsWith('/') && normalizedText !== '/compact') {
      return handleSlashCommand(ws, normalizedText, sessionId, msg);
    }

    if (isSystemCommand && normalizedText === '/compact') {
      if (activeProcesses.has(sessionId)) {
        return rejectMessage(ws, { type: 'system_message', message: '当前会话正在处理中，请先等待完成或点击停止，再执行 /compact。', sessionId });
      }
      if (getSessionAgent(session) === 'opencode') {
        return rejectMessage(ws, { type: 'system_message', message: 'OpenCode 当前不支持 `/compact`。', sessionId });
      }
      const runtimeId = getRuntimeSessionId(session);
      if (!runtimeId) {
        return rejectMessage(ws, {
          type: 'system_message',
          message: getSessionAgent(session) === 'codex'
            ? '当前会话尚未建立 Codex 上下文，暂时无需压缩。'
            : '当前会话尚未建立 Claude 上下文，暂时无需压缩。',
          sessionId,
        });
      }
      if (!hideInHistory) {
        wsSend(ws, { type: 'system_message', message: compactStartMessage(getSessionAgent(session)), sessionId });
        pendingSlashCommands.set(sessionId, { kind: 'compact' });
        return handleMessage(ws, { ...msg, text: '/compact' }, { hideInHistory: true });
      }
    }

    if (activeProcesses.has(sessionId)) {
      const activeEntry = activeProcesses.get(sessionId);
      if (getSessionAgent(session) === 'claude' && session.permissionMode === 'plan' && resolvedAttachments.length === 0) {
        try {
          fs.appendFileSync(path.join(runDir(sessionId), 'input.txt'), `${normalizedText}\n`);
          session.messages.push({
            messageId: createMessageId(),
            role: 'user',
            content: textValue,
            attachments: [],
            timestamp: new Date().toISOString(),
            clientMessageId: clientMessageId || undefined,
          });
          session.updated = new Date().toISOString();
          saveSession(session);
          addViewer(activeEntry, ws);
          broadcastSessionSnapshot(session, activeEntry);
          broadcastSessionListForSession(sessionId, activeEntry);
        } catch (error) {
          return rejectMessage(ws, { type: 'error', message: `无法写入确认输入：${error?.message || String(error)}`, sessionId });
        }
        return { accepted: true, sessionId };
      }
      return rejectMessage(ws, { type: 'error', message: '正在处理中，请先点击停止按钮。', sessionId });
    }

    // 校验必须在落库之前：否则会留下一条永远没有回复的用户消息，以及过期的 compact 重试文本。
    const sessionAgent = getSessionAgent(session);
    const spawnInputError = describeSpawnInputError?.(sessionAgent, session) || null;
    if (spawnInputError) {
      return rejectMessage(ws, { type: 'error', message: spawnInputError, sessionId: session.id });
    }

    const stoppedContext = sessionAgent === 'codex' && !hideInHistory && !isSystemCommand
      ? collectStoppedQuestionContext(session.messages ?? [])
      : null;
    if (stoppedContext?.available === false) {
      return rejectMessage(ws, { type: 'error', sessionId: session.id, message: '未能读取上一轮题目，无法连同回复交给 Codex。' });
    }
    const stoppedQuestions = stoppedContext?.questions ?? [];

    const now = new Date().toISOString();
    const savedAttachments = resolvedAttachments.map((attachment) => ({
      id: attachment.id,
      kind: attachment.kind === 'file' ? 'file' : 'image',
      filename: attachment.filename,
      mime: attachment.mime,
      size: attachment.size,
      createdAt: attachment.createdAt,
      expiresAt: attachment.expiresAt,
      storageState: attachment.storageState,
    }));
    if (!hideInHistory) {
      session.messages.push({
        messageId: createMessageId(),
        role: 'user',
        content: textValue,
        attachments: savedAttachments,
        timestamp: now,
        clientMessageId: clientMessageId || undefined,
      });
    }
    session.updated = now;
    saveSession(session);
    persisted = !hideInHistory;
    if (options.subscribeToSession !== false) bindSessionView(wsSessionMap, activeProcesses, ws, session.id);
    logReplyHistoryServer('session_saved', {
      sessionId: session.id.slice(0, 8),
      agent: getSessionAgent(session),
      hideInHistory: !!hideInHistory,
      incomingSessionId: incomingSessionId || null,
      clientMessageId: clientMessageId || null,
      attachmentCount: savedAttachments.length,
      history: summarizeReplyHistoryMessages(session.messages),
      runtimeIdPresentBeforeSpawn: !!getRuntimeSessionId(session),
    });
    broadcastSessionListForSession(session.id);
    if (!incomingSessionId) {
      wsSend(ws, {
        type: 'session_info',
        sessionId: session.id,
        messages: session.messages,
        title: session.title,
        mode: session.permissionMode || 'yolo',
        model: sessionModelLabel(session),
        agent: getSessionAgent(session),
        cwd: session.cwd || null,
        projectId: session.projectId || null,
        totalCost: session.totalCost || 0,
        totalUsage: session.totalUsage || null,
        updated: session.updated,
        hasUnread: false,
        historyPending: false,
        isRunning: true,
        ...buildSessionRuntimeMeta(session),
      });
    }
    if (!hideInHistory && (!isSystemCommand || normalizedText !== '/compact') && (skills?.length || getRuntimeSessionId(session))) {
      pendingCompactRetries.set(session.id, {
        text: textValue,
        ...(skills?.length ? { skillBindings: options.prepared.skillBindings } : {}),
        mode: session.permissionMode || 'yolo',
        reason: 'normal',
        autoRetryCount: 0,
      });
    }

    const pendingThreadCarryover = (!hideInHistory || forceThreadCarryover) && !isSystemCommand
      ? peekPendingThreadCarryover(session)
      : null;
    const effectiveForceThreadCarryover = !!(forceThreadCarryover || pendingThreadCarryover);
    const shouldInjectCarryover = !!((!hideInHistory || effectiveForceThreadCarryover) && !isSystemCommand);
    const carryoverHistory = shouldInjectCarryover
      ? (Array.isArray(carryoverHistoryMessages)
        ? carryoverHistoryMessages
        : (Array.isArray(session.messages) ? session.messages.slice(0, -1) : []))
      : [];
    let threadCarryover = null;
    let spawnSpec = buildSpawnSpecForAgent(sessionAgent, session, textValue, resolvedAttachments);
    if (spawnSpec?.error) {
      return rejectMessage(ws, { type: 'error', message: spawnSpec.error, sessionId: session.id });
    }
    if ((spawnSpec?.threadReset || effectiveForceThreadCarryover) && shouldInjectCarryover) {
      threadCarryover = buildThreadCarryoverPayload(
        session,
        textValue,
        resolvedAttachments,
        carryoverHistory,
        spawnSpec.threadReset || { agent: sessionAgent, reason: pendingThreadCarryover?.reason || threadResetReason || 'forced_carryover', previousRuntimeId: null },
        stoppedQuestions,
      );
    }
    if (spawnSpec.warningMessage) {
      wsSend(ws, { type: 'system_message', message: spawnSpec.warningMessage, sessionId: session.id });
    }
    if (spawnSpec.threadReset) {
      wsSend(ws, { type: 'system_message', message: buildThreadCarryoverNotice(threadCarryover), sessionId: session.id });
    }
    // 同线程 resume 也可能缺少被中断的工具调用；由已持久化的题目补上下文，不靠线程 ID 猜测。
    const baseRuntimeInputText = threadCarryover?.prompt || prependStoppedQuestionContext(textValue, stoppedQuestions);
    const { images: resolvedImages, files: resolvedFiles } = partitionAttachmentsByKind(resolvedAttachments);
    // 图片继续走各 Agent 原生多模态通道；非图片附件统一把本地绝对路径注入提示词（genericagent/hermes 由各自 runtime 统一注入全部附件）。
    const runtimeInputText = (sessionAgent === 'genericagent' || sessionAgent === 'hermes' || sessionAgent === 'relay')
      ? baseRuntimeInputText
      : appendAttachmentPromptContext(baseRuntimeInputText, resolvedFiles);
    if (runtimeConsumesPreparedInput(sessionAgent)) {
      spawnSpec = buildSpawnSpecForAgent(sessionAgent, session, runtimeInputText, resolvedAttachments);
      if (spawnSpec?.error) {
        return rejectMessage(ws, { type: 'error', message: spawnSpec.error, sessionId: session.id });
      }
    }

    logReplyHistoryServer('runtime_window', {
      sessionId: session.id.slice(0, 8),
      agent: sessionAgent,
      mode: spawnSpec.mode || session.permissionMode || null,
      model: session.model || 'default',
      cwd: spawnSpec.cwd || session.cwd || null,
      hideInHistory: !!hideInHistory,
      shouldInjectCarryover,
      carryoverHistory: summarizeReplyHistoryMessages(carryoverHistory),
      fullHistory: summarizeReplyHistoryMessages(session.messages),
      runtimeInputLength: String(runtimeInputText || '').length,
      originalInputLength: String(textValue || '').length,
      usedThreadCarryover: !!threadCarryover,
      forcedThreadCarryover: !!effectiveForceThreadCarryover,
      threadResetReason: spawnSpec.threadReset?.reason || pendingThreadCarryover?.reason || null,
      resume: !!spawnSpec.resume,
      runtimeChannelKey: spawnSpec.channelKey || null,
      runtimeChannelDescriptor: spawnSpec.channelDescriptor || null,
      runtimeFingerprintPresent: !!spawnSpec.runtimeFingerprint,
      args: summarizeRuntimeArgs(spawnSpec.args),
    });

    const marker = peekPendingThreadCarryover(session);
    const expectedCarryover = JSON.stringify(!isSystemCommand && (!hideInHistory || forceThreadCarryover || marker?.reason === 'manual_retry') ? marker : null);
    // 仅消费本次输入实际处理的标记；压缩等指令不能冒充已注入历史。
    const acknowledgeCarryover = () => {
      try {
        const stored = loadSession(session.id);
        const pending = peekPendingThreadCarryover(stored);
        if (pending && JSON.stringify(pending) === expectedCarryover) {
          const current = structuredClone(stored);
          consumePendingThreadCarryover(current);
          saveSession(current);
        }
      } catch (error) {
        // 任务已经启动，状态落盘失败不能误触发启动失败收尾或杀死正在执行的进程。
        plog?.('ERROR', 'thread_carryover_ack_failed', { sessionId: session.id, message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : null });
        wsSend(ws, { type: 'error', sessionId: session.id, message: '任务已启动，但会话续接状态保存失败。' });
      }
    };

    // 错误示范：按有无图片另起 exec resume；回合结束并不代表线程写入锁已释放。
    // 图片与文字复用同一 app-server，启动故障不能自动切换到 exec。
    if (sessionAgent === 'codex'
      && (!isSystemCommand || normalizedText === '/compact')) {
      if (startCodexAppServerTurn(ws, session, spawnSpec, {
        text: runtimeInputText, clientMessageId, attachments: resolvedImages,
        ...(skills?.length ? { skills } : {}),
      }, acknowledgeCarryover)) return { accepted: true, sessionId: session.id };
      // exec 无法绑定同名技能的原生路径，禁止把已选择来源的请求降级成普通文字。
      if (skills?.length) {
        return rejectMessage(ws, { type: 'error', message: '当前发送通道无法指定技能，请稍后重试。', sessionId });
      }
    }

    if (sessionAgent === 'opencode' && deps.startOpenCodeTurn) {
      deps.startOpenCodeTurn(ws, session, spawnSpec, acknowledgeCarryover);
      return { accepted: true, sessionId: session.id };
    }

    if (sessionAgent === 'agy' && deps.startAgyTurn) {
      try {
        void deps.startAgyTurn(ws, session, { ...spawnSpec, cwd: spawnSpec.cwd }, runtimeInputText, acknowledgeCarryover, resolvedImages)
          .catch(error => plog?.('ERROR', 'agy_turn_finalize_failed', {
            sessionId: session.id, message: error instanceof Error ? error.message : String(error),
          }));
        return { accepted: true, sessionId: session.id };
      } catch (error) {
        return rejectMessage(ws, { type: 'error', sessionId: session.id,
          message: error instanceof Error ? error.message : '启动 Antigravity 任务失败' });
      }
    }

    let proc;
    try {
      fs.mkdirSync(runDir(session.id), { recursive: true });
      if (getSessionAgent(session) === 'claude' && resolvedImages.length > 0) {
        const content = [];
        if (runtimeInputText) content.push({ type: 'text', text: runtimeInputText });
        for (const attachment of resolvedImages) {
          const data = fs.readFileSync(attachment.path).toString('base64');
          content.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: attachment.mime,
              data,
            },
          });
        }
        fs.writeFileSync(path.join(runDir(session.id), 'input.txt'), `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`);
      } else if (getSessionAgent(session) === 'opencode') {
        fs.writeFileSync(path.join(runDir(session.id), 'input.txt'), '\n');
      } else if (getSessionAgent(session) === 'genericagent' || getSessionAgent(session) === 'hermes' || getSessionAgent(session) === 'relay') {
        fs.writeFileSync(path.join(runDir(session.id), 'input.txt'), spawnSpec.inputText || '');
      } else {
        fs.writeFileSync(path.join(runDir(session.id), 'input.txt'), runtimeInputText.endsWith('\n') ? runtimeInputText : `${runtimeInputText}\n`);
      }
      logReplyHistoryServer('input_written', {
        sessionId: session.id.slice(0, 8),
        agent: sessionAgent,
        inputPath: path.join(runDir(session.id), 'input.txt'),
        inputBytes: fs.statSync(path.join(runDir(session.id), 'input.txt')).size,
        runtimeInputLength: String(runtimeInputText || '').length,
        attachmentCount: resolvedAttachments.length,
        resume: !!spawnSpec.resume,
        args: summarizeRuntimeArgs(spawnSpec.args),
      });
      const inputFd = fs.openSync(path.join(runDir(session.id), 'input.txt'), 'r');
      const outputFd = fs.openSync(outputPath(session.id), 'w');
      const errorFd = fs.openSync(errorPath(session.id), 'w');
      proc = spawn(spawnSpec.command, spawnSpec.args, {
        env: spawnSpec.env,
        cwd: spawnSpec.cwd,
        shell: !!spawnSpec.useShell,
        stdio: [inputFd, outputFd, errorFd],
        detached: process.platform !== 'win32',
      });
      fs.closeSync(inputFd);
      fs.closeSync(outputFd);
      fs.closeSync(errorFd);
      try {
        fs.writeFileSync(pidPath(session.id), String(proc.pid || ''));
      } catch (error: unknown) {
        // PID 文件写入失败不影响当前进程，但会导致重启后无法恢复。
        plog?.('ERROR', 'process_pid_write_failed', {
          sessionId: session.id,
          path: pidPath(session.id),
          message: error instanceof Error ? error.message : String(error),
        });
      }
      proc.unref();
      // spawn 返回对象不代表启动成功（ENOENT 会异步 error）；以 spawn 事件作为确认。
      proc.once('spawn', acknowledgeCarryover);
      plog?.('INFO', 'process_spawn', {
        sessionId: session.id.slice(0, 8),
        pid: proc.pid || null,
        agent: getSessionAgent(session),
        mode: spawnSpec.mode,
        model: session.model || 'default',
        resume: !!spawnSpec.resume,
        threadResetReason: spawnSpec.threadReset?.reason || null,
        args: Array.isArray(spawnSpec.args) ? spawnSpec.args.join(' ') : '',
      });
    } catch (error) {
      plog?.('ERROR', 'process_spawn_fail', {
        sessionId: session.id.slice(0, 8),
        error: error?.message || String(error),
      });
      return rejectMessage(ws, { type: 'error', message: error?.message || '启动运行时失败', sessionId: session.id });
    }

    const entry = buildStreamingEntry(ws, session, spawnSpec, proc);
    collectLiveSessionViewers(session.id, entry);
    activeProcesses.set(session.id, entry);
    broadcastRunningSessionStart(session, entry);

    if (spawnSpec.warningMessage) {
      wsSend(ws, { type: 'system_message', message: spawnSpec.warningMessage, sessionId: session.id });
    }
    startOutputPolling(entry);

    proc.on('error', (error) => {
      plog?.('ERROR', 'process_spawn_fail', {
        sessionId: session.id.slice(0, 8),
        error: error?.message || String(error),
      });
      entry.lastError = error?.message || '运行时进程异常';
    });

    proc.on('close', (code, signal) => {
      let stderrText = '';
      try {
        stderrText = fs.readFileSync(entry.errorPath, 'utf8');
      } catch (error: unknown) {
        // stderr 文件缺失是预期路径；其他 IO 错误需要暴露。
        if ((error as any)?.code !== 'ENOENT') {
          plog?.('WARN', 'process_close_stderr_read_failed', {
            sessionId: entry.sessionId,
            code: (error as any)?.code || null,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
      finalizeProcess(entry, code, signal, stderrText);
    });
    return { accepted: true, sessionId: session.id };
  }

  /** 后台提交不占用浏览器当前的会话订阅。 */
  function submitDetached(msg: Record<string, any>, options: Parameters<typeof handleMessage>[2] = {}): MessageSubmissionResult {
    const viewer: ViewerLike = { sessionEventAcks: new Map() };
    try { return handleMessage(viewer, msg, { ...options, requireExistingSession: true }); }
    finally { detachSessionView(wsSessionMap, activeProcesses, viewer, msg.sessionId); }
  }

  /** 内部普通消息沿用同一业务入口，不创建浏览器连接，也不事后查询历史猜测结果。 */
  function submitMessage(msg: { sessionId: string; text: string; clientMessageId: string }): MessageSubmissionResult {
    return submitDetached(msg);
  }

  const checks = createSkillCheckQueue<string>(deps.skillMenu, deps.skillMenu?.settingsRevision);

  /** 网页发送与已绑定来源的压缩重放共用校验。重放不冒充新的用户消息。 */
  function handleCheckedMessage(ws: ViewerLike, msg: Record<string, any>, replay?: Parameters<typeof handleMessage>[2]) {
    const sessionId = String(msg.sessionId || '').trim();
    const initialView = wsSessionMap.get(ws);
    const reject = (message: string, persisted?: boolean) => {
      wsSend(ws, { type: 'error', ...(replay ? {} : { code: 'skill_rejected' }), message,
        sessionId: msg.sessionId, clientMessageId: msg.clientMessageId });
      return { accepted: false, persisted, reason: message };
    };
    return checks.run(sessionId, msg, (prepared, expectedSettingsRevision) => {
      // 用户在目录校验期间可能已切换会话，后台处理不应夺回订阅。
      const moved = wsSessionMap.get(ws) !== initialView || ws.readyState === 3;
      let submission;
      try {
        const options = { ...replay, requireExistingSession: true, prepared, expectedSettingsRevision };
        submission = moved ? submitDetached(msg, options) : handleMessage(ws, msg, options);
      } catch (error) {
        plog?.('ERROR', 'skill_submission_failed', { sessionId, error: String(error) });
        return reject('消息发送异常，请检查会话状态后重试。');
      }
      // 消息写入历史后仍可能被拒绝，唯一计次点为服务端受理。
      if (!replay && submission?.accepted === true) prepared?.recordAccepted();
      return submission;
    }, message => reject(message, false)) ?? handleMessage(ws, msg, replay);
  }

  return {
    handleMessage, submitMessage, handleCheckedMessage, cancelPendingSkillChecks: checks.cancel,
  };
}
