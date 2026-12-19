/**
 * 虚拟列表的 DOM 协调与可见锚点辅助模块：
 * 将行挂载/卸载/原位指纹替换、可见锚点查找与流式内容接管从 VirtualMessageList 主控类中拆出，
 * 保持主控类聚焦虚拟器生命周期与滚动策略。
 */

import type { VirtualItem, Virtualizer } from '@tanstack/virtual-core';
import { resolveLogicalMessageIdentity } from './virtual-message-keys';
import type { ChatMessage } from './types';

export interface MountedVirtualRow {
  key: string;
  index: number;
  fingerprint: string;
  wrapper: HTMLElement;
  messageEl: HTMLElement;
  live?: boolean;
}

export interface ReconcileVirtualRowsInput {
  virtualizer: Virtualizer<HTMLElement, HTMLElement>;
  listEl: HTMLElement;
  virtualItems: readonly VirtualItem[];
  messages: readonly ChatMessage[];
  itemFingerprints: readonly string[];
  mountedRows: Map<string, MountedVirtualRow>;
  buildMessageElement: (message: ChatMessage) => HTMLElement;
  getLiveElement?: (key: string) => HTMLElement | undefined;
}

/** 创建虚拟列表舞台容器元素。 */
export function createVirtualStageElement(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'messages-virtual-list';
  el.dataset.virtualStage = 'true';
  return el;
}

/** 按逻辑索引升序返回当前已挂载的消息 DOM 节点，屏蔽挂载先后导致的 DOM 乱序。 */
export function getMountedElementsInLogicalOrder(mountedRows: ReadonlyMap<string, MountedVirtualRow>): HTMLElement[] {
  if (mountedRows.size === 0) return [];
  return [...mountedRows.values()]
    .sort((a, b) => a.index - b.index)
    .map(row => row.messageEl);
}

/** 检查已挂载的用户消息节点是否被外部异常从 DOM 移除（兼容缺口自愈回归）。 */
export function hasDetachedUserMessageRow(
  mountedRows: ReadonlyMap<string, MountedVirtualRow>,
  messages: readonly ChatMessage[],
  userIdentities: ReadonlySet<string>,
): boolean {
  for (const row of mountedRows.values()) {
    const message = messages[row.index];
    if (!message || message.role !== 'user') continue;
    const identity = resolveLogicalMessageIdentity(message);
    if (identity && userIdentities.has(identity) && (!row.messageEl.isConnected || !row.wrapper.isConnected)) {
      return true;
    }
  }
  return false;
}

/** 获取当前已挂载虚拟行中按逻辑顺序排好的首条可见消息（供终态滚动诊断、大纲高亮与 Item-Key 锚点恢复使用）。 */
export function findVisibleAnchorRow(
  container: HTMLElement,
  mountedRows: ReadonlyMap<string, MountedVirtualRow>,
  messages: readonly ChatMessage[],
): { key: string; index: number; element: HTMLElement; message: ChatMessage; offsetTop: number } | null {
  if (mountedRows.size === 0 || typeof container.getBoundingClientRect !== 'function') return null;
  const viewportTop = container.getBoundingClientRect().top + container.clientTop;
  const sorted = [...mountedRows.values()].sort((a, b) => a.index - b.index);
  for (const row of sorted) {
    const rect = row.wrapper.getBoundingClientRect();
    if (rect.bottom > viewportTop) {
      const message = messages[row.index];
      if (!message) continue;
      return {
        key: row.key,
        index: row.index,
        element: row.messageEl,
        message,
        offsetTop: Math.round(rect.top - viewportTop),
      };
    }
  }
  return null;
}

