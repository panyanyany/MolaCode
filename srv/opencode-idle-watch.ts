// OpenCode 空闲看门狗：进程还活着但长时间没有任何 runtime 事件时给出提示。
// 两种成因要区分开：
// 1) 主会话在等子代理（task）返回——子代理的执行细节不进主会话事件流，属正常等待；
// 2) 权限 ask 没人回答——opencode 的 --dangerously-skip-permissions 只自动应答主会话，
//    子代理的 external_directory / read 类 ask 会被跳过，表现为「看起来在跑、其实卡死」。

import { listPendingTasks, type PendingTask } from '../src/shared/pending-tasks';

/** 判定阈值：15 分钟没有任何事件才提示，避免把长时间运行的单个工具调用误报成卡死。 */
export const OPENCODE_IDLE_WARN_MS = 15 * 60 * 1000;

export type OpencodeIdleEntry = {
  agent?: unknown;
  finalizing?: unknown;
  idleWarnedKind?: unknown;
  lastRuntimeEventAtMs?: unknown;
  startedAtMs?: unknown;
  toolCalls?: unknown;
};

export type OpencodeIdleVerdict = 'none' | 'waiting_subagent' | 'possible_hang';

export type PendingOpencodeTask = PendingTask;

/**
 * runtime entry 视角的未完成 task 查询。
 * 判定规则在 src/shared/pending-tasks.ts（前端 meta bar 共用），这里只做 entry → toolCalls 的适配。
 */
export function listPendingOpencodeTasks(entry: OpencodeIdleEntry | null | undefined): PendingOpencodeTask[] {
  return listPendingTasks(entry?.toolCalls);
}

/** 判定空闲成因：只针对 opencode、未进入收尾、且确实长时间无事件。 */
export function evaluateOpencodeIdle(
  entry: OpencodeIdleEntry | null | undefined,
  now = Date.now(),
  thresholdMs = OPENCODE_IDLE_WARN_MS,
): OpencodeIdleVerdict {
  if (!entry || entry.agent !== 'opencode' || entry.finalizing) return 'none';
  const lastEventAt = Number(entry.lastRuntimeEventAtMs || entry.startedAtMs || 0);
  if (!lastEventAt || now - lastEventAt < thresholdMs) return 'none';
  return listPendingOpencodeTasks(entry).length > 0 ? 'waiting_subagent' : 'possible_hang';
}

export function buildOpencodeIdleMessage(
  verdict: Exclude<OpencodeIdleVerdict, 'none'>,
  options: { minutes: number; pendingTasks?: PendingOpencodeTask[] },
): string {
  const minutes = options.minutes;
  if (verdict === 'waiting_subagent') {
    const tasks = options.pendingTasks || [];
    const agents = [...new Set(tasks.map((task) => task.subagentType).filter(Boolean))].join(' / ');
    return `OpenCode 主会话已 ${minutes} 分钟没有新事件：正在等待 ${tasks.length} 个子代理${agents ? `（${agents}）` : ''} 返回。子代理的执行细节不在本会话事件流里，属于正常等待；如果想中止可以点「停止」。`;
  }
  return `OpenCode 已 ${minutes} 分钟没有任何输出。常见原因是子代理的权限确认没人应答（这类 ask 不会被自动放行），也可能是某个工具调用长时间无返回。可以点「停止」结束本次运行后重试。`;
}

export type OpencodeIdleWatchDeps = {
  plog?: ((level: string, event: string, payload?: Record<string, unknown>) => void) | null;
  wsSend?: ((ws: unknown, message: Record<string, unknown>) => void) | null;
};

/**
 * 空闲看门狗的副作用入口：判定 → 去重 → 日志 → 提示一次完成。
 * process-runner 的 2 秒轮询只调用这一个函数，避免判定与副作用散落在大文件里。
 * 返回值是本次「实际发出」的判定（未命中或已提示过时返回 'none'），便于测试断言。
 */
export function maybeWarnOpencodeIdle(
  entry: (OpencodeIdleEntry & { ws?: unknown; pid?: unknown }) | null | undefined,
  sessionId: string,
  deps: OpencodeIdleWatchDeps = {},
  now = Date.now(),
  thresholdMs = OPENCODE_IDLE_WARN_MS,
): OpencodeIdleVerdict {
  const verdict = evaluateOpencodeIdle(entry, now, thresholdMs);
  // 同类提示每次运行只发一次；成因切换（先等子代理、后来真的卡住）时会再发一次。
  if (verdict === 'none' || entry?.idleWarnedKind === verdict) return 'none';
  const pendingTasks = listPendingOpencodeTasks(entry);
  if (entry) entry.idleWarnedKind = verdict;
  const minutes = Math.round(thresholdMs / 60000);
  const message = buildOpencodeIdleMessage(verdict, { minutes, pendingTasks });
  deps.plog?.('WARN', verdict === 'waiting_subagent' ? 'opencode_waiting_subagent' : 'opencode_idle_no_events', {
    sessionId,
    pid: entry?.pid || null,
    minutes,
    pendingTasks: pendingTasks.length,
  });
  deps.wsSend?.(entry?.ws, { type: 'system_message', sessionId, message });
  return verdict;
}
