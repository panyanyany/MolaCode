import { applySkillUsage, rankSkills, SKILL_WINDOW_MS, skillWeight } from '../src/shared/skill-ranking';
import type { SkillBinding, SkillUsageUpdate } from '../src/shared/skill-menu';
import { isSystemCommandPayload } from '../src/command-origin';
import { shouldCheckSkillReferences, SkillReferenceError } from '../src/shared/skill-references';
import { normalizeServerAgent } from './agent-registry';
import { isValidSessionId } from './session-sqlite-codec';
import { createCodexSkillAdapter } from './codex-skills';
import type { SessionLike, ViewerLike, WsSendFn } from './process-runner-types';
import { createSkillAdapters } from './skill-capabilities';
import { createSkillDirectory, SkillDirectoryError, type NativeSkill } from './skill-directory';
import { createSkillUsageStore } from './skill-usage-store';

type Packet = Record<string, unknown>;
export type PreparedSkills = { agent: string; skills: NativeSkill[]; skillBindings: SkillBinding[]; recordAccepted(): void };
export type SkillMenuService = ReturnType<typeof createSkillMenu>;

/** 请求关联字段仅允许短文本，避免回显任意对象。 */
function identifier(value: unknown) {
  return typeof value === 'string' && value.length <= 256 && value.trim() === value ? value : '';
}

/** 只回传明确面向用户的错误，不透出 SQLite、路径和子进程细节。 */
function publicMessage(error: unknown) {
  return error instanceof SkillDirectoryError || error instanceof SkillReferenceError
    ? error.message : '技能读取失败，请重试。';
}