/** 执行单轮虚拟窗口 DOM 协调：批量卸载离屏行并一次清理缓存、按指纹原地更新变更项、挂载新进入窗口的行。 */
export function reconcileVirtualRows(input: ReconcileVirtualRowsInput): void {
  const { virtualizer, listEl, virtualItems, messages, itemFingerprints, mountedRows, buildMessageElement } = input;
  const totalSize = virtualizer.getTotalSize();
  listEl.style.height = `${Math.max(0, Math.round(totalSize))}px`;

  const nextKeys = new Set<string>(virtualItems.map(item => String(item.key)));
  // 1) 先批量从 DOM 移除离开视口的虚拟行，循环结束后统一调用一次 measureElement(null) 清理缓存。
  let removedAny = false;
  for (const [key, row] of mountedRows) {
    if (nextKeys.has(key)) continue;
    row.wrapper.remove();
    mountedRows.delete(key);
    removedAny = true;
  }
  if (removedAny) {
    virtualizer.measureElement(null);
  }

  // 2) 挂载新进入窗口的行，或原地更新位置与变化内容。
  const canMeasureDom = typeof ResizeObserver !== 'undefined';
  for (const [position, vItem] of virtualItems.entries()) {
    const key = String(vItem.key);
    const message = messages[vItem.index];
    if (!message) continue;
    const fingerprint = itemFingerprints[vItem.index] ?? '';
    const live = input.getLiveElement?.(key);
    const existing = mountedRows.get(key);
    // 若已记录挂载行被外部异常从 DOM 移除（如缺口自愈场景），清理死引用并原地重新挂载，无需销毁整个虚拟器。
    if (existing && existing.wrapper.isConnected && existing.messageEl.isConnected) {
      if (live) existing.live = true;
      existing.index = vItem.index;
      existing.wrapper.dataset.index = String(vItem.index);
      existing.wrapper.style.transform = `translateY(${Math.round(vItem.start)}px)`;
      if (!live && (existing.live || existing.fingerprint !== fingerprint)) {
        const replacement = buildMessageElement(message);
        const current = existing.messageEl;
        if (existing.live && message.role === 'assistant' && typeof current.replaceChildren === 'function') {
          // 流式结束后保留气泡根节点和测量行，清除临时身份并换入权威正文及操作区。
          for (const name of current.getAttributeNames()) {
            if (!replacement.hasAttribute(name)) current.removeAttribute(name);
          }
          for (const attr of Array.from(replacement.attributes)) current.setAttribute(attr.name, attr.value);
          current.replaceChildren(...Array.from(replacement.childNodes));
        } else {
          current.replaceWith(replacement);
          existing.messageEl = replacement;
        }
        existing.live = false;
        existing.fingerprint = fingerprint;
        // 原位替换后默认 measureElement 会命中旧缓存；若已有实测高度则直接调用 resizeItem 立即刷新布局。
        const measuredHeight = Math.round(existing.wrapper.offsetHeight || 0);
        if (measuredHeight > 0) {
          virtualizer.resizeItem(vItem.index, measuredHeight);
        } else if (canMeasureDom) {
          virtualizer.measureElement(existing.wrapper);
        }
      }
      // 按当前位置逐行校正物理顺序；复用节点只在确实错位时移动。
      placeVirtualRowAtPosition(listEl, existing.wrapper, position);
      continue;
    }
    if (existing) {
      existing.wrapper.remove();
      mountedRows.delete(key);
    }

    const wrapper = document.createElement('div');
    wrapper.className = 'messages-virtual-item';
    wrapper.dataset.index = String(vItem.index);
    wrapper.dataset.virtualKey = key;
    wrapper.style.transform = `translateY(${Math.round(vItem.start)}px)`;
    const messageEl = live ?? buildMessageElement(message);
    wrapper.appendChild(messageEl);
    // 新行与复用行使用相同的当前位置规则，避免批量前插时越过未挂载的行。
    placeVirtualRowAtPosition(listEl, wrapper, position);
    mountedRows.set(key, {
      key,
      index: vItem.index,
      fingerprint,
      wrapper,
      messageEl,
      live: !!live,
    });
    // 无布局引擎环境（如 Node 单测无 ResizeObserver）不触发默认 measureElement，避免 undefined offsetHeight 污染缓存为 NaN。
    if (canMeasureDom) {
      virtualizer.measureElement(wrapper);
    }
  }
}

/** 仅在目标位置不是当前行时移动包装节点，维持真实 DOM 的阅读顺序。 */
function placeVirtualRowAtPosition(listEl: HTMLElement, wrapper: HTMLElement, position: number): void {
  const currentAtPosition = listEl.children[position] ?? null;
  if (currentAtPosition === wrapper) return;
  listEl.insertBefore(wrapper, currentAtPosition);
}
