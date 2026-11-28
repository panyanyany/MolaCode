import { DiagnosticError } from './diagnostic-errors';
import { z } from 'zod';

export const CLIENT_DIAGNOSTICS_VERSION = 1;
export const DIAGNOSTIC_TIMEOUT_MS = 30_000;
export const DIAGNOSTIC_METHODS = ['recording.getStatus', 'recording.listSegments', 'recording.export'] as const;
export type DiagnosticMethod = typeof DIAGNOSTIC_METHODS[number];
export type DiagnosticParams = { sessionId?: string; from?: number; to?: number; limit?: number };
export type DiagnosticTargetMetadata = { pageId: string; label?: string; sessionId?: string; connectedAt?: number };
export { MAX_TRAFFIC_SAMPLE_BYTES } from './traffic-recording';

const id = z.string().min(1).max(128);
const paramsSchema = z.object({ sessionId: id.optional(), from: z.number().finite().nonnegative().optional(),
  to: z.number().finite().nonnegative().optional(), limit: z.number().int().min(1).max(1000).optional() }).strict();
const targetSchema = z.object({ pageId: id, label: z.string().max(120).optional(), sessionId: id.optional(),
  connectedAt: z.number().finite().nonnegative().optional() }).strict();

/** 仅允许预注册动作；严格参数防止远程任意函数调用及无界元数据。 */
export function validateDiagnosticParams(method: unknown, value: unknown): DiagnosticParams {
  if (!DIAGNOSTIC_METHODS.includes(method as DiagnosticMethod)) throw new DiagnosticError('invalid_request', 'unsupported diagnostic method');
  const params = method === 'recording.getStatus' ? z.object({}).strict().parse(value ?? {}) : paramsSchema.parse(value ?? {});
  if ('from' in params && 'to' in params && params.from !== undefined && params.to !== undefined && params.from > params.to) throw new DiagnosticError('invalid_request', 'invalid diagnostic range');
  return params;
}

/** 页面注册只携带有限元数据，拒绝未声明字段或凭据。 */
export function validateDiagnosticTarget(value: unknown): DiagnosticTargetMetadata {
  return targetSchema.parse(value) as DiagnosticTargetMetadata;
}
