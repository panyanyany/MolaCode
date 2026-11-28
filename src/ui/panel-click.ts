/** 面板外点关闭判定的公共实现；抽成纯函数便于在 Node 测试环境回归。 */

/**
 * 判定点击事件是否发生在指定面板内。
 * 必须优先使用 `event.composedPath()`：它在事件派发瞬间就固定了传播路径，
 * 即使处理器同步重建 DOM（如调试面板分组标签点击后 `innerHTML` 重建标签条），
 * 让事件 target 变成游离节点、`closest()` 沿现存祖先查不到面板，归属判断依然正确。
 * `fallbackWithin` 是 `target.closest()` 的结果，仅在事件对象不支持 composedPath 时兜底。
 */
export function isEventWithinPanel(
  event: { composedPath?: () => EventTarget[] },
  fallbackWithin: boolean,
  panelId: string,
): boolean {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
  if (path && path.length > 0) {
    return path.some((node) => (node as { id?: unknown } | null)?.id === panelId);
  }
  return fallbackWithin;
}
