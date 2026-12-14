import type { AgyOptionKind, AgySessionOptions } from '../src/shared/agy-session-options';
import { AgyAcpClient, AgyAcpError } from './agy-acp';
import {
  areAgySessionOptionsEqual,
  normalizeAgySessionOptions,
  projectFallbackAgyOptions,
  createAgyDefaultCache,
  type AgyCacheWarning,
} from './agy-options-cache';
import { acpRecord } from './agy-runtime';
import { applySavedAgyOptions, projectAgyOptions, updateAgyOption, type AgyOptionsSelection } from './agy-session-options';
import type { SessionLike } from './process-runner-types';

const DEFAULT_CACHE_TTL_MS = 5 * 60_000;

type Dependencies = {
  loadSession(id: string): SessionLike | null;
  getSessionMeta?(id: string): SessionLike | null;
  saveSession(session: SessionLike): void;
  /** 轻量元数据更新（SQLite 免全量重写消息表）；未注入时回退到 loadSession + saveSession。 */
  updateSessionMeta?(id: string, mutate: (meta: SessionLike) => boolean | void): void;
  nativeId(session: SessionLike): string | null;
  setNativeId(session: SessionLike, id: string): void;
  cwd(session: SessionLike): string;
  /** 默认选项探测工作目录与磁盘缓存路径（可选；测试可不传）。 */
  defaultCwd?: string;
  defaultCachePath?: string;
  cacheTtlMs?: number;
  warn?: AgyCacheWarning;
  now?: () => number;
  isRunning(id: string): boolean;
  isResetting(id: string): boolean;
  createClient(cwd: string): Pick<AgyAcpClient, 'initialize' | 'request' | 'close'>;
};

type Selection = { kind: AgyOptionKind; value: string };

export type CachedAgyOptionsResult = {
  options: AgySessionOptions;
  stale: boolean;
  source: 'session_snapshot' | 'default_cache';
};

function hasSavedSelection(selection: AgyOptionsSelection | undefined): boolean {
  return !!(
    (typeof selection?.model === 'string' && selection.model.trim())
    || (typeof selection?.effort === 'string' && selection.effort.trim())
  );
}

function formatAgyError(error: unknown): unknown {
  if (error instanceof AgyAcpError && error.code === 'ENOENT') {
    return new AgyAcpError('找不到 agy。请确认 WebCoding 服务可以运行 Antigravity CLI。', error.code);
  }
  return error;
}

