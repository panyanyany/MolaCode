import type { AgyOptionKind, AgySessionOptions } from '../src/shared/agy-session-options';
import { AgyAcpClient, AgyAcpError } from './agy-acp';
import { acpRecord } from './agy-runtime';
import { applySavedAgyOptions, projectAgyOptions, updateAgyOption, type AgyOptionsSelection } from './agy-session-options';
import type { SessionLike } from './process-runner-types';

type Dependencies = {
  loadSession(id: string): SessionLike | null;
  saveSession(session: SessionLike): void;
  nativeId(session: SessionLike): string | null;
  setNativeId(session: SessionLike, id: string): void;
  cwd(session: SessionLike): string;
  isRunning(id: string): boolean;
  isResetting(id: string): boolean;
  createClient(cwd: string): Pick<AgyAcpClient, 'initialize' | 'request' | 'close'>;
};

type Selection = { kind: AgyOptionKind; value: string };

/** 设置查询使用独立、可等待的 ACP 实例，避免与同会话的原生回合或其他设置争用。 */
export function createAgySettingsController(deps: Dependencies) {
  type Task = { close: () => Promise<void>; result: Promise<AgySessionOptions> };
  const tasks = new Map<string, Task>();
  let closing = false;

  function loadActive(id: string): SessionLike {
    const session = deps.loadSession(id);
    if (!session || session.agent !== 'agy' || deps.isResetting(id)) throw new Error('Antigravity 会话不存在或正在重置。');
    return session;
  }

  async function open(id: string, selection?: Selection): Promise<AgySessionOptions> {
    if (!/^[A-Za-z0-9-]+$/.test(id)) throw new Error('无效会话 ID。');
    // 多个面板可共用同一查询，已有选项被点击时等查询结束再向原生会话确认。
    for (let pending = tasks.get(id); pending; pending = tasks.get(id)) {
      if (!selection) return pending.result;
      await pending.result.catch(() => {});
    }
    if (closing || deps.isRunning(id)) throw new Error('当前 Antigravity 会话正在处理，请稍后重试设置。');
    const session = loadActive(id);
    const cwd = deps.cwd(session);
    const previousId = deps.nativeId(session);
    const client = deps.createClient(cwd);
    let nativeId = '';
    const result = (async () => {
      try {
        await client.initialize();
        const workspace = { cwd, mcpServers: [] };
        const reply = acpRecord(await client.request(previousId ? 'session/resume' : 'session/new',
          previousId ? { ...workspace, sessionId: previousId } : workspace));
        if (typeof reply.sessionId !== 'string' || !reply.sessionId || (previousId && reply.sessionId !== previousId)) {
          throw new Error('Antigravity 原生会话身份无效或发生变化。');
        }
        nativeId = reply.sessionId;
        const current = loadActive(id);
        if (deps.nativeId(current) !== previousId) throw new Error('Antigravity 会话上下文已变更，请重试。');
        if (!previousId) {
          deps.setNativeId(current, nativeId);
          deps.saveSession(current);
        }
        const initial = projectAgyOptions(reply.configOptions);
        const saved: AgyOptionsSelection = current.agyOptionsSelection ?? {};
        const request = client.request.bind(client);
        if (!selection) return await applySavedAgyOptions(request, nativeId, initial, saved, true);
        // 选择新模型时直接使用原生当前目录；选择强度时先恢复网站所选模型。
        const baseline = selection.kind === 'model' ? initial
          : await applySavedAgyOptions(request, nativeId, initial, { model: saved.model });
        let options = await updateAgyOption(request, nativeId, baseline, selection.kind, selection.value);
        let next: AgyOptionsSelection = { ...saved, [selection.kind]: selection.value };
        if (selection.kind === 'model') {
          options = await applySavedAgyOptions(request, nativeId, options, { effort: saved.effort }, true);
          next = { model: selection.value, ...(options.effort?.current ? { effort: options.effort.current } : {}) };
        }
        const confirmed = loadActive(id);
        if (deps.nativeId(confirmed) !== nativeId) throw new Error('Antigravity 会话上下文已变更，请重试。');
        // ACP 设置在进程退出后可能回落；仅持久化已确认的选择，并在下一轮重放。
        confirmed.agyOptionsSelection = next;
        deps.saveSession(confirmed);
        return options;
      } catch (error) {
        if (error instanceof AgyAcpError && error.code === 'ENOENT') throw new Error('找不到 agy。请确认 WebCoding 服务可以运行 Antigravity CLI。');
        throw error;
      } finally {
        try {
          if (nativeId) await client.request('session/close', { sessionId: nativeId }, 1000).catch(() => {});
          await client.close();
        } finally {
          tasks.delete(id);
        }
      }
    })();
    tasks.set(id, { result, close: () => client.close() });
    return result;
  }

  /** 等待设置任务释放原生会话，随后由发送入口重新读取持久化身份。 */
  async function wait(id: string): Promise<void> {
    await tasks.get(id)?.result.catch(() => {});
  }

  /** 服务退出期间中止查询并等待所有子进程结束。 */
  async function closeAll(): Promise<void> {
    closing = true;
    await Promise.all([...tasks.values()].map(async task => {
      await task.close();
      await task.result.catch(() => {});
    }));
  }

  return { open, wait, closeAll };
}
