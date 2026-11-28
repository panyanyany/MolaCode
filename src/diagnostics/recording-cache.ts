import type { SessionCacheEntry } from '../session/session-cache-types';
import { getRecordingCapture, getSessionRecorder } from './session-recorder';

type CacheReader = (sessionId: string) => Promise<SessionCacheEntry | undefined>;
let replayReader: CacheReader | null = null;

/** 隔离回放只替换外部读取承诺；认证分区、代际与恢复决策仍走真实 persistence。 */
export function installTrafficCacheReplay(reader: CacheReader | null): void { replayReader = reader; }

/** 读取开始即绑定录制身份，正文与ETag作为同一个结果保存，迟到结果自动失效。 */
export async function readRecordedCache(sessionId: string, liveRead: () => Promise<SessionCacheEntry | undefined>): Promise<SessionCacheEntry | undefined> {
  const reader = replayReader;
  const read = reader ? () => reader(sessionId) : liveRead;
  // 未安装运行时时零数据库副作用；普通单元消费者仍使用原始读取替身。
  if (!getSessionRecorder()?.getStatus().recording) return read();
  const capture = getRecordingCapture();
  const context = { sessionId, requestId: crypto.randomUUID() };
  capture('cache-request', { sessionId }, context);
  try {
    const entry = await read();
    capture('cache-result', { entry: entry ?? null }, context);
    return entry;
  } catch (error) {
    capture('cache-result', { entry: null, error: 'cache-read-failed' }, context);
    throw error;
  }
}
