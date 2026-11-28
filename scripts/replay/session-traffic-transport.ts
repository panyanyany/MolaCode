import { sanitizeTrafficData, validateTrafficSample, type TrafficEvent } from '../../src/shared/traffic-recording';
import type { SessionCacheEntry } from '../../src/session/session-cache-types';

type Frame = Record<string, unknown>;
type Flight = { resolve: (response: Response) => void; reject: (error: Error) => void;
  controller?: ReadableStreamDefaultController<Uint8Array>; headers: boolean; ended: boolean; aborted: boolean; cleanup: () => void };
const identities = new Set(['loadRequestId', 'clientMessageId', 'requestId', 'commandId']);

/** 样本替换网络边界，真实处理函数由调用者注入；绝不回退生产网络。 */
export function createSessionTrafficReplay(input: unknown, options: {
  onWsMessage?: (frame: unknown) => void; onConnection?: (data: unknown) => void;
} = {}) {
  const sample = validateTrafficSample(input, { requireComplete: true });
  const outbound = sample.events.filter(event => ['http-request', 'ws-send', 'cache-request'].includes(event.kind));
  const cacheFlights = new Map<string, { resolve: (entry: SessionCacheEntry | undefined) => void; reject: (error: Error) => void; ended: boolean }>();
  const mappings = new Map<string, string>(), flights = new Map<string, Flight>(), delivered = new Set<number>();
  const pingClocks = new Map<number, number>();
  const chunkCache = new Map<string, Map<number, string>>();
  let cursor = 0, failure: Error | undefined;
  const fail = (event: TrafficEvent | undefined, message: string): never => {
    failure ??= new Error(`replay event ${event?.seq ?? 'end'}: ${message}`); throw failure;
  };
  for (const event of sample.events) {
    if (!event.data || typeof event.data !== 'object' || Array.isArray(event.data)) fail(event, 'invalid event payload');
    const data = event.data as Frame;
    if (event.kind.startsWith('http-') && !event.requestId) fail(event, 'missing HTTP identity');
    if (event.kind === 'http-request' && (typeof data.url !== 'string' || typeof data.method !== 'string' || !data.headers)) fail(event, 'invalid HTTP request');
    if (event.kind === 'http-chunk' && typeof data.text !== 'string') fail(event, 'invalid HTTP chunk');
    if (event.kind === 'http-headers' && (!Number.isInteger(data.status) || Number(data.status) < 200 || Number(data.status) > 599)) fail(event, 'invalid HTTP status');
    if (event.kind.startsWith('cache-') && !event.requestId) fail(event, 'missing cache identity');
    if (event.kind === 'cache-request' && typeof data.sessionId !== 'string') fail(event, 'invalid cache request');
    if (event.kind === 'cache-result' && (!('entry' in data) || (data.error && data.error !== 'cache-read-failed'))) fail(event, 'invalid cache result');
  }

  /** 只绑定客户端生成的身份字段，服务器 messageId/sessionId/seq 始终逐字比较。 */
  function compare(expected: unknown, actual: unknown, event: TrafficEvent, key = ''): void {
    if (Array.isArray(expected) !== Array.isArray(actual)) fail(event, `array type mismatch ${key}`);
    if (identities.has(key) && typeof expected === 'string' && typeof actual === 'string') {
      const id = `${key}:${expected}`;
      if (mappings.has(id) && mappings.get(id) !== actual) fail(event, `inconsistent ${key}`);
      for (const [bound, value] of mappings) if (bound !== id && bound.startsWith(`${key}:`) && value === actual) fail(event, `aliased ${key}`);
      mappings.set(id, actual); return;
    }
    if (expected && actual && typeof expected === 'object' && typeof actual === 'object') {
      const a = expected as Frame, b = actual as Frame;
      if (JSON.stringify(Object.keys(a).sort()) !== JSON.stringify(Object.keys(b).sort())) fail(event, 'field mismatch');
      for (const name of Object.keys(a)) compare(a[name], b[name], event, name);
    } else if (expected !== actual) fail(event, `value mismatch ${key}`);
  }
  function remap(value: unknown, key = ''): unknown {
    if (typeof value === 'string' && identities.has(key)) return mappings.get(`${key}:${value}`) ?? value;
    if (Array.isArray(value)) return value.map(item => remap(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, remap(item, name)]));
    return value;
  }
  function match(kind: string, actual: unknown) {
    const event = outbound[cursor];
    if (!event || event.kind !== kind) fail(event, `unexpected ${kind}`);
    compare(event.data, sanitizeTrafficData(actual).value, event);
    cursor++;
    return event;
  }
  /** 仅顶层 ping.ts 是重建的客户端时钟身份；其他业务 ts 不参与替换。 */
  function send(frame: unknown) {
    const event = outbound[cursor], expected = event?.data as Frame | undefined;
    const actual = sanitizeTrafficData(frame).value as Frame | null;
    if (expected?.type !== 'ping' || actual?.type !== 'ping') { match('ws-send', frame); return; }
    const old = expected.ts, current = actual.ts;
    if (typeof old !== 'number' || typeof current !== 'number' || !Number.isFinite(old) || !Number.isFinite(current)) return fail(event, 'invalid ping clock');
    if (pingClocks.has(old) && pingClocks.get(old) !== current) fail(event, 'inconsistent ping clock');
    for (const [bound, value] of pingClocks) if (bound !== old && value === current) fail(event, 'aliased ping clock');
    match('ws-send', { ...actual, ts: old });
    pingClocks.set(old, current);
  }
  // 只替换 JSON 字符串值对应的身份字段，连跨块 token 也保留原块时序；正文文本不做全局替换。
  function chunkText(event: TrafficEvent): string {
    const cached = chunkCache.get(event.requestId!);
    if (cached) return cached.get(event.seq)!;
    const chunks = sample.events.filter(item => item.kind === 'http-chunk' && item.requestId === event.requestId);
    const text = chunks.map(item => String((item.data as Frame).text)).join('');
    const replacements: { start: number; end: number; value: string }[] = [];
    let key = '', token: RegExpExecArray | null;
    const strings = /("(?:\\.|[^"\\])*")(\s*:)?/g;
    while ((token = strings.exec(text))) {
      if (token[2]) { key = JSON.parse(token[1]); continue; }
      if (identities.has(key)) {
        const value = mappings.get(`${key}:${JSON.parse(token[1])}`);
        if (value !== undefined) replacements.push({ start: token.index, end: token.index + token[1].length, value: JSON.stringify(value) });
      }
      key = '';
    }
    let offset = 0, replacementIndex = 0;
    const rewritten = new Map<number, string>();
    for (const chunk of chunks) {
      const original = String((chunk.data as Frame).text), end = offset + original.length;
      let result = '', position = offset;
      while (replacementIndex < replacements.length && replacements[replacementIndex].end <= offset) replacementIndex++;
      for (let index = replacementIndex; index < replacements.length && replacements[index].start < end; index++) {
        const replacement = replacements[index];
        result += text.slice(position, Math.max(position, replacement.start));
        if (replacement.start >= offset) result += replacement.value;
        position = Math.min(end, replacement.end);
      }
      rewritten.set(chunk.seq, result + text.slice(position, end));
      offset = end;
    }
    chunkCache.set(event.requestId!, rewritten);
    return rewritten.get(event.seq)!;
  }

  const fetchAdapter: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const url = String(request?.url ?? input);
    const expected = outbound[cursor];
    const recorded = expected?.data as Frame;
    const a = new URL(String(recorded?.url), 'https://replay.invalid'), b = new URL(url, 'https://replay.invalid');
    if (expected?.kind !== 'http-request' || a.origin !== b.origin || a.pathname !== b.pathname || a.hash !== b.hash) fail(expected, 'unexpected HTTP URL');
    compare([...a.searchParams.keys()], [...b.searchParams.keys()], expected);
    for (const [key, value] of a.searchParams) compare(value, b.searchParams.get(key), expected, key);
    cursor++; // Request 正文异步读取前占用顺序，避免并发 Fetch 争用同一个事件。
    let body: unknown = init?.body ?? (request ? await request.clone().text() : undefined);
    if (body === '') body = undefined;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* 普通文本必须完全一致。 */ } }
    let recordedBody = recorded.body;
    if (typeof recordedBody === 'string') { try { recordedBody = JSON.parse(recordedBody); } catch { /* 同上。 */ } }
    const actual: Frame = { url: recorded.url, method: (init?.method ?? request?.method ?? 'GET').toUpperCase(),
      headers: Object.fromEntries(new Headers(init?.headers ?? request?.headers).entries()) };
    if (recordedBody !== undefined || body !== undefined) actual.body = body;
    const data = { ...recorded, ...(recordedBody !== undefined ? { body: recordedBody } : {}) };
    compare(data, sanitizeTrafficData(actual).value, expected);
    const id = expected.requestId;
    if (!id || flights.has(id)) fail(expected, 'missing or duplicate HTTP identity');
    return new Promise<Response>((resolve, reject) => {
      const signal = init?.signal ?? request?.signal;
      const flight: Flight = { resolve, reject, headers: false, ended: false, aborted: false,
        cleanup: () => signal?.removeEventListener('abort', abort) };
      const abort = () => { flight.aborted = true; const error = new DOMException('Replay aborted', 'AbortError');
        reject(error); flight.controller?.error(error); };
      flights.set(id, flight);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  };

  function deliver(event: TrafficEvent) {
    if (sample.events.find(item => item.seq === event.seq) !== event || delivered.has(event.seq)) fail(event, 'unknown or duplicate delivery');
    delivered.add(event.seq);
    if (event.kind === 'http-request' || event.kind === 'ws-send' || event.kind === 'cache-request') {
      if (!outbound.slice(0, cursor).includes(event)) fail(event, 'missing outbound request');
    } else if (event.kind === 'cache-result') {
      const flight = cacheFlights.get(event.requestId ?? '');
      if (!flight || flight.ended) fail(event, 'cache result without active request');
      const data = event.data as Frame;
      flight.ended = true;
      if (data.error) flight.reject(new Error('recorded cache read failed'));
      else flight.resolve(data.entry === null ? undefined : remap(data.entry) as SessionCacheEntry);
    } else if (event.kind === 'ws-receive') {
      if (!options.onWsMessage) fail(event, 'missing WS receiver');
      const data = event.data as Frame;
      if (data.type === 'pong') {
        if (typeof data.ts !== 'number' || !pingClocks.has(data.ts)) return fail(event, 'pong without matching ping clock');
        options.onWsMessage({ ...remap(data) as Frame, ts: pingClocks.get(data.ts) });
      } else options.onWsMessage(remap(data));
    } else if (event.kind === 'connection') {
      const data = event.data as Frame;
      if (typeof data.state !== 'string' || !['open', 'close', 'error', 'send-failed', 'visibility'].includes(data.state)) fail(event, 'unsupported connection state');
      // 可见性通过宿主 dispatchEvent 驱动生产探测器，不能在回放层代发 ping。
      if (data.state === 'visibility' && (typeof data.visibilityState !== 'string' || !['visible', 'hidden'].includes(data.visibilityState))) fail(event, 'invalid visibility state');
      if (!options.onConnection) fail(event, 'missing connection receiver');
      options.onConnection(event.data);
    }
    else if (event.kind.startsWith('http-')) {
      const flight = flights.get(event.requestId ?? '');
      if (!flight || flight.ended) fail(event, 'response without active request');
      const data = event.data as Frame;
      if (event.kind === 'http-headers') {
        if (flight.headers) fail(event, 'unexpected response headers');
        flight.headers = true;
        if (flight.aborted) return; // 原始 Fetch 可忽略取消迟到回包；不得重新复活已拒绝的承诺。
        const status = Number(data.status), noBody = [204, 205, 304].includes(status);
        const body = noBody ? null : new ReadableStream<Uint8Array>({ start(controller) { flight.controller = controller; },
          cancel() { flight.aborted = true; } });
        flight.resolve(new Response(body, { status, headers: data.headers as HeadersInit }));
      } else if (event.kind === 'http-chunk') {
        if (!flight.headers || !flight.controller || flight.aborted) fail(event, 'unexpected body chunk');
        flight.controller.enqueue(new TextEncoder().encode(chunkText(event)));
      } else if (event.kind === 'http-end') {
        if (!flight.headers || flight.aborted) fail(event, 'unexpected response end');
        flight.controller?.close(); flight.ended = true; flight.cleanup();
      } else {
        if (data.name === 'AbortError' && !flight.aborted) fail(event, 'missing recorded cancellation');
        const error = new Error(String(data.message ?? 'recorded HTTP failure')); error.name = String(data.name ?? 'Error');
        if (!flight.aborted) { flight.reject(error); flight.controller?.error(error); }
        flight.ended = true; flight.cleanup();
      }
    }
  }
  function assertComplete() {
    if (failure) throw failure;
    if (cursor !== outbound.length) fail(outbound[cursor], 'missing outbound request');
    if (delivered.size !== sample.events.length) fail(sample.events.find(event => !delivered.has(event.seq)), 'missing event delivery');
    for (const [id, flight] of flights) if (!flight.ended) fail(undefined, `unfinished HTTP ${id}`);
    for (const [id, flight] of cacheFlights) if (!flight.ended) fail(undefined, `unfinished cache read ${id}`);
  }
  function readCache(sessionId: string): Promise<SessionCacheEntry | undefined> {
    const event = match('cache-request', { sessionId });
    if (!event.requestId || cacheFlights.has(event.requestId)) fail(event, 'missing or duplicate cache identity');
    return new Promise((resolve, reject) => { cacheFlights.set(event.requestId!, { resolve, reject, ended: false }); });
  }
  return { sample, fetch: fetchAdapter, send, readCache, deliver, assertComplete };
}
export type SessionTrafficReplay = ReturnType<typeof createSessionTrafficReplay>;
