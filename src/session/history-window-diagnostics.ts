import { logRenderPerformanceDebug } from '../ui/session-debug';
import { detectHistoryWindowGap } from './history-window-policy';

/**
 * 只在“分页基准超过消息区实际渲染窗口”时输出一行窗口缺口日志。
 * 这一行回答的是“上翻后中间为什么漏消息”：分页按 loadedCount 计算返回范围，
 * 声明值比画面多几条，返回的历史块与画面之间就会留下同样条数的空洞。
 */
export function reportHistoryWindowDivergence(input: {
  /** 不一致被发现的位置：快照落地时，或发出分页请求前。 */
  stage: 'apply_session_snapshot' | 'request_history';
  sessionId: string | null;
  declaredBuffered: unknown;
  renderedMessageCount: unknown;
  historyTotal?: unknown;
  historyPending?: boolean;
  /** 只写元数据没有重绘时的原因，用于区分 preserveStreaming、stale 与等价快照。 */
  metadataOnlyReason?: 'preserve_streaming' | 'stale_snapshot' | 'equivalent_snapshot' | null;
  /** 分页请求来源（top_visible / banner_retry）等上下文。 */
  reason?: string | null;
  requestSeq?: number | null;
  loadContextReason?: string | null;
  /** 分批消息树是否已渲染完成；未完成时消息区条数只是首批，不能判定缺口。 */
  renderComplete: boolean;
}): void {
  if (!input.renderComplete) return;
  const gapCount = detectHistoryWindowGap({
    declaredBuffered: input.declaredBuffered,
    renderedMessageCount: input.renderedMessageCount,
  });
  if (gapCount === null) return;
  logRenderPerformanceDebug('history-window:mismatch', {
    stage: input.stage,
    sessionId: input.sessionId,
    declaredBuffered: input.declaredBuffered,
    renderedMessageCount: input.renderedMessageCount,
    gapCount,
    historyTotal: input.historyTotal ?? null,
    historyPending: input.historyPending ?? null,
    metadataOnlyReason: input.metadataOnlyReason || null,
    reason: input.reason || null,
    requestSeq: input.requestSeq ?? null,
    loadContextReason: input.loadContextReason || null,
  });
}
