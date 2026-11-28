import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rm } from 'node:fs/promises';
import { deleteClaudeHistory, deleteGenericAgentHistory } from './agent-history-files';
import { resolveHermesEnv } from './hermes/env.mjs';
import type { SessionLike } from './process-runner-types';
import type { NativeHistoryTarget } from './session-history-targets';

const execute = promisify(execFile);
interface NativeDeletionDeps {
  env?: NodeJS.ProcessEnv;
  deleteCodexThreads(session: SessionLike, ids: string[]): Promise<void>;
  run?: (command: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number }) => Promise<{ stdout: string; stderr: string }>;
}

/** 每个 Agent 各自维护删除方式；原生支持删除时不直写共享 SQLite 或把归档当删除。 */
export function createAgentHistoryDeleter(deps: NativeDeletionDeps) {
  const env = deps.env || process.env;
  const home = env.HOME || env.USERPROFILE;
  const run = deps.run || execute;
  const options = { env, timeout: 30_000, maxBuffer: 1024 * 1024 };
  const supported = new Set(['codex', 'claude', 'opencode', 'genericagent', 'hermes', 'relay']);
  return async (session: SessionLike, targets: NativeHistoryTarget[]): Promise<void> => {
    for (const target of targets) {
      if (!supported.has(target.agent)) throw new Error(`尚不支持 ${target.agent} 原生记录的安全删除`);
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(target.id)) throw new Error('无效的原生会话 ID');
    }
    // 显式存储根优先；只有需要默认目录的 Agent 才依赖主目录。
    for (const agent of ['codex', 'claude']) {
      const configured = agent === 'codex' ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR;
      if (targets.some(t => t.agent === agent) && !configured && !home) throw new Error(`缺少 ${agent} 存储根和 HOME/USERPROFILE，无法定位原生记录`);
    }
    for (const agent of new Set(targets.map(target => target.agent))) {
      const ids = targets.filter(target => target.agent === agent).map(target => target.id);
      // 中转沙箱的任务和审计证据独立保留，网页只清除本地映射。
      if (agent === 'relay') continue;
      if (agent === 'codex') {
        await deps.deleteCodexThreads(session, ids);
        for (const id of ids) await rm(join(env.CODEX_HOME || join(home, '.codex'), 'generated_images', id), { recursive: true, force: true });
      } else if (agent === 'claude') {
        await deleteClaudeHistory(join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects'), ids);
      } else if (agent === 'opencode') {
        for (const id of ids) {
          try { await run(env.OPENCODE_PATH || 'opencode', ['session', 'delete', id], options); }
          catch (error) {
            const stderr = String(error.stderr || '').replace(/\x1b\[[0-9;]*m/g, '').trim();
            if (error.code === 1 && stderr === `Error: Session not found: ${id}`) continue;
            throw error;
          }
        }
      } else if (agent === 'hermes') {
        const config = resolveHermesEnv({}, env);
        await run(config.python, [join(dirname(fileURLToPath(import.meta.url)), 'hermes-delete-history.py'), JSON.stringify(ids)],
          { ...options, env: config.env });
      } else await deleteGenericAgentHistory(session, ids, env);
    }
  };
}
