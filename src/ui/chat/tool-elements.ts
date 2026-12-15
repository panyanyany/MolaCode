import { getRecordingCapture, recordTraffic } from '../../diagnostics/session-recorder';
import { isToolDetailRef } from '../../shared/tool-details';
import { composeState, sessionState } from '../../state';
import { nextLocalId, recoverToolDetails } from './context';
import { loadToolDetail, recordToolDetailOpen } from './tool-detail-loader';
import { toolDetailRecovery } from './tool-detail-errors';
import { buildToolContentElement } from './tool-content';
import {
  toolGroupSummaryText,
  toolKind,
  toolStateClass,
  toolStateLabel,
  toolSubtitle,
  toolTitle,
} from './tool-model';
import type { ToolCallSegment } from './types';
import { isAskQuestionToolName } from '../../shared/ask-question-tool';
import { isImageGenerationKind } from '../../shared/generated-images';

function applyToolSummary(summary: Element, tool: ToolCallSegment, done: boolean): void {
  summary.innerHTML = '';
  const stateClass = toolStateClass(tool, done);
  const icon = document.createElement('span');
  icon.className = `tool-call-icon ${stateClass}`;

  const main = document.createElement('span');
  main.className = 'tool-call-summary-main';
  const label = document.createElement('span');
  label.className = 'tool-call-label';
  label.textContent = toolTitle(tool);
  main.appendChild(label);

  const subtitleText = toolSubtitle(tool);
  if (subtitleText) {
    const subtitle = document.createElement('span');
    subtitle.className = 'tool-call-subtitle';
    subtitle.textContent = subtitleText;
    main.appendChild(subtitle);
  }

  const state = document.createElement('span');
  state.className = `tool-call-state ${stateClass}`;
  state.textContent = toolStateLabel(tool, done);

  summary.appendChild(icon);
  summary.appendChild(main);
  summary.appendChild(state);
}

// 详情仅归属当前 DOM；异步返回不能写入新会话或污染权威缓存。
const toolViews = new WeakMap<Element, { tool: ToolCallSegment; invalidate: () => void; render: () => void | Promise<void> }>();

/** 回放等待实际水合终态，同时网络事件继续由 driver 投递。 */
export function openRecordedToolDetail(toolId: string): void | Promise<void> {
  const element = document.getElementById(`tool-${toolId}`);
  const view = element && toolViews.get(element);
  if (!(element instanceof HTMLDetailsElement) || !view) throw new Error(`Replay tool detail target missing: ${toolId}`);
  element.open = true;
  return view.render();
}

/** 更新折叠工具只更新摘要，展开后才解析 Markdown/构建正文。 */
export function updateToolCallElement(toolUseId: string, result: unknown): void {
  const el = document.getElementById(`tool-${toolUseId}`);
  if (!el) {
    // 错误示范：延迟组没有子 DOM 是正常状态，不能因此漏掉完成/失败的摘要更新。
    for (const group of document.querySelectorAll('.tool-group')) {
      const saved = deferredToolIndex.get(group)?.get(toolUseId);
      if (!saved) continue;
      Object.assign(saved, composeState.activeToolCalls.get(toolUseId), { done: true });
      if (result !== undefined) saved.result = result;
      refreshToolGroupSummary(group);
    }
    return;
  }
  if (el instanceof HTMLElement && el.dataset.askQuestionCard === '1') {
    // 独立渲染的提问卡片不依赖 tool-call 折叠视图，工具回执到达时无需重建卡片。
    return;
  }
  const view = toolViews.get(el);
  const tool = composeState.activeToolCalls.get(toolUseId) || view?.tool;
  if (!tool) throw new Error(`Tool view model missing: ${toolUseId}`);
  tool.done = true;
  if (result !== undefined) tool.result = result;
  if (view) { view.tool = tool; view.invalidate(); }
  const summary = el.querySelector('summary');
  if (summary) applyToolSummary(summary, tool, true);
  if (!isAskQuestionToolName(tool.name)) view?.render();
  refreshToolGroupSummary(el.closest('.tool-group'));
}

