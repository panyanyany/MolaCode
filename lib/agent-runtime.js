const { maybeAppendCodexRuntimeAuditTool } = require('./runtime-audit-tools.js');
const { truncateObj } = require('./runtime-truncate.js');
const { isCodexUserMessageItem } = require('./codex-item-types.js');
const { projectCodexText } = require('./codex-text-projection.js');
const fs = require('node:fs');
const path = require('node:path');

function shouldUseShellForCommand(command) {
  if (process.platform !== 'win32') return false;
  const raw = String(command || '').trim();
  if (!raw) return false;
  const normalized = raw.replace(/^"+|"+$/g, '').toLowerCase();
  const hasPathSeparator = normalized.includes('\\') || normalized.includes('/');
  if (!hasPathSeparator) return true;
  return normalized.endsWith('.cmd') || normalized.endsWith('.bat') || normalized.endsWith('.ps1');
}

function createAgentRuntime(deps) {
  const {
    plog,
    processEnv,
    CLAUDE_PATH,
    CODEX_PATH,
    MODEL_MAP,
    loadModelConfig,
    applyCustomTemplateToSettings,
    getClaudeRuntimeFingerprint,
    resolveClaudeProviderEnv,
    getCodexRuntimeFingerprint,
    resolveCodexNativeProviderEnv,
    wsSend,
    sanitizeToolInput,
    loadSession,
    saveSession,
    getRuntimeSessionState,
    getFallbackRuntimeSessionState,
    setRuntimeSessionState,
    setRuntimeSessionId,
    getRuntimeSessionId,
    runtimeFingerprintsCompatible,
    resolveCodexSessionRuntimeSource,
    codexRuntimeSourceSignature,
    getProviderDirectory,
  } = deps;

  const CHILD_ENV_ALLOWLIST = new Set([
    'PATH',
    'HOME',
    'USERPROFILE',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TERM',
    'SHELL',
    'TMPDIR',
    'TMP',
    'TEMP',
    'SYSTEMROOT',
    'COMSPEC',
    'PATHEXT',
    'WINDIR',
    'APPDATA',
    'LOCALAPPDATA',
    'NO_COLOR',
    'COLORTERM',
    'TERM_PROGRAM',
    'TERM_PROGRAM_VERSION',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
  ]);
  const CHILD_ENV_PREFIX_ALLOWLIST = ['LC_'];
  const MAX_TOOL_RESULT_LENGTH = 2000;

  function sanitizeChildEnv(extra = {}) {
    const env = {};
    for (const key of Object.keys(processEnv || {})) {
      if (CHILD_ENV_ALLOWLIST.has(key) || CHILD_ENV_PREFIX_ALLOWLIST.some((prefix) => key.startsWith(prefix))) {
        const value = processEnv[key];
        if (value !== undefined && value !== null) env[key] = String(value);
      }
    }

    // Explicitly remove known sensitive prefixes/keys even if inherited by platform env.
    for (const key of Object.keys(env)) {
      if (key.startsWith('ANTHROPIC_')) delete env[key];
      if (key === 'OPENAI_API_KEY' || key === 'OPENAI_BASE_URL') delete env[key];
    }
    delete env.CC_WEB_PASSWORD;
    delete env.CLAUDECODE;
    delete env.CLAUDE_CODE;

    for (const [key, value] of Object.entries(extra || {})) {
      if (value === undefined || value === null) {
        delete env[key];
      } else {
        env[key] = String(value);
      }
    }
    return env;
  }

  function resolveWorkingDir(session) {
    return session.cwd || processEnv.HOME || processEnv.USERPROFILE || process.cwd();
  }

  function truncateToolResult(text) {
    return String(text || '').slice(0, MAX_TOOL_RESULT_LENGTH);
  }

  function buildThreadResetMeta(agent, reason, previousRuntimeId) {
    return {
      agent,
      reason,
      previousRuntimeId: previousRuntimeId || null,
    };
  }

  function codexRuntimeStorageScope(descriptor) {
    const mode = String(descriptor?.mode || 'local').trim().toLowerCase();
    if (!mode || mode === 'error') return null;
    if (mode === 'local') return 'local';
    if (mode === 'legacy') {
      const hint = String(descriptor?.runtimeFingerprintHint || '').trim();
      if (!hint) return null;
      if (hint.toLowerCase() === 'local') return 'local';
      return /"mode"\s*:\s*"local"/.test(hint) ? 'local' : 'managed';
    }
    return 'managed';
  }

  function canStickyResumeFallback(agent, currentState, fallbackState) {
    if (!fallbackState?.entry?.runtimeId) return false;
    if (agent !== 'codex') return true;
    const currentScope = codexRuntimeStorageScope(currentState?.descriptor || null);
    const fallbackScope = codexRuntimeStorageScope(fallbackState?.descriptor || null);
    if (!currentScope || !fallbackScope) return false;
    return currentScope === fallbackScope;
  }

  function selectRuntimeResumeState(agent, currentState, fallbackState) {
    if (currentState?.entry?.runtimeId) {
      return {
        state: currentState,
        fromFallback: false,
        blockedByStorageBoundary: false,
      };
    }
    if (canStickyResumeFallback(agent, currentState, fallbackState)) {
      return {
        state: fallbackState,
        fromFallback: true,
        blockedByStorageBoundary: false,
      };
    }
    return {
      state: currentState,
      fromFallback: false,
      blockedByStorageBoundary: !!(fallbackState?.entry?.runtimeId && agent === 'codex'),
    };
  }

  function buildClaudeSpawnSpec(session, options = {}) {
    const hasAttachments = Array.isArray(options.attachments) && options.attachments.length > 0;
    const modelCfg = loadModelConfig();
    // 会话级 Provider：把原生 provider 目录里的中转站投影成 Anthropic 环境变量，
    // 只作用于本会话的 claude 子进程，不改写全局 ~/.claude/settings.json。
    const claudeProviderOverride = String(session?.claudeProviderOverride || '').trim();
    const providerResolution = claudeProviderOverride && typeof resolveClaudeProviderEnv === 'function'
      ? resolveClaudeProviderEnv(claudeProviderOverride)
      : null;
    if (providerResolution?.error) return { error: providerResolution.error };
    const runtimeFingerprint = typeof getClaudeRuntimeFingerprint === 'function'
      ? getClaudeRuntimeFingerprint(modelCfg)
      : null;
    const currentState = typeof getRuntimeSessionState === 'function'
      ? getRuntimeSessionState(session, { agent: 'claude', modelConfig: modelCfg })
      : null;
    let runtimeId = currentState?.entry?.runtimeId || getRuntimeSessionId(session);
    const previousRuntimeId = runtimeId;
    const fallbackState = typeof getFallbackRuntimeSessionState === 'function'
      ? getFallbackRuntimeSessionState(session, {
          agent: 'claude',
          modelConfig: modelCfg,
          excludeChannelKey: currentState?.key || null,
        })
      : null;
    let warningMessage = null;
    let threadReset = null;
    const savedFingerprint = String(currentState?.entry?.runtimeFingerprint || '').trim();
    const shouldResetChangedThread = !!runtimeId
      && !!savedFingerprint
      && !!runtimeFingerprint
      && !(typeof runtimeFingerprintsCompatible === 'function'
        ? runtimeFingerprintsCompatible('claude', savedFingerprint, runtimeFingerprint)
        : savedFingerprint === runtimeFingerprint);
    const resumeSelection = selectRuntimeResumeState('claude', currentState, fallbackState);
    if (!runtimeId && resumeSelection.state?.entry?.runtimeId) {
      runtimeId = resumeSelection.state.entry.runtimeId;
    }
    if (shouldResetChangedThread) {
      warningMessage = '已原生续接之前的线程，完整上下文仍然有效。';
    } else if (!previousRuntimeId && resumeSelection.fromFallback) {
      warningMessage = '已原生续接之前的线程，完整上下文仍然有效。';
    }
    if (threadReset) {
      runtimeId = null;
    }

    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (hasAttachments) args.push('--input-format', 'stream-json');
    const permMode = session.permissionMode || 'yolo';
    switch (permMode) {
      case 'yolo':
        args.push('--permission-mode', 'bypassPermissions');
        break;
      case 'plan':
        args.push('--permission-mode', 'plan');
        break;
      case 'default':
        break;
    }
    if (runtimeId) {
      args.push('--resume', runtimeId);
    }
    if (session.model) {
      args.push('--model', session.model);
    }

    const env = sanitizeChildEnv(providerResolution?.env || {});
    // Claude Code 的 settings.json `env` 优先于进程环境变量，光注入 ANTHROPIC_* 压不过用户配置。
    // --settings 是命令行参数层，优先级更高；写成 0600 文件而不是内联 JSON，避免 token 出现在 argv/ps 里。
    const providerEnvKeys = Object.keys(providerResolution?.env || {});
    if (options.providerSettingsPath && providerEnvKeys.length > 0) {
      // 必须是绝对路径：claude 子进程在会话 cwd 下运行，相对路径会被解析到会话目录而不是 run 目录。
      const providerSettingsPath = path.resolve(options.providerSettingsPath);
      fs.mkdirSync(path.dirname(providerSettingsPath), { recursive: true });
      fs.writeFileSync(
        providerSettingsPath,
        JSON.stringify({ env: providerResolution.env }),
        { mode: 0o600 },
      );
      args.push('--settings', providerSettingsPath);
    }

    // 会话级 Provider 优先于全局模板：两者同时生效会把全局配置覆盖成本会话的中转站。
    if (!claudeProviderOverride && modelCfg.mode === 'custom' && modelCfg.activeTemplate) {
      const tpl = (modelCfg.templates || []).find((t) => t.name === modelCfg.activeTemplate);
      if (tpl) applyCustomTemplateToSettings(tpl);
    }

    return {
      command: CLAUDE_PATH,
      args,
      env,
      cwd: resolveWorkingDir(session),
      parser: 'claude',
      mode: permMode,
      resume: !!runtimeId,
      runtimeFingerprint,
      channelKey: currentState?.key || null,
      channelDescriptor: currentState?.descriptor || null,
      warningMessage,
      threadReset,
      useShell: shouldUseShellForCommand(CLAUDE_PATH),
    };
  }

  function buildCodexSpawnSpec(session, options = {}) {
    if (typeof resolveCodexSessionRuntimeSource !== 'function') {
      throw new Error('Agent runtime dependency missing: resolveCodexSessionRuntimeSource');
    }
    if (typeof getProviderDirectory !== 'function') {
      throw new Error('Agent runtime dependency missing: getProviderDirectory');
    }
    if (typeof codexRuntimeSourceSignature !== 'function') {
      throw new Error('Agent runtime dependency missing: codexRuntimeSourceSignature');
    }

    // 全局「Codex 渠道」已移除：会话覆盖优先，没有覆盖一律走本机默认（local）。
    const codexRuntimeResolution = resolveCodexSessionRuntimeSource(session, getProviderDirectory());
    if (codexRuntimeResolution && typeof codexRuntimeResolution === 'object' && 'error' in codexRuntimeResolution) {
      return codexRuntimeResolution;
    }
    const codexRuntimeSource = codexRuntimeResolution;
    const selectedProvider = codexRuntimeSource.mode === 'native_provider'
      ? String(codexRuntimeSource.provider || '').trim()
      : '';
    // 会话级原生 Provider 覆盖必须同步改变 fingerprint/env/args，避免沿用本机默认的进程状态。
    const runtimeFingerprint = typeof getCodexRuntimeFingerprint === 'function'
      ? getCodexRuntimeFingerprint(codexRuntimeSource)
      : null;
    const currentState = typeof getRuntimeSessionState === 'function'
      ? getRuntimeSessionState(session, { agent: 'codex', codexConfig: codexRuntimeSource })
      : null;
    let runtimeId = currentState?.entry?.runtimeId || getRuntimeSessionId(session);
    const previousRuntimeId = runtimeId;
    const fallbackState = typeof getFallbackRuntimeSessionState === 'function'
      ? getFallbackRuntimeSessionState(session, {
          agent: 'codex',
          codexConfig: codexRuntimeSource,
          excludeChannelKey: currentState?.key || null,
        })
      : null;
    let warningMessage = null;
    let threadReset = null;
    const savedFingerprint = String(currentState?.entry?.runtimeFingerprint || '').trim();
    const shouldResetChangedThread = !!runtimeId
      && !!savedFingerprint
      && !!runtimeFingerprint
      && !(typeof runtimeFingerprintsCompatible === 'function'
        ? runtimeFingerprintsCompatible('codex', savedFingerprint, runtimeFingerprint)
        : savedFingerprint === runtimeFingerprint);
    const resumeSelection = selectRuntimeResumeState('codex', currentState, fallbackState);
    if (!runtimeId && resumeSelection.state?.entry?.runtimeId) {
      runtimeId = resumeSelection.state.entry.runtimeId;
    }
    if (shouldResetChangedThread) {
      threadReset = buildThreadResetMeta(
        'codex',
        currentState?.descriptor?.mode === 'legacy' ? 'legacy_runtime' : 'channel_changed',
        runtimeId,
      );
      warningMessage = '无法原生续接旧线程，已新开线程并补充历史摘要。';
    } else if (!previousRuntimeId && resumeSelection.fromFallback) {
      warningMessage = '已原生续接之前的线程，完整上下文仍然有效。';
    } else if (!runtimeId && resumeSelection.blockedByStorageBoundary && fallbackState?.entry?.runtimeId) {
      runtimeId = fallbackState.entry.runtimeId;
      threadReset = buildThreadResetMeta('codex', 'channel_changed', runtimeId);
      warningMessage = '无法原生续接旧线程，已新开线程并补充历史摘要。';
    }
    if (threadReset) {
      runtimeId = null;
    }
    const args = ['exec'];
    if (runtimeId) args.push('resume');
    args.push('--json', '--skip-git-repo-check');
    const quoted = (value) => JSON.stringify(String(value || ''));
    if (selectedProvider) {
      // 会话级原生 provider 只覆盖选择项，其余 base_url/env_key 等继续由 Codex 读取 ~/.codex/config.toml。
      args.push('-c', `model_provider=${quoted(selectedProvider)}`);
    }

    const permMode = session.permissionMode || 'yolo';
    switch (permMode) {
      case 'yolo':
        args.push('--dangerously-bypass-approvals-and-sandbox');
        break;
      case 'plan':
        args.push('-s', 'read-only');
        break;
      case 'default':
      default:
        args.push('--full-auto');
        break;
    }

    if (session.model) args.push('--model', session.model);
    if (Array.isArray(options.attachments)) {
      for (const attachment of options.attachments) {
        if (attachment?.path) args.push('--image', attachment.path);
      }
    }
    if (runtimeId) {
      args.push(runtimeId, '-');
    } else {
      if (session.cwd) args.push('-C', session.cwd);
      args.push('-');
    }

    const envOverrides = {};
    const nativeProviderEnv = typeof resolveCodexNativeProviderEnv === 'function'
      ? resolveCodexNativeProviderEnv(codexRuntimeSource)
      : null;
    const envKey = String(nativeProviderEnv?.envKey || '').trim();
    if (envKey && Object.prototype.hasOwnProperty.call(processEnv || {}, envKey)) {
      // 原生 provider 的密钥仍由 Codex env_key 管理；这里只定向透传当前 provider 需要的变量。
      envOverrides[envKey] = processEnv[envKey];
    } else if (envKey && typeof plog === 'function') {
      plog('INFO', 'codex_native_provider_env_missing', {
        provider: nativeProviderEnv?.provider || null,
        envKey,
      });
    }
    const env = sanitizeChildEnv(envOverrides);
    const appServerArgs = ['app-server', '--listen', 'stdio://'];
    if (selectedProvider) {
      appServerArgs.push('-c', `model_provider=${quoted(selectedProvider)}`);
    }

    return {
      command: CODEX_PATH,
      args,
      env,
      appServerArgs,
      cwd: resolveWorkingDir(session),
      parser: 'codex',
      mode: permMode,
      resume: !!runtimeId,
      runtimeFingerprint,
      providerSignature: codexRuntimeSourceSignature(codexRuntimeSource),
      channelKey: currentState?.key || null,
      channelDescriptor: currentState?.descriptor || null,
      warningMessage,
      threadReset,
      useShell: shouldUseShellForCommand(CODEX_PATH),
    };
  }

  function codexToolName(item) {
    switch (item?.type) {
      case 'command_execution':
        return 'CommandExecution';
      case 'mcp_tool_call':
        return 'McpToolCall';
      case 'file_change':
        return 'FileChange';
      case 'reasoning':
        return 'Reasoning';
      default:
        return item?.type || 'CodexItem';
    }
  }

  function codexToolInput(item) {
    if (!item) return null;
    if (item.type === 'imageGeneration' || item.type === 'image_generation') return { status: item.status };
    if (item.type === 'command_execution') {
      return { command: truncateObj(item.command || '', 500) };
    }
    return truncateObj(item, 500);
  }

  function codexToolMeta(item) {
    if (!item) return null;
    switch (item.type) {
      case 'command_execution':
        return {
          kind: 'command_execution',
          title: 'Shell Command',
          subtitle: item.command || '',
          exitCode: typeof item.exit_code === 'number' ? item.exit_code : null,
          status: item.status || null,
        };
      case 'mcp_tool_call':
        return {
          kind: 'mcp_tool_call',
          title: 'MCP Tool',
          subtitle: item.tool_name || item.name || item.server_name || '',
          status: item.status || null,
        };
      case 'file_change':
        return {
          kind: 'file_change',
          title: 'File Change',
          subtitle: item.path || item.file_path || '',
          status: item.status || null,
        };
      case 'reasoning':
        return {
          kind: 'reasoning',
          title: 'Reasoning',
          subtitle: typeof item.text === 'string' ? item.text.slice(0, 120) : '',
          status: item.status || null,
        };
      default:
        return {
          kind: item.type || 'codex_item',
          title: codexToolName(item),
          subtitle: '',
          status: item.status || null,
        };
    }
  }

  function codexToolResult(item) {
    if (!item) return '';
    if (typeof item.aggregated_output === 'string' && item.aggregated_output) return item.aggregated_output;
    if (typeof item.text === 'string' && item.text) return item.text;
    return JSON.stringify(truncateObj(item, 1200));
  }

  /** 生图产物必须在普通日志截断之前落盘；错误示范：truncateObj(item) 会永久丢掉 base64 正文。 */
  function codexImageResult(item, sessionId, tool) {
    if (item.status !== 'completed' || !item.result) {
      tool.meta.status = 'failed';
      return JSON.stringify({ imageError: String(item.failure?.message || item.failure || '生图未返回图片').slice(0, 500) });
    }
    try {
      return JSON.stringify({ imageUrl: deps.saveGeneratedImage(sessionId, item.id, item.result) });
    } catch (error) {
      plog?.('ERROR', 'codex_generated_image_save_failed', { sessionId, toolId: item.id, message: error.message, stack: error.stack });
      tool.meta.status = 'failed';
      return JSON.stringify({ imageError: '生成图片保存失败，请检查服务端日志' });
    }
  }

  function formatCodexItemErrorMessage(item) {
    const raw = String(item?.message || '').trim();
    if (!raw) return '';
    const metadataMatch = raw.match(/Model metadata for `([^`]+)` not found/i);
    if (metadataMatch) {
      return `Codex 提示：模型 ${metadataMatch[1]} 缺少内置元数据，已改用回退元数据继续执行。通常仍能正常回复，但模型能力识别可能不够准确。`;
    }
    return `Codex 提示：${raw}`;
  }

  function appendEntryTextSegment(entry, text, separate = false) {
    if (!entry || typeof text !== 'string' || !text) return;
    if (!Array.isArray(entry.segments)) entry.segments = [];
    const last = entry.segments[entry.segments.length - 1];
    if (!separate && last && last.type === 'text') {
      last.text = `${last.text || ''}${text}`;
      return;
    }
    entry.segments.push({ type: 'text', text, ...(separate ? { format: 'user-input-failure' } : {}) });
  }

  function appendEntryToolSegment(entry, tool) {
    if (!entry || !tool || !tool.id) return;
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

  function ensureCodexToolCall(entry, item, options = {}) {
    let tc = entry.toolCalls.find((t) => t.id === item.id);
    if (tc) {
      tc.name = codexToolName(item);
      tc.kind = item.type || tc.kind || null;
      tc.meta = codexToolMeta(item) || tc.meta || null;
      if (tc.input == null) tc.input = codexToolInput(item);
      updateEntryToolSegment(entry, item.id, {
        name: tc.name,
        input: tc.input,
        kind: tc.kind,
        meta: tc.meta,
      });
      // 无独立增量事件的字段补全推进 streamSeq；item.completed 紧随 tool_end 时跳过前置自增避免双跳号。
      if (!options.skipBump && typeof entry.bumpStreamSeq === 'function') entry.bumpStreamSeq();
      return tc;
    }
    tc = {
      name: codexToolName(item),
      id: item.id,
      kind: item.type || null,
      meta: codexToolMeta(item),
      input: codexToolInput(item),
      done: false,
    };
    entry.toolCalls.push(tc);
    appendEntryToolSegment(entry, tc);
    sendRuntimeMessage(entry, entry.sessionId, {
      type: 'tool_start',
      sessionId: entry.sessionId,
      name: tc.name,
      toolUseId: item.id,
      input: tc.input,
      kind: tc.kind,
      meta: tc.meta,
    });
    return tc;
  }

  function stageClaudeSessionState(entry, updates = {}) {
    if (!entry) return;
    if (updates.sessionId) entry.claudeRuntimeSessionId = updates.sessionId;
    if (typeof updates.costDelta === 'number') {
      entry.claudePendingCostDelta = (entry.claudePendingCostDelta || 0) + updates.costDelta;
      entry.claudeSessionTotalCost = (entry.claudeSessionTotalCost || 0) + updates.costDelta;
    }
    if (typeof updates.costTotal === 'number' && Number.isFinite(updates.costTotal)) {
      entry.claudePendingCostTotal = updates.costTotal;
      entry.claudeSessionTotalCost = updates.costTotal;
    }
  }

  function persistClaudeSessionState(entry, sessionId) {
    if (!entry) return null;
    const pendingSessionId = entry.claudeRuntimeSessionId || null;
    const pendingCostDelta = entry.claudePendingCostDelta || 0;
    const pendingCostTotal = Number.isFinite(entry.claudePendingCostTotal) ? entry.claudePendingCostTotal : null;
    const needsSessionIdPersist = pendingSessionId && pendingSessionId !== entry.persistedClaudeSessionId;
    if (!needsSessionIdPersist && !pendingCostDelta && pendingCostTotal === null) return null;

    const session = loadSession(sessionId);
    if (!session) return null;

    if (pendingSessionId) {
      if (typeof setRuntimeSessionState === 'function') {
        setRuntimeSessionState(session, {
          runtimeId: pendingSessionId,
          runtimeFingerprint: entry.claudeRuntimeFingerprint || null,
          channelDescriptor: entry.runtimeChannelDescriptor || null,
        }, {
          agent: 'claude',
          channelKey: entry.runtimeChannelKey || null,
          channelDescriptor: entry.runtimeChannelDescriptor || null,
        });
      } else {
        session.claudeSessionId = pendingSessionId;
        session.claudeRuntimeFingerprint = entry.claudeRuntimeFingerprint || session.claudeRuntimeFingerprint || null;
      }
      entry.persistedClaudeSessionId = pendingSessionId;
    }
    if (pendingCostDelta) {
      session.totalCost = (session.totalCost || 0) + pendingCostDelta;
      entry.claudePendingCostDelta = 0;
    }
    if (pendingCostTotal !== null) {
      const currentTotal = Number(session.totalCost) || 0;
      session.totalCost = Math.max(currentTotal, pendingCostTotal);
      entry.claudePendingCostTotal = null;
    }
    entry.claudeSessionTotalCost = session.totalCost || 0;
    saveSession(session);
    return session;
  }

  function touchEntryAssistantTimes(entry, nowIso = new Date().toISOString()) {
    if (!entry) return;
    if (!entry.firstResponseAt) entry.firstResponseAt = nowIso;
    entry.lastAppendedAt = nowIso;
  }

  // 纯路由：身份补齐只在 process-runner.ts 注入的 entry.sendRuntimeMessage 中实现。
  // 旧 entry 无 helper 时透传原始消息，不能伪造身份字段。
  function sendRuntimeMessage(entry, sessionId, message) {
    if (typeof entry?.sendRuntimeMessage === 'function') return entry.sendRuntimeMessage(message);
    return wsSend(entry.ws, message);
  }

  function processClaudeEvent(entry, event, sessionId) {
    if (!event || !event.type) return;

    switch (event.type) {
      case 'system':
        if (event.session_id) {
          stageClaudeSessionState(entry, { sessionId: event.session_id });
          persistClaudeSessionState(entry, sessionId);
        }
        break;

      case 'assistant': {
        const content = event.message?.content;
        if (!Array.isArray(content)) break;

        for (const block of content) {
          if (block.type === 'text' && block.text) {
            touchEntryAssistantTimes(entry);
            entry.fullText += block.text;
            appendEntryTextSegment(entry, block.text);
            sendRuntimeMessage(entry, sessionId, { type: 'text_delta', sessionId, text: block.text });
          } else if (block.type === 'tool_use') {
            touchEntryAssistantTimes(entry);
            const toolInput = sanitizeToolInput(block.name, block.input);
            const tc = { name: block.name, id: block.id, input: toolInput, done: false };
            entry.toolCalls.push(tc);
            appendEntryToolSegment(entry, tc);
            sendRuntimeMessage(entry, sessionId, { type: 'tool_start', sessionId, name: block.name, toolUseId: block.id, input: tc.input });
          } else if (block.type === 'tool_result') {
            touchEntryAssistantTimes(entry);
            const resultText = typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? block.content.map((c) => c.text || '').join('\n')
                : JSON.stringify(block.content);
            const truncatedResult = truncateToolResult(resultText);
            const tc = entry.toolCalls.find((t) => t.id === block.tool_use_id);
            if (tc) {
              tc.done = true;
              tc.result = truncatedResult;
            }
            updateEntryToolSegment(entry, block.tool_use_id, {
              done: true,
              result: truncatedResult,
            });
            sendRuntimeMessage(entry, sessionId, { type: 'tool_end', sessionId, toolUseId: block.tool_use_id, result: truncatedResult });
          }
        }

        if (event.session_id) {
          stageClaudeSessionState(entry, { sessionId: event.session_id });
          persistClaudeSessionState(entry, sessionId);
        }
        break;
      }

      case 'result': {
        const parsedCost = Number(event.total_cost_usd);
        const totalCostUsd = Number.isFinite(parsedCost) ? parsedCost : null;
        if (event.session_id) {
          stageClaudeSessionState(entry, { sessionId: event.session_id });
        }
        if (totalCostUsd !== null) {
          stageClaudeSessionState(entry, { costTotal: totalCostUsd });
        }
        persistClaudeSessionState(entry, sessionId);
        entry.lastCost = totalCostUsd;
        if (entry.ws && event.total_cost_usd !== undefined) {
          wsSend(entry.ws, { type: 'cost', sessionId, costUsd: entry.claudeSessionTotalCost || 0 });
        }
        break;
      }
    }
  }

  function normalizeCodexEvent(event) {
    if (!event || typeof event !== 'object') return null;
    if (event.type === 'event_msg' && event.payload?.type) return event.payload;
    return event;
  }

  function processCodexEvent(entry, rawEvent, sessionId) {
    const event = normalizeCodexEvent(rawEvent);
    if (!event || !event.type) return;

    switch (event.type) {
      case 'turn.started': {
        plog?.('INFO', 'debug-codex-turn:runtime-turn-started', {
          sessionId,
          turnId: event.turn_id || null,
          previousTurnCount: entry.codexTurnCount || 0,
          hasWs: !!entry.ws,
        });
        if (entry.codexTurnCount > 0) {
          if (!Array.isArray(entry.codexTurnSegmentStarts)) entry.codexTurnSegmentStarts = [0];
          const turnSegmentStart = Array.isArray(entry.segments) ? entry.segments.length : 0;
          entry.codexTurnSegmentStarts.push(turnSegmentStart);
          // 通过统一运行时通道发送子回合边界；有前置分段时携带切片起点供前端多子回合对账避免重复渲染 Turn 1。
          sendRuntimeMessage(entry, sessionId, {
            type: 'codex_turn_boundary',
            sessionId,
            ...(turnSegmentStart > 0 ? { turnSegmentStart } : {}),
          });
          plog?.('INFO', 'debug-codex-turn:boundary-sent', {
            sessionId,
            turnId: event.turn_id || null,
            turnCount: entry.codexTurnCount + 1,
            turnSegmentStart,
          });
        }
        entry.codexTurnCount = (entry.codexTurnCount || 0) + 1;
        break;
      }

      case 'thread.started': {
        if (!event.thread_id) break;
        const session = loadSession(sessionId);
        if (session) {
          if (typeof setRuntimeSessionState === 'function') {
            setRuntimeSessionState(session, {
              runtimeId: event.thread_id,
              runtimeFingerprint: entry.codexRuntimeFingerprint || null,
              channelDescriptor: entry.runtimeChannelDescriptor || null,
            }, {
              agent: 'codex',
              channelKey: entry.runtimeChannelKey || null,
              channelDescriptor: entry.runtimeChannelDescriptor || null,
            });
          } else {
            setRuntimeSessionId(session, event.thread_id);
            session.codexRuntimeFingerprint = entry.codexRuntimeFingerprint || session.codexRuntimeFingerprint || null;
          }
          saveSession(session);
        }
        break;
      }

      case 'item.started': {
        const item = event.item;
        if (!item || !item.id || item.type === 'agent_message' || isCodexUserMessageItem(item)) break;
        ensureCodexToolCall(entry, item);
        break;
      }

      case 'item.completed': {
        const item = event.item;
        if (!item || !item.id || isCodexUserMessageItem(item)) break;
        if (item.type === 'agent_message') {
          if (item.text) {
            plog?.('INFO', 'debug-codex-turn:assistant-item', {
              sessionId,
              itemId: item.id,
              turnCount: entry.codexTurnCount || 0,
              textLength: item.text.length,
            });
            touchEntryAssistantTimes(entry);
            const text = projectCodexText(entry, item, event.turn_id);
            entry.fullText += text;
            // 网站生成的失败说明独立解析，防止上文未闭合的代码块吞掉分隔线。
            const separateTextSegment = event.separateTextSegment === true;
            appendEntryTextSegment(entry, text, separateTextSegment);
            sendRuntimeMessage(entry, sessionId, { type: 'text_delta', sessionId, text,
              ...(separateTextSegment ? { separateTextSegment: true } : {}) });
          }
          break;
        }
        if (item.type === 'error') {
          const warningMessage = formatCodexItemErrorMessage(item);
          if (warningMessage) {
            wsSend(entry.ws, { type: 'system_message', sessionId, message: warningMessage });
          }
          break;
        }
        const tc = ensureCodexToolCall(entry, item, { skipBump: true });
        touchEntryAssistantTimes(entry);
        const resultText = item.type === 'imageGeneration' || item.type === 'image_generation'
          ? codexImageResult(item, sessionId, tc)
          : truncateToolResult(codexToolResult(item));
        tc.done = true;
        tc.result = resultText;
        updateEntryToolSegment(entry, item.id, {
          done: true,
          result: resultText,
          kind: tc.kind,
          meta: tc.meta,
        });
        sendRuntimeMessage(entry, sessionId, {
          type: 'tool_end',
          sessionId,
          toolUseId: item.id,
          result: resultText,
          kind: tc.kind,
          meta: tc.meta,
        });
        break;
      }

      case 'turn.completed': {
        const usage = event.usage || null;
        entry.lastUsage = usage;
        const session = loadSession(sessionId);
        if (session && usage) {
          session.totalUsage = {
            inputTokens: (session.totalUsage?.inputTokens || 0) + (usage.input_tokens || 0),
            cachedInputTokens: (session.totalUsage?.cachedInputTokens || 0) + (usage.cached_input_tokens || 0),
            outputTokens: (session.totalUsage?.outputTokens || 0) + (usage.output_tokens || 0),
          };
          saveSession(session);
          wsSend(entry.ws, { type: 'usage', sessionId, totalUsage: session.totalUsage });
        }
        break;
      }

      case 'context_compacted':
        entry.codexContextCompacted = true;
        break;

      case 'turn.failed': {
        const message = event.error?.message || 'Codex 任务失败';
        entry.lastError = message;
        break;
      }

      case 'error':
        if (event.message) {
          maybeAppendCodexRuntimeAuditTool(entry, event, sessionId, { wsSend });
          if (/^Reconnecting\.\.\./.test(event.message)) {
            wsSend(entry.ws, { type: 'system_message', sessionId, message: event.message });
          } else {
            entry.lastError = event.message;
          }
        }
        break;
    }
  }

  function processRuntimeEvent(entry, event, sessionId) {
    if (entry.agent === 'codex') processCodexEvent(entry, event, sessionId);
    else processClaudeEvent(entry, event, sessionId);
  }

  return {
    buildClaudeSpawnSpec,
    buildCodexSpawnSpec,
    processClaudeEvent,
    processCodexEvent,
    processRuntimeEvent,
    normalizeCodexEvent,
  };
}

module.exports = { createAgentRuntime };
