import type { ModelUsageUpdate, QuotaResult, QuotaWindow, UsageAgent, UsageScope } from '../shared/model-usage';
import { createModelUsageQuery } from './model-usage-query';
import { setupModelUsage } from './model-usage-panel';
import { formatQuotaPercent, quotaStatus, isQuotaWindowEffective, QUOTA_STALE_AFTER_MS, QUOTA_UNAVAILABLE_AFTER_MS } from './quota-state';

interface Options {
  getSessionId(): string | null;
  getToken(): string;
  getAgent(): string;
  getModel(): string;
  hasProviderOverride(): boolean;
}

/** 先选模型所属的额度池，再显示剩余最少的窗口；旧数据在五分钟内仍保留读数。 */
export function pickQuota(result: QuotaResult, model: string, now = Date.now()): QuotaWindow | null {
  if (quotaStatus(result, now) === 'unavailable' || !result.checkedAt) return null;
  const group = result.agent === 'codex' ? /^codex$/i
    : /claude|gpt|opus|sonnet/i.test(model) ? /claude|gpt/i : /gemini/i;
  const exact = result.windows.filter(w => w.group.toLowerCase() === model.toLowerCase());
  const candidates = exact.length ? exact : result.windows.filter(w => group.test(w.group));
  return candidates.reduce<QuotaWindow | null>((selected, item) => {
    if (!isQuotaWindowEffective(item, now)) return selected;
    return !selected || item.remainingPercent < selected.remainingPercent ? item : selected;
  }, null);
}

/** 电池、面板共用唯一数据查询器；此处只管理订阅和视图刷新。 */
export function setupUsageControls(options: Options) {
  const button = document.querySelector<HTMLButtonElement>('#model-usage-btn');
  const fill = button?.querySelector('[data-charge]');
  const label = button?.querySelector('span');
  if (!button || !fill || !label) return { sync() {}, reset() {}, invalidate(_update: ModelUsageUpdate) {}, reconnect() {} };
  let sessionId = options.getSessionId();
  let activeScope: UsageScope | null = null;
  let viewTimer: number | undefined;
  const query = createModelUsageQuery({ getToken: options.getToken, onChange: () => { render(); panel.refreshView(); } });

  function activeAgent(): UsageAgent | null {
    const agent = options.getAgent();
    if (agent === 'codex' && !options.hasProviderOverride()) return 'codex';
    return agent === 'agy' ? 'agy' : null;
  }
  function render() {
    const agent = activeAgent();
    const data = agent && query.getQuota(agent);
    const status = quotaStatus(data);
    const quota = data && pickQuota(data, options.getModel() || '');
    const percent = quota?.remainingPercent;
    const text = percent == null ? '—' : formatQuotaPercent(percent);
    const account = agent === 'codex' ? 'Codex' : 'Antigravity';
    const hint = quota ? `${account} · ${quota.group === 'codex' ? '' : quota.group + ' · '}${quota.label}剩余 ${text}${status === 'stale' ? ' · 数据已过期' : ''}`
      : !agent ? '当前渠道暂无账户额度' : status === 'stale' ? '额度数据已过期' : status === 'pending' ? '正在读取额度' : '额度暂不可用';
    label.textContent = text;
    fill.setAttribute('width', String(percent == null || percent <= 0 ? 0 : Math.max(1, percent * .14)));
    button.dataset.chargeState = percent == null ? 'unknown' : status === 'fresh' && percent <= 20 ? 'low' : 'normal';
    button.title = '模型用量 · ' + hint;
    button.setAttribute('aria-label', button.title);
    scheduleViewExpiry();
  }
  /** 只在显示状态跨越过期/重置边界时重绘，不会触发网络请求。 */
  function scheduleViewExpiry() {
    if (viewTimer !== undefined) window.clearTimeout(viewTimer);
    const now = Date.now();
    const values = subscribedAgents().flatMap(agent => {
      const data = query.getQuota(agent);
      return data?.checkedAt ? [data.checkedAt + QUOTA_STALE_AFTER_MS, data.checkedAt + QUOTA_UNAVAILABLE_AFTER_MS,
        ...data.windows.map(item => item.resetsAt ?? Infinity)] : [];
    }).filter(at => at > now && Number.isFinite(at));
    if (panel.hasVisibleCountdown()) values.push(now + (60_000 - now % 60_000));
    if (values.length) viewTimer = window.setTimeout(() => { viewTimer = undefined; render(); panel.refreshView(); }, Math.min(2_147_000_000, Math.min(...values) - now + 10));
  }

  /** 同一处声明电池和面板所需的资源，切换范围不会改变额度键。 */
  function subscribedAgents(): UsageAgent[] {
    if (!options.getToken()) return [];
    if (activeScope) return ['codex', 'agy'];
    const agent = activeAgent();
    return agent ? [agent] : [];
  }
  function syncSubscriptions() {
    const usage = activeScope && options.getToken() ? { scope: activeScope, sessionId: options.getSessionId() } : null;
    query.setActive(subscribedAgents(), usage);
    render();
  }
  const panel = setupModelUsage({
    getSessionId: options.getSessionId, getAgent: options.getAgent, query,
    onOpenChange(open, scope) {
      activeScope = open ? scope : null;
      syncSubscriptions();
    },
    onCountdownChange: scheduleViewExpiry,
  });
  function sync() {
    if (sessionId !== options.getSessionId()) {
      sessionId = options.getSessionId();
      panel.sync();
      if (panel.isOpen()) return;
    }
    syncSubscriptions();
  }
  function reset() {
    query.clear();
    if (panel.isOpen()) panel.close();
    else syncSubscriptions();
  }
  document.addEventListener('visibilitychange', sync);
  sync();
  return { sync, reset, invalidate: (update: ModelUsageUpdate) => query.invalidate(update), reconnect: () => query.reconnect() };
}
