/** 快照传输分段计时：只在边界输出，正文分块只更新计数，避免调试日志拖慢下载。 */
export function createHttpSnapshotDiagnostics(now: () => number = () => performance.now()) {
  const startedAt = now();
  let phase = 'waiting_headers';
  let headersAt: number | null = null;
  let bodyAt: number | null = null;
  let parsedAt: number | null = null;
  let lastChunkAt: number | null = null;
  let decodedBodyBytes = 0;
  let status: number | null = null;
  let contentEncoding: string | null = null;
  let declaredContentLengthBytes: number | null = null;
  let serverBuildMs: number | null = null;
  const elapsed = (end: number, start: number) => Math.round(Math.max(0, end - start));

  return {
    /** Fetch 返回时已收到响应头；此耗时包含浏览器排队、连接和服务端处理，并非纯网络 RTT。 */
    headers(response: Response) {
      headersAt = now();
      phase = 'reading_body';
      status = response.status;
      contentEncoding = response.headers.get('Content-Encoding');
      const length = response.headers.get('Content-Length');
      const value = length === null ? NaN : Number(length);
      declaredContentLengthBytes = Number.isFinite(value) && value >= 0 ? value : null;
      const duration = response.headers.get('Server-Timing')?.match(/(?:^|,)\s*snapshot;dur=([\d.]+)/)?.[1];
      serverBuildMs = duration && Number.isFinite(Number(duration)) ? Number(duration) : null;
    },
    /** 浏览器的响应流已经解压，不能把这里的累计字节当作线上传输量。 */
    chunk(bytes: number) { decodedBodyBytes += bytes; lastChunkAt = now(); },
    bodyComplete() { bodyAt = now(); phase = 'parsing_json'; },
    parsed() { parsedAt = now(); phase = 'validating_snapshot'; },
    complete() { phase = 'complete'; },
    snapshot() {
      const current = now();
      return {
        phase, status,
        elapsedMs: elapsed(current, startedAt),
        headersWaitMs: headersAt === null ? null : elapsed(headersAt, startedAt),
        bodyReadMs: headersAt === null ? null : elapsed(bodyAt ?? current, headersAt),
        jsonParseMs: bodyAt === null ? null : elapsed(parsedAt ?? current, bodyAt),
        decodedBodyBytes,
        bodyComplete: bodyAt !== null,
        lastBodyChunkAgoMs: lastChunkAt === null ? null : elapsed(current, lastChunkAt),
        declaredContentLengthBytes, contentEncoding, serverBuildMs,
        wireBytes: null,
      };
    },
  };
}

export type HttpSnapshotDiagnostics = ReturnType<typeof createHttpSnapshotDiagnostics>;

/** 使用标准流与跨块 UTF-8 解码，只读一遍正文，保留超时前已收到的字节数。 */
export async function readSnapshotJson(response: Response, signal: AbortSignal, diagnostics: HttpSnapshotDiagnostics,
  onProgress?: () => void): Promise<unknown> {
  const reader = response.body?.getReader();
  const parts: string[] = [];
  const decoder = new TextDecoder();
  // 同时覆盖原生 fetch 和隔离回放流；取消不能永远挂在一个未完成的 read() 上。
  const aborted = () => { void reader?.cancel(signal.reason).catch(() => undefined); };
  signal.addEventListener('abort', aborted, { once: true });
  try {
    signal.throwIfAborted();
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        diagnostics.chunk(value.byteLength);
        if (value.byteLength > 0) onProgress?.();
        parts.push(decoder.decode(value, { stream: true }));
      }
      parts.push(decoder.decode());
    }
  } finally {
    signal.removeEventListener('abort', aborted);
    reader?.releaseLock();
  }
  diagnostics.bodyComplete();
  // TextDecoder 与 Response.json 一样处理 UTF-8 BOM；语法异常仍交给调用方分类。
  const payload: unknown = JSON.parse(parts.join(''));
  diagnostics.parsed();
  return payload;
}
