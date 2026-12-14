import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rm } from 'node:fs/promises';
import { SERVER_AGENT_IDS } from './agent-registry';
import { deleteClaudeHistory, deleteGenericAgentHistory } from './agent-history-files';
import { resolveHermesEnv } from './hermes/env.mjs';
import type { SessionLike } from './process-runner-types';
import type { NativeHistoryTarget } from './session-history-targets';

const execute = promisify(execFile);

export type ServerAgentId = (typeof SERVER_AGENT_IDS)[number];

/** 每个 Agent 的原生历史清理策略：要么通过原生接口安全删除，要么显式只解绑本地映射。 */
export type NativeHistoryPolicyKind = 'delete' | 'detach';

/** 单源真值声明全部 Agent 的清理策略类别；编译期强约束 registry 各项的 kind 与此一致。 */
const NATIVE_HISTORY_POLICY_KINDS = {
  codex: 'delete',
  claude: 'delete',
  opencode: 'delete',
  genericagent: 'delete',
  hermes: 'delete',
  agy: 'delete',
  relay: 'detach',
} as const satisfies Record<ServerAgentId, NativeHistoryPolicyKind>;

type NativeHistoryRegistry = {
  [K in ServerAgentId]: (typeof NATIVE_HISTORY_POLICY_KINDS)[K] extends 'detach'
    ? { kind: 'detach' }
    : { kind: 'delete'; remove(session: SessionLike, ids: string[]): Promise<void> };
};

export function getNativeHistoryPolicyKind(agent: string): NativeHistoryPolicyKind | 'unknown' {
  return Object.prototype.hasOwnProperty.call(NATIVE_HISTORY_POLICY_KINDS, agent)
    ? NATIVE_HISTORY_POLICY_KINDS[agent as ServerAgentId]
    : 'unknown';
}

/** 校验待清理的原生记录目标：拒绝未知 Agent 与非法 ID，供同步删除和 Outbox 入队共用。 */
export function validateNativeHistoryTargets(targets: readonly NativeHistoryTarget[]): void {
  for (const target of targets) {
    if (getNativeHistoryPolicyKind(target.agent) === 'unknown') {
      throw new Error(`尚不支持 ${target.agent} 原生记录的安全删除`);
    }
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(target.id)) {
      throw new Error('无效的原生会话 ID');
    }
  }
}

interface NativeDeletionDeps {
  env?: NodeJS.ProcessEnv;
  deleteCodexThreads(session: SessionLike, ids: string[]): Promise<void>;
  run?: (command: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number }) => Promise<{ stdout: string; stderr: string }>;
}

/** 去除 CLI 错误输出中的 ANSI 转义序列，便于做精确的“不存在”幂等判断。 */
function stripAnsi(text: unknown): string {
  return String(text || '').replace(/\x1b\[[0-9;]*m/g, '').trim();
}

/** 每个 Agent 各自维护删除方式；通过 SERVER_AGENT_IDS 与 NATIVE_HISTORY_POLICY_KINDS 强制编译期穷尽且一致。 */
export function createAgentHistoryDeleter(deps: NativeDeletionDeps) {
  const env = deps.env || process.env;
  const home = env.HOME || env.USERPROFILE;
  const run = deps.run || execute;
  const options = { env, timeout: 30_000, maxBuffer: 1024 * 1024 };

  const registry: NativeHistoryRegistry = {
    // 中转沙箱的任务和审计证据独立保留，网页只清除本地映射。
    relay: { kind: 'detach' },
    codex: {
      kind: 'delete',
      async remove(session, ids) {
        await deps.deleteCodexThreads(session, ids);
        const codexHome = env.CODEX_HOME || (home ? join(home, '.codex') : '');
        for (const id of ids) {
          await rm(join(codexHome, 'generated_images', id), { recursive: true, force: true });
        }
      },
    },
    claude: {
      kind: 'delete',
      async remove(_session, ids) {
        const claudeRoot = env.CLAUDE_CONFIG_DIR || (home ? join(home, '.claude') : '');
        await deleteClaudeHistory(join(claudeRoot, 'projects'), ids);
      },
    },
    opencode: {
      kind: 'delete',
      async remove(_session, ids) {
        for (const id of ids) {
          try {
            await run(env.OPENCODE_PATH || 'opencode', ['session', 'delete', id], options);
          } catch (error) {
            const err = error as { code?: unknown; stderr?: unknown };
            if (err.code === 1 && stripAnsi(err.stderr) === `Error: Session not found: ${id}`) continue;
            throw error;
          }
        }
      },
    },
    hermes: {
      kind: 'delete',
      async remove(_session, ids) {
        const config = resolveHermesEnv({}, env);
        await run(
          config.python,
          [join(dirname(fileURLToPath(import.meta.url)), 'hermes-delete-history.py'), JSON.stringify(ids)],
          { ...options, env: config.env },
        );
      },
    },
    genericagent: {
      kind: 'delete',
      async remove(session, ids) {
        await deleteGenericAgentHistory(session, ids, env);
      },
    },
    agy: {
      kind: 'delete',
      async remove(_session, ids) {
        const command = env.WEBCODING_AGY_COMMAND || 'agy';
        for (const id of ids) {
          try {
            await run(command, ['conversations', 'clean', '--yes', id], options);
          } catch (error) {
            const err = error as { code?: unknown; stderr?: unknown; stdout?: unknown };
            const output = stripAnsi(err.stderr) || stripAnsi(err.stdout);
            if (err.code === 1 && output === `Error: conversation "${id}" not found`) continue;
            throw error;
          }
        }
      },
    },
  };

  return async (session: SessionLike, targets: NativeHistoryTarget[]): Promise<void> => {
    validateNativeHistoryTargets(targets);
    // 显式存储根优先；只有需要默认目录的 Agent 才依赖主目录。
    for (const agent of ['codex', 'claude'] as const) {
      const configured = agent === 'codex' ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR;
      if (targets.some(t => t.agent === agent) && !configured && !home) {
        throw new Error(`缺少 ${agent} 存储根和 HOME/USERPROFILE，无法定位原生记录`);
      }
    }
    for (const agent of new Set(targets.map(target => target.agent))) {
      const policy = registry[agent as ServerAgentId];
      if (policy.kind === 'detach') continue;
      const ids = targets.filter(target => target.agent === agent).map(target => target.id);
      await policy.remove(session, ids);
    }
  };
}
