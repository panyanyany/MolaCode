// 滚动书签契约：书签必须绑定渲染内容，避免内容变化后套用旧视口。

export type SessionScrollBookmark = {
  bottomOffset: number;
  renderSnapshotKey: string;
  childCount: number;
  lastIdentity: string;
};

/** 从 DOM 提取轻量内容指纹：渲染指纹 + 消息数量 + 最后一条消息稳定 ID。 */
export function getSessionScrollContentKey(element: Element): {
  renderSnapshotKey: string;
  childCount: number;
  lastIdentity: string;
} {
  const lastChild = element.lastElementChild;
  return {
    renderSnapshotKey: element.getAttribute('data-render-snapshot-key') || '',
    childCount: element.children.length,
    lastIdentity: lastChild?.getAttribute('data-message-identity') || '',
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
