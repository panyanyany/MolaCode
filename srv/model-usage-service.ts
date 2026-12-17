import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { UsageRoots, UsageIndex } from './model-usage-index';
import type { SessionRuntimeRef } from './session-sqlite-store';

/** 完全由服务端决定读取范围，兼容旧的 codexThreadId 和切换渠道后的多组原生身份。 */
export function selectUsageRoots(refs: SessionRuntimeRef[], sessionId: string): UsageRoots | null {
  const current = refs.find(item => item.id === sessionId);
  if (!current) return null;
  const ids = { codex: new Set<string>(), agy: new Set<string>() };
  for (const ref of refs) {
    if (ref.id !== sessionId) continue;
    if (ref.codexThreadId) ids.codex.add(ref.codexThreadId);
    for (const agent of ['codex', 'agy'] as const) {
      for (const entry of Object.values(ref.runtimeContexts?.[agent] ?? {}) as { runtimeId?: string }[]) {
        if (typeof entry?.runtimeId === 'string' && entry.runtimeId) ids[agent].add(entry.runtimeId);
      }
    }
  }
  return { codex: [...ids.codex].sort(), agy: [...ids.agy].sort() };
}

interface Job {
  promise: Promise<UsageIndex>;
  resolve: (result: UsageIndex) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function scannerFailure(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/** 一个按需创建的工作线程复用原生日志缓存；相同范围合并，队列有界，超时可重建。 */
export function createUsageScanner(directory?: string) {
  let worker: Worker | undefined;
  const jobs = new Map<string, Job>();
  function close(reason = scannerFailure('WORKER_CLOSED', '用量统计工作线程已关闭')) {
    const previous = worker;
    worker = undefined;
    if (previous) void previous.terminate();
    for (const job of jobs.values()) {
      clearTimeout(job.timer);
      job.reject(reason);
    }
    jobs.clear();
  }
  function start() {
    const thread = new Worker(path.join(__dirname, 'model-usage-worker.ts'), {
      workerData: { directory },
      execArgv: ['--require', require.resolve('tsx/cjs')],
    });
    thread.on('message', ({ key, result }) => {
      if (worker !== thread) return;
      const job = jobs.get(key);
      if (!job) return;
      clearTimeout(job.timer);
      jobs.delete(key);
      job.resolve(result);
    });
    thread.on('error', error => {
      if (worker !== thread) return;
      if (!('code' in error)) Object.assign(error, { code: 'WORKER_ERROR' });
      close(error);
    });
    thread.on('exit', code => {
      if (worker === thread) close(scannerFailure(code === 0 ? 'WORKER_EARLY_EXIT' : `WORKER_EXIT_${code}`, code === 0 ? '用量统计工作线程提前退出' : `用量统计工作线程退出，代码 ${code}`));
    });
    thread.unref();
    return thread;
  }
  function scan(roots: UsageRoots): Promise<UsageIndex> {
    const key = JSON.stringify(roots);
    const existing = jobs.get(key);
    if (existing) return existing.promise;
    if (jobs.size >= 12) return Promise.reject(new Error('用量统计繁忙'));
    worker ??= start();
    let resolve: Job['resolve'], reject: Job['reject'];
    const promise = new Promise<UsageIndex>((ok, fail) => { resolve = ok; reject = fail; });
    jobs.set(key, { promise, resolve, reject, timer: setTimeout(() => close(scannerFailure('WORKER_TIMEOUT', '用量统计工作线程超时')), 180_000) });
    worker.postMessage({ key, roots });
    return promise;
  }
  return { scan, close };
}
