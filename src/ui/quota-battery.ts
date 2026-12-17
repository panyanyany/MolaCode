import type { QuotaResult, QuotaWindow, UsageAgent } from '../shared/model-usage';
import { setupModelUsage } from './model-usage-panel';
import { formatQuotaPercent, quotaStatus, isQuotaWindowEffective, shouldAcceptQuota } from './quota-state';

interface Options {
  getSessionId(): string | null;
  getToken(): string;
  getAgent(): string;
  getModel(): string;
  hasProviderOverride(): boolean;
}

/** 先选模型所属的额度池，再显示剩余最少的窗口。不能用其他模型的额度代替。 */
export function pickQuota(result: QuotaResult, model: string, now = Date.now()): QuotaWindow | null {
  // 超过轮询周期且没有新确认的数据按过期处理，避免电池长期展示旧额度。
  if (quotaStatus(result, now) !== 'fresh') return null;
  const group = result.agent === 'codex' ? /^codex$/i
    : /claude|gpt|opus|sonnet/i.test(model) ? /claude|gpt/i : /gemini/i;
  const exact = result.windows.filter(w => w.group.toLowerCase() === model.toLowerCase());
  const candidates = exact.length ? exact : result.windows.filter(w => group.test(w.group));
  return candidates.reduce<QuotaWindow | null>((selected, item) => {
    if (!isQuotaWindowEffective(item, now)) return selected;
    return !selected || item.remainingPercent < selected.remainingPercent ? item : selected;
  }, null);
}

