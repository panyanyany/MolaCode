/**
 * 虚拟列表的 DOM 协调与可见锚点辅助模块：
 * 将行挂载/卸载/原位指纹替换、可见锚点查找与常规流尾部清理从 VirtualMessageList 主控类中拆出，
 * 保持主控类聚焦虚拟器生命周期与滚动策略。
 */

import type { VirtualItem, Virtualizer } from '@tanstack/virtual-core';
import type { ChatMessage } from './types';

export interface MountedVirtualRow {
  key: string;
  index: number;
  fingerprint: string;
  wrapper: HTMLElement;
  messageEl: HTMLElement;
}

export interface ReconcileVirtualRowsInput {
  virtualizer: Virtualizer<HTMLElement, HTMLElement>;
  listEl: HTMLElement;
  virtualItems: readonly VirtualItem[];
  messages: readonly ChatMessage[];
  itemFingerprints: readonly string[];
  mountedRows: Map<string, MountedVirtualRow>;
  buildMessageElement: (message: ChatMessage) => HTMLElement;
}

/** 清理 #messages 尾部常规流中的临时节点（#streaming-msg、乐观用户消息等），保留舞台与顶部历史横幅。 */
export function clearLiveTailNodesInContainer(container: HTMLElement, listEl: HTMLElement | null): void {
  const children = Array.from(container.children);
  for (const child of children) {
    if (child === listEl) continue;
    if (child.classList.contains('history-banner')) continue;
    child.remove();
  }
}

/** 获取当前已挂载虚拟行中按逻辑顺序排好的首条可见消息（供终态滚动诊断与大纲高亮使用）。 */
export function findVisibleAnchorRow(
  container: HTMLElement,
  mountedRows: ReadonlyMap<string, MountedVirtualRow>,
  messages: readonly ChatMessage[],
): { index: number; element: HTMLElement; message: ChatMessage; offsetTop: number } | null {
  if (mountedRows.size === 0 || typeof container.getBoundingClientRect !== 'function') return null;
  const viewportTop = container.getBoundingClientRect().top + container.clientTop;
  const sorted = [...mountedRows.values()].sort((a, b) => a.index - b.index);
  for (const row of sorted) {
    const rect = row.wrapper.getBoundingClientRect();
    if (rect.bottom > viewportTop) {
      const message = messages[row.index];
      if (!message) continue;
      return {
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
  for (const vItem of virtualItems) {
    const key = String(vItem.key);
    const message = messages[vItem.index];
    if (!message) continue;
    const fingerprint = itemFingerprints[vItem.index] ?? '';
    const existing = mountedRows.get(key);
    if (existing) {
      existing.index = vItem.index;
      existing.wrapper.dataset.index = String(vItem.index);
      existing.wrapper.style.transform = `translateY(${Math.round(vItem.start)}px)`;
      if (existing.fingerprint !== fingerprint) {
        const replacement = buildMessageElement(message);
        existing.messageEl.replaceWith(replacement);
        existing.messageEl = replacement;
        existing.fingerprint = fingerprint;
        // 原位替换后默认 measureElement 会命中旧缓存；若已有实测高度则直接调用 resizeItem 立即刷新布局。
        const measuredHeight = Math.round(existing.wrapper.offsetHeight || 0);
        if (measuredHeight > 0) {
          virtualizer.resizeItem(vItem.index, measuredHeight);
        } else if (canMeasureDom) {
          virtualizer.measureElement(existing.wrapper);
        }
      }
      continue;
    }

    const wrapper = document.createElement('div');
    wrapper.className = 'messages-virtual-item';
    wrapper.dataset.index = String(vItem.index);
    wrapper.dataset.virtualKey = key;
    wrapper.style.transform = `translateY(${Math.round(vItem.start)}px)`;
    const messageEl = buildMessageElement(message);
    wrapper.appendChild(messageEl);
    listEl.appendChild(wrapper);
    mountedRows.set(key, {
      key,
      index: vItem.index,
      fingerprint,
      wrapper,
      messageEl,
    });
    // 无布局引擎环境（如 Node 单测无 ResizeObserver）不触发默认 measureElement，避免 undefined offsetHeight 污染缓存为 NaN。
    if (canMeasureDom) {
      virtualizer.measureElement(wrapper);
    }
  }
}
