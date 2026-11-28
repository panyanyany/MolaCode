/** 用原生 dialog 提供移动端可用的全屏查看，避免依赖 iPhone 不一致的 Fullscreen API。 */
export function openMermaidFullscreen(button: HTMLElement): void {
  const original = button.closest('[data-mermaid]')?.querySelector('.mermaid-display')?.shadowRoot?.querySelector('svg');
  if (!original) return;
  // 同时只保留一个查看器；复制已由官方 strict 模式生成的 SVG，不重新解析图表。
  document.querySelector<HTMLDialogElement>('.mermaid-fullscreen')?.close();
  const dialog = document.createElement('dialog');
  dialog.className = 'mermaid-fullscreen';
  dialog.setAttribute('aria-label', 'Mermaid 图表全屏查看');
  dialog.innerHTML = `<div class="mermaid-fullscreen-toolbar">
    <strong>Mermaid</strong><div class="mermaid-fullscreen-actions">
    <button type="button" data-action="out" aria-label="缩小图表">−</button>
    <button type="button" data-action="fit">适应宽度</button>
    <button type="button" data-action="in" aria-label="放大图表">＋</button>
    <button type="button" data-action="close" aria-label="关闭全屏图表" autofocus>关闭</button>
    </div></div>`;
  const viewport = document.createElement('div');
  viewport.className = 'mermaid-fullscreen-viewport';
  dialog.appendChild(viewport);
  // Shadow DOM 继续隔离缓存 SVG 的 id/style，不影响气泡里的原图。
  const host = document.createElement('div');
  host.className = 'mermaid-fullscreen-canvas';
  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = ':host{display:block}svg{display:block;max-width:none!important;height:auto!important}';
  const svg = original.cloneNode(true) as SVGSVGElement;
  shadow.append(style, svg);
  viewport.appendChild(host);
  const naturalWidth = original.viewBox.baseVal.width || original.getBoundingClientRect().width;
  let scale = 1;
  /** 适应比例作为缩放边界的基准，超宽图也能完整缩小，后续操作不会跳大。 */
  const fitScale = () => (viewport.clientWidth - 32) / naturalWidth;
  /** 缩放只改变全屏副本宽度，超出视口时使用原生双向滚动。 */
  const resize = (nextScale: number) => {
    const fit = fitScale();
    const minimum = Math.min(0.1, fit / 10);
    const maximum = Math.max(4, fit * 4);
    scale = Math.min(maximum, Math.max(minimum, nextScale));
    svg.style.width = `${naturalWidth * scale}px`;
    host.style.width = `${naturalWidth * scale}px`;
  };
  dialog.addEventListener('click', (event) => {
    const action = (event.target as Element).closest<HTMLButtonElement>('[data-action]')?.dataset.action;
    if (action === 'close') dialog.close();
    else if (action === 'fit') resize(fitScale());
    else if (action === 'in') resize(scale * 1.25);
    else if (action === 'out') resize(scale / 1.25);
  });
  // 原生 Escape/cancel 和关闭按钮共用清理；原节点已被流式刷新移除时，不强行恢复焦点。
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (button.isConnected && !document.querySelector('.mermaid-fullscreen[open]')) button.focus();
  }, { once: true });
  document.body.appendChild(dialog);
  dialog.showModal();
  resize(Math.min(1, fitScale()));
}