/** 原生 details 的 toggle 是唯一水合入口；图片仍默认展开，交互问题保持立即初始化。 */
export function createToolCallElement(toolUseId: string, tool: ToolCallSegment, done: boolean): HTMLDetailsElement {
  const details = document.createElement('details');
  details.className = 'tool-call msg-segment';
  details.id = `tool-${toolUseId}`;
  details.dataset.toolName = tool.name || '';
  const kind = toolKind(tool);
  if (isImageGenerationKind(kind)) details.open = true;
  if (kind) {
    details.dataset.toolKind = kind;
    details.classList.add(`codex-${kind.replace(/_/g, '-')}`);
  }
  const summary = document.createElement('summary');
  applyToolSummary(summary, tool, done);
  details.appendChild(summary);
  let content = document.createElement('div');
  content.className = 'tool-call-content';
  details.appendChild(content);
  let pending: Promise<void> | null = null, hydrated = false;
  let renderedTool: ToolCallSegment | null = null;
  const view = { tool: { ...tool, done }, invalidate: () => { renderedTool = null; }, render };
  toolViews.set(details, view);
  function replaceContent(next: HTMLElement): void { content.replaceWith(next); content = next as HTMLDivElement; }
  /** 错误示范：展开时无条件重建问题控件，会丢掉触屏选项并让确认退回第一项。 */
  function renderContent(): void {
    if (renderedTool === view.tool) return;
    replaceContent(buildToolContentElement(view.tool));
    renderedTool = view.tool;
  }
  function render(): void | Promise<void> {
    if (!details.open && !isAskQuestionToolName(tool.name)) return;
    // 已取得的完整详情只在此视图存活，后续流式结果优先更新它。
    if (!view.tool.detailRef || hydrated) { renderContent(); return; }
    if (pending) return pending;
    recordToolDetailOpen(view.tool);
    content.textContent = '正在加载工具详情…';
    const expected = view.tool;
    pending = loadToolDetail(expected).then(full => {
      if (!details.isConnected || view.tool !== expected) return;
      view.tool = { ...full, done: view.tool.done }; hydrated = true;
      renderContent();
    }).catch(error => {
      if (!details.isConnected || view.tool !== expected) return;
      console.error('[tool-details] load failed', error);
      const failure = toolDetailRecovery(error);
      content.textContent = failure.message;
      if (failure.action === 'authenticate') { recoverToolDetails('authenticate'); return; }
      if (failure.action === 'none') return;
      const retry = document.createElement('button'); retry.type = 'button';
      retry.textContent = failure.action === 'refresh' ? '刷新会话' : '重试';
      retry.onclick = () => { if (failure.action === 'refresh') recoverToolDetails('refresh'); else render(); };
      content.appendChild(retry);
    }).finally(() => {
      pending = null;
      if (details.isConnected && view.tool !== expected && !hydrated) render();
    });
    return pending;
  }
  details.addEventListener('toggle', () => { if (details.open) render(); });
  render();
  return details;
}

const groupBatchActions = new WeakMap<Element, () => void>();

/** 回放与用户展开/翻页共用批次入口，未找到目标时显式失败。 */
export function showRecordedToolGroupBatch(target: string | { groupId?: string; firstToolId?: string }): void {
  const { groupId, firstToolId } = typeof target === 'string' ? { firstToolId: target } : target;
  const group = Array.from(document.querySelectorAll<HTMLElement>('.tool-group'))
    .find(element => groupId ? element.dataset.groupId === groupId : !!firstToolId && element.dataset.firstToolId === firstToolId);
  const append = group && groupBatchActions.get(group);
  if (!(group instanceof HTMLDetailsElement) || !append) throw new Error(`Replay tool group target missing: ${groupId || firstToolId}`);
  group.open = true; append();
}

const deferredGroups = new WeakMap<Element, ToolCallSegment[]>();
// 索引跟随分组 DOM 回收，不在全局 Map 中保留已切换会话的视图。
const deferredToolIndex = new WeakMap<Element, Map<string, ToolCallSegment>>();

