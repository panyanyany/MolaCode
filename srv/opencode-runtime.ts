// @ts-nocheck

import { sendAgentRuntimeMessage } from './runtime-message-sender.ts';
import { requestProcessStop } from './process-stop';
import { normalizeReasoningEffort } from '../src/shared/reasoning-effort';
import { describeUnavailableEffort } from './session-effort-fallback';

// 同一工具 + 同一输入连续重复到这个次数就判定为死循环；yolo 模式会让 opencode 自带的 doom_loop 直接放行。
// 导出给测试引用，避免阈值改动时测试里写死的字面量产生「伪失败」。
export const REPEAT_TOOL_LIMIT = 5;

function shouldUseShellForCommand(command) {
  if (process.platform !== 'win32') return false;
  const raw = String(command || '').trim();
  if (!raw) return false;
  const normalized = raw.replace(/^"+|"+$/g, '').toLowerCase();
  const hasPathSeparator = normalized.includes('\\') || normalized.includes('/');
  if (!hasPathSeparator) return true;
  return normalized.endsWith('.cmd') || normalized.endsWith('.bat') || normalized.endsWith('.ps1');
}

export function setupOpenCodeRuntime(deps) {
  const {
    processEnv,
    OPENCODE_PATH,
    wsSend,
    loadSession,
    saveSession,
    getRuntimeSessionState,
    getFallbackRuntimeSessionState,
    setRuntimeSessionState,
    getRuntimeSessionId,
    // 必传：校验已选档位在当前模型上是否真的会生效。
    getOpencodeEffortVariants,
    plog,
  } = deps;

  const CHILD_ENV_ALLOWLIST = new Set([
    'PATH', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'SHELL',
    'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'WINDIR',
    'APPDATA', 'LOCALAPPDATA', 'NO_COLOR', 'COLORTERM', 'TERM_PROGRAM',
    'TERM_PROGRAM_VERSION', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  ]);
  const CHILD_ENV_PREFIX_ALLOWLIST = ['LC_'];
  const MAX_TOOL_RESULT_LENGTH = 2000;
  const REPEAT_HALT_SIGKILL_GRACE_MS = 1200;

  function sanitizeChildEnv(extra = {}) {
    const env = {};
    for (const key of Object.keys(processEnv || {})) {
      if (CHILD_ENV_ALLOWLIST.has(key) || CHILD_ENV_PREFIX_ALLOWLIST.some((prefix) => key.startsWith(prefix))) {
        const value = processEnv[key];
        if (value !== undefined && value !== null) env[key] = String(value);
      }
    }
    delete env.OPENAI_API_KEY;
    delete env.OPENAI_BASE_URL;
    delete env.CC_WEB_PASSWORD;
    delete env.CLAUDECODE;
    delete env.CLAUDE_CODE;
    for (const [key, value] of Object.entries(extra || {})) {
      if (value === undefined || value === null) delete env[key];
      else env[key] = String(value);
    }
    return env;
  }

  function resolveWorkingDir(session) {
    return session?.cwd || processEnv.HOME || processEnv.USERPROFILE || process.cwd();
  }

  function truncateToolResult(text) {
    return String(text || '').slice(0, MAX_TOOL_RESULT_LENGTH);
  }

  function touchEntryAssistantTimes(entry, nowIso = new Date().toISOString()) {
    if (!entry) return;
    if (!entry.firstResponseAt) entry.firstResponseAt = nowIso;
    entry.lastAppendedAt = nowIso;
  }

  function appendEntryTextSegment(entry, text) {
    if (!entry || typeof text !== 'string' || !text) return;
    if (!Array.isArray(entry.segments)) entry.segments = [];
    const last = entry.segments[entry.segments.length - 1];
    if (last && last.type === 'text') {
      last.text = `${last.text || ''}${text}`;
      return;
    }
    entry.segments.push({ type: 'text', text });
  }

  function appendEntryToolSegment(entry, tool) {
    if (!entry || !tool?.id) return;
    if (!Array.isArray(entry.segments)) entry.segments = [];
    entry.segments.push({
      type: 'tool_call',
      id: tool.id,
      name: tool.name || 'Tool',
      input: tool.input !== undefined ? tool.input : null,
      result: tool.result !== undefined ? tool.result : undefined,
      kind: tool.kind || null,
      meta: tool.meta || null,
      done: !!tool.done,
    });
  }

  function updateEntryToolSegment(entry, toolUseId, updates = {}) {
    if (!entry || !toolUseId || !Array.isArray(entry.segments)) return;
    const segment = entry.segments.find((item) => item && item.type === 'tool_call' && item.id === toolUseId);
    if (!segment) return;
    Object.assign(segment, updates);
  }

  function opencodeRuntimeFingerprint() {
    return JSON.stringify({ mode: 'local', kind: 'opencode' });
  }

  function buildOpenCodeSpawnSpec(session, options = {}) {
    const currentState = typeof getRuntimeSessionState === 'function'
      ? getRuntimeSessionState(session, { agent: 'opencode' })
      : null;
    const fallbackState = typeof getFallbackRuntimeSessionState === 'function'
      ? getFallbackRuntimeSessionState(session, {
          agent: 'opencode',
          excludeChannelKey: currentState?.key || null,
        })
      : null;
    const runtimeId = currentState?.entry?.runtimeId || fallbackState?.entry?.runtimeId || getRuntimeSessionId(session, { agent: 'opencode' }) || null;
    const args = ['serve', '--hostname', '127.0.0.1', '--port', '0'];

    // 思考强度直接透传为 HTTP variant，不做档位映射；Default(null) 不传字段，交给 opencode/模型默认。
    // 错误示范：这里直接下发未经校验的 variant。opencode 对不存在的变体是静默忽略，
    // 用户删掉 opencode.json 的 variants 后仍会显示 Max，实际跑的却是默认档，且没有任何报错。
    // 校验与提示文案来自共享规则，避免与保存/换模型两处措辞分叉。
    const effortError = describeUnavailableEffort(session, 'opencode', getOpencodeEffortVariants);
    if (effortError) return { error: effortError };
    const reasoningEffort = normalizeReasoningEffort(session?.reasoningEffort, 'opencode');

    const inputText = String(options.inputText || '').trim();

    return {
      command: OPENCODE_PATH,
      opencodeInput: { text: inputText, attachments: options.attachments || [], runtimeId, variant: reasoningEffort || null, model: session.model || null },
      args,
      env: sanitizeChildEnv(),
      cwd: resolveWorkingDir(session),
      parser: 'opencode',
      mode: session?.permissionMode || 'yolo',
      resume: !!runtimeId,
      runtimeFingerprint: opencodeRuntimeFingerprint(),
      channelKey: currentState?.key || null,
      channelDescriptor: currentState?.descriptor || null,
      warningMessage: !currentState?.entry?.runtimeId && fallbackState?.entry?.runtimeId ? '已续接之前的 OpenCode 会话。' : null,
      threadReset: null,
      useShell: shouldUseShellForCommand(OPENCODE_PATH),
    };
  }

  function normalizeToolCall(part) {
    const toolState = part?.state || {};
    const input = toolState.input ?? null;
    // 错误状态下 opencode 把文本放在 state.error、state.output 为 null。
    // 错误示范：只读 state.output——被权限拒绝或执行失败的调用会在界面上变成空白，用户和模型都拿不到原因。
    const rawResult = toolState.output ?? toolState.error ?? null;
    return {
      id: String(part?.callID || part?.id || ''),
      name: String(part?.tool || 'Tool'),
      input,
      result: rawResult == null ? '' : truncateToolResult(typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult)),
      kind: 'opencode_tool',
      meta: {
        status: toolState.status || null,
        title: toolState.title || '',
        metadata: toolState.metadata || null,
      },
      // opencode 的 ToolState 只有 completed / error 两种终态（pending / running 之后必进其一）。
      // 错误示范：只认 completed——被权限拒绝的 task 会一直转圈，还会被空闲看门狗当成「仍在等子代理」。
      done: ['completed', 'error'].includes(String(toolState.status || '').toLowerCase()),
    };
  }

  /** 同一工具 + 同一输入的指纹。input 来自 JSON.parse，不存在循环引用/BigInt，序列化不会抛错。 */
  function buildToolSignature(tool) {
    return `${tool?.name || 'Tool'}\u0000${JSON.stringify(tool?.input ?? null)}`;
  }

  /**
   * 统计「连续同一指纹」的出现次数；中间插入任何其它调用都会重置。
   * 错误示范：统计总次数而不是连续次数——「改一次代码 → 跑一次同一条测试」的正常来回会被误判成死循环。
   */
  function registerToolRepeat(entry, tool) {
    const signature = buildToolSignature(tool);
    if (!entry.toolRepeatGuard || typeof entry.toolRepeatGuard !== 'object') {
      entry.toolRepeatGuard = { signature: '', count: 0 };
    }
    const guard = entry.toolRepeatGuard;
    guard.count = guard.signature === signature ? Number(guard.count || 0) + 1 : 1;
    guard.signature = signature;
    return guard.count;
  }

  /** 命中重复看门狗：先把原因写进本次回复，再终止进程，避免出现「静默停止」。 */
  function haltRepeatedToolLoop(entry, sessionId, tool, count) {
    entry.repeatLoopHalted = true;
    const commandPreview = truncateToolResult(
      typeof tool?.input?.command === 'string' ? tool.input.command : JSON.stringify(tool?.input ?? ''),
    ).slice(0, 160);
    const message = `⚠️ 检测到同一工具调用连续重复 ${count} 次（${tool?.name || 'Tool'}），已自动停止任务。重复的命令：${commandPreview}`;
    try {
      plog?.('WARN', 'opencode_repeat_tool_loop_halted', {
        sessionId,
        tool: tool?.name || null,
        count,
        commandPreview,
      });
      entry.fullText += `\n\n${message}`;
      appendEntryTextSegment(entry, `\n\n${message}`);
      // 原地写入重复工具终止提示时推进 streamSeq，避免后续快照对账误判内容未变。
      entry.bumpStreamSeq?.();
      wsSend(entry.ws, { type: 'system_message', sessionId, message });
      // 终止策略与用户点「停止」共用同一实现；不要再在这里手写 SIGTERM/升级判定。
      requestProcessStop(entry, {
        sessionId,
        reason: 'repeat_tool_loop',
        graceMs: REPEAT_HALT_SIGKILL_GRACE_MS,
        plog,
        logEventPrefix: 'opencode_repeat_halt',
      });
    } catch (error) {
      plog?.('ERROR', 'opencode_repeat_tool_loop_halt_failed', {
        sessionId,
        message: error instanceof Error ? error.message : String(error || 'unknown error'),
      });
    }
  }

  function persistRuntimeSessionId(entry, sessionId, nativeId) {
    if (!entry || !sessionId || !nativeId || entry.persistedOpenCodeSessionId === nativeId) return;
    const session = loadSession(sessionId);
    if (!session) return;
    if (typeof setRuntimeSessionState === 'function') {
      setRuntimeSessionState(session, {
        runtimeId: nativeId,
        runtimeFingerprint: entry.opencodeRuntimeFingerprint || null,
        channelDescriptor: entry.runtimeChannelDescriptor || null,
      }, {
        agent: 'opencode',
        channelKey: entry.runtimeChannelKey || null,
        channelDescriptor: entry.runtimeChannelDescriptor || null,
      });
    }
    saveSession(session);
    entry.persistedOpenCodeSessionId = nativeId;
  }

  function stageUsage(entry, sessionId, tokens, cost) {
    if (tokens) {
      entry.pendingOpenCodeUsage = {
        inputTokens: Number(tokens.input || 0),
        cachedInputTokens: Number(tokens?.cache?.read || 0),
        outputTokens: Number(tokens.output || 0),
      };
      entry.lastUsage = entry.pendingOpenCodeUsage;
      const session = loadSession(sessionId);
      const totalUsage = {
        inputTokens: Number(session?.totalUsage?.inputTokens || 0) + entry.pendingOpenCodeUsage.inputTokens,
        cachedInputTokens: Number(session?.totalUsage?.cachedInputTokens || 0) + entry.pendingOpenCodeUsage.cachedInputTokens,
        outputTokens: Number(session?.totalUsage?.outputTokens || 0) + entry.pendingOpenCodeUsage.outputTokens,
      };
      wsSend(entry.ws, { type: 'usage', sessionId, totalUsage });
    }
    if (typeof cost === 'number' && Number.isFinite(cost)) {
      entry.pendingOpenCodeCost = cost;
      entry.lastCost = cost;
      const session = loadSession(sessionId);
      wsSend(entry.ws, { type: 'cost', sessionId, costUsd: Number(session?.totalCost || 0) + cost });
    }
  }

  function processOpenCodeEvent(entry, event, sessionId, options = {}) {
    if (!event || typeof event !== 'object') return;
    const nativeId = String(event.sessionID || '').trim();
    if (nativeId) {
      entry.opencodeRuntimeSessionId = nativeId;
      persistRuntimeSessionId(entry, sessionId, nativeId);
    }

    if (event.type === 'text') {
      const text = String(event.part?.text || '');
      if (!text) return;
      touchEntryAssistantTimes(entry);
      entry.fullText += text;
      appendEntryTextSegment(entry, text);
      sendAgentRuntimeMessage(entry, sessionId, { type: 'text_delta', sessionId, text }, (socket, payload) => wsSend(socket, payload));
      return;
    }

    if (event.type === 'tool_use') {
      const tool = normalizeToolCall(event.part);
      if (!tool.id) return;
      const existing = entry.toolCalls.find((item) => item.id === tool.id);
      if (!existing) {
        const repeatCount = registerToolRepeat(entry, tool);
        // 恢复运行时会重放 output.jsonl 里的历史事件：只恢复计数，不在这里终止进程，
        // 否则重启会把「重启前就有的历史重复」当成实时判定，误杀刚恢复的存活进程或在已结束的会话里补一条假停止记录。
        if (!options.replay && repeatCount >= REPEAT_TOOL_LIMIT && !entry.repeatLoopHalted) {
          haltRepeatedToolLoop(entry, sessionId, tool, repeatCount);
          return;
        }
        entry.toolCalls.push(tool);
        appendEntryToolSegment(entry, tool);
        sendAgentRuntimeMessage(entry, sessionId, {
          type: 'tool_start',
          sessionId,
          name: tool.name,
          toolUseId: tool.id,
          input: tool.input,
          kind: tool.kind,
          meta: tool.meta,
        }, (socket, payload) => wsSend(socket, payload));
      }
      if (tool.done) {
        const target = existing || tool;
        target.done = true;
        target.result = tool.result;
        updateEntryToolSegment(entry, tool.id, {
          done: true,
          result: tool.result,
          kind: tool.kind,
          meta: tool.meta,
        });
        sendAgentRuntimeMessage(entry, sessionId, {
          type: 'tool_end',
          sessionId,
          toolUseId: tool.id,
          result: tool.result,
          kind: tool.kind,
          meta: tool.meta,
        }, (socket, payload) => wsSend(socket, payload));
      }
      return;
    }

    if (event.type === 'step_finish') {
      const stepReason = String(event.part?.reason || '');
      if (stepReason === 'error') {
        // provider 拒绝/限流时，整条流里不会有任何 text 或 tool 事件，只有 step_finish.reason=error。
        // 错误示范：这里只 stageUsage，会把「模型请求失败」投影成「发了消息没有回复」；失败结论交给 finalize 兜底输出。
        entry.opencodeStepError = '模型请求失败，本轮没有产生任何输出（常见原因：额度或速率限制、鉴权失效、模型不可用）。';
        plog?.('WARN', 'opencode_step_error', {
          sessionId,
          nativeSessionId: event.sessionID || null,
        });
      }
      stageUsage(entry, sessionId, event.part?.tokens || null, Number(event.part?.cost));
      return;
    }

    if (event.type === 'error') {
      entry.lastError = event.error?.data?.message || event.error?.message || event.message || 'OpenCode 任务失败';
    }
  }

  return {
    buildOpenCodeSpawnSpec,
    processOpenCodeEvent,
  };
}