/** 电池和面板共享每个渠道的额度、在途请求与下次读取时间。 */
export function setupUsageControls(options: Options) {
  const button = document.querySelector<HTMLButtonElement>('#model-usage-btn');
  const fill = button?.querySelector('[data-charge]');
  const label = button?.querySelector('span');
  if (!button || !fill || !label) return { sync() {}, reset() {} };
  const cache = new Map<UsageAgent, QuotaResult>();
  const pending = new Map<UsageAgent, AbortController>();
  const requestSequence = new Map<UsageAgent, number>();
  const nextReadAt = new Map<UsageAgent, number>();
  const pendingRetries = new Map<UsageAgent, number>();
  const agentTimers = new Map<UsageAgent, number>();
  let sessionId = options.getSessionId();
  const panel = setupModelUsage({ ...options, getQuota: agent => cache.get(agent), refreshQuota: ensureScheduled });

  /** 切回渠道、打开面板或返回前台时，补回不活跃期间停止的调度。 */
  function ensureScheduled(agent: UsageAgent) {
    const token = options.getToken();
    if (!token || document.hidden || pending.has(agent)) return;
    const wait = (nextReadAt.get(agent) ?? 0) - Date.now();
    if (wait > 0) {
      if (!agentTimers.has(agent)) scheduleAgent(agent, wait);
      return;
    }
    window.clearTimeout(agentTimers.get(agent));
    agentTimers.delete(agent);
    void refresh(agent, token);
  }

  function accept(result: QuotaResult) {
    const accepted = shouldAcceptQuota(cache.get(result.agent), result);
    if (accepted) cache.set(result.agent, result);
    // 面板和电池共享下次可读时间，避免切换会话或设置时反复请求同一份缓存。
    const retries = accepted && result.pending && !result.error ? (pendingRetries.get(result.agent) ?? 0) + 1 : 0;
    pendingRetries.set(result.agent, retries);
    const delay = [2_000, 5_000, 10_000][retries - 1] ?? 60_000;
    nextReadAt.set(result.agent, Date.now() + delay);
    if (result.agent === activeAgent() || panel.isOpen()) scheduleAgent(result.agent, delay);
    if (accepted) panel.updateQuota();
  }

  /** 每个渠道独立续排，单个挂起或失败不会挡住另一个渠道。 */
  function scheduleAgent(agent: UsageAgent, delay: number) {
    window.clearTimeout(agentTimers.get(agent));
    const timerId = window.setTimeout(() => {
      agentTimers.delete(agent);
      if (document.hidden) return;
      if (agent !== activeAgent() && !panel.isOpen()) return;
      ensureScheduled(agent);
    }, delay);
    agentTimers.set(agent, timerId);
  }

  function activeAgent(): UsageAgent | null {
    const agent = options.getAgent();
    if (agent === 'codex' && !options.hasProviderOverride()) return 'codex';
    return agent === 'agy' ? agent : null;
  }

  function render() {
    const agent = activeAgent();
    const data = agent && cache.get(agent);
    const quota = data && pickQuota(data, options.getModel() || '');
    const percent = quota?.remainingPercent;
    const text = percent == null ? '—' : formatQuotaPercent(percent);
    const account = agent === 'codex' ? 'Codex' : 'Antigravity';
    const status = quotaStatus(data);
    const hint = quota ? `${account} · ${quota.group === 'codex' ? '' : quota.group + ' · '}${quota.label}剩余 ${text}`
      : !agent ? '当前渠道暂无账户额度' : pending.has(agent) ? '正在读取额度'
        : status === 'stale' ? '额度数据已过期' : status === 'pending' ? '等待额度数据' : '额度暂不可用';
    label.textContent = text;
    fill.setAttribute('width', String(percent == null || percent <= 0 ? 0 : Math.max(1, percent * .14)));
    button.dataset.chargeState = percent == null ? 'unknown' : percent <= 20 ? 'low' : 'normal';
    button.title = '模型用量 · ' + hint;
    button.setAttribute('aria-label', button.title);
  }

  /** 可见时按分钟刷新；同一账户切会话复用请求，凭据变化立即作废。 */
  async function refresh(agent: UsageAgent, token: string) {
    if (pending.has(agent)) return;
    const controller = new AbortController();
    pending.set(agent, controller);
    const sequence = (requestSequence.get(agent) ?? 0) + 1;
    requestSequence.set(agent, sequence);
    let timeout: number | undefined;
    try {
      const res = await Promise.race([fetch('/api/model-usage/quota?agent=' + agent, {
        headers: { Authorization: 'Bearer ' + token }, signal: controller.signal, cache: 'no-store',
      }), new Promise<never>((_, reject) => { timeout = window.setTimeout(() => { controller.abort(); reject(new Error('读取额度超时')); }, 15_000); })]);
      if (!res.ok) throw new Error('无法读取额度');
      const result: QuotaResult = await res.json();
      if (result.agent !== agent || !Array.isArray(result.windows)) throw new Error('额度响应异常');
      if (pending.get(agent) === controller && requestSequence.get(agent) === sequence && options.getToken() === token) {
        accept(result);
      }
    } catch {
      if (pending.get(agent) === controller && requestSequence.get(agent) === sequence) {
        const previous = cache.get(agent);
        if (previous?.checkedAt) accept({ ...previous, stale: true, error: '额度数据已过期' });
        else accept({ agent, windows: [], checkedAt: 0, pending: false, error: '额度暂不可用' });
      }
    } finally {
      if (timeout !== undefined) window.clearTimeout(timeout);
      if (pending.get(agent) === controller) { pending.delete(agent); render(); }
    }
  }
  function sync() {
    if (sessionId !== options.getSessionId()) {
      sessionId = options.getSessionId();
      panel.sync();
    }
    const agent = activeAgent();
    if (panel.isOpen()) {
      ensureScheduled('codex');
      ensureScheduled('agy');
    } else if (agent) ensureScheduled(agent);
    render();
  }
  function reset() {
    panel.close();
    for (const request of pending.values()) request.abort();
    for (const timerId of agentTimers.values()) window.clearTimeout(timerId);
    agentTimers.clear();
    for (const agent of ['codex', 'agy'] as const) requestSequence.set(agent, (requestSequence.get(agent) ?? 0) + 1);
    pending.clear();
    cache.clear();
    nextReadAt.clear();
    pendingRetries.clear();
    sync();
  }
  document.addEventListener('visibilitychange', sync);
  sync();
  return { sync, reset };
}