export function refreshToolGroupSummary(group: Element | null): void {
  if (!group) return;
  const summary = group.querySelector('.tool-group-summary');
  const inner = group.querySelector('.tool-group-inner');
  if (!summary || !inner) return;
  const items = Array.from(inner.querySelectorAll(':scope > .tool-call')).map((call: Element) => {
    const callEl = call as HTMLElement;
    const toolUseId = callEl.id ? callEl.id.replace(/^tool-/, '') : '';
    const active = toolUseId ? composeState.activeToolCalls.get(toolUseId) : null;
    const fallbackTool: ToolCallSegment = {
      id: toolUseId,
      name: callEl.dataset.toolName || '',
      kind: callEl.dataset.toolKind || null,
      done: !callEl.querySelector('.tool-call-state.running'),
      meta: active?.meta || null,
    };
    return active ? { ...active, id: toolUseId } : toolViews.get(call)?.tool || fallbackTool;
  });
  const saved = deferredGroups.get(group);
  if (saved) {
    const byId = new Map(items.map(item => [item.id, item]));
    const savedIds = new Set(saved.map(item => item.id));
    summary.textContent = toolGroupSummaryText([
      ...saved.map(item => byId.get(item.id) || composeState.activeToolCalls.get(item.id || '') || item),
      ...items.filter(item => !savedIds.has(item.id)),
    ]);
  } else summary.textContent = toolGroupSummaryText(items);
}

export function createToolGroupElement(toolItems: ToolCallSegment[] = [], groupId?: string): HTMLDetailsElement {
  const group = document.createElement('details');
  group.className = 'tool-group msg-segment';
  const summary = document.createElement('summary');
  summary.className = 'tool-group-summary';
  group.appendChild(summary);
  const inner = document.createElement('div');
  inner.className = 'tool-group-inner';
  group.appendChild(inner);
  const append = (tools: ToolCallSegment[]) => tools.forEach(tool => {
    inner.appendChild(createToolCallElement(tool.id || nextLocalId('saved'), tool, tool.done !== false));
  });
  // 错误示范：折叠分组也创建几千个工具子树，会阻塞缓存显示及网络请求。
  if (toolItems.length >= 128 && !toolItems.some(item => isAskQuestionToolName(item.name))) {
    deferredGroups.set(group, toolItems);
    deferredToolIndex.set(group, new Map(toolItems.flatMap(item => item.id ? [[item.id, item] as const] : [])));
    group.dataset.firstToolId = toolItems[0].id || '';
    if (groupId) group.dataset.groupId = groupId;
    else if (toolItems[0].id) group.dataset.groupId = JSON.stringify(['tool', toolItems[0].id]);
    let rendered = 0;
    const renderedCalls = new WeakSet<Element>();
    const more = document.createElement('button'); more.type = 'button'; more.textContent = '显示更多工具';
    const appendBatch = () => {
      more.remove();
      const ref = toolItems[0].detailRef;
      const context = { sessionId: isToolDetailRef(ref) ? ref.sessionId : sessionState.currentSessionId || undefined };
      if (group.dataset.groupId) recordTraffic('action', { name: 'showToolGroupBatch', groupId: group.dataset.groupId,
        firstToolId: toolItems[0].id }, context);
      else {
        // 错误示范：旧工具无 ID 时录制 undefined，页面能展开但样本永远找不到回放目标。
        console.error('[tool-group] recording identity missing', new Error('Tool group has no stable message or tool identity'));
        getRecordingCapture().reserve('action', context, 0)?.discard('missing-tool-group-identity');
      }
      // 旧工具可能没有 ID；用本批次实际持有的节点定位流式追加项，不能把第二批插到第一批前面。
      const extra = Array.from(inner.children).find(element => !renderedCalls.has(element)) || null;
      for (const tool of toolItems.slice(rendered, rendered + 100)) {
        const current = composeState.activeToolCalls.get(tool.id || '') || tool;
        const element = createToolCallElement(tool.id || nextLocalId('saved'), current, current.done !== false);
        renderedCalls.add(element);
        inner.insertBefore(element, extra);
      }
      rendered += 100;
      if (rendered < toolItems.length) inner.appendChild(more);
    };
    groupBatchActions.set(group, appendBatch);
    more.onclick = appendBatch;
    group.addEventListener('toggle', () => { if (group.open && rendered === 0) appendBatch(); });
  } else append(toolItems);
  refreshToolGroupSummary(group);
  return group;
}
