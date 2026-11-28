import { setTurnModel } from './turn-model';
import type { TurnModel } from '../src/shared/turn-model';
import { z } from 'zod';
import { normalizeReasoningEffort } from './session-reasoning-effort';

export type CodexTurnSettings = Readonly<{
  requestedModel: string | null;
  effort: ReturnType<typeof normalizeReasoningEffort>;
}>;
export type CodexTurnModelContext = CodexTurnSettings & Readonly<{ model: string }>;
type ModelRpc = (method: string, params: Record<string, unknown>) => Promise<unknown>;

// 仅声明实际消费字段；合法空配置与协议损坏分开，不输出整份配置或凭据。
const configResponse = z.object({ config: z.object({ model: z.string().nullable().optional() }) });
const modelPage = z.object({
  data: z.array(z.object({ model: z.string(), isDefault: z.boolean() })),
  nextCursor: z.string().nullable().optional(),
});

/** 模型与强度在发送入口捕获，不从等待期间可能变化的会话对象重新读取。 */
export function captureCodexTurnSettings(session: { model?: string | null; reasoningEffort?: unknown }): CodexTurnSettings {
  return { requestedModel: session.model || null, effort: normalizeReasoningEffort(session.reasoningEffort) };
}

/** 空模型表示本机有效配置，绝不能给 turn/start 传 null 而继承上轮覆盖。 */
export async function resolveCodexTurnModel(requestedModel: string | null, cwd: string, rpc: ModelRpc): Promise<string> {
  if (requestedModel) return requestedModel;
  const config = configResponse.safeParse(await rpc('config/read', { cwd, includeLayers: false }));
  if (!config.success) throw Object.assign(new Error('Codex config/read 响应结构不正确'), { cause: config.error });
  const model = config.data.config.model;
  if (model?.trim()) return model;
  // 没有配置 model 时由原生目录给出默认项；无权威默认就明确失败，不猜测某个固定型号。
  let cursor: string | null = null;
  const cursors = new Set<string>();
  do {
    const parsed = modelPage.safeParse(await rpc('model/list', { cursor, limit: 100 }));
    if (!parsed.success) throw Object.assign(new Error('Codex model/list 响应结构不正确'), { cause: parsed.error });
    const page = parsed.data;
    const value = page.data.find(item => item.isDefault && item.model.trim());
    if (value) return value.model;
    cursor = page.nextCursor || null;
    if (cursor && cursors.has(cursor)) throw new Error('Codex model/list returned a repeated cursor');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  throw new Error('无法确认 Codex 默认模型，请显式选择模型后重试。');
}

/** 解析后的上下文贯穿请求、条目、日志与追加续开，避免多个散落字段分别更新。 */
export async function resolveCodexTurnModelContext(settings: CodexTurnSettings, cwd: string, rpc: ModelRpc): Promise<CodexTurnModelContext> {
  return { ...settings, model: await resolveCodexTurnModel(settings.requestedModel, cwd, rpc) };
}

/** turn/start 回执没有模型字段；只展示本轮请求值，不冒充原生确认的实际模型。 */
export function codexRequestedModelLabel(model: string | null): string {
  return model ? `${model}（请求模型）` : '默认模型（待解析）';
}

/** 初始未解析和后续已解析条目共用同一展示规则。 */
export function applyCodexTurnModel(entry: Partial<TurnModel>, model: string | null) {
  setTurnModel(entry, model ? 'requested' : 'unknown', model || '', codexRequestedModelLabel(model));
}

/** 追加属于原轮，不能重新读取菜单，也不能把已解析默认重新解析成另一个模型。 */
export function codexContinuationSettings(context: CodexTurnModelContext) {
  return { model: context.model, reasoningEffort: context.effort };
}
