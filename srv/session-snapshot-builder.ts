import { projectTurnModel } from './turn-model';
import { buildRunningAssistantMessage } from './running-assistant-projection';
// 会话快照构建器：让 WebSocket 权威加载与后续 HTTP 快照共用同一条构建路径。
import { buildSessionMessageWindow } from './session-message-window';
import { buildSessionTransportWindow } from './session-transport-window';
import { projectSessionSettings } from './session-settings';
import type { AgySessionOptions } from '../src/shared/agy-session-options';
import { getSessionReadState } from './session-read-state';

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
  /** 可选读取 Antigravity 已缓存的模型/思考强度选项，随会话快照首帧透传。 */
  getAgySessionOptions?: (session: SessionLike) => AgySessionOptions | null;
  /** 可选读取内存态待发队列快照，保证刷新和多端同步看到同一队列。 */
  getSessionFollowUpQueue?: (sessionId: string) => import('../src/shared/followup-queue').SessionQueueSnapshot;
};

/** 重置后的有序事件与兼容广播都要使用当前目录，避免客户端继续保留旧上下文的选项。 */
export function buildSessionSettingsMeta(session: SessionLike, agent: string, getOptions?: SnapshotBuilderDeps['getAgySessionOptions']) {
  const options = agent === 'agy' ? getOptions?.(session) : undefined;
  const { sessionId, agent: _, mode, model, ...fields } = projectSessionSettings({ ...session, agent }, options);
  return fields;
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

  return buildRunningAssistantMessage(runtimeEntry);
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
    const agent = deps.getAgent(session1);
    const activeEntry = deps.activeProcesses.get(session1.id) as Record<string, any> | undefined;
    const displayModel = deps.resolveDisplayModel(session1) || '';
    const options = agent === 'agy'
      ? (activeEntry?.agent === 'agy' ? activeEntry.agyOptions : null) ?? deps.getAgySessionOptions?.(session1)
      : undefined;
    const settings = projectSessionSettings({ ...session1, agent }, options);
    const followUpQueue = deps.getSessionFollowUpQueue?.(session1.id) ?? { items: [], pausedReason: null };
    return {
      type: 'session_info',
      title: session1.title,
      ...settings,
      // 旧快照契约使用 null 表示跟随默认模型。
      model: settings.model || null,
      displayModel,
      cwd: session1.cwd || null,
      projectId: session1.projectId || null,
      totalCost: session1.totalCost || 0,
      totalUsage: session1.totalUsage || null,
      updated: session1.updated,
      ...getSessionReadState(session1),
      eventSequence: session1.eventSequence || 0,
      isRunning: deps.activeProcesses.has(session1.id),
      queuedMessages: followUpQueue.items,
      queuePausedReason: followUpQueue.pausedReason,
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
