// Slash command adapter：处理会话内指令、模型切换和重建/压缩前置状态。

import { projectSessionSettings } from './session-settings';
import { markPendingThreadCarryover } from './session-thread-carryover';
import type { SessionContextReset } from './session-context-reset';
import type { SessionClearResult } from './session-clear';
import { planRebuildSession } from './rebuild-session';
import { buildThreadCarryoverNotice, buildThreadCarryoverPayload, CarryoverAttachmentResolutionError, resolveCarryoverAttachments } from './codex-carryover';
import { collectStoppedQuestionContext } from './session-question-context';
import { userInputErrorDetails } from './user-input-errors';
import { clearUnavailableEffort } from './session-effort-fallback';
import { summarizeRebuildRequestedPayload } from './reply-history-debug';
import type { RuntimeEntryLike, SessionLike, ViewerLike } from './process-runner-types';

type SlashCommandDeps = {
  publishModel?: (ws: ViewerLike, session: SessionLike, message: Record<string, unknown>) => void;
  activeProcesses: Map<string, RuntimeEntryLike>;
  loadSession: (sessionId: string) => SessionLike | null;
  getSessionAgent: (session: SessionLike | null) => string;
  wsSend: (viewer: ViewerLike, message: Record<string, any>) => void;
  contextReset: SessionContextReset;
  clearSessionHistory: (sessionId: string) => Promise<SessionClearResult | void>;
  saveSession: (session: SessionLike) => void;
  sessionModelLabel: (session: SessionLike) => string;
  buildSessionRuntimeMeta: (session: SessionLike) => Record<string, any>;
  sendSessionList: (viewer: ViewerLike, options?: Record<string, any>) => void;
  logReplyHistoryServer: (event: string, payload: Record<string, any>) => void;
  plog?: (level: string, event: string, payload: Record<string, any>) => void;
  messageTextForCarryover: (message: Record<string, any> | null) => string;
  stripToolDataForRetry: (message: Record<string, any> | null) => Record<string, any> | null;
  resolveMessageAttachments: (attachments: any[]) => any[];
  broadcastSessionSnapshot: (session: SessionLike, entry: RuntimeEntryLike | null, overrides?: Record<string, any>) => boolean | void;
  broadcastSessionListForSession: (sessionId: string, entry?: RuntimeEntryLike | null, options?: Record<string, any>) => void;
  handleMessage: (viewer: ViewerLike, message: Record<string, any>, options?: Record<string, any>) => void;
  getCodexModelMenuPayload: (session: SessionLike | null) => Promise<Record<string, any>>;
  /** OpenCode 模型条目由调用方注入，本模块不做文件 I/O（便于测试替身）。 */
  getOpencodeModelRefs: () => Array<{ value: string; model: string; desc: string }>;
  /** 返回 OpenCode 实际生效模型声明的 variants；换模型后据此回退失效档位。 */
  getOpencodeEffortVariants: (sessionModel: string | null | undefined) => readonly string[];
  getModelList: () => unknown[];
  getClaudeModelMenuEntries: () => unknown[];
  getClaudeModelMenuLabel: (model: string) => string;
  modelShortName: (model: string) => string;
  resolveClaudeModelInput: (input: string) => { resolvedModel?: string; resolvedAlias?: string } | null;
};

