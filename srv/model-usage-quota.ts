import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { QuotaResult } from '../src/shared/model-usage';

const COMMAND_TIMEOUT_MS = 8_000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const TERMINATE_GRACE_MS = 500;
const GENERIC_ERROR = '额度读取失败，请检查本机 Agent 登录状态后重试。';

type SpawnLike = typeof spawn;

function asObject(value: unknown): Record<string, any> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null;
}

function validPercent(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null;
}

function parseResetTime(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return null;
    return value < 100_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || new Date(parsed).getUTCFullYear() <= 1970) return null;
  return parsed;
}

function durationLabel(minutes: unknown): string {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return '未知周期';
  if (minutes === 300) return '5 小时';
  if (minutes === 10_080) return '每周';
  if (minutes % 1440 === 0) return `${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `${minutes / 60} 小时`;
  return `${minutes} 分钟`;
}

/** 将 Codex 原生限额响应投影为页面共享字段，不保留原始响应。 */
export function parseCodexQuotaPayload(payload: unknown): QuotaResult['windows'] {
  const root = asObject(payload);
  if (!root) return [];
  const snapshots = asObject(root.rateLimitsByLimitId);
  const entries = snapshots && Object.keys(snapshots).length
    ? Object.entries(snapshots)
    : root.rateLimits ? [['codex', root.rateLimits]] : [];
  const windows: QuotaResult['windows'] = [];
  const seen = new Set<string>();
  for (const [group, rawSnapshot] of entries) {
    const snapshot = asObject(rawSnapshot);
    if (!snapshot) continue;
    for (const key of ['primary', 'secondary']) {
      const bucket = asObject(snapshot[key]);
      if (!bucket) continue;
      const used = validPercent(bucket.usedPercent);
      if (used === null) continue;
      const mins = typeof bucket.windowDurationMins === 'number' ? bucket.windowDurationMins : null;
      const label = durationLabel(mins);
      const identity = `${group}\0${label}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      windows.push({ group, label, remainingPercent: Math.max(0, Math.min(100, 100 - used)), resetsAt: parseResetTime(bucket.resetsAt) });
    }
  }
  return windows;
}

/** 将 agy JSON 输出投影为页面共享字段。 */
export function parseAgyQuotaPayload(payload: unknown): QuotaResult['windows'] {
  const root = asObject(payload);
  const command = asObject(root?.command);
  const data = asObject(command?.data);
  if (!Array.isArray(data?.groups)) return [];
  const windows: QuotaResult['windows'] = [];
  for (const rawGroup of data.groups) {
    const group = asObject(rawGroup);
    if (!group || typeof group.name !== 'string' || !Array.isArray(group.buckets)) continue;
    for (const rawBucket of group.buckets) {
      const bucket = asObject(rawBucket);
      const fraction = validPercent(bucket?.remaining_fraction);
      if (!bucket || fraction === null) continue;
      const window = typeof bucket.window === 'string' ? bucket.window.toLowerCase() : 'unknown';
      const label = window === 'weekly' ? '每周' : window === '5h' ? '5 小时' : window;
      windows.push({ group: group.name, label, remainingPercent: Math.max(0, Math.min(100, fraction * 100)), resetsAt: parseResetTime(bucket.reset_time) });
    }
  }
  return windows;
}

/** 有界收集单条 JSON 结果，终止后等待子进程退出，避免遗留本机 Agent。 */
async function runJsonCommand(command: string, args: string[], spawnProcess: SpawnLike, signal?: AbortSignal): Promise<unknown> {
  const proc = spawnProcess(command, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  let stdoutBytes = 0;
  let text = '';
  const decoder = new StringDecoder('utf8');
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveResult!: (value: unknown) => void;
  let rejectResult!: (error: Error) => void;
  const resultPromise = new Promise<unknown>((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  const finish = (fn: (value: any) => void, value: any) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    fn(value);
  };
  const onAbort = () => { finish(rejectResult, new Error('quota read aborted')); proc.kill(); };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  proc.stdout?.on('error', error => finish(rejectResult, error));
  proc.stdout?.on('data', chunk => {
    stdoutBytes += Buffer.byteLength(chunk);
    if (stdoutBytes > MAX_OUTPUT_BYTES) {
      finish(rejectResult, new Error('bounded output exceeded'));
      proc.kill();
      return;
    }
    text += decoder.write(chunk);
  });
  proc.on('error', error => finish(rejectResult, error));
  proc.on('close', code => {
    if (settled) return;
    text += decoder.end();
    if (code !== 0) return finish(rejectResult, new Error('command failed'));
    try { finish(resolveResult, JSON.parse(text)); }
    catch { finish(rejectResult, new Error('invalid json')); }
  });
  timer = setTimeout(() => {
    finish(rejectResult, new Error('command timeout'));
    proc.kill();
  }, COMMAND_TIMEOUT_MS);
  try { return await resultPromise; }
  finally {
    signal?.removeEventListener('abort', onAbort);
    if (timer) clearTimeout(timer);
    // 即使调用方因解析失败返回，也确保退出链路有界等待并触发终止。
    if (!proc.killed && proc.exitCode === null) proc.kill();
    await stopAndWait(proc);
  }
}

/** 先请求正常终止，仍未退出时用 SIGKILL 兜底并再次有界等待。 */
async function waitForClose(proc: ReturnType<SpawnLike>, timeoutMs: number): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); proc.removeListener('close', done); resolve(); };
    const timer = setTimeout(done, timeoutMs);
    proc.once('close', done);
  });
}

