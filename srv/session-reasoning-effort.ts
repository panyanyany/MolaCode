import { createSessionSettingHandler } from './session-setting-handler';
import {
  agentSupportsReasoningEffort,
  canonicalReasoningEffort,
  isOpencodeEffortAvailable,
  isReasoningEffortInput,
  normalizeReasoningEffort,
  reasoningEffortInputHint,
  reasoningEffortLabel,
  reasoningEffortLabelList,
} from '../src/shared/reasoning-effort';

// 供快照与 codex runtime 复用的唯一入口；其余规则不在这里二次导出。
export { normalizeReasoningEffort } from '../src/shared/reasoning-effort';

/** 校验原始输入是否为合法档位名（不区分 Agent）；Default 永远合法。 */
export function isValidReasoningEffort(value: unknown): boolean {
  return isReasoningEffortInput(value);
}

export function setupSessionReasoningEffort(deps) {
  // 保存/广播生命周期由 createSessionSettingHandler 统一处理，本模块只提供校验规则。
  const { getSessionAgent, getOpencodeEffortVariants } = deps;

  type ReasoningSession = {
    id?: string;
    updated?: string;
    model?: string | null;
    reasoningEffort?: unknown;
  };
  type ReasoningMessage = {
    sessionId?: unknown;
    agent?: unknown;
    reasoningEffort?: unknown;
  };

  /** OpenCode 只认实际存在的变体；不存在的值会被 CLI 静默忽略，必须在保存前拦下。 */
  function validateOpencodeEffort(session: ReasoningSession, value: string | null): string | null {
    if (!value) return null;
    const declared = getOpencodeEffortVariants(session.model);
    if (isOpencodeEffortAvailable(value, declared)) return null;
    // 展示名与面板/spawn 提示同源，避免同一档位出现两种写法。
    const label = reasoningEffortLabel(value, 'opencode');
    return `当前模型没有 ${label} 变体：请在 opencode.json 的该模型下添加 "variants": { "${value}": { "reasoningEffort": "${value}" } } 后重试`;
  }

  const { handleSetSessionSetting: handleSetSessionReasoningEffort } = createSessionSettingHandler<
    ReasoningSession,
    string | null,
    ReasoningMessage
  >(deps, {
    label: '思考强度',
    // 这里的返回值同时承担「是否支持」的门禁：公共边界会与 getSessionAgent 比较，
    // 返回 null 即表示不支持。错误示范：按字段名返回一个固定 Agent——比较永远不相等，所有保存都会被拒绝。
    getSupportedAgent: (session) => (agentSupportsReasoningEffort(getSessionAgent(session)) ? getSessionAgent(session) : null),
    validateMessage: (message) => (
      isValidReasoningEffort(message.reasoningEffort) ? null : reasoningEffortInputHint()
    ),
    normalize: (message) => canonicalReasoningEffort(message.reasoningEffort),
    // Agent 相关约束必须在加载会话后判断：codex 与 opencode 的档位不同。
    validateSetting: (session, effort) => {
      const agent = getSessionAgent(session);
      if (effort && normalizeReasoningEffort(effort, agent) === null) {
        return `思考强度仅支持 ${reasoningEffortLabelList(agent)}`;
      }
      return agent === 'opencode' ? validateOpencodeEffort(session, effort) : null;
    },
    getSetting: (session) => normalizeReasoningEffort(session.reasoningEffort, getSessionAgent(session)),
    applySetting: (session, effort) => {
      session.reasoningEffort = effort;
    },
    // 错误示范：这里的第一个参数是「会话对象」不是 id；写成 sessionId 会把整份会话当字段广播出去。
    changedMessage: (session, effort) => ({
      type: 'reasoning_effort_changed',
      sessionId: session.id,
      reasoningEffort: effort,
    }),
  });

  return { handleSetSessionReasoningEffort };
}
