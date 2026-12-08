import { getDebugSettings, logScrollDebug } from '../session-debug';
import { AUTO_SCROLL_THRESHOLD_PX, getMessagesDiv } from './dom';
import { getActiveVirtualMessageList } from './virtual-list-registry';

type Stage = { phase: string; elapsedMs: number; detail?: Record<string, unknown>; viewport?: ReturnType<typeof readCompletionViewport> };
type BatchViewport = {
  batchIndex: number;
  followBottom: boolean;
  intentSource: string | null;
  distanceBefore: number;
  distanceAfter: number;
};
type Trace = { sessionId: string; eventId: string; sessionSeq: number; startedAt: number; stages: Stage[];
  batches: number; largestBatchWrite: number; largestBatchShift: number; lastBatchEpoch: number | null;
  firstBatchAwayFromBottom?: BatchViewport & { epoch: number; elapsedMs: number }; stop?: () => void };

const LIMITED_STAGES = new Set(['message-hydration', 'scroll-follow-intent', 'async-layout-bottom-restore']);

let trace: Trace | null = null;

/** 顺序布局按可见上缘二分，虚拟化时直接读取已挂载虚拟窗口有序锚点，避免大会话逐条读取布局。 */
export function readCompletionViewport(root: HTMLElement | null) {
  if (!root || typeof root.getBoundingClientRect !== 'function') return null;
  const { scrollTop, scrollHeight, clientHeight } = root;
  const distanceFromBottom = Math.max(0, scrollHeight - clientHeight - scrollTop);
  const virtualList = getActiveVirtualMessageList();
  if (virtualList?.isActive() && root === getMessagesDiv()
    && (!root.dataset.renderSessionId || root.dataset.renderSessionId === virtualList.getSessionId())) {
    const anchor = virtualList.getVisibleAnchor(root);
    return {
      scrollTop: Math.round(scrollTop), scrollHeight, clientHeight, distanceFromBottom: Math.round(distanceFromBottom),
      pageScrollTop: document.scrollingElement?.scrollTop ?? null,
      nearBottom: distanceFromBottom <= AUTO_SCROLL_THRESHOLD_PX, renderedCount: virtualList.getMessageCount(),
      mountedCount: virtualList.getMountedItemCount(),
      anchorId: anchor ? anchor.element.dataset.messageIdentity || anchor.element.dataset.assistantMessageId || null : null,
      anchorOffset: anchor ? anchor.offsetTop : null,
    };
  }
  const top = root.getBoundingClientRect().top + root.clientTop;
  let low = 0;
  let high = root.children.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (root.children[mid].getBoundingClientRect().bottom <= top) low = mid + 1;
    else high = mid;
  }
  const anchor = root.children[low] as HTMLElement | undefined;
  const box = anchor?.getBoundingClientRect();
  const visible = box && box.top < top + clientHeight;
  return {
    scrollTop: Math.round(scrollTop), scrollHeight, clientHeight, distanceFromBottom: Math.round(distanceFromBottom),
    pageScrollTop: document.scrollingElement?.scrollTop ?? null,
    nearBottom: distanceFromBottom <= AUTO_SCROLL_THRESHOLD_PX, renderedCount: root.children.length,
    anchorId: visible ? anchor.dataset.messageIdentity || anchor.dataset.assistantMessageId || null : null,
    anchorOffset: visible ? Math.round(box.top - top) : null,
  };
}

/** 每个完成回合最多输出一条，无正文。切会话后的采样不能归给旧回合。 */
function flush(expected: Trace): void {
  if (trace !== expected) return;
  trace = null;
  expected.stop?.();
  const { sessionId, eventId, sessionSeq, startedAt, stages, batches, largestBatchWrite, largestBatchShift, lastBatchEpoch, firstBatchAwayFromBottom } = expected;
  logScrollDebug('completion-scroll:summary', { sessionId, eventId, sessionSeq, stages, batches,
    largestBatchWrite, largestBatchShift, lastBatchEpoch, firstBatchAwayFromBottom: firstBatchAwayFromBottom ?? null,
    elapsedMs: Math.round(performance.now() - startedAt) });
}

