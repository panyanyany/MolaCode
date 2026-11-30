import { projectTurnModel } from './turn-model';
// 会话快照构建器：让 WebSocket 权威加载与后续 HTTP 快照共用同一条构建路径。
import { buildSessionMessageWindow } from './session-message-window';
import { buildSessionTransportWindow } from './session-transport-window';
import { normalizeReasoningEffort } from './session-reasoning-effort';
import { normalizeSessionProvider } from './codex-session-runtime';
import { turnStartedAtIso } from './turn-timing';

type SessionLike = Record<string, any> | null | undefined;
type RuntimeEntry = Record<string, any>;

type SnapshotBuilderDeps = {
  /** 读取前先补齐历史会话缺失字段，保证新旧 session JSON 输出一致。 */
  normalizeSession: (session: SessionLike) => SessionLike;
  /** Agent 字段由 sessions 层统一规范后传入。 */
  getAgent: (session: SessionLike) => string;
  /** 运行中进程表用于把流式 assistant 合并进网络快照。 */
  activeProcesses: Map<string, unknown>;
  /** 网络展示前刷新附件可用性，但不改变磁盘中的原始状态。 */
  refreshAttachments: (messages: unknown) => unknown;
  /** 模型目录解析优先；旧数据退回会话模型字段。 */
  resolveDisplayModel: (session: SessionLike) => string;
};

/** 会话设置供加载、事件及兼容广播共用；运行线程被清理不代表设置恢复默认。 */
export function buildSessionSettingsMeta(session: SessionLike, agent: string) {
  return {
    codexProviderOverride: normalizeSessionProvider(session?.codexProviderOverride),
    claudeProviderOverride: normalizeSessionProvider(session?.claudeProviderOverride),
    // 错误示范：省略档位字段会被前端按 null 应用，OpenCode Max 也必须按对应 Agent 归一。
    reasoningEffort: normalizeReasoningEffort(session?.reasoningEffort, agent),
    ...(agent === 'agy' ? { permissionModeRevision: session.permissionModeRevision ?? 0 } : {}),
  };
}

/** 计算 runtime 元数据；字段形状必须与旧 session_info 完全一致。 */
function buildRuntimeMeta(session: SessionLike, deps: SnapshotBuilderDeps) {
  const normalized = deps.normalizeSession(session) as Record<string, any>;
  const agent = deps.getAgent(normalized);
  const displayModel = deps.resolveDisplayModel(normalized) || '';
  const store = normalized?.runtimeContexts?.[agent]
    && typeof normalized.runtimeContexts[agent] === 'object'
    ? normalized.runtimeContexts[agent]
    : {};
  const entries = Object.entries(store).filter(([, value]) => value && typeof value === 'object');
  const activeEntry = entries.find(([, value]) => (value as RuntimeEntry).runtimeId)
    || entries[0]
    || null;

  return {
    activeChannelKey: activeEntry?.[0] || null,
    activeRuntime: activeEntry ? {
      agent,
      channelKey: activeEntry[0],
      channelLabel: (activeEntry[1] as RuntimeEntry)?.descriptor?.source || null,
      mode: (activeEntry[1] as RuntimeEntry)?.descriptor?.mode || null,
      model: normalized?.model || '',
      displayModel,
      explicitModel: normalized?.model || '',
      defaultModel: normalized?.model ? '' : displayModel,
      runtimeIdPresent: !!(activeEntry[1] as RuntimeEntry)?.runtimeId,
      runtimeId: (activeEntry[1] as RuntimeEntry)?.runtimeId || null,
      runtimeCount: entries.length,
    } : null,
    runtimeCount: entries.length,
  };
}

