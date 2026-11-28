import { z } from 'zod';
import { MAX_TRAFFIC_SAMPLE_BYTES, validateTrafficSample, type TrafficSample } from '../shared/traffic-recording';

const responseSchema = z.object({ ok: z.literal(true), artifact: z.object({ id: z.string().regex(/^[a-f0-9]{32}$/),
  bytes: z.number().int().min(1).max(MAX_TRAFFIC_SAMPLE_BYTES), createdAt: z.number().finite().nonnegative() }).strict() }).strict();

/** 大样本走同源 HTTP；只有服务端完成落盘后的确认可以作为导出结果。 */
export async function uploadRecording(options: { requestId: string; sample: TrafficSample; token: string;
  signal: AbortSignal; fetch?: typeof fetch }) {
  if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(options.requestId) || !options.token) throw new Error('invalid_upload');
  if (options.signal.aborted) throw new Error('cancelled');
  validateTrafficSample(options.sample, { requireComplete: false });
  const body = JSON.stringify(options.sample), bytes = new TextEncoder().encode(body).byteLength;
  const response = await (options.fetch ?? globalThis.fetch)(`/api/diagnostics/uploads/${options.requestId}`, {
    method: 'PUT', redirect: 'error', credentials: 'same-origin', signal: options.signal,
    headers: { Authorization: `Bearer ${options.token}`, 'Content-Type': 'application/json' }, body,
  });
  if (!response.ok || options.signal.aborted) { await response.body?.cancel().catch(() => {}); throw new Error(options.signal.aborted ? 'cancelled' : 'upload_failed'); }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('invalid_upload_response');
  const chunks: Uint8Array[] = []; let length = 0;
  try {
    for (;;) {
      const next = await reader.read(); if (next.done) break;
      length += next.value.byteLength;
      if (length > 4096 || options.signal.aborted) throw new Error('invalid_upload_response');
      chunks.push(next.value);
    }
    const encoded = new Uint8Array(length); let offset = 0;
    for (const chunk of chunks) { encoded.set(chunk, offset); offset += chunk.length; }
    const result = responseSchema.parse(JSON.parse(new TextDecoder().decode(encoded)));
    if (result.artifact.bytes !== bytes || options.signal.aborted) throw new Error('invalid_upload_response');
    return result.artifact;
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
}
