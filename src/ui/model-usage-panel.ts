import type { QuotaResult, UsageResult, UsageRow } from '../shared/model-usage';
import { formatQuotaPercent, quotaStatus, isQuotaWindowEffective } from './quota-state';

type Scope = 'session' | 'project' | 'all';
type AgentFilter = 'all' | 'codex' | 'agy';

export type ModelUsagePanelOptions = {
  getSessionId: () => string | null;
  getToken: () => string;
  getAgent: () => string;
  getQuota?: (agent: 'codex' | 'agy') => QuotaResult | undefined;
  refreshQuota?: (agent: 'codex' | 'agy') => void;
};

const AGENTS: Array<{ key: AgentFilter; label: string }> = [
  { key: 'all', label: '全部' }, { key: 'codex', label: 'Codex' }, { key: 'agy', label: 'Antigravity' },
];
const SCOPES: Array<{ key: Scope; label: string }> = [
  { key: 'session', label: '本会话' }, { key: 'project', label: '本项目' }, { key: 'all', label: '全部' },
];
const USAGE_COLORS = ['#b8e63b', '#f2bf57', '#77c9b3', '#9e91ec', '#e58a70', '#62a9e5', '#d58ac7', '#89bd73'];

function quotaWindowLabel(group: string, label: string): string {
  const family = group === 'codex' ? '' : group.replace(/ models$/i, '').replace('Claude and GPT', 'Claude / GPT');
  return [family, label].filter(Boolean).join(' · ') || '额度窗口';
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function numberText(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  return Math.round(value).toLocaleString('zh-CN');
}

function formatCountdown(resetsAt: number | null, now: number): string {
  if (resetsAt === null || !Number.isFinite(resetsAt)) return '重置时间未知';
  const minutes = Math.max(0, Math.ceil((resetsAt - now) / 60_000));
  if (minutes === 0) return '即将重置';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  const wait = days ? `${days}天${hours}小时` : hours ? `${hours}小时${rest}分` : `${rest}分钟`;
  return wait + '后重置';
}

/** 纯 DOM 面板将 UI 生命周期和按钮入口解耦，便于由 app 层统一装配。 */
export function createModelUsagePanel(host: HTMLElement, options: ModelUsagePanelOptions) {
  const root = element('div', 'model-usage-overlay');
  root.hidden = true;
  root.setAttribute('data-model-usage-root', '');
  const backdrop = element('button', 'model-usage-backdrop');
  backdrop.type = 'button'; backdrop.setAttribute('aria-label', '关闭模型用量');
  const panel = element('section', 'model-usage-panel') as HTMLElement;
  panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-labelledby', 'model-usage-title');
  const grabber = element('div', 'model-usage-grabber'); grabber.setAttribute('aria-hidden', 'true');
  const header = element('header', 'model-usage-header');
  const title = element('h2', '', '模型用量'); title.id = 'model-usage-title';
  const headerActions = element('div', 'model-usage-header-actions');
  const refreshButton = element('button', 'model-usage-icon-button', '↻') as HTMLButtonElement;
  refreshButton.type = 'button'; refreshButton.setAttribute('aria-label', '重新读取模型用量缓存'); refreshButton.title = '重新读取缓存（后台每 5 分钟自动更新）';
  const closeButton = element('button', 'model-usage-icon-button', '×') as HTMLButtonElement;
  closeButton.type = 'button'; closeButton.setAttribute('aria-label', '关闭模型用量');
  headerActions.append(refreshButton, closeButton); header.append(title, headerActions);
  const scopeTabs = element('div', 'model-usage-tabs'); scopeTabs.setAttribute('role', 'tablist'); scopeTabs.setAttribute('aria-label', '统计范围');
  const agentFilters = element('div', 'model-usage-filters'); agentFilters.setAttribute('role', 'group'); agentFilters.setAttribute('aria-label', 'Agent 筛选');
  const content = element('div', 'model-usage-content');
  const live = element('div', 'model-usage-live'); live.setAttribute('role', 'status'); live.setAttribute('aria-live', 'polite');
  panel.append(grabber, header, scopeTabs, agentFilters, live, content); root.append(backdrop, panel); host.appendChild(root);

  let scope: Scope = options.getSessionId() ? 'session' : 'all';
  let agentFilter: AgentFilter = 'all';
  let open = false;
  let disposed = false;
  let loading = false;
  let usage: UsageResult | null = null;
  let usageError = '';
  let quotaCollapsed = true;
  let agentsExpanded = false;
  let agentLimit = 30;
  let selectedModel = '';
  let currentSessionId = options.getSessionId();
  let requestSequence = 0;
  let abortController: AbortController | null = null;
  let countdownTimer: ReturnType<typeof setInterval> | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingRetries = 0;
  let focusReturn: HTMLElement | null = null;
  let sessionToken = options.getToken();
  let quotaPreferredAgent: 'codex' | 'agy' = options.getAgent() === 'agy' ? 'agy' : 'codex';

  function makeAuthorizedRequest<T extends object>(url: string, signal: AbortSignal): Promise<T> {
    return fetch(url, { headers: { Authorization: `Bearer ${options.getToken()}` }, signal }).then(async response => {
      const payload = await response.json() as T | { error?: string };
      if (!response.ok) throw new Error(('error' in payload && payload.error) || `HTTP ${response.status}`);
      return payload as T;
    });
  }

  function syncViewport(): void {
    if (!open) return;
    const chatHeader = document.querySelector('.chat-header');
    const top = chatHeader?.getBoundingClientRect().bottom ?? Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--header-height'));
    if (Number.isFinite(top)) root.style.setProperty('--model-usage-top', `${top}px`);
    const viewport = window.visualViewport;
    if (!viewport) return;
    root.style.setProperty('--model-usage-vv-bottom', `${Math.max(0, viewport.offsetTop + viewport.height)}px`);
    root.style.setProperty('--model-usage-vv-height', `${viewport.height}px`);
  }

  function cancelRequests(): void {
    requestSequence++;
    abortController?.abort(); abortController = null;
  }

  function renderTabs(): void {
    scopeTabs.replaceChildren();
    for (const item of SCOPES) {
      const button = element('button', `model-usage-tab${scope === item.key ? ' is-active' : ''}`, item.label) as HTMLButtonElement;
      button.dataset.focusKey = 'scope-' + item.key;
      button.type = 'button'; button.disabled = item.key !== 'all' && !options.getSessionId(); button.setAttribute('role', 'tab'); button.setAttribute('aria-selected', String(scope === item.key));
      button.addEventListener('click', () => { if (scope === item.key) return; scope = item.key; content.scrollTop = 0; usage = null; usageError = ''; agentLimit = 30; selectedModel = ''; render(); if (open) void load(); });
      scopeTabs.appendChild(button);
    }
    agentFilters.replaceChildren();
    for (const item of AGENTS) {
      const button = element('button', `model-usage-filter${agentFilter === item.key ? ' is-active' : ''}`, item.label) as HTMLButtonElement;
      button.dataset.focusKey = 'filter-' + item.key;
      button.type = 'button'; button.setAttribute('aria-pressed', String(agentFilter === item.key));
      button.addEventListener('click', () => { agentFilter = item.key; content.scrollTop = 0; agentLimit = 30; selectedModel = ''; render(); });
      agentFilters.appendChild(button);
    }
  }

  function visibleRows(): UsageRow[] {
    const rows = usage?.rows ?? [];
    return agentFilter === 'all' ? rows : rows.filter(row => row.agent === agentFilter);
  }

  function renderQuota(): HTMLElement {
    const section = element('section', 'model-usage-quota');
    const codex = options.getQuota?.('codex');
    const agy = options.getQuota?.('agy');
    const states = { codex: quotaStatus(codex), agy: quotaStatus(agy) };
    const statuses = Object.values(states);
    const warning = [...(codex && states.codex === 'fresh' ? codex.windows : []).map(window => ({ ...window, agent: 'Codex' })),
      ...(agy && states.agy === 'fresh' ? agy.windows : []).map(window => ({ ...window, agent: 'Antigravity' }))]
      .filter(window => isQuotaWindowEffective(window) && window.remainingPercent <= 20).sort((a, b) => a.remainingPercent - b.remainingPercent);
    const summary = element('button', 'model-usage-quota-summary') as HTMLButtonElement;
    summary.type = 'button'; summary.setAttribute('aria-expanded', String(!quotaCollapsed));
    const summaryTitle = element('span', 'model-usage-quota-title', '账号额度');
    const summaryInfo = element('span', 'model-usage-quota-hint');
    summaryInfo.textContent = warning.length ? `${warning[0].agent} ${formatQuotaPercent(warning[0].remainingPercent)} 剩余`
      : statuses.includes('stale') ? '额度数据已过期'
      : statuses.includes('unavailable') ? '额度暂不可用'
      : statuses.includes('pending') ? '等待额度数据' : 'Codex · Antigravity';
    const chevron = element('span', 'model-usage-chevron', quotaCollapsed ? '⌄' : '⌃'); chevron.setAttribute('aria-hidden', 'true');
    summary.append(summaryTitle, summaryInfo, chevron);
    summary.addEventListener('click', () => { quotaCollapsed = !quotaCollapsed; render(); });
    section.appendChild(summary);
    if (warning.length) {
      const alert = element('div', 'model-usage-quota-alert', `${warning[0].agent} 额度较低 · ${formatQuotaPercent(warning[0].remainingPercent)} 剩余`);
      alert.setAttribute('role', 'status'); section.appendChild(alert);
    }
    if (!quotaCollapsed) {
      const accounts = element('div', 'model-usage-quota-accounts');
      const accountsOrder = quotaPreferredAgent === 'codex' ? [['codex', 'Codex'], ['agy', 'Antigravity']] as const : [['agy', 'Antigravity'], ['codex', 'Codex']] as const;
      for (const [key, label] of accountsOrder) {
        const state = states[key];
        const account = element('div', 'model-usage-quota-account');
        const accountHead = element('div', 'model-usage-quota-account-head');
        const result = key === 'codex' ? codex : agy;
        const checkedAt = result?.checkedAt ? new Date(result.checkedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
        const status = state === 'pending' ? '等待额度数据' : state === 'unavailable' ? '额度暂不可用'
          : state === 'stale' ? '数据已过期' : `${checkedAt} 更新 · 每分钟一次`;
        accountHead.append(element('strong', '', label), element('span', 'model-usage-quota-state', status));
        account.appendChild(accountHead);
        if (state === 'stale') account.appendChild(element('div', 'model-usage-inline-error', `上次更新于 ${checkedAt}`));
        if (result?.windows.length) {
          for (const window of result.windows) {
            const percent = Number.isFinite(window.remainingPercent) ? Math.max(0, Math.min(100, window.remainingPercent)) : null;
            const row = element('div', 'model-usage-quota-window');
            const rowHead = element('div', 'model-usage-quota-window-head');
            rowHead.append(element('span', '', quotaWindowLabel(window.group, window.label) + (window.resetsAt && window.resetsAt <= Date.now() ? ' · 已重置' : '')), element('strong', '', percent === null ? '—' : formatQuotaPercent(percent)));
            const track = element('div', 'model-usage-progress'); track.setAttribute('role', 'progressbar');
            track.setAttribute('aria-label', label + ' ' + quotaWindowLabel(window.group, window.label) + '剩余');
            track.setAttribute('aria-valuemin', '0'); track.setAttribute('aria-valuemax', '100');
            if (percent === null) track.setAttribute('aria-label', '剩余额度未知');
            else { track.setAttribute('aria-valuenow', String(Math.round(percent))); const fill = element('span', `model-usage-progress-fill${percent <= 20 ? ' is-low' : ''}`); fill.style.width = `${percent}%`; track.appendChild(fill); }
            const countdown = element('small', 'model-usage-reset', formatCountdown(window.resetsAt, Date.now()));
            if (window.resetsAt) countdown.title = new Date(window.resetsAt).toLocaleString();
            countdown.setAttribute('data-resets-at', window.resetsAt === null ? '' : String(window.resetsAt));
            row.append(rowHead, track, countdown);
            account.appendChild(row);
          }
        } else if (state === 'fresh') account.appendChild(element('div', 'model-usage-muted', '暂无额度窗口'));
        accounts.appendChild(account);
      }
      section.appendChild(accounts);
    }
    return section;
  }

  /** 按模型而不是代理昵称聚合，颜色、顺序与顶部占比条共用同一份结果。 */
  function renderModels(rows: UsageRow[], total: number, composition: HTMLElement): HTMLElement {
    const section = element('section', 'model-usage-models');
    section.setAttribute('aria-label', '按模型统计');
    const grouped = new Map<string, { model: string; agent: string; input: number; cached: number; output: number; reasoning: number }>();
    for (const row of rows) {
      const key = `${row.agent}\u0000${row.model}`;
      const item = grouped.get(key) ?? { model: row.model || '未知模型', agent: row.agent, input: 0, cached: 0, output: 0, reasoning: 0 };
      item.input += row.input; item.cached += row.cached; item.output += row.output; item.reasoning += row.reasoning; grouped.set(key, item);
    }
    const models = [...grouped.values()].map(item => ({ ...item, total: item.input + item.cached + item.output }));
    models.sort((a, b) => b.total - a.total);
    if (!models.length) { section.appendChild(element('div', 'model-usage-empty-compact', '暂无模型用量')); return section; }
    for (const [index, item] of models.entries()) {
      const key = `${item.agent}\u0000${item.model}`;
      const ratio = total > 0 ? item.total / total * 100 : 0;
      const color = USAGE_COLORS[index % USAGE_COLORS.length];
      const percent = ratio.toFixed(1) + '%';
      const segment = element('span', 'model-usage-composition-segment', ratio >= 17 ? percent : '');
      segment.style.backgroundColor = color;
      segment.style.width = ratio + '%';
      segment.title = `${item.model} · ${numberText(item.total)} Token · ${percent}`;
      composition.appendChild(segment);
      const row = element('div', `model-usage-model${selectedModel === key ? ' is-expanded' : ''}`);
      const button = element('button', 'model-usage-model-button') as HTMLButtonElement;
      button.dataset.focusKey = 'model-' + key;
      button.type = 'button'; button.setAttribute('aria-expanded', String(selectedModel === key));
      const dot = element('span', 'model-usage-dot'); dot.style.backgroundColor = color;
      const name = element('span', 'model-usage-model-name'); name.append(dot, element('strong', '', item.model), element('small', '', item.agent === 'codex' ? 'Codex' : 'Antigravity'));
      const count = element('span', 'model-usage-model-count'); count.append(element('strong', '', numberText(item.total)), element('small', '', `${ratio.toFixed(1)}%`));
      button.append(name, count);
      button.addEventListener('click', () => { selectedModel = selectedModel === key ? '' : key; render(); });
      row.appendChild(button);
      if (selectedModel === key) {
        const details = element('div', 'model-usage-token-details');
        for (const [label, value] of [['未缓存输入', item.input], ['缓存输入', item.cached], ['输出', item.output], ['其中推理', item.reasoning]] as const) {
          details.append(element('span', '', label), element('strong', '', numberText(value)));
        }
        row.appendChild(details);
      }
      section.appendChild(row);
    }
    return section;
  }

  function renderAgentDetails(rows: UsageRow[]): HTMLElement {
    const section = element('section', 'model-usage-agents');
    const byIdentity = new Map<string, { row: UsageRow; input: number; cached: number; output: number; reasoning: number; models: Set<string> }>();
    for (const row of rows) {
      const key = `${row.agent}\u0000${row.id}`;
      const item = byIdentity.get(key) ?? { row, input: 0, cached: 0, output: 0, reasoning: 0, models: new Set<string>() };
      item.input += row.input; item.cached += row.cached; item.output += row.output; item.reasoning += row.reasoning;
      if (row.model) item.models.add(row.model);
      byIdentity.set(key, item);
    }
    const agents = [...byIdentity.values()];
    const totalCount = agents.length;
    const toggle = element('button', 'model-usage-agent-summary') as HTMLButtonElement;
    toggle.type = 'button'; toggle.setAttribute('aria-expanded', String(agentsExpanded));
    toggle.append(element('span', 'model-usage-section-title', '代理明细'), element('span', 'model-usage-agent-total', `${totalCount} 个`), element('span', 'model-usage-chevron', agentsExpanded ? '⌃' : '›'));
    toggle.addEventListener('click', () => { agentsExpanded = !agentsExpanded; render(); });
    section.appendChild(toggle);
    if (!agentsExpanded) return section;
    const totalTokens = (item: typeof agents[number]) => item.input + item.cached + item.output;
    const mains = agents.filter(item => item.row.role === 'main').sort((a, b) => totalTokens(b) - totalTokens(a));
    const children = agents.filter(item => item.row.role === 'child').sort((a, b) => totalTokens(b) - totalTokens(a));
    const list = element('div', 'model-usage-agent-list');
    const ordered = [...mains, ...children];
    for (const item of ordered.slice(0, agentLimit)) {
      const row = item.row;
      const identity = element('div', 'model-usage-agent-identity');
      const modelCount = item.models.size > 1 ? `${item.models.size} 个模型` : [...item.models][0];
      const displayName = !row.name || row.name === '主代理' || row.name === '子代理' ? row.id.slice(-8) : row.name;
      identity.append(element('span', 'model-usage-role-badge', row.role === 'main' ? '主' : '子'), element('span', 'model-usage-agent-name', displayName), element('small', '', modelCount));
      const values = element('span', 'model-usage-agent-tokens', numberText(totalTokens(item)));
      const agentRow = element('div', 'model-usage-agent-row'); agentRow.title = `${[...item.models].join('、') || '未知模型'} · ${numberText(item.input + item.cached)} 输入 · ${numberText(item.output)} 输出`;
      agentRow.append(identity, values); list.appendChild(agentRow);
    }
    section.appendChild(list);
    if (ordered.length > agentLimit) {
      const more = element('button', 'model-usage-more', `再显示 ${Math.min(30, ordered.length - agentLimit)} 个（共 ${ordered.length} 个）`) as HTMLButtonElement;
      more.type = 'button'; more.addEventListener('click', () => { agentLimit += 30; render(); }); section.appendChild(more);
    }
    return section;
  }

  function render(): void {
    if (disposed) return;
    // 异步更新会重建筛选和展开按钮，恢复同一控件的焦点，保留键盘退出路径。
    const active = document.activeElement;
    const focused = active instanceof HTMLButtonElement && panel.contains(active) ? active : null;
    renderContent();
    if (focused && !focused.isConnected) {
      const key = focused.dataset.focusKey || focused.className;
      const next = [...panel.querySelectorAll('button')].find(b => (b.dataset.focusKey || b.className) === key);
      (next ?? closeButton).focus({ preventScroll: true });
    }
  }

  function renderContent(): void {
    if (!options.getSessionId()) scope = 'all';
    renderTabs();
    content.replaceChildren();
    content.appendChild(renderQuota());
    const rows = visibleRows();
    if (loading && !usage) {
      const state = element('div', 'model-usage-state'); state.append(element('span', 'model-usage-spinner'), element('span', '', '正在读取用量…')); content.appendChild(state);
      live.textContent = '正在读取模型用量'; return;
    }
    if (usage?.pending) {
      const state = element('div', 'model-usage-state');
      state.append(element('strong', '', '等待后台统计'), element('small', '', '每 5 分钟更新，完成后自动显示'));
      content.appendChild(state);
      live.textContent = '正在等待模型用量统计'; return;
    }
    if (usage?.stale) content.appendChild(element('div', 'model-usage-inline-error', '统计尚未更新，以下为上次结果'));
    else if (usageError && usage) content.appendChild(element('div', 'model-usage-inline-error', '刷新失败，以下为上次结果'));
    if (usageError && !usage) {
      const state = element('div', 'model-usage-state is-error'); state.append(element('span', '', '无法读取模型用量'), element('small', '', usageError));
      const retry = element('button', 'model-usage-retry', '重试') as HTMLButtonElement; retry.type = 'button'; retry.addEventListener('click', () => void load()); state.appendChild(retry); content.appendChild(state);
      live.textContent = '模型用量读取失败'; return;
    }
    if (!usage || !rows.length) {
      const detail = agentFilter !== 'all' && usage?.rows.length ? '此范围内没有该 Agent 的记录' : usage?.errors.length ? `${usage.errors.length} 项来源暂不可用` : usage?.missing ? `${usage.missing} 个来源未返回` : '';
      const failed = !!usage && !usage.pending && usage.rows.length === 0 && usage.errors.length > 0;
      const state = element('div', 'model-usage-state' + (failed ? ' is-error' : ''));
      state.append(element('strong', '', failed ? '统计暂不可用' : '暂无可显示的用量'), element('small', '', detail || (loading ? '正在更新…' : '完成会话后，这里会显示 Token 用量')));
      content.appendChild(state);
      const checkedAt = usage?.checkedAt ? new Date(usage.checkedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
      content.appendChild(element('div', 'model-usage-footer', `${checkedAt ? `更新于 ${checkedAt} · ` : ''}后台每 5 分钟自动更新`));
      live.textContent = '暂无可显示的用量'; return;
    }
    const total = rows.reduce((sum, row) => sum + row.input + row.cached + row.output, 0);
    const summary = element('section', 'model-usage-total');
    const totalHead = element('div', 'model-usage-total-head'); totalHead.append(element('span', '', '总 Token'), element('strong', '', numberText(total)));
    const composition = element('div', 'model-usage-composition'); composition.setAttribute('aria-label', `总 Token ${numberText(total)}`);
    summary.append(totalHead, composition, renderModels(rows, total, composition));
    const totals = element('div', 'model-usage-total-metrics');
    const metricTotals = rows.reduce((sum, row) => ({ input: sum.input + row.input, cached: sum.cached + row.cached, output: sum.output + row.output, reasoning: sum.reasoning + row.reasoning }), { input: 0, cached: 0, output: 0, reasoning: 0 });
    for (const [label, value] of [['未缓存输入', metricTotals.input], ['缓存输入', metricTotals.cached], ['输出', metricTotals.output], ['其中推理', metricTotals.reasoning]] as const) {
      const item = element('div', 'model-usage-total-metric'); item.append(element('span', '', label), element('strong', '', numberText(value))); totals.appendChild(item);
    }
    summary.appendChild(totals); content.append(summary);
    content.append(renderAgentDetails(rows));
    const checkedAt = usage.checkedAt ? new Date(usage.checkedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
    const footer = element('div', 'model-usage-footer', `${usage.missing ? `${usage.missing} 项记录不完整 · ` : usage.errors.length ? '部分数据不可用 · ' : ''}${checkedAt ? `更新于 ${checkedAt} · ` : ''}后台每 5 分钟自动更新${loading ? ' · 正在读取缓存…' : ''}`);
    if (usage.errors.length) footer.title = `${usage.errors.length} 项来源暂不可用`;
    content.appendChild(footer);
    live.textContent = `显示 ${rows.length} 条代理用量，总计 ${numberText(total)} Token`;
  }

  /** 分钟级更新时间只改倒计时文本，避免重绘打断用户当前焦点。 */
  function updateCountdowns(): void {
    for (const label of root.querySelectorAll<HTMLElement>('.model-usage-reset')) {
      const value = label.getAttribute('data-resets-at');
      label.textContent = formatCountdown(value ? Number(value) : null, Date.now());
    }
  }

  async function load(): Promise<void> {
    if (disposed || !open || document.hidden) return;
    if (pollTimer !== undefined) clearTimeout(pollTimer);
    pollTimer = undefined;
    const sessionId = options.getSessionId();
    if (sessionId !== currentSessionId) { currentSessionId = sessionId; usage = null; agentLimit = 30; selectedModel = ''; }
    cancelRequests();
    const sequence = requestSequence;
    const controller = new AbortController(); abortController = controller;
    loading = true; usageError = ''; render();
    const query = new URLSearchParams({ scope });
    if (sessionId) query.set('sessionId', sessionId);
    const stillCurrent = () => !disposed && open && sessionToken === options.getToken() && sequence === requestSequence && sessionId === options.getSessionId();
    let usageTimeout: ReturnType<typeof setTimeout> | undefined;
    const usageRequest = Promise.race([
      makeAuthorizedRequest<UsageResult>(`/api/model-usage?${query}`, controller.signal),
      new Promise<never>((_, reject) => { usageTimeout = setTimeout(() => { controller.abort(); reject(new Error('读取用量超时')); }, 15_000); }),
    ])
      .then(result => { if (stillCurrent()) { usage = result; usageError = ''; pendingRetries = result.pending ? pendingRetries + 1 : 0; loading = false; render(); } })
      .catch(error => { if (stillCurrent() && !(error instanceof DOMException && error.name === 'AbortError')) { usageError = error instanceof Error ? error.message : '请求失败'; loading = false; render(); } });
    await usageRequest;
    if (usageTimeout !== undefined) clearTimeout(usageTimeout);
    if (stillCurrent() && loading) { loading = false; render(); }
    // 用量与额度各自续排，统计范围切换只读取用量缓存。
    if (stillCurrent()) schedulePoll(usage?.pending && pendingRetries <= 3 ? [2_000, 5_000, 10_000][pendingRetries - 1] ?? 60_000 : 60_000);
  }

  function schedulePoll(delay: number): void {
    if (pollTimer !== undefined) clearTimeout(pollTimer);
    pollTimer = undefined;
    if (!open || disposed || document.hidden) return;
    pollTimer = setTimeout(() => { pollTimer = undefined; void load(); }, delay);
  }

  function setOpen(value: boolean): void {
    if (disposed || open === value) return;
    open = value; root.hidden = !value;
    document.getElementById('model-usage-btn')?.setAttribute('aria-expanded', String(value));
    if (value) {
      focusReturn = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const sessionId = options.getSessionId(), token = options.getToken();
      if (sessionId !== currentSessionId || token !== sessionToken) {
        scope = sessionId ? 'session' : 'all'; agentFilter = 'all'; agentsExpanded = false;
        currentSessionId = sessionId; sessionToken = token; usage = null; usageError = '';
        agentLimit = 30; selectedModel = '';
      }
      quotaPreferredAgent = options.getAgent() === 'agy' ? 'agy' : 'codex';
      syncViewport(); content.scrollTop = 0; closeButton.focus();
      if (countdownTimer === undefined) countdownTimer = setInterval(() => { if (open && !quotaCollapsed) updateCountdowns(); }, 60_000);
      pendingRetries = 0;
      options.refreshQuota?.('codex'); options.refreshQuota?.('agy');
      void load();
    } else {
      if (pollTimer !== undefined) clearTimeout(pollTimer); pollTimer = undefined;
      cancelRequests(); loading = false; abortController = null;
      if (countdownTimer !== undefined) { clearInterval(countdownTimer); countdownTimer = undefined; }
      if (focusReturn?.isConnected) focusReturn.focus();
    }
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (!open) return;
    if (event.key === 'Escape') { event.preventDefault(); setOpen(false); return; }
    if (event.key !== 'Tab') return;
    const focusable = [...panel.querySelectorAll<HTMLElement>('button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])')].filter(item => !item.hidden);
    if (!focusable.length) return;
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }

  backdrop.addEventListener('click', () => setOpen(false)); closeButton.addEventListener('click', () => setOpen(false));
  refreshButton.addEventListener('click', () => { pendingRetries = 0; void load(); });
  const onVisibilityChange = () => {
    if (!open) return;
    if (document.hidden) { if (pollTimer !== undefined) clearTimeout(pollTimer); pollTimer = undefined; cancelRequests(); loading = false; render(); }
    else { pendingRetries = 0; void load(); }
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  root.addEventListener('keydown', onKeyDown);
  window.visualViewport?.addEventListener('resize', syncViewport);
  window.visualViewport?.addEventListener('scroll', syncViewport);
  return {
    setOpen,
    isOpen: () => open,
    updateQuota() {
      if (!open || sessionToken !== options.getToken()) return;
      // 额度顺序由共享读取控制器唯一裁定，面板只投影它的当前快照。
      render();
    },
    sync() {
      const sessionId = options.getSessionId();
      const token = options.getToken();
      const tokenChanged = token !== sessionToken;
      const identityChanged = sessionId !== currentSessionId || tokenChanged;
      if (!identityChanged) return;
      scope = sessionId ? 'session' : 'all'; agentFilter = 'all'; agentsExpanded = false;
      currentSessionId = sessionId; sessionToken = token; quotaPreferredAgent = options.getAgent() === 'agy' ? 'agy' : 'codex';
      cancelRequests(); usage = null; usageError = '';
      agentLimit = 30; selectedModel = '';
      loading = false; render(); if (open) void load();
    },
    close() { setOpen(false); },
    dispose() {
      disposed = true; open = false; cancelRequests();
      if (countdownTimer !== undefined) clearInterval(countdownTimer);
      if (pollTimer !== undefined) clearTimeout(pollTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.visualViewport?.removeEventListener('resize', syncViewport); window.visualViewport?.removeEventListener('scroll', syncViewport);
      document.getElementById('model-usage-btn')?.setAttribute('aria-expanded', 'false'); root.remove();
    },
  };
}

/** 由 app 层调用 sync 驱动会话切换；仅使用现有入口按钮，不改动其文案和图标。 */
export function setupModelUsage(options: ModelUsagePanelOptions) {
  const trigger = document.getElementById('model-usage-btn');
  if (!trigger) return { sync: () => {}, close: () => {}, isOpen: () => false, updateQuota: () => {} };
  const controller = createModelUsagePanel(document.body, options);
  const onClick = () => controller.setOpen((trigger.getAttribute('aria-expanded') ?? 'false') !== 'true');
  trigger.addEventListener('click', onClick);
  return {
    updateQuota: controller.updateQuota,
    isOpen: controller.isOpen,
    sync: () => controller.sync(),
    close: () => controller.close(),
  };
}