export function createProcessSlashCommands(deps: SlashCommandDeps) {
  // slash 与工具栏共用完整设置投影及同会话广播。
  function publishModel(ws: ViewerLike, session: SessionLike | null, message: Record<string, unknown>) {
    if (!session) return deps.wsSend(ws, message);
    const packet = { ...message, sessionId: session.id, settings: projectSessionSettings(session) };
    if (deps.publishModel) deps.publishModel(ws, session, packet);
    else deps.wsSend(ws, packet);
  }

  const {
    activeProcesses,
    loadSession,
    getSessionAgent,
    wsSend,
    contextReset,
    clearSessionHistory,
    saveSession,
    sessionModelLabel,
    buildSessionRuntimeMeta,
    sendSessionList,
    logReplyHistoryServer,
    plog,
    messageTextForCarryover,
    stripToolDataForRetry,
    resolveMessageAttachments,
    broadcastSessionSnapshot,
    broadcastSessionListForSession,
    handleMessage,
    getCodexModelMenuPayload,
    getOpencodeModelRefs,
    getOpencodeEffortVariants,
    getModelList,
    getClaudeModelMenuEntries,
    getClaudeModelMenuLabel,
    modelShortName,
    resolveClaudeModelInput,
  } = deps;

  function handleSlashCommand(ws, text, sessionId, msg = null) {
    const parts = String(text || '').trim().split(/\s+/);
    const cmd = String(parts[0] || '').toLowerCase();
    const session = sessionId ? loadSession(sessionId) : null;
    const agent = getSessionAgent(session);

    switch (cmd) {
      case '/clear': {
        if (session) {
          if (activeProcesses.has(session.id)) {
            wsSend(ws, { type: 'system_message', message: '当前会话正在处理中，请先停止任务后再执行 /clear。', sessionId: session.id });
            return;
          }
          return clearSessionHistory(session.id).then((result) => {
            sendSessionList(ws);
            const hasQueuedNative = Boolean(result && result.queuedNativeDeletions);
            const prefix = hasQueuedNative ? '会话已清空（关联原生记录后台清理中）' : '会话及关联的 Agent 原生记录已清除';
            const message = result && result.maintenanceFailed
              ? `${prefix}，但历史事件日志压缩失败，请再次执行 /clear 重试，并检查服务日志。`
              : result && result.synchronized === false
              ? `${prefix}，但实时同步失败，请重新载入会话。`
              : hasQueuedNative
              ? '会话已清空，上下文已重置，关联的 Agent 原生记录正在后台清理。'
              : '会话及关联的 Agent 原生记录已清除，上下文已重置。';
            wsSend(ws, { type: 'system_message', message, sessionId: session.id });
          }).catch(error => {
            console.error('[session-clear] failed', { sessionId: session.id }, error);
            wsSend(ws, { type: 'system_message', sessionId: session.id,
              message: `清理未全部完成：${error instanceof Error ? error.message : String(error)}。可再次执行 /clear 重试。` });
          });
        }
        wsSend(ws, { type: 'system_message', message: '当前没有可清理的会话。' });
        return;
      }

      case '/rebuild': {
        if (!sessionId || !session) {
          wsSend(ws, { type: 'system_message', message: '当前没有可重建的会话。请先进入一个已进行过对话的会话后再执行 /rebuild。' });
          return;
        }
        if (activeProcesses.has(sessionId)) {
          wsSend(ws, { type: 'system_message', message: '当前会话正在处理中，请先等待完成或点击停止，再执行 /rebuild。' });
          return;
        }
        return contextReset.run(sessionId, {
          prepare(current) {
            const historyPlan = planRebuildSession({
              messages: Array.isArray(current.messages) ? current.messages : [],
              rebuildAnchor: msg?.rebuildAnchor ?? null,
              messageTextForCarryover, stripToolDataForRetry,
            });
            if (!historyPlan.retryInput) throw new Error('重建锚点已失效或当前会话没有可重建的用户输入，请刷新后重试。');
            const stoppedContext = agent === 'codex'
              ? collectStoppedQuestionContext(historyPlan.rawPrefix)
              : { available: true as const, questions: [] };
            if (stoppedContext.available === false) throw new Error('未能读取上一轮题目，无法连同回复重建 Codex 会话。');
            const hasText = !!String(historyPlan.retryInput.content || '').trim();
            const rawAttachments = Array.isArray(historyPlan.retryInput.attachments) ? historyPlan.retryInput.attachments : [];
            const available = resolveCarryoverAttachments(rawAttachments, resolveMessageAttachments);
            if (!hasText && (!available.length || available.length !== rawAttachments.length)) throw new Error('原始输入的附件已失效，未执行重建。');
            const carryoverPayload = buildThreadCarryoverPayload(
              current,
              historyPlan.retryInput.content || '',
              available,
              historyPlan.carryoverHistory,
              { agent, reason: 'manual_rebuild', previousRuntimeId: null },
              stoppedContext.questions,
              { resolveMessageAttachments },
            );
            const plan = { ...historyPlan, carryoverPayload, unavailable: rawAttachments.length - available.length };
            logReplyHistoryServer('rebuild_requested', summarizeRebuildRequestedPayload({ sessionId: current.id.slice(0, 8), agent, ...plan }));
            return plan;
          },
          apply(current, plan) {
            const summary = buildThreadCarryoverNotice(plan.carryoverPayload, plan.unavailable);
            // 页面保留原始回合顺序，模型续接使用统一预算规划结果；这里仅报告计划，不伪称线程已启动。
            current.messages = [...plan.anchoredHistory, {
              role: 'system', content: `正在重建会话。${summary}`,
              timestamp: new Date().toISOString(), meta: { rebuildInfo: true },
            }];
            markPendingThreadCarryover(current, 'manual_rebuild');
          },
          publish(current) {
            const synchronized = broadcastSessionSnapshot(current, null, { replaceMessages: true });
            broadcastSessionListForSession(current.id);
            wsSend(ws, { type: 'system_message', message: '底层线程已重置，正在启动新线程并恢复可用上下文。', sessionId });
            return synchronized;
          },
          resume(current, plan) {
            handleMessage(ws, {
              type: 'message', sessionId, text: String(plan.retryInput.content || ''),
              mode: current.permissionMode || 'yolo', attachments: plan.retryInput.attachments || [], agent: current.agent || agent || 'claude',
            }, {
              hideInHistory: true,
              replaySourceMessageId: plan.sourceMessageId,
              forceThreadCarryover: true,
              threadResetReason: 'manual_rebuild',
              carryoverHistoryMessages: plan.carryoverHistory,
              carryoverPayload: plan.carryoverPayload,
              allowExpiredAttachmentsWithText: true,
              suppressCarryoverNotice: true,
            });
          },
        }).then(result => {
          if (!result.synchronized) wsSend(ws, { type: 'system_message', sessionId, message: '重建已保存，但实时同步失败，请重新载入会话。' });
        }).catch(error => {
          if (error instanceof CarryoverAttachmentResolutionError) {
            plog?.('ERROR', 'codex_carryover_attachment_resolution_failed', {
              sessionId, stage: 'manual_rebuild_prepare', ...userInputErrorDetails(error),
            });
            wsSend(ws, { type: 'error', sessionId, message: '历史附件检查失败，未执行重建。' });
            return;
          }
          wsSend(ws, { type: 'error', sessionId, message: error instanceof Error ? error.message : String(error) });
        });
      }

      case '/model': {
        if (agent === 'agy') {
          wsSend(ws, { type: 'system_message', sessionId, message: '请使用 Antigravity 会话的模型菜单，选项由原生会话提供。' });
          return;
        }
        const modelInput = parts.slice(1).join(' ').trim();
        if (agent === 'codex' || agent === 'opencode') {
          if (!modelInput) {
            if (agent === 'codex') {
              getCodexModelMenuPayload(session).then((payload) => {
                wsSend(ws, payload);
              }).catch(() => {
                wsSend(ws, {
                  type: 'model_list',
                  agent: 'codex',
                  entries: [{ value: 'default', label: '默认模型（Codex）', desc: '使用当前 Codex 默认模型' }],
                  current: session?.model || 'default',
                  currentFull: session?.model || '',
                  source: null,
                });
              });
            } else {
              const currentModel = String(session?.model || '').trim();
              const entries = [
                { value: 'default', label: '默认模型', desc: '使用本机 OpenCode 默认模型' },
              ];
              if (currentModel && currentModel !== 'default' && !entries.some((item) => item.value === currentModel)) {
                entries.unshift({ value: currentModel, label: currentModel, desc: '当前会话模型' });
              }
              // Provider 目录来自本机 opencode 配置；模型值本身就是 `provider/model`。
              for (const ref of getOpencodeModelRefs()) {
                if (entries.some((item) => item.value === ref.value)) continue;
                entries.push({ value: ref.value, label: ref.model, desc: ref.desc });
              }
              wsSend(ws, {
                type: 'model_list',
                agent: 'opencode',
                entries,
                current: currentModel || 'default',
                currentFull: currentModel,
                source: 'opencode-cli',
              });
            }
            return;
          }
          const normalizedInput = modelInput.toLowerCase();
          let clearedEffort = false;
          if (session) {
            session.model = normalizedInput === 'default' ? null : modelInput;
            // 与 UI 选择器同一套回退规则：不这样做会留下新模型上不存在的档位，
            // 下一轮 spawn 前校验直接失败，用户看到「换了模型却发不出消息」。
            clearedEffort = clearUnavailableEffort(session, agent, getOpencodeEffortVariants);
            session.updated = new Date().toISOString();
            saveSession(session);
          }
          publishModel(ws, session, {
            type: 'model_changed',
            model: normalizedInput === 'default' ? '' : modelInput,
            ...(session ? buildSessionRuntimeMeta(session) : {}),
          });
          if (clearedEffort && session) {
            wsSend(ws, { type: 'reasoning_effort_changed', settings: projectSessionSettings(session), sessionId: session.id, reasoningEffort: null });
          }
          wsSend(ws, {
            type: 'system_message',
            message: normalizedInput === 'default'
              ? (agent === 'codex' ? 'Codex 模型已切换为: 默认模型（Codex，跟随当前配置）' : 'OpenCode 模型已切换为: 默认模型')
              : `${agent === 'codex' ? 'Codex' : 'OpenCode'} 模型已切换为: ${modelInput}`,
          });
          return;
        }

        if (!modelInput) {
          const currentAlias = session?.model ? modelShortName(session.model) || session.model : 'default';
          const currentFull = session?.model || '';
          wsSend(ws, {
            type: 'model_list',
            agent: 'claude',
            models: getModelList(),
            entries: getClaudeModelMenuEntries(),
            current: currentAlias,
            currentFull,
            source: 'claude-cli',
          });
          return;
        }

        const resolved = resolveClaudeModelInput(modelInput);
        if (!resolved) {
          wsSend(ws, { type: 'system_message', message: '模型名称不能为空' });
          return;
        }
        const { resolvedModel, resolvedAlias } = resolved;
        if (!resolvedModel) {
          if (session) {
            session.model = null;
            session.updated = new Date().toISOString();
            saveSession(session);
          }
          publishModel(ws, session, {
            type: 'model_changed',
            model: '',
            ...(session ? buildSessionRuntimeMeta(session) : {}),
          });
          wsSend(ws, { type: 'system_message', message: '模型已切换为: 默认（使用 CLI 默认模型）' });
          return;
        }
        if (session) {
          session.model = resolvedModel;
          session.updated = new Date().toISOString();
          saveSession(session);
        }
        const displayName = getClaudeModelMenuLabel(resolvedModel)
          || getClaudeModelMenuLabel(resolvedAlias)
          || modelShortName(resolvedModel)
          || resolvedModel;
        publishModel(ws, session, {
          type: 'model_changed',
          model: resolvedAlias,
          ...(session ? buildSessionRuntimeMeta(session) : {}),
        });
        wsSend(ws, { type: 'system_message', message: `模型已切换为: ${displayName} (${resolvedModel})` });
        return;
      }

      case '/cost': {
        if (agent === 'codex' || agent === 'opencode') {
          const usage = session?.totalUsage || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
          wsSend(ws, {
            type: 'system_message',
            message: `当前会话累计 Token: 输入 ${usage.inputTokens}，缓存 ${usage.cachedInputTokens}，输出 ${usage.outputTokens}`,
          });
          return;
        }
        const cost = session?.totalCost || 0;
        wsSend(ws, { type: 'system_message', message: `当前会话累计费用: $${cost.toFixed(4)}` });
        return;
      }

      case '/mode': {
        const modeInput = parts[1];
        // Antigravity 权限只能经已聚焦会话的设置入口变更，旧命令会重置原生会话身份。
        if (agent === 'agy' && modeInput) {
          wsSend(ws, { type: 'system_message', sessionId, message: '请在当前 Antigravity 会话使用网页权限模式菜单。' });
          return;
        }
        const validModes = ['default', 'plan', 'yolo'];
        const modeDesc = { default: '默认（需权限审批，受限操作）', plan: 'Plan（需确认计划后执行）', yolo: 'YOLO（跳过所有权限检查）' };
        if (!modeInput) {
          const cur = session?.permissionMode || (agent === 'agy' ? 'default' : 'yolo');
          wsSend(ws, { type: 'system_message', message: `当前模式: ${modeDesc[cur] || cur}\n可选: default, plan, yolo` });
          return;
        }
        if (validModes.includes(modeInput.toLowerCase())) {
          const mode = modeInput.toLowerCase();
          if (session) {
            return contextReset.run(session.id, {
              prepare: () => mode,
              apply(current) {
                current.permissionMode = mode;
                markPendingThreadCarryover(current, 'permission_mode_change');
              },
              publish(current) {
                const synchronized = broadcastSessionSnapshot(current, null);
                wsSend(ws, { type: 'system_message', message: `权限模式已切换为: ${modeDesc[mode]}` });
                wsSend(ws, { type: 'mode_changed', sessionId: current.id, mode, settings: projectSessionSettings(current) });
                return synchronized;
              },
            }).catch(error => wsSend(ws, { type: 'error', sessionId, message: error instanceof Error ? error.message : String(error) }));
          }
          wsSend(ws, { type: 'system_message', message: `权限模式已切换为: ${modeDesc[mode]}` });
          wsSend(ws, { type: 'mode_changed', mode });
          return;
        }
        wsSend(ws, { type: 'system_message', message: `无效模式: ${modeInput}\n可选: default, plan, yolo` });
        return;
      }

      case '/help': {
        const base = '可用指令:\n'
          + '/clear — 清除当前会话、上下文及关联的 Agent 原生记录\n'
          + '/mode [模式] — 查看/切换权限模式（default, plan, yolo）\n'
          + '/cost — 查看当前会话累计统计\n'
          + '/help — 显示本帮助';
        wsSend(ws, {
          type: 'system_message',
          message: agent === 'codex'
            ? `${base}\n/model [名称] — 查看/切换 Codex 模型（自由输入）\n/compact — 执行 Codex /compact 压缩上下文`
            : agent === 'opencode'
              ? `${base}\n/model [名称] — 查看/切换 OpenCode 模型（透传到 CLI）`
            : `${base}\n/model [名称] — 查看/切换模型（支持别名或完整模型 ID）\n/compact — 执行 Claude 原生上下文压缩（保留压缩计划并可自动续跑）`,
        });
        return;
      }

      case '/compact': {
        if (!sessionId || !session) {
          wsSend(ws, { type: 'system_message', message: '当前没有可压缩的会话。请先进入一个已进行过对话的会话后再执行 /compact。' });
          return;
        }
        if (agent === 'opencode') {
          wsSend(ws, { type: 'system_message', message: 'OpenCode 当前不支持 `/compact`。' });
          return;
        }
        if (activeProcesses.has(sessionId)) {
          wsSend(ws, { type: 'system_message', message: '当前会话正在处理中，请先等待完成或点击停止，再执行 /compact。' });
          return;
        }
        return;
      }

      default:
        wsSend(ws, { type: 'system_message', message: `未知指令: ${cmd}\n输入 /help 查看可用指令` });
    }
  }


  return {
    handleSlashCommand,
  };
}
