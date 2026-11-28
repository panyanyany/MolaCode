// 渐进加载从 30 条开始，避免缓存会话在一次同步渲染中阻塞主线程数帧。
export const LARGE_RENDER_THRESHOLD = 30;

// immediate 只控制首批是否同步插入；progressive 明确允许大历史窗口异步补齐。
export function shouldUseImmediateMessageRender(
  messageCount: number,
  immediate: boolean,
  progressive: boolean,
  historyPending = false,
): boolean {
  // 历史尚未补齐时，即使当前缓存窗口较小，也要避免后续快照与历史批次互相阻塞。
  return immediate && !historyPending && (!progressive || messageCount <= LARGE_RENDER_THRESHOLD);
}