async function stopAndWait(proc: ReturnType<SpawnLike>): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  if (!proc.killed) proc.kill();
  await waitForClose(proc, TERMINATE_GRACE_MS);
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  proc.kill('SIGKILL');
  await waitForClose(proc, TERMINATE_GRACE_MS);
}

interface PendingRpc {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** 通过短生命周期 app-server 查询额度，并在所有完成路径上回收进程。 */
async function readCodexQuota(spawnProcess: SpawnLike, signal?: AbortSignal): Promise<QuotaResult['windows']> {
  const proc = spawnProcess(process.env.CODEX_PATH || 'codex', ['app-server', '--stdio'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const decoder = new StringDecoder('utf8');
  const pending = new Map<number, PendingRpc>();
  let buffer = '';
  let totalBytes = 0;
  let id = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const write = (message: Record<string, unknown>) => proc.stdin.write(`${JSON.stringify(message)}\n`);
  const request = (method: string, params?: Record<string, unknown>) => new Promise<unknown>((resolve, reject) => {
    const requestId = ++id;
    pending.set(requestId, { resolve, reject });
    write({ id: requestId, method, ...(params ? { params } : {}) });
  });
  const failPending = (error: Error) => { for (const item of pending.values()) item.reject(error); pending.clear(); };
  const onAbort = () => { failPending(new Error('quota read aborted')); proc.kill(); };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const onData = (chunk: Buffer | string) => {
    totalBytes += Buffer.byteLength(chunk);
    if (totalBytes > MAX_OUTPUT_BYTES) {
      failPending(new Error('bounded output exceeded'));
      proc.kill();
      return;
    }
    buffer += decoder.write(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message: any;
      try { message = JSON.parse(line); } catch { continue; }
      const item = pending.get(message?.id);
      if (!item) continue;
      pending.delete(message.id);
      if (message.error) item.reject(new Error('rpc failed'));
      else item.resolve(message.result);
    }
  };
  // 子进程提前退出会令管道写入异步报错，不能让 EPIPE 冒泡到网站进程。
  proc.stdin.on('error', failPending);
  proc.stdout.on('error', failPending);
  proc.stdout.on('data', onData);
  proc.on('error', error => failPending(error));
  proc.on('close', code => failPending(new Error(code === 0 ? 'process closed' : 'command failed')));
  timer = setTimeout(() => { failPending(new Error('command timeout')); proc.kill(); }, COMMAND_TIMEOUT_MS);
  try {
    await request('initialize', { clientInfo: { name: 'webcoding', title: 'Webcoding', version: '1.0.0' }, capabilities: {} });
    write({ method: 'initialized' });
    const response = await request('account/rateLimits/read');
    const windows = parseCodexQuotaPayload(response);
    if (!windows.length) throw new Error('empty rate limits');
    return windows;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (timer) clearTimeout(timer);
    failPending(new Error('request finished'));
    await stopAndWait(proc);
  }
}

/** 可注入进程启动器供定向测试使用；外部调用请使用 readQuota。 */
export async function readQuotaWithDeps(agent: 'agy' | 'codex', spawnProcess: SpawnLike = spawn, signal?: AbortSignal): Promise<QuotaResult> {
  const checked = Date.now();
  try {
    const windows = agent === 'agy'
      ? parseAgyQuotaPayload(await runJsonCommand(process.env.WEBCODING_AGY_COMMAND || 'agy', ['usage', '--json'], spawnProcess, signal))
      : await readCodexQuota(spawnProcess, signal);
    if (!windows.length) return { agent, windows, error: GENERIC_ERROR, checkedAt: checked };
    return { agent, windows, checkedAt: checked };
  } catch {
    return { agent, windows: [], error: GENERIC_ERROR, checkedAt: checked };
  }
}

/** 采集指定本机 Agent 的额度摘要。 */
export async function readQuota(agent: 'agy' | 'codex', signal?: AbortSignal): Promise<QuotaResult> {
  return readQuotaWithDeps(agent, spawn, signal);
}
