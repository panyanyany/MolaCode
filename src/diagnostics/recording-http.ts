import type { TrafficEventKind } from '../shared/traffic-recording';
import { getRecordingCapture, getSessionRecorder, type RecordingCapture, type RecordingSlot } from './session-recorder';
import { sanitizeRecordedHttpBody } from './http-body-sanitizer';
import { sanitizeTrafficUrl } from '../shared/traffic-recording';

type Context = { requestId: string; sessionId?: string };
type Capture = (kind: TrafficEventKind, data: unknown, context: Context) => void;
const wrappedFetchers = new WeakSet<typeof fetch>();

/** Fetch 边界单次读取原始流；未开启录制、非会话请求与诊断上传完全直通。 */
export function createRecordedFetch(fetcher: typeof fetch, options: {
  sessionId?: string; record?: RecordingCapture; requestId?: () => string;
} = {}): typeof fetch {
  if (wrappedFetchers.has(fetcher) && !options.record) return fetcher;
  const wrappedFetch: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const rawUrl = String(request?.url ?? input), parsed = new URL(rawUrl, 'https://recording.invalid');
    if (!parsed.pathname.startsWith('/api/sessions/') || (!options.record && !getSessionRecorder()?.getStatus().recording)) return fetcher(input, init);
    const capture = options.record ?? getRecordingCapture();
    const context: Context = { requestId: options.requestId?.() ?? crypto.randomUUID(), ...(options.sessionId ? { sessionId: options.sessionId } : {}) };
    const signal = init?.signal ?? request?.signal;
    let ended = false, capturing = true, bodyActive = true;
    const chunks: string[] = [], slots: RecordingSlot[] = [];
    // 原文仅在请求私有缓冲中；身份失效同步释放，不影响 UI 的原始 Response。
    const unsubscribe = capture.onInvalidate(() => { capturing = false; bodyActive = false; chunks.length = 0; slots.length = 0; });
    const discard = (reason: string) => {
      bodyActive = false; chunks.length = 0;
      for (const slot of slots.splice(0)) slot.discard(reason);
    };
    const stage = (text: string, rawBytes: number) => {
      if (!capturing || !bodyActive) return;
      try {
        const slot = capture.reserve('http-chunk', context, rawBytes);
        if (!slot) { discard('http-body-unavailable'); return; }
        chunks.push(text); slots.push(slot);
      } catch { discard('http-body-unavailable'); }
    };
    const settle = (complete: boolean) => {
      if (!bodyActive) return;
      try {
        const safe = sanitizeRecordedHttpBody(chunks, { complete });
        // 提交原槽位而非追加事件，保留 chunk 到达时间和穿插的 WS 顺序。
        for (const [index, slot] of slots.entries()) slot.commit({ text: safe.chunks[index] }, safe.incomplete);
      } catch { discard('http-body-unavailable'); }
      finally { bodyActive = false; chunks.length = 0; slots.length = 0; }
    };
    // 凭据及二进制由 epoch 绑定的录制接收器在入队前统一过滤，保留完整性缺口。
    const emit: Capture = (kind, data, identity) => {
      try { if (capturing) capture(kind, data, identity); } catch { /* 诊断故障不能中断聊天。 */ }
    };
    const terminal = (kind: 'http-end' | 'http-error', data: unknown) => {
      if (ended) return; ended = true; settle(kind === 'http-end'); unsubscribe(); emit(kind, data, context);
    };
    const failed = (cause: unknown) => {
      const aborted = signal?.aborted;
      terminal('http-error', { name: aborted ? 'AbortError' : cause instanceof Error ? cause.name : 'Error',
        message: aborted ? 'HTTP request aborted' : cause instanceof Error ? cause.message : 'HTTP transport failed' });
    };
    let body: unknown = init?.body ?? request?.body ?? undefined;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* 普通文本保留原文。 */ } }
    else if (body instanceof URLSearchParams) body = body.toString();
    emit('http-request', { url: sanitizeTrafficUrl(`${parsed.pathname}${parsed.search}`),
      method: (init?.method ?? request?.method ?? 'GET').toUpperCase(), headers: Object.fromEntries(new Headers(init?.headers ?? request?.headers).entries()),
      ...(body !== undefined ? { body } : {}) }, context);
    let response: Response;
    try { response = await fetcher(input, init); }
    catch (cause) { failed(cause); throw cause; }
    emit('http-headers', { status: response.status, headers: Object.fromEntries(response.headers.entries()) }, context);
    if (!response.body) { terminal('http-end', {}); return response; }
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const cleanup = () => { signal?.removeEventListener('abort', abort); };
    const abort = () => {
      failed(new DOMException('HTTP request aborted', 'AbortError')); cleanup();
      controller.error(new DOMException('HTTP request aborted', 'AbortError'));
      void reader.cancel(signal?.reason).catch(() => undefined);
    };
    const stream = new ReadableStream<Uint8Array>({
      start(value) { controller = value; },
      async pull(value) {
        try {
          const result = await reader.read();
          if (ended) return;
          if (result.done) {
            const tail = decoder.decode(); if (tail) stage(tail, new TextEncoder().encode(tail).length);
            terminal('http-end', {}); cleanup(); value.close(); reader.releaseLock();
          } else {
            stage(decoder.decode(result.value, { stream: true }), result.value.byteLength);
            value.enqueue(result.value);
          }
        } catch (cause) { failed(cause); cleanup(); value.error(cause); }
      },
      cancel(reason) {
        terminal('http-error', { name: 'AbortError', message: 'HTTP response body cancelled' }); cleanup();
        return reader.cancel(reason).catch(() => undefined);
      },
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const wrapped = new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
    Object.defineProperties(wrapped, { url: { value: response.url }, redirected: { value: response.redirected }, type: { value: response.type } });
    return wrapped;
  };
  wrappedFetchers.add(wrappedFetch);
  return wrappedFetch;
}
