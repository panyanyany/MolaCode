import { setImmediate } from 'node:timers/promises';

/** 等待可观察完成条件；截止点只负责失败，不把固定睡眠时长当作成功依据。 */
export async function waitForFrontend<T>(read: () => T | Promise<T>, ready: (value: T) => boolean,
  description: string, timeoutMs = 3000): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (ready(value)) return value;
    if (performance.now() >= deadline) throw new Error(`frontend did not settle: ${description}`);
    await setImmediate();
  }
}
