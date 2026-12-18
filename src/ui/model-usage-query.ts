import { QueryClient, QueriesObserver, type QueryObserverOptions } from '@tanstack/query-core';
import type { ModelUsageUpdate, QuotaResult, UsageAgent, UsageResult, UsageScope } from '../shared/model-usage';

type UsageIdentity = { scope: UsageScope; sessionId: string | null };
type QueryData = QuotaResult | UsageResult;
const quotaKey = (agent: UsageAgent) => ['model-usage', 'quota', agent] as const;
const usageKey = ({ scope, sessionId }: UsageIdentity) => ['model-usage', 'usage', scope, scope === 'all' ? null : sessionId] as const;
type SnapshotKey = ReturnType<typeof quotaKey> | ReturnType<typeof usageKey>;

/** 同一个键决定订阅身份和 HTTP 参数。全部会话的统计不随当前会话变化。 */
function snapshotUrl(key: SnapshotKey) {
  if (key[1] === 'quota') return '/api/model-usage/quota?agent=' + key[2];
  const params = new URLSearchParams({ scope: key[2] });
  if (key[3]) params.set('sessionId', key[3]);
  return '/api/model-usage?' + params;
}

/** 在当前身份内保留最后的可用读数，预热和回退都不能延长原始采集时间。 */
function mergeSnapshot(key: SnapshotKey, previous: QueryData | undefined, incoming: QueryData): QueryData {
  const valid = key[1] === 'quota'
    ? incoming && 'agent' in incoming && incoming.agent === key[2] && Array.isArray(incoming.windows)
    : incoming && 'rows' in incoming && Array.isArray(incoming.rows) && Array.isArray(incoming.errors);
  if (!valid || !Number.isFinite(incoming.checkedAt)) throw new Error('用量快照格式异常');
  if (previous?.checkedAt && (incoming.pending || incoming.checkedAt < previous.checkedAt)) {
    return { ...previous, stale: true, pending: !!incoming.pending };
  }
  return incoming;
}

/** 每个登录身份共用一组观察者，由 Query Core 按键复用、取消、重试和回收。 */
export function createModelUsageQuery(options: { getToken: () => string; onChange: () => void }) {
  const client = new QueryClient({ defaultOptions: { queries: {
    retry: 2,
    retryDelay: attempt => Math.min(1_000 * 2 ** attempt, 4_000),
    refetchOnWindowFocus: 'always',
    refetchOnReconnect: 'always',
    refetchIntervalInBackground: false,
  } } });
  client.mount();
  const observers = new QueriesObserver(client, []);
  const unsubscribe = observers.subscribe(options.onChange);
  let token = options.getToken();
  let usage: ReturnType<typeof usageKey> | undefined;
  let disposed = false;

  /** 从请求发出到 JSON 解码完成都绑定同一个身份和取消信号。 */
  async function readSnapshot(key: SnapshotKey, signal: AbortSignal) {
    const owner = token;
    if (!owner || owner !== options.getToken()) throw new DOMException('认证已变更', 'AbortError');
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, 15_000);
    try {
      const response = await fetch(snapshotUrl(key), {
        headers: { Authorization: 'Bearer ' + owner }, cache: 'no-store', signal: controller.signal,
      });
      if (!response.ok) throw new Error('无法读取模型用量（HTTP ' + response.status + '）');
      const incoming = await response.json() as QueryData;
      if (owner !== options.getToken() || signal.aborted) throw new DOMException('请求已取消', 'AbortError');
      return mergeSnapshot(key, client.getQueryData<QueryData>(key), incoming);
    } catch (error) {
      if (controller.signal.aborted && !signal.aborted) throw new Error('读取模型用量超时');
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }

  /** 正常更新由 WS 失效通知触发。预热和漏通知时由 Query Core 兜底。 */
  function observe(key: SnapshotKey): QueryObserverOptions {
    const quota = key[1] === 'quota';
    return {
      queryKey: key,
      queryFn: ({ signal }) => readSnapshot(key, signal),
      staleTime: ({ state }) => {
        const data = state.data as QueryData | undefined;
        if (data?.pending || data?.stale) return 5_000;
        const period = quota ? 60_000 : 5 * 60_000;
        return data?.checkedAt ? Math.max(0, period - Math.max(0, state.dataUpdatedAt - data.checkedAt)) : 0;
      },
      refetchInterval: ({ state }) => (state.data as QueryData | undefined)?.pending
        ? 5_000 : quota ? 3 * 60_000 : 10 * 60_000,
    };
  }

  /** 先解除旧观察者再清空缓存，避免新身份的首帧看到旧数据。 */
  function clear() {
    usage = undefined;
    observers.setQueries([]);
    client.clear();
    token = options.getToken();
  }

  function setActive(agents: UsageAgent[], scope: UsageIdentity | null) {
    if (disposed) return;
    if (token !== options.getToken()) clear();
    usage = token && scope ? usageKey(scope) : undefined;
    const keys: SnapshotKey[] = token ? [...new Set(agents)].map(quotaKey) : [];
    if (usage) keys.push(usage);
    observers.setQueries(keys.map(observe));
  }

  /** 通知可能在首次请求途中抵达，先取消旧请求，防止 Query Core 复用通知前的结果。 */
  function revalidate(queryKey: readonly string[] | SnapshotKey) {
    if (disposed || !token || token !== options.getToken()) return;
    const hidden = typeof document !== 'undefined' && document.hidden;
    void client.cancelQueries({ queryKey, fetchStatus: 'fetching' });
    void client.invalidateQueries({ queryKey, refetchType: hidden ? 'none' : 'active' });
  }

  function getQuota(agent: UsageAgent): QuotaResult | undefined {
    if (!token || token !== options.getToken()) return undefined;
    const state = client.getQueryState<QuotaResult>(quotaKey(agent));
    if (!state) return undefined;
    if (!state.data) return state.status === 'error'
      ? { agent, windows: [], checkedAt: 0, error: '额度暂不可用' }
      : { agent, windows: [], checkedAt: 0, pending: true };
    return state.status === 'error' || state.fetchFailureCount
      ? { ...state.data, stale: true, error: '额度刷新失败' } : state.data;
  }

  function getUsage() {
    const state = usage && token === options.getToken() ? client.getQueryState<UsageResult>(usage) : undefined;
    const data = state?.data && (state.status === 'error' || state.fetchFailureCount)
      ? { ...state.data, stale: true } : state?.data;
    return { data, loading: state?.fetchStatus === 'fetching' && !data, error: state?.error?.message ?? '' };
  }

  return {
    setActive, getQuota, getUsage, clear,
    invalidate(update: ModelUsageUpdate) {
      revalidate(update.resource === 'quota' ? quotaKey(update.agent) : ['model-usage', 'usage']);
    },
    reconnect() { revalidate(['model-usage']); },
    refreshUsage() { if (usage) revalidate(usage); },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      client.clear();
      client.unmount();
    },
  };
}
