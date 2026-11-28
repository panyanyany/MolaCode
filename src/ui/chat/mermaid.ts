import { createDiagramRenderer, loadMermaid } from './mermaid-runtime';
import { isAutoScrollPinned, scrollToBottom, updateScrollbar } from './scrollbar';

const renderDiagram = createDiagramRenderer(loadMermaid);
let observer: MutationObserver | undefined;

/** 水合单个已闭合图表；异步完成后再次检查 DOM 归属，避免写入已切走的气泡。 */
async function hydrateDiagram(wrapper: HTMLElement): Promise<void> {
  if (wrapper.dataset.mermaidState || !wrapper.isConnected) return;
  const source = wrapper.querySelector('code')?.textContent || '';
  const pane = wrapper.querySelector<HTMLElement>('.mermaid-display');
  if (!pane) return;
  wrapper.dataset.mermaidState = 'loading';
  // 首次加载引擎也属于绘图阶段；不能静默停在源码，让用户误以为没有启用图表。
  pane.textContent = '正在绘制图表…';
  pane.setAttribute('aria-busy', 'true');
  wrapper.classList.add('preview-mode');
  const button = wrapper.querySelector('.code-preview-btn');
  if (button) button.textContent = 'Source';
  try {
    const svg = await renderDiagram(source, () => wrapper.isConnected);
    if (svg === undefined || !wrapper.isConnected) return;
    const pinned = isAutoScrollPinned();
    // Shadow DOM 隔离缓存 SVG 的内部 id/style；同一图重复出现也不会互相引用节点。
    // PC 气泡只展示有界缩略图；限制放在 Shadow DOM 内，全屏副本不继承。
    pane.attachShadow({ mode: 'open' }).innerHTML = `<style>:host{display:block}svg{display:block;max-width:100%;height:auto;margin:auto}@media(min-width:769px){svg{width:auto;max-width:min(100%,640px)!important;max-height:480px;object-fit:contain}}</style>${svg}`;
    wrapper.dataset.mermaidState = 'ready';
    pane.setAttribute('aria-busy', 'false');
    const fullscreenButton = wrapper.querySelector<HTMLButtonElement>('.mermaid-fullscreen-btn');
    if (fullscreenButton) fullscreenButton.disabled = false;
    if (wrapper.dataset.mermaidView !== 'source') wrapper.classList.add('preview-mode');
    if (button) button.textContent = wrapper.classList.contains('preview-mode') ? 'Source' : 'View';
    updateScrollbar();
    if (pinned) scrollToBottom(true);
  } catch (error) {
    if (!wrapper.isConnected) return;
    wrapper.dataset.mermaidState = 'error';
    pane.setAttribute('aria-busy', 'false');
    pane.setAttribute('role', 'status');
    wrapper.classList.remove('preview-mode');
    if (button) button.textContent = 'View';
    // 用 textContent 呈现错误，保留源码；日志保留原始异常而非吞掉堆栈。
    pane.textContent = `Mermaid 渲染失败：${error instanceof Error ? error.message : String(error)}`;
    console.error('[mermaid] diagram render failed', error);
  }
}

/** 仅扫描本批新增节点，兼容历史分批渲染、水合与流式替换，不反复遍历全部历史。 */
function hydrateAddedRoot(root: Element): void {
  if (root.matches('[data-mermaid]')) void hydrateDiagram(root as HTMLElement);
  root.querySelectorAll<HTMLElement>('[data-mermaid]').forEach((node) => void hydrateDiagram(node));
}

/** 使用原生 DOM 观察统一接入气泡入口，避免在每种消息/工具/历史渲染路径重复挂钩。 */
export function setupMermaidRendering(): void {
  if (observer || typeof MutationObserver === 'undefined') return;
  const messages = document.getElementById('messages');
  if (!messages) return;
  observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType === 1) hydrateAddedRoot(node as Element);
      }
    }
  });
  observer.observe(messages, { childList: true, subtree: true });
  hydrateAddedRoot(messages);
}