export function beginCompletionScrollTrace(sessionId: string, eventId: string, sessionSeq: number): void {
  const settings = getDebugSettings();
  if (!settings.scroll || !settings.sessionReply || typeof document === 'undefined'
    || typeof document.getElementById !== 'function') return;
  if (trace) flush(trace);
  const current: Trace = { sessionId, eventId, sessionSeq, startedAt: performance.now(), stages: [],
    batches: 0, largestBatchWrite: 0, largestBatchShift: 0, lastBatchEpoch: null };
  trace = current;
  recordCompletionScrollStage(sessionId, 'terminal-before-apply', undefined, true);
  const root = getMessagesDiv();
  let imageSamples = 0;
  const sampleImageLoad = (event: Event) => {
    if ((event.target as HTMLElement | null)?.tagName !== 'IMG' || imageSamples >= 3) return;
    imageSamples++;
    recordCompletionScrollStage(sessionId, 'image-load', undefined, true);
    recordCompletionScrollAfterPaint(sessionId, 'image-load-after-paint');
  };
  root?.addEventListener('load', sampleImageLoad, true);
  const timer = setTimeout(() => flush(current), 5000);
  current.stop = () => { clearTimeout(timer); root?.removeEventListener('load', sampleImageLoad, true); };
}

export function recordCompletionScrollStage(sessionId: string | null | undefined, phase: string,
  detail?: Record<string, unknown>, sampleViewport = false): void {
  const current = trace;
  if (!current || current.sessionId !== sessionId || current.stages.length >= 32) return;
  if (LIMITED_STAGES.has(phase) && current.stages.filter(stage => stage.phase === phase).length >= 3) return;
  const root = sampleViewport ? getMessagesDiv() : null;
  const ownsRoot = root && (!root.dataset.renderSessionId || root.dataset.renderSessionId === sessionId);
  current.stages.push({ phase, elapsedMs: Math.round(performance.now() - current.startedAt), detail,
    ...(ownsRoot ? { viewport: readCompletionViewport(root) } : {}) });
}

export function isCompletionScrollTracing(sessionId: string | null): boolean {
  return !!trace && trace.sessionId === sessionId;
}

/** 每批只聚合计数；首次超出跟随区才记录决策、用户输入来源和距底前后值。 */
export function recordCompletionBatchWrite(sessionId: string | null, epoch: number, beforeBatch: number, beforeWrite: number, after: number,
  viewport: BatchViewport): void {
  if (!trace || trace.sessionId !== sessionId) return;
  trace.batches++;
  if (Math.abs(after - beforeWrite) > Math.abs(trace.largestBatchWrite)) trace.largestBatchWrite = Math.round(after - beforeWrite);
  if (Math.abs(after - beforeBatch) > Math.abs(trace.largestBatchShift)) trace.largestBatchShift = Math.round(after - beforeBatch);
  trace.lastBatchEpoch = epoch;
  if (!trace.firstBatchAwayFromBottom && Math.max(viewport.distanceBefore, viewport.distanceAfter) > AUTO_SCROLL_THRESHOLD_PX) {
    trace.firstBatchAwayFromBottom = { ...viewport, epoch, elapsedMs: Math.round(performance.now() - trace.startedAt),
      distanceBefore: Math.max(0, Math.round(viewport.distanceBefore)), distanceAfter: Math.max(0, Math.round(viewport.distanceAfter)) };
  }
}

/** 只在观测窗口内排入一次低频采样，迟到回调仍核对回合与消息区归属。 */
export function recordCompletionScrollAfterPaint(sessionId: string | null, phase: string): void {
  const current = trace;
  if (!current || current.sessionId !== sessionId) return;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (trace === current) recordCompletionScrollStage(sessionId, phase, undefined, true);
  }));
}
