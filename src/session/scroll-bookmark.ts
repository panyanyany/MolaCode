// 滚动书签契约：书签必须绑定渲染内容，避免内容变化后套用旧视口。

export type SessionScrollBookmark = {
  bottomOffset: number;
  /** 逻辑消息 Item-Key 锚点：虚拟列表跨会话恢复优先按消息 Key 定位，不依赖易漂移的 scrollHeight。 */
  anchorKey?: string;
  anchorOffset?: number;
  renderSnapshotKey: string;
  childCount: number;
  lastIdentity: string;
};

/** 从 DOM 提取轻量内容指纹：优先读虚拟列表逻辑计数与末条身份，单测裸 DOM 回退读子节点。 */
export function getSessionScrollContentKey(element: Element): {
  renderSnapshotKey: string;
  childCount: number;
  lastIdentity: string;
} {
  const lastChild = element.lastElementChild;
  const virtualCountAttr = element.getAttribute('data-render-message-count');
  const virtualLastIdentityAttr = element.getAttribute('data-render-last-identity');
  return {
    renderSnapshotKey: element.getAttribute('data-render-snapshot-key') || '',
    childCount: virtualCountAttr !== null ? Number(virtualCountAttr) || 0 : element.children.length,
    lastIdentity: virtualLastIdentityAttr !== null
      ? virtualLastIdentityAttr
      : (lastChild?.getAttribute('data-message-identity') || ''),
  };
}

/** 只有内容完全一致时才恢复阅读位置；内容变化时保留渲染器当前位置语义。 */
export function shouldRestoreSessionScrollBookmark(
  bookmark: SessionScrollBookmark | undefined,
  element: Element,
): boolean {
  if (!bookmark) return false;
  const currentKey = getSessionScrollContentKey(element);
  return bookmark.renderSnapshotKey === currentKey.renderSnapshotKey
    && bookmark.childCount === currentKey.childCount
    && bookmark.lastIdentity === currentKey.lastIdentity;
}
