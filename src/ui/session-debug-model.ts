export type DebugGroup = 'connection-efficiency' | 'codex-steering' | 'render-performance';

export type DebugEntry = {
  group: DebugGroup;
  time: string;
  event: string;
  payload: unknown;
  text: string;
};

export const DEBUG_GROUP_ORDER: DebugGroup[] = ['connection-efficiency', 'codex-steering', 'render-performance'];

export const DEBUG_GROUP_LABELS: Record<DebugGroup, string> = {
  'connection-efficiency': '连接效率',
  'codex-steering': 'Codex 追加与气泡',
  'render-performance': '渲染性能',
};

/** 常规连接日志聚焦请求与结果；滚动、横幅和重复应用细节按需在渲染性能组查看。 */
export function getConnectionDebugGroup(event: string): DebugGroup {
  // 即使属于渲染细节，异常也必须留在默认分组，避免关闭性能开关后丢掉故障证据。
  if (/(?:timeout|error|failed|mismatch|dom-missing|invalid)/.test(event)) return 'connection-efficiency';
  const detailPrefixes = [
    'history-banner:', 'history-top-visible:', 'history-autoload:',
    'scroll-', 'capture-scroll-snapshot', 'restore-scroll-position',
    'load:apply-snapshot:', 'show-cached:restore-scroll',
    'running-projection:', 'session-sync-hint:',
  ];
  const detailEvents = [
    'http-session-snapshot:focus-ack', 'session-previews:queue', 'session-previews:http-received',
    'http-session-snapshot:response-headers',
    'session-cache:disk-miss', 'session-cache:local-read-complete',
    'open-session:disposition', 'ws:session-info:finish-nonactive',
    'load-context:miss',
    'ws:session-info:preserve-cached-messages', 'ws:session-info:fallback-active-session-context',
    'load:set-session-loading', 'load-context:hit', 'render-options', 'apply-snapshot:done',
    'ws:session-info', 'ws:session-info:apply', 'ws:session-info:cache-after-apply', 'ws:session-info:await-history',
    'ws:session-list', 'ws:session-list:preload-batch-request', 'history:load-context-response',
  ];
  return detailEvents.includes(event) || detailPrefixes.some(prefix => event.startsWith(prefix))
    ? 'render-performance' : 'connection-efficiency';
}

/** 三个复制入口共用同一格式；身份取自点击时的当前会话，不能从旧日志或 URL 猜测。 */
export function formatSessionDebugCopy(entries: DebugEntry[], sessionId: string | null): string {
  if (!entries.length) return '';
  return `${entries.map(entry => entry.text).join('\n')}\n\n当前会话 ID: ${sessionId || '无'}`;
}

export function createDebugEntry(group: DebugGroup, event: string, payload: unknown = {}): DebugEntry {
  const safeGroup = group || 'connection-efficiency';
  const time = new Date().toISOString();
  return {
    group: safeGroup,
    time,
    event,
    payload,
    text: `[${safeGroup}] ${time} ${event} ${stringifyDebugPayload(payload)}`,
  };
}

export function stringifyDebugPayload(payload: unknown): string {
  try {
    return JSON.stringify(payload ?? {});
  } catch {
    return String(payload ?? '');
  }
}

export function appendDebugEntry(entries: DebugEntry[], entry: DebugEntry, maxEntries: number): void {
  entries.push(entry);
  const group = entry.group || 'connection-efficiency';
  let groupCount = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index].group !== group) continue;
    groupCount += 1;
    if (groupCount > maxEntries) {
      entries.splice(index, 1);
    }
  }
}

export function getOrderedDebugGroups(entries: DebugEntry[]): DebugGroup[] {
  const seen = new Set(entries.map((entry) => entry.group || 'connection-efficiency'));
  const ordered = DEBUG_GROUP_ORDER.slice();
  for (const group of seen) {
    if (!ordered.includes(group)) ordered.push(group);
  }
  return ordered;
}

export function getDebugEntriesForGroup(entries: DebugEntry[], group: DebugGroup): DebugEntry[] {
  return entries.filter((entry) => (entry.group || 'connection-efficiency') === group);
}

export function getDefaultDebugGroup(entries: DebugEntry[], preferred: DebugGroup = 'connection-efficiency'): DebugGroup {
  if (getDebugEntriesForGroup(entries, preferred).length > 0) return preferred;
  if (getDebugEntriesForGroup(entries, 'connection-efficiency').length > 0) return 'connection-efficiency';
  if (getDebugEntriesForGroup(entries, 'codex-steering').length > 0) return 'codex-steering';
  return preferred;
}

export function getDebugEntryCount(entries: DebugEntry[], group?: DebugGroup): number {
  return group ? getDebugEntriesForGroup(entries, group).length : entries.length;
}

export function clearDebugEntriesForGroup(entries: DebugEntry[], group: DebugGroup): void {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if ((entries[index].group || 'connection-efficiency') === group) entries.splice(index, 1);
  }
}

/** 点击和处理开始都须位于当前页面的单调时间轴，旧浏览器的 Epoch 值不作为延迟。 */
export function getDebugCopyInputDelay(eventTimestamp: number, startedAt: number): number | null {
  return eventTimestamp > 0 && startedAt >= eventTimestamp ? Math.round(startedAt - eventTimestamp) : null;
}
