// 换模型与启动前的思考强度校验：UI 选择器、`/model` 斜杠指令、spawn 三处共用同一实现。
//
// 错误示范：只在一处（`handleSetSessionModel`）回退档位。/model 直接写 session.model，
// 于是会话里留下一个在新模型上不存在、会被 opencode 静默忽略的档位；
// 若不在启动前拦下，用户会以为高档位生效了，实际跑的是默认档。

import { isOpencodeEffortAvailable, normalizeReasoningEffort, reasoningEffortLabel } from '../src/shared/reasoning-effort';

type EffortSession = {
  model?: string | null;
  reasoningEffort?: unknown;
};

/**
 * 判断当前档位在「实际生效模型」上是否真的会生效。
 * 返回错误文案表示不可用；返回 null 表示可用或未选择档位。
 *
 * `getEffortVariants(sessionModel)` 必须返回实际生效模型声明的 variants，
 * 不能用 session.model 直接查表——「跟随默认」时 model 为空，会把可用档位误判为不可用。
 */
export function describeUnavailableEffort(
  session: EffortSession,
  agent: string,
  getEffortVariants: (sessionModel: string | null | undefined) => readonly string[],
): string | null {
  if (agent !== 'opencode') return null;
  const effort = normalizeReasoningEffort(session?.reasoningEffort, agent);
  if (!effort) return null;
  if (isOpencodeEffortAvailable(effort, getEffortVariants(session?.model) || [])) return null;
  const label = reasoningEffortLabel(effort, agent);
  return `当前模型没有 ${label} 思考强度：请在 opencode.json 里为该模型声明 variants.${effort}`
    + `（会话跟随默认模型时，请改默认模型那一条），或把思考强度改回 Default。`;
}

/**
 * 已选档位在新模型上不可用时回退 Default。
 * 返回 true 表示发生了回退（调用方需要广播 reasoning_effort_changed）。
 */
export function clearUnavailableEffort(
  session: EffortSession,
  agent: string,
  getEffortVariants: (sessionModel: string | null | undefined) => readonly string[],
): boolean {
  if (!describeUnavailableEffort(session, agent, getEffortVariants)) return false;
  session.reasoningEffort = null;
  return true;
}
