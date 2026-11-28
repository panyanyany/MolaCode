export function shouldPreserveStreamingSnapshot(options: {
  isCurrentSession: boolean;
  isGenerating: boolean;
  currentSessionRunning: boolean;
  snapshotIsRunning?: boolean;
  hasUnrenderedUserMessages?: boolean;
}): boolean {
  // 只有本端确实在「本地流式生成」时才保留既有气泡。不能只凭共享的 currentSessionRunning：
  // 打开/观察另一个设备起的运行中会话时，本端并没有本地流式气泡，保留会跳过权威快照重渲染，
  // 结果是新到达的 user 消息不显示、且新回复被 adopt 合并进上一轮 assistant 气泡。
  if (!options.isCurrentSession || !options.isGenerating) return false;
  // 服务端明确报告已完成时，必须允许快照清理前端的“正在回复”状态。
  if (options.snapshotIsRunning === false) return false;
  // isGenerating 可能跨断线保留；它不能证明恢复包中的用户消息已经画出来。
  // 仅比较稳定身份，不比较正文长度或条数；本地流式 assistant 占位本来就可能没有身份。
  if (options.hasUnrenderedUserMessages) return false;
  return true;
}
