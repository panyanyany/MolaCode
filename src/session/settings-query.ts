import { QueryClient, QueryObserver, replaceEqualDeep } from '@tanstack/query-core';
import type { AgySessionOptionsMessage } from '../shared/agy-session-options';
import { mergeSettings, sessionSettings, type SessionSettings, type SettingsInput } from '../shared/session-settings';
import type { CachedSessionSnapshot } from './session-cache-types';
import { waitForWsEvent } from '../ws/events';

type Context = { agent: string; sessionId: string | null };
type Reply = { requestId: string; sessionId: string; settings?: SessionSettings; error?: string };
export type SettingsRuntime = Pick<CachedSessionSnapshot, 'activeRuntime' | 'activeChannelKey' | 'runtimeCount'>;
type Dependencies = {
  context(): Context;
  connected(): boolean;
  send(message: unknown): void;
  apply(settings: SessionSettings, runtime?: SettingsRuntime): void;
  fail(message: string): void;
};

/** 当前身份独占一个客户端，键中不存放 token。 */
function key({ agent, sessionId }: Context) {
  return ['session-settings', agent, sessionId] as const;
}

/** 各 Agent 共用订阅、查询去重、取消、过期刷新与回收。切换只改变活动观察者。 */
export function createSettingsQuery(deps: Dependencies) {
  const client = new QueryClient({ defaultOptions: { queries: {
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnMount: 'always',
    networkMode: 'always',
    // 查询完成前可能收到更高版本广播，在 Query Core 实际提交时再次比较版本。
    structuralSharing: (oldValue, newValue) => replaceEqualDeep(oldValue,
      mergeSettings(oldValue as SessionSettings | undefined, newValue as SessionSettings)),
  } } });
  let observer: QueryObserver<SessionSettings> | undefined;
  let unsubscribe: (() => void) | undefined;
  let sequence = 0;

  /** WS 回执按请求与会话双重匹配，超时或切换时注销监听器。 */
  async function request(context: Context, signal: AbortSignal): Promise<SessionSettings> {
    const requestId = 'settings-' + ++sequence;
    const reply = waitForWsEvent('session_settings', {
      signal, timeoutMs: 65_000,
      send: () => deps.send({ type: 'get_session_settings', ...context, requestId }),
      predicate: (value: Reply) => value?.sessionId === context.sessionId && value.requestId === requestId,
    }) as Promise<Reply>;
    const { settings, error } = await reply;
    if (error || !settings || context.agent !== settings.agent || context.sessionId !== settings.sessionId) {
      throw new Error(error || '会话设置回执身份不匹配');
    }
    return settings;
  }

  /** 快照先填充 Query，不等待网络。旧正文不允许回退最近确认过的设置。 */
  function hydrate(snapshot: SettingsInput): SessionSettings {
    const next = sessionSettings(snapshot);
    const queryKey = key(next);
    const query = client.getQueryCache().find<SessionSettings>({ queryKey });
    if (!query) return client.setQueryData<SessionSettings>(queryKey, next, { updatedAt: 0 });
    // 正文只补数据，不改变独立查询的错误、失效标志和上次核验时间。
    const current = query.state.data;
    const merged = replaceEqualDeep(current, mergeSettings(current, next, true));
    if (merged !== current) query.setState({ data: merged });
    return merged;
  }

  /** 释放最后一个观察者后 Query Core 会取消仍在等待回执的请求。 */
  function stop() {
    unsubscribe?.();
    unsubscribe = undefined;
    observer = undefined;
  }

  /** 认证重连要废弃旧连接在途请求，重复打开面板复用当前查询。 */
  function refresh() {
    const context = deps.context();
    if (!context.sessionId || !deps.connected()) return stop();
    const queryKey = key(context);
    if (observer && observer.options.queryKey?.[1] === context.agent && observer.options.queryKey?.[2] === context.sessionId) {
      const result = observer.getCurrentResult();
      if (!result.isFetching && (result.isError || result.isStale)) void observer.refetch();
      return;
    }
    stop();
    observer = new QueryObserver<SessionSettings>(client, {
      // 只观察请求的开始和结束，推送由 receive 携带运行时一次提交。
      notifyOnChangeProps: ['fetchStatus'],
      queryKey, queryFn: ({ signal }) => request(context, signal),
    });
    unsubscribe = observer.subscribe(result => {
      const active = deps.context();
      if (active.sessionId !== context.sessionId || active.agent !== context.agent) return;
      if (result.isFetching) return;
      if (result.isError) deps.fail(result.error.message);
      else if (result.data) deps.apply(result.data);
    });
  }

  return {
    hydrate, refresh,
    /** 写入失败可能表示本机模型目录已变化，显式失效后允许重新读取。 */
    invalidate() { void client.invalidateQueries({ queryKey: key(deps.context()) }); },
    reconnect() { stop(); refresh(); },
    clear() { stop(); client.clear(); },
    /** 同一版本的组合变更（换模型、强度回退）作为一个整体交给观察者。 */
    receive(settings: SessionSettings, runtime?: SettingsRuntime) {
      const queryKey = key(settings);
      const current = client.getQueryData<SessionSettings>(queryKey);
      if (current && current.settingsRevision > settings.settingsRevision) return false;
      const accepted = client.setQueryData<SessionSettings>(queryKey, settings);
      deps.apply(accepted, runtime);
      return true;
    },
    get response(): AgySessionOptionsMessage | undefined {
      const context = deps.context();
      if (!context.sessionId || context.agent !== 'agy') return;
      const state = client.getQueryState<SessionSettings>(key(context));
      if (!state) return;
      return { type: 'agy_session_options', sessionId: context.sessionId,
        options: state.data?.agyOptions, error: state.error?.message };
    },
  };
}