/** 运行中 assistant 只有具备可见内容时才进入快照，避免空占位覆盖历史尾部。 */
function buildRunningAssistant(entry: unknown) {
  if (!entry) return null;
  const runtimeEntry = entry as Record<string, any>;
  const hasText = !!String(runtimeEntry.fullText || '').trim();
  const hasSegments = Array.isArray(runtimeEntry.segments) && runtimeEntry.segments.length > 0;
  const hasToolCalls = Array.isArray(runtimeEntry.toolCalls) && runtimeEntry.toolCalls.length > 0;
  if (!hasText && !hasSegments && !hasToolCalls) return null;

  return {
    // HTTP 与 WS 必须携带同一运行态身份，不能让权威加载退化为按文本猜测气泡。
    messageId: runtimeEntry.assistantMessageId || null,
    assistantItemId: runtimeEntry.assistantItemId || null,
    turnId: runtimeEntry.codexTurnId || null,
    role: 'assistant',
    content: runtimeEntry.fullText || '',
    toolCalls: Array.isArray(runtimeEntry.toolCalls)
      ? runtimeEntry.toolCalls
      : [],
    segments: Array.isArray(runtimeEntry.segments)
      ? runtimeEntry.segments
      : [],
    ...projectTurnModel(runtimeEntry),
    // 运行态身份字段必须与 session-broadcast 的运行投影保持一致，否则同一会话在 HTTP 快照里
    // 显示「更新 / 等待子代理」、在 WS 广播里显示「完成」。
    status: 'streaming',
    timestamp: runtimeEntry.firstResponseAt || runtimeEntry.lastAppendedAt || null,
    firstResponseAt: runtimeEntry.firstResponseAt || null,
    lastAppendedAt: runtimeEntry.lastAppendedAt || null,
    turnStartedAt: turnStartedAtIso(runtimeEntry),
  };
}

/** 创建与 transport 无关的快照构建 API；WebSocket 与 HTTP 都从这里取网络窗口。 */
export function createSessionSnapshotBuilder(deps: SnapshotBuilderDeps) {
  function buildSessionRuntimeMeta(session: SessionLike) {
    return buildRuntimeMeta(session, deps);
  }

  function buildSessionMessagesForClient(
    session: SessionLike,
    recentCount = Number.POSITIVE_INFINITY,
  ) {
    const sessionId = String((session as any)?.id || '');
    const options = {
      recentCount,
      runningAssistant: buildRunningAssistant(deps.activeProcesses.get(sessionId)),
      beforeAttach: deps.refreshAttachments,
    };
    // 有限窗口用于页面传输，全量导出保持完整工具正文。
    return Number.isFinite(recentCount) ? buildSessionTransportWindow(sessionId, session || {}, options)
      : buildSessionMessageWindow(session || {}, options);
  }

  /** 按稳定身份定位详情来源；同身份运行态优先，不复制或保存第二份工具树。 */
  function resolveMessageForToolDetails(session: SessionLike, messageId: string) {
    const runtime = buildRunningAssistant(deps.activeProcesses.get(String(session?.id || '')));
    return runtime?.messageId === messageId ? runtime
      : (Array.isArray(session?.messages) ? session.messages : []).find((item: any) => item?.messageId === messageId) || null;
  }

  function buildSessionInfoPayload(session: SessionLike, overrides: Record<string, unknown> = {}) {
    const session1 = deps.normalizeSession(session) as Record<string, any>;
    const activeEntry = deps.activeProcesses.get(session1.id);
    const displayModel = deps.resolveDisplayModel(session1) || '';
    return {
      type: 'session_info',
      sessionId: session1.id,
      title: session1.title,
      mode: session1.permissionMode || 'yolo',
      model: session1?.model ? String(session1.model) : null,
      ...buildSessionSettingsMeta(session1, deps.getAgent(session1)),
      displayModel,
      agent: deps.getAgent(session1),
      cwd: session1.cwd || null,
      projectId: session1.projectId || null,
      totalCost: session1.totalCost || 0,
      totalUsage: session1.totalUsage || null,
      updated: session1.updated,
      eventSequence: session1.eventSequence || 0,
      isRunning: deps.activeProcesses.has(session1.id),
      ...(activeEntry ? { turnModel: projectTurnModel(activeEntry) } : {}),
      ...buildRuntimeMeta(session1, deps),
      ...overrides,
    };
  }

  return {
    buildSessionInfoPayload,
    resolveMessageForToolDetails,
    buildSessionMessagesForClient,
    buildSessionRuntimeMeta,
  };
}