/** 设置查询使用独立、可等待的 ACP 实例，避免与同会话的原生回合或其他设置争用。 */
export function createAgySettingsController(deps: Dependencies) {
  type Task = { close: () => Promise<void>; result: Promise<AgySessionOptions> };
  const tasks = new Map<string, Task>();
  const readMeta = deps.getSessionMeta ?? deps.loadSession;
  const now = deps.now ?? (() => Date.now());
  const cacheTtlMs = Number.isFinite(deps.cacheTtlMs) && (deps.cacheTtlMs as number) >= 0
    ? Number(deps.cacheTtlMs)
    : DEFAULT_CACHE_TTL_MS;

  // 独立预热目录只提供首次展示，项目的实际值不能反向污染它。
  const defaults = createAgyDefaultCache(deps.defaultCachePath, deps.warn);
  const probeCwd = deps.defaultCwd || process.cwd();
  const probes = new Map<string, Task>();
  let closing = false;

  /** 后台故障只记服务日志，未安装和退出取消均不重复提示。 */
  function warnBackground(stage: string, error: unknown, id?: string) {
    if (closing || (id && (deps.isResetting(id) || deps.isRunning(id)))) return;
    if (error instanceof AgyAcpError && (error.code === 'ENOENT' || error.code === 'CLIENT_CLOSED')) return;
    deps.warn?.(stage, error, id);
  }

  function loadActive(id: string, read = deps.loadSession): SessionLike {
    const session = read(id);
    if (!session || session.agent !== 'agy' || deps.isResetting(id)) throw new Error('Antigravity 会话不存在或正在重置。');
    return session;
  }

  /** 快照与确认时间一起存入元数据，不改变会话排序和消息版本。 */
  function persistSessionSnapshot(id: string, options: AgySessionOptions | null, expectedNativeId: string): void {
    if (deps.isResetting(id)) return;
    const update = (meta: SessionLike) => {
      if (meta.agent !== 'agy' || deps.nativeId(meta) !== expectedNativeId) return false;
      meta.agyOptionsSnapshot = options;
      if (options) meta.agyOptionsConfirmedAt = now();
      else delete meta.agyOptionsConfirmedAt;
      return true;
    };
    // 缓存失败不能阻止已准备好的原生回合。身份和显式选择仍由调用方强制保存。
    try {
      if (deps.updateSessionMeta) return deps.updateSessionMeta(id, update);
      const current = deps.loadSession(id);
      if (current && update(current)) deps.saveSession(current);
    } catch (error) {
      deps.warn?.(options ? 'snapshot_write' : 'snapshot_invalidate', error, id);
    }
  }

  /** 记录从原生 session/new 获得的默认目录，同步更新内存与磁盘缓存。 */
  function recordDefaultOptions(cwd: string, options: AgySessionOptions): void {
    const normalized = normalizeAgySessionOptions(options);
    if (normalized) defaults.set(cwd, normalized, now());
  }

  /** 记录运行中回合或设置流程确认的会话选项，保持内存与持久化快照同步。 */
  function remember(id: string, options: AgySessionOptions, nativeId: string, initial?: AgySessionOptions): void {
    const normalized = normalizeAgySessionOptions(options);
    if (normalized) persistSessionSnapshot(id, normalized, nativeId);
    if (!initial) return;
    try {
      const meta = readMeta(id);
      if (meta && deps.nativeId(meta) === nativeId) recordDefaultOptions(deps.cwd(meta), initial);
    } catch (error) {
      deps.warn?.('defaults_record', error, id);
    }
  }

  /** 只使用传入的元数据；旧原生会话即使借用新鲜默认值，也要核验自己的实际选项。 */
  function getCached(session: SessionLike | null | undefined): CachedAgyOptionsResult | null {
    if (session?.agent !== 'agy') return null;
    const nativeId = deps.nativeId(session);
    // null 表示写入被原生拒绝，重查必须绕过可能仍在有效期内的默认目录。
    if (nativeId && session.agyOptionsSnapshot === null) return null;
    const persisted = nativeId && normalizeAgySessionOptions(session.agyOptionsSnapshot);
    if (persisted) {
      const age = now() - (session.agyOptionsConfirmedAt ?? 0);
      return { options: persisted, stale: !(age >= 0 && age < cacheTtlMs), source: 'session_snapshot' };
    }
    const scoped = defaults.get(deps.cwd(session));
    const options = projectFallbackAgyOptions((scoped ?? defaults.get(probeCwd))?.options, session.agyOptionsSelection);
    if (!options) return null;
    const stale = !!nativeId || hasSavedSelection(session.agyOptionsSelection)
      || !scoped?.updatedAt || now() - scoped.updatedAt >= cacheTtlMs;
    return { options, stale, source: 'default_cache' };
  }

  /** 共享探测本机 Antigravity 默认模型与思考强度，避免新建会话逐个创建孤立原生会话。 */
  function probeDefaultOptions(cwdOverride?: string): Promise<AgySessionOptions> {
    const cwd = cwdOverride || probeCwd;
    const pending = probes.get(cwd);
    if (pending) return pending.result;
    if (closing) return Promise.reject(new Error('服务正在退出，已取消 Antigravity 默认选项探测。'));
    const client = deps.createClient(cwd);
    let nativeId = '';
    const result = (async () => {
      try {
        await client.initialize();
        const reply = acpRecord(await client.request('session/new', { cwd, mcpServers: [] }));
        if (typeof reply.sessionId !== 'string' || !reply.sessionId) throw new Error('Antigravity 原生会话身份无效。');
        nativeId = reply.sessionId;
        const options = projectAgyOptions(reply.configOptions);
        recordDefaultOptions(cwd, options);
        return options;
      } catch (error) {
        throw formatAgyError(error);
      } finally {
        try {
          if (nativeId) await client.request('session/close', { sessionId: nativeId }, 1000).catch(() => {});
          await client.close();
        } finally {
          probes.delete(cwd);
        }
      }
    })();
    probes.set(cwd, { result, close: () => client.close() });
    return result;
  }

  /** 服务启动时后台预热默认目录；本机未安装或未登录 agy 时静默降级，不阻塞启动。 */
  async function warmupDefaults(): Promise<void> {
    if (closing) return;
    const cached = defaults.get(probeCwd);
    if (cached?.updatedAt && now() - cached.updatedAt < cacheTtlMs) return;
    try {
      await probeDefaultOptions();
    } catch (error) {
      warnBackground('warmup', error);
    }
  }

  async function open(id: string, selection?: Selection): Promise<AgySessionOptions> {
    if (!/^[A-Za-z0-9-]+$/.test(id)) throw new Error('无效会话 ID。');
    // 多个面板可共用同一查询，已有选项被点击时等查询结束再向原生会话确认。
    for (let pending = tasks.get(id); pending; pending = tasks.get(id)) {
      if (!selection) return pending.result;
      await pending.result.catch(() => {});
    }
    if (closing || deps.isRunning(id)) throw new Error('当前 Antigravity 会话正在处理，请稍后重试设置。');
    const session = loadActive(id, readMeta);
    const cwd = deps.cwd(session);
    const previousId = deps.nativeId(session);
    let applyingSelection = false;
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
        const current = loadActive(id, previousId ? readMeta : deps.loadSession);
        if (deps.nativeId(current) !== previousId) throw new Error('Antigravity 会话上下文已变更，请重试。');
        if (!previousId) {
          deps.setNativeId(current, nativeId);
          deps.saveSession(current);
        }
        const initial = projectAgyOptions(reply.configOptions);
        if (!previousId) recordDefaultOptions(cwd, initial);
        const saved: AgyOptionsSelection = current.agyOptionsSelection ?? {};
        const request = client.request.bind(client);
        if (!selection) {
          const resolved = await applySavedAgyOptions(request, nativeId, initial, saved, true);
          remember(id, resolved, nativeId);
          return resolved;
        }
        // 选择新模型时直接使用原生当前目录；选择强度时先恢复网站所选模型。
        applyingSelection = true;
        const baseline = selection.kind === 'model' ? initial
          : await applySavedAgyOptions(request, nativeId, initial, { model: saved.model });
        let options = await updateAgyOption(request, nativeId, baseline, selection.kind, selection.value);
        let next: AgyOptionsSelection = { ...saved, [selection.kind]: selection.value };
        if (selection.kind === 'model') {
          options = await applySavedAgyOptions(request, nativeId, options, { effort: saved.effort }, true);
          next = { model: selection.value, ...(options.effort?.current ? { effort: options.effort.current } : {}) };
        }
        applyingSelection = false;
        const confirmed = loadActive(id);
        if (deps.nativeId(confirmed) !== nativeId) throw new Error('Antigravity 会话上下文已变更，请重试。');
        // ACP 设置在进程退出后可能回落；仅持久化已确认的选择与选项快照，并在下一轮重放。
        confirmed.agyOptionsSelection = next;
        const normalized = normalizeAgySessionOptions(options);
        if (normalized) {
          confirmed.agyOptionsSnapshot = normalized;
          confirmed.agyOptionsConfirmedAt = now();
        }
        deps.saveSession(confirmed);
        return options;
      } catch (error) {
        // 只废弃被拒绝的目录，保留上一次成功保存的用户选择。
        if (applyingSelection) persistSessionSnapshot(id, null, nativeId);
        throw formatAgyError(error);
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

  /**
   * 视图读取入口（SWR）：有缓存时立即返回，过旧时在后台静默核验并在结果变化时回调广播。
   * 显式切换模型/思考强度不走此路径，仍直接调用 open(id, selection) 由原生 ACP 确认。
   */
  async function resolveForView(
    id: string,
    onRevalidated?: (options: AgySessionOptions) => void,
  ): Promise<AgySessionOptions> {
    if (!/^[A-Za-z0-9-]+$/.test(id)) throw new Error('无效会话 ID。');
    const session = loadActive(id, readMeta);
    const cached = getCached(session);
    const untouchedNewSession = !deps.nativeId(session) && !hasSavedSelection(session.agyOptionsSelection);
    // 共享探测可能晚于用户切换模型或发送消息完成，再读一次身份以防覆盖该会话的新选择。
    async function readDefault() {
      const options = await probeDefaultOptions(deps.cwd(session));
      const current = loadActive(id, readMeta);
      if (deps.nativeId(current) || hasSavedSelection(current.agyOptionsSelection)) {
        return getCached(current)?.options ?? {};
      }
      return options;
    }
    if (cached) {
      if (cached.stale && !closing && !deps.isRunning(id) && !tasks.has(id)) {
        const refreshPromise = untouchedNewSession
          ? readDefault()
          : open(id);
        void refreshPromise.then((fresh) => {
          if (!deps.isRunning(id) && !deps.isResetting(id) && !areAgySessionOptionsEqual(cached.options, fresh)) {
            onRevalidated?.(fresh);
          }
        }).catch(error => warnBackground('revalidate', error, id));
      }
      return cached.options;
    }
    if (untouchedNewSession) {
      return await readDefault();
    }
    return await open(id);
  }

  /** 等待设置任务释放原生会话，随后由发送入口重新读取持久化身份。 */
  async function wait(id: string): Promise<void> {
    await tasks.get(id)?.result.catch(() => {});
  }

  /** 主动中止当前会话正在进行的设置探测/核验并等待退出，避免重置或清理干等数秒。 */
  async function cancel(id: string): Promise<void> {
    const task = tasks.get(id);
    if (!task) return;
    await task.close();
    await task.result.catch(() => {});
  }

  /** 服务退出期间中止查询并等待所有子进程结束。 */
  async function closeAll(): Promise<void> {
    closing = true;
    const activeTasks = [...tasks.values(), ...probes.values()];
    await Promise.all(activeTasks.map(async task => {
      await task.close();
      await task.result.catch(() => {});
    }));
  }

  return { open, resolveForView, getCached, remember, probeDefaultOptions, warmupDefaults, wait, cancel, closeAll };
}