export function createSkillMenu(deps: {
  sessionsDir: string;
  sessionStore: { getSessionMeta(id: string): SessionLike | null };
  codexAppServer: Parameters<typeof createCodexSkillAdapter>[0];
  wsSend: WsSendFn;
  broadcastUsage?(update: SkillUsageUpdate): void;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const usage = createSkillUsageStore({ sessionsDir: deps.sessionsDir, now });
  const readMeta = (id: string) => deps.sessionStore.getSessionMeta(id);
  const read = createSkillDirectory({
    readMeta, adapters: createSkillAdapters(createCodexSkillAdapter(deps.codexAppServer)),
  });
  let writeFailed = false;

  /** 统计故障只影响排序。失败后仍可提交技能，下次写入成功即可恢复。 */
  function readScores(ids: string[]): { update: SkillUsageUpdate; scoreTtlMs?: number } {
    const scoredAt = now();
    if (!writeFailed) {
      try {
        const scores: SkillUsageUpdate['scores'] = {};
        let oldest = Infinity;
        for (const [id, times] of usage.read(ids, scoredAt)) {
          // 查询已按时间倒序，取各项末条即可确定整个列表的下一次自然过期。
          oldest = Math.min(oldest, times[times.length - 1]);
          const score = times.reduce((sum, time) => sum + skillWeight(time, scoredAt), 0);
          scores[id] = { score, lastUsed: times[0] };
        }
        return { update: { scores, scoredAt }, scoreTtlMs: Number.isFinite(oldest) ? oldest + SKILL_WINDOW_MS - scoredAt : undefined };
      } catch {
        // 读失败不缓存，下次打开菜单重新查询。
      }
    }
    return { update: { scores: {}, scoredAt, warning: '近期使用排序暂不可用，已按名称排列。' } };
  }

  /** 查询不修改会话或事件序号，仅向请求方返回公开项。 */
  async function handle(ws: ViewerLike, msg: Packet) {
    if (!ws.isAuthenticated) return;
    const requestId = identifier(msg.requestId);
    const sessionId = identifier(msg.sessionId);
    const agent = identifier(msg.agent);
    const reply = { type: 'session_skills', requestId, sessionId, agent };
    let result: Packet;
    try {
      if (!requestId || !sessionId || !agent || 'cwd' in msg || 'path' in msg || 'projectId' in msg) {
        throw new SkillDirectoryError('forbidden', '技能请求无效，请重新打开菜单。');
      }
      const directory = await read(sessionId, agent);
      const { update, scoreTtlMs } = readScores(directory.items.map(item => item.id));
      const ranked = applySkillUsage({ items: directory.items }, update);
      result = { ...ranked, items: rankSkills(ranked.items) };
      if (scoreTtlMs !== undefined) result.scoreTtlMs = scoreTtlMs;
      if (directory.partial) result.partial = true;
    } catch (error) {
      result = error instanceof SkillDirectoryError && error.code === 'unsupported'
        ? { items: [], unsupported: error.message }
        : { items: [], error: publicMessage(error) };
    }
    if (ws.isAuthenticated) deps.wsSend(ws, { ...reply, ...result });
  }

  /** 非技能消息保持原来的同步路径。显式绑定始终校验，禁止失效后回退到另一个来源。 */
  function prepare(msg: Packet): Promise<PreparedSkills | undefined> | undefined {
    const bound = hasBindings(msg);
    const text = typeof msg.text === 'string' ? msg.text.trim() : '';
    const sessionId = identifier(msg.sessionId);
    if (isSystemCommandPayload(msg)) {
      return bound ? Promise.reject(new Error('系统指令不能携带技能引用。')) : undefined;
    }
    // 手打内容先排除无关文本和不支持的通道。绑定直接由目录根据真实会话重验。
    if (!bound) {
      if (!shouldCheckSkillReferences(text) || !isValidSessionId(sessionId)) return;
      try {
        if (!shouldCheckSkillReferences(text, normalizeServerAgent(readMeta(sessionId)?.agent))) return;
      } catch (error) {
        return Promise.reject(new Error(publicMessage(error)));
      }
    }
    const clientMessageId = typeof msg.clientMessageId === 'string' ? msg.clientMessageId.trim() : '';
    return resolve(sessionId, clientMessageId, text, msg.skillBindings)
      .catch(error => {
        // 旧版 Codex 没有目录能力，普通变量文本仍按原消息投递，已选来源绝不降级。
        if (!bound && error instanceof SkillDirectoryError && error.code === 'unsupported') return undefined;
        throw Object.defineProperty(new Error(publicMessage(error)), 'cause', { value: error });
      });
  }

  /** 消息身份在解析时固定，发送和追加各自确认受理后再写入。 */
  async function resolve(sessionId: string, clientMessageId: string, text: string, bindings: unknown): Promise<PreparedSkills> {
    const directory = await read(sessionId);
    const { skills, skillIds, skillBindings } = directory.resolveReferences(text, bindings);
    return {
      agent: directory.context.agent, skills, skillBindings,
      recordAccepted() {
        if (!skillIds.length || !clientMessageId) return;
        try {
          usage.recordAccepted({ sessionId, clientMessageId, skillIds });
          writeFailed = false;
        } catch {
          writeFailed = true;
        }
        // 重连和多端共享同一分数。只读取本次涉及的技能，不再扫描或传输目录。
        deps.broadcastUsage?.(readScores(skillIds).update);
      },
    };
  }

  return {
    handle, prepare, close: usage.close,
    settingsRevision: (id: string) => readMeta(id)?.settingsRevision ?? 0,
  };
}

/** 畸形的绑定也需要进入校验，只有省略或空数组才表示未选技能。 */
function hasBindings(msg: Packet) {
  return msg.skillBindings !== undefined && !(Array.isArray(msg.skillBindings) && !msg.skillBindings.length);
}

/** 普通发送按会话、追加按运行条目排队。只排序校验和发起投递，不等待模型或原生追加回执。 */
export function createSkillCheckQueue<Key>(service?: SkillMenuService, captureRevision?: (key: Key) => number) {
  const pending = new Map<Key, { tail?: Promise<void> }>();

  /** 无在途校验且没有引用时返回 undefined，调用端继续走原同步入口。 */
  function run<T>(key: Key, msg: Packet, deliver: (prepared?: PreparedSkills, revision?: number) => T, reject: (message: string, cancelled?: boolean) => T) {
    const batch = pending.get(key) ?? {};
    const cancelled = () => pending.get(key) !== batch;
    const prepare = () => !service && hasBindings(msg)
      ? Promise.reject(new Error('当前通道不支持技能引用。'))
      : service?.prepare(msg);
    const check = batch.tail ? batch.tail.then(() => cancelled() ? undefined : prepare()) : prepare();
    if (!check) return;

    // 仅延迟的普通发送记录入队时的版本，追加始终沿用原回合的设置。
    let revision: number | undefined;
    let readFailed = false;
    try { revision = captureRevision?.(key); }
    catch { readFailed = true; }
    const result = check.then(
      prepared => cancelled() ? reject('发送已停止。', true)
        : readFailed ? reject('会话设置读取失败，请重新发送。') : deliver(prepared, revision),
      error => reject(cancelled() ? '发送已停止。' : error.message, cancelled()),
    );
    // 停止后同一会话可立即重发，旧批次不得清理新队列。
    const cleanup = () => {
      if (!cancelled() && batch.tail === tail) pending.delete(key);
    };
    const tail = check.then(cleanup, cleanup);
    batch.tail = tail;
    pending.set(key, batch);
    return result;
  }

  return { run, cancel: (key: Key) => pending.delete(key) };
}
