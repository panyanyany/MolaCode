import { z } from 'zod';

export const MAX_TRAFFIC_SAMPLE_BYTES = 50 * 1024 * 1024;
export const TRAFFIC_SAMPLE_VERSION = 1;
export const TRAFFIC_EVENT_KINDS = ['ws-send', 'ws-receive', 'connection', 'http-request', 'http-headers',
  'http-chunk', 'http-end', 'http-error', 'cache-request', 'cache-result', 'action', 'checkpoint'] as const;
export type TrafficEventKind = typeof TRAFFIC_EVENT_KINDS[number];
export type TrafficEvent = { seq: number; at: number; kind: TrafficEventKind; data: unknown;
  requestId?: string; sessionId?: string };
export type TrafficSample = { version: 1; sourceId: string; startedAt: number; initialState: unknown;
  events: TrafficEvent[]; incomplete: string[] };

// 只清理专用凭据字段；普通消息正文仍保持原文，不能承诺自动识别正文中的秘密。
const isCredential = (key: string) => /^(authorization|proxyauthorization|cookie|setcookie|token|authtoken|accesstoken|refreshtoken|idtoken|bearertoken|password|oldpassword|newpassword|currentpassword|passwd|apikey|secret|clientsecret)$/i.test(key.replace(/[-_]/g, ''));

const isUrlField = (key: string) => /^(url|href|requesturl)$/i.test(key);

/** URL 凭据入队前移除；无法证明安全的字段使用幂等替代值并通知调用方标记缺口。 */
export function sanitizeTrafficUrl(value: string, onInvalid?: () => void): string {
  try {
    const relative = value.startsWith('/');
    const url = new URL(value, 'https://recording.invalid');
    url.username = ''; url.password = '';
    for (const key of [...url.searchParams.keys()]) if (isCredential(key)) url.searchParams.delete(key);
    return relative ? `${url.pathname}${url.search}${url.hash}` : url.href;
  } catch { onInvalid?.(); return 'about:blank#recording-unsafe-url'; }
}

/** 复制并清理录制数据；附件、循环及不支持的值均留下完整性缺口。 */
export function sanitizeTrafficData(input: unknown): { value: unknown; incomplete: string[] } {
  const incomplete = new Set<string>();
  const ancestors = new Set<object>();
  let visited = 0;
  const omitted = (reason: string) => { incomplete.add(reason); return { omitted: reason }; };
  const visit = (value: unknown, key = '', depth = 0): unknown => {
    if (++visited > 100_000 || depth > 64) return omitted('structure-limit');
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      if (/^data:/i.test(value)) return omitted('binary-excluded');
      return isUrlField(key) ? sanitizeTrafficUrl(value, () => { incomplete.add('unsafe-url'); }) : value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value !== 'object') return omitted('unsupported-value');
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value) || (typeof Blob !== 'undefined' && value instanceof Blob)) return omitted('binary-excluded');
    if (ancestors.has(value)) return omitted('cyclic-data');
    ancestors.add(value);
    let result: unknown;
    if (typeof Headers !== 'undefined' && value instanceof Headers) {
      result = visit(Object.fromEntries(value.entries()), key, depth + 1);
    } else if (Array.isArray(value)) {
      // Fetch HeadersInit 允许键值对数组，不能漏掉这种凭据表达。
      result = value.filter(item => !(/headers$/i.test(key) && Array.isArray(item) && typeof item[0] === 'string' && isCredential(item[0])))
        .map(item => visit(item, isUrlField(key) ? key : '', depth + 1));
    } else if (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) {
      const record = value as Record<string, unknown>;
      const binaryEnvelope = record.type === 'base64' || typeof (record.mimeType ?? record.mime_type ?? record.media_type) === 'string';
      result = Object.fromEntries(Object.entries(value).filter(([name, item]) => !isCredential(name) && item !== undefined)
        .map(([name, item]) => [name, (/^(base64|bytes)$/i.test(name) || (name === 'data' && binaryEnvelope)) && typeof item === 'string'
          ? omitted('binary-excluded') : visit(item, name, depth + 1)]));
    } else result = omitted('unsupported-value');
    ancestors.delete(value);
    return result;
  };
  return { value: visit(input), incomplete: [...incomplete] };
}

/** 专用认证、凭据管理、原生答案及诊断消息不进入录制，防止导出递归和秘密答案泄漏。 */
export function isRecordableTrafficFrame(frame: unknown): boolean {
  if (!frame || typeof frame !== 'object') return false;
  const type = (frame as { type?: unknown }).type;
  return typeof type === 'string' && !/^(answer_user_input$|auth(?:_|$)|password(?:_|$)|change_password$|(?:set|update|reset)_password$|(?:set|update|delete)_token$|diagnostic(?:s)?[_:.]|client_action)/i.test(type);
}

const eventSchema = z.object({ seq: z.number().int().nonnegative(), at: z.number().finite().nonnegative(),
  kind: z.enum(TRAFFIC_EVENT_KINDS), data: z.unknown().refine(value => value !== undefined),
  requestId: z.string().min(1).max(256).optional(), sessionId: z.string().min(1).max(256).optional() }).strict();
const sampleSchema = z.object({ version: z.literal(1), sourceId: z.string().min(1).max(128),
  startedAt: z.number().finite().nonnegative(), initialState: z.unknown().refine(value => !!value && typeof value === 'object' && !Array.isArray(value)),
  events: z.array(eventSchema), incomplete: z.array(z.string().min(1).max(200)).max(64) }).strict();

/** 校验外部样本；录制可保存缺口，但回放默认拒绝缺口与缺失初态。 */
export function validateTrafficSample(value: unknown, options: { requireComplete?: boolean } = {}): TrafficSample {
  const clean = sanitizeTrafficData(value);
  if (clean.incomplete.length || JSON.stringify(clean.value) !== JSON.stringify(value)) throw new Error('unsanitized credentials or unsupported data');
  const encoded = JSON.stringify(value);
  if (!encoded || new TextEncoder().encode(encoded).byteLength > MAX_TRAFFIC_SAMPLE_BYTES) throw new Error('sample size limit');
  const parsed = sampleSchema.safeParse(value);
  if (parsed.success === false) {
    const issue = parsed.error.issues.find(row => row.path[0] === 'events' && typeof row.path[1] === 'number');
    if (issue) {
      const index = Number(issue.path[1]);
      const seq = (value as { events?: { seq?: unknown }[] }).events?.[index]?.seq;
      // 共享 schema 提前拒绝时也保留事件定位，不能把原本可定位的回放错误变成无上下文异常。
      throw Object.assign(new Error(`invalid traffic event ${typeof seq === 'number' && Number.isSafeInteger(seq) ? seq : index}: ${issue.path.slice(2).join('.')}`), { cause: parsed.error });
    }
    throw parsed.error;
  }
  const sample = parsed.data as TrafficSample;
  if (!Object.keys(sample.initialState as object).length) throw new Error('missing initial state');
  let previousSeq = -1, previousAt = -1;
  for (const event of sample.events) {
    if (event.seq <= previousSeq || event.at < previousAt) throw new Error(`event order at ${event.seq}`);
    if ((event.kind === 'ws-send' || event.kind === 'ws-receive') && !isRecordableTrafficFrame(event.data)) throw new Error(`excluded frame at ${event.seq}`);
    previousSeq = event.seq; previousAt = event.at;
  }
  if (options.requireComplete !== false && (sample.incomplete.length || !sample.events.length)) throw new Error('incomplete recording');
  return sample;
}
