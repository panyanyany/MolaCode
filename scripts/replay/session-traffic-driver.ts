import type { SessionTrafficReplay } from './session-traffic-transport';

/** 初态恢复和动作均经过宿主提供的真实入口；动作等待期间继续投递网络。 */
export async function runSessionTrafficReplay(replay: SessionTrafficReplay, options: {
  restoreInitialState: (state: unknown) => void | Promise<void>;
  onAction: (action: unknown) => void | Promise<void>;
  onCheckpoint?: (checkpoint: unknown) => void | Promise<void>;
  waitUntil?: (relativeMs: number) => Promise<void>;
  actionTimeoutMs?: number;
}) {
  await options.restoreInitialState(replay.sample.initialState);
  const actions: Promise<void>[] = [];
  let actionError: unknown;
  const startedAt = Date.now();
  for (const event of replay.sample.events) {
    if (options.waitUntil) await options.waitUntil(event.at);
    else await new Promise(resolve => setTimeout(resolve, Math.max(0, event.at - (Date.now() - startedAt))));
    if (event.kind === 'action') {
      const action = Promise.resolve(options.onAction(event.data)).catch(error => { actionError = error; });
      actions.push(action);
    }
    if (event.kind === 'checkpoint') {
      if (!options.onCheckpoint) throw new Error(`replay event ${event.seq}: missing checkpoint handler`);
      await options.onCheckpoint(event.data);
    }
    // Fetch 文本流的微任务先收敛，再核对同一时刻的下一项出站。
    for (let count = 0; count < 12; count++) await Promise.resolve();
    if (actionError) throw actionError;
    replay.deliver(event);
  }
  for (let count = 0; count < 12; count++) await Promise.resolve();
  if (actionError) throw actionError;
  replay.assertComplete();
  let timer: ReturnType<typeof setTimeout>;
  try { await Promise.race([Promise.all(actions), new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('replay action did not settle')), options.actionTimeoutMs ?? 1000);
  })]); } finally { clearTimeout(timer!); }
  if (actionError) throw actionError;
  replay.assertComplete();
}
