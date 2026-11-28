export type HistoryTaskState = {
  requestSeq: number | null;
  loading: boolean;
  pending: boolean;
  total: number;
  buffered: number;
};

type HistoryTask = HistoryTaskState;

let nextRequestSeq = 0;
const tasks = new Map<string, HistoryTask>();

function getOrCreate(sessionId: string): HistoryTask {
  const existing = tasks.get(sessionId);
  if (existing) return existing;
  const task: HistoryTask = {
    requestSeq: null,
    loading: false,
    pending: false,
    total: 0,
    buffered: 0,
  };
  tasks.set(sessionId, task);
  return task;
}

// 每个会话独立维护历史任务，切换页面不会丢失任务进度。
export function seedHistoryTask(
  sessionId: string,
  input: Partial<HistoryTaskState>,
): HistoryTaskState {
  const task = getOrCreate(sessionId);
  task.pending = input.pending ?? task.pending;
  task.total = Number.isFinite(input.total) ? Number(input.total) : task.total;
  task.buffered = Math.max(task.buffered, Number.isFinite(input.buffered) ? Number(input.buffered) : 0);
  return { ...task };
}

export function startHistoryTask(
  sessionId: string,
  input: { pending: boolean; total: number; buffered: number },
): { started: boolean; requestSeq: number | null; state: HistoryTaskState } {
  const task = getOrCreate(sessionId);
  task.pending = input.pending;
  task.total = input.total;
  task.buffered = Math.max(task.buffered, input.buffered);
  if (task.loading) {
    return { started: false, requestSeq: task.requestSeq, state: { ...task } };
  }
  if (!task.pending) {
    task.requestSeq = null;
    return { started: false, requestSeq: null, state: { ...task } };
  }
  nextRequestSeq += 1;
  task.requestSeq = nextRequestSeq;
  task.loading = true;
  return { started: true, requestSeq: task.requestSeq, state: { ...task } };
}

export function getHistoryTask(sessionId: string): HistoryTaskState | null {
  const task = tasks.get(sessionId);
  return task ? { ...task } : null;
}

export function hasHistoryProgressBeyond(
  sessionId: string,
  buffered: number,
): boolean {
  const task = tasks.get(sessionId);
  return !!task && task.buffered > Math.max(0, buffered || 0);
}

export function acceptsHistoryResponse(sessionId: string, requestSeq?: number | null): boolean {
  const task = tasks.get(sessionId);
  if (!task?.loading) return false;
  return task.requestSeq === requestSeq;
}

// 响应丢失或超时后必须显式失败，否则 UI 可重试但任务队列仍认为上一页正在加载。
export function failHistoryTask(
  sessionId: string,
  requestSeq?: number | null,
): HistoryTaskState | null {
  const task = tasks.get(sessionId);
  if (!task?.loading || !acceptsHistoryResponse(sessionId, requestSeq)) return null;
  task.loading = false;
  task.requestSeq = null;
  return { ...task };
}

export function finishHistoryChunk(
  sessionId: string,
  input: { requestSeq?: number | null; pending: boolean; total?: number; buffered: number },
): HistoryTaskState | null {
  const task = tasks.get(sessionId);
  if (!task || !acceptsHistoryResponse(sessionId, input.requestSeq)) return null;
  task.loading = false;
  task.pending = input.pending;
  if (Number.isFinite(input.total)) task.total = Number(input.total);
  task.buffered = Math.max(task.buffered, input.buffered);
  task.requestSeq = null;
  return { ...task };
}

export function clearHistoryTasks(): void {
  tasks.clear();
  nextRequestSeq = 0;
}

/** 清空单个会话后撤销旧分页；保留全局序号，防止新请求与迟到响应复用身份。 */
export function clearHistoryTask(sessionId: string): void { tasks.delete(sessionId); }
