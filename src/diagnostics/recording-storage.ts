import { openDB, type DBSchema } from 'idb';
import { MAX_TRAFFIC_SAMPLE_BYTES, validateTrafficSample, type TrafficSample } from '../shared/traffic-recording';

type Key = [string, string];
export type RecordingFilter = { sessionId?: string; from?: number; to?: number; limit?: number };
export type RecordingSegmentMetadata = { id: string; sourceId: string; startedAt: number; endedAt: number;
  bytes: number; incomplete: string[]; sessionIds: string[] };
interface RecordingDatabase extends DBSchema {
  bodies: { key: Key; value: TrafficSample };
  metadata: { key: Key; value: RecordingSegmentMetadata & { owner: string } };
  revisions: { key: string; value: number };
}

/** 独立诊断库：容量与淘汰在跨页面共享的读写事务内计算，正文和元数据分离。 */
export function createRecordingStorage(options: { name?: string; maxBytes?: number; ttlMs?: number; now?: () => number } = {}) {
  const { name = 'webcoding-traffic-recording-v1', maxBytes = MAX_TRAFFIC_SAMPLE_BYTES, ttlMs = 600_000, now = Date.now } = options;
  if (!(maxBytes > 0) || !(ttlMs > 0)) throw new Error('invalid recording limits');
  let database: ReturnType<typeof openDB<RecordingDatabase>> | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  const epochs = new Map<string, number>();
  const db = () => database ??= openDB<RecordingDatabase>(name, 1, { upgrade(value) {
    value.createObjectStore('bodies'); value.createObjectStore('metadata'); value.createObjectStore('revisions');
  } }).catch(error => { database = undefined; throw error; });
  const checkOwner = (owner: string) => { if (!/^[a-f0-9]{64}$/i.test(owner)) throw new Error('owner must be a SHA-256 digest'); };
  // 同页面有序收尾；跨页面互斥依赖 IDB 事务，而非本队列。
  function enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = tail.then(run); tail = result.catch(() => undefined); return result;
  }
  async function cleanup() {
    const value = await db(); const tx = value.transaction(['bodies', 'metadata'], 'readwrite');
    void tx.done.catch(() => undefined);
    for (const row of await tx.objectStore('metadata').getAll()) if (row.endedAt <= now() - ttlMs) {
      const key: Key = [row.owner, row.id];
      await tx.objectStore('bodies').delete(key); await tx.objectStore('metadata').delete(key);
    }
    await tx.done;
  }
  return {
    put(owner: string, id: string, sample: TrafficSample, expectedRevision?: number): Promise<boolean> {
      checkOwner(owner);
      if (!id || id.length > 128) return Promise.reject(new Error('invalid segment id'));
      const encoded = JSON.stringify(sample); const bytes = new TextEncoder().encode(encoded).byteLength;
      if (bytes > maxBytes || bytes > MAX_TRAFFIC_SAMPLE_BYTES) return Promise.resolve(false);
      // 入队前冻结单片段；调用方后续追加不会改动待提交正文。
      const frozen = validateTrafficSample(JSON.parse(encoded), { requireComplete: false });
      const epoch = epochs.get(owner) ?? 0;
      const endedAt = frozen.startedAt + (frozen.events[frozen.events.length - 1]?.at ?? 0);
      const metadata: RecordingSegmentMetadata = { id, sourceId: frozen.sourceId, startedAt: frozen.startedAt, endedAt, bytes,
        incomplete: [...frozen.incomplete], sessionIds: [...new Set(frozen.events.flatMap(event => event.sessionId ? [event.sessionId] : []))] };
      return enqueue(async () => {
        if (epoch !== (epochs.get(owner) ?? 0) || endedAt <= now() - ttlMs) return false;
        const value = await db(); const tx = value.transaction(['bodies', 'metadata', 'revisions'], 'readwrite');
        void tx.done.catch(() => undefined);
        const revision = await tx.objectStore('revisions').get(owner) ?? 0;
        if (expectedRevision !== undefined && revision !== expectedRevision) { await tx.done; return false; }
        const key: Key = [owner, id];
        await tx.objectStore('bodies').put(frozen, key);
        await tx.objectStore('metadata').put({ ...metadata, owner }, key);
        const rows = (await tx.objectStore('metadata').getAll()).sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id));
        let total = 0;
        for (const row of rows) {
          const expired = row.endedAt <= now() - ttlMs;
          if (!expired) total += row.bytes;
          if (expired || total > maxBytes) {
            const stale: Key = [row.owner, row.id];
            await tx.objectStore('bodies').delete(stale); await tx.objectStore('metadata').delete(stale);
          }
        }
        const retained = !!await tx.objectStore('metadata').get(key);
        await tx.done; return retained;
      });
    },
    list(owner: string, filter: RecordingFilter = {}): Promise<RecordingSegmentMetadata[]> {
      checkOwner(owner);
      return enqueue(async () => {
        await cleanup(); const value = await db();
        const rows = await value.getAll('metadata');
        return rows.filter(row => row.owner === owner && (!filter.sessionId || row.sessionIds.includes(filter.sessionId)) &&
          (filter.from === undefined || row.endedAt >= filter.from) && (filter.to === undefined || row.startedAt <= filter.to))
          .sort((a, b) => a.startedAt - b.startedAt).slice(0, filter.limit ?? 1000)
          .map(({ owner: _owner, ...metadata }) => metadata);
      });
    },
    get(owner: string, id: string): Promise<TrafficSample | undefined> {
      checkOwner(owner);
      return enqueue(async () => {
        const value = await db(); const tx = value.transaction(['bodies', 'metadata'], 'readonly');
        const key: Key = [owner, id]; const row = await tx.objectStore('metadata').get(key);
        const body = row && row.endedAt > now() - ttlMs ? await tx.objectStore('bodies').get(key) : undefined;
        await tx.done; return body;
      });
    },
    readMany(owner: string, ids: string[]): Promise<TrafficSample[]> {
      checkOwner(owner);
      return enqueue(async () => {
        const value = await db(); const tx = value.transaction(['bodies', 'metadata'], 'readonly');
        void tx.done.catch(() => undefined);
        const samples: TrafficSample[] = []; let total = 0;
        for (const id of [...new Set(ids)]) {
          const key: Key = [owner, id]; const row = await tx.objectStore('metadata').get(key);
          if (!row || row.endedAt <= now() - ttlMs) throw new Error(`recording segment unavailable: ${id}`);
          total += row.bytes;
          if (total > MAX_TRAFFIC_SAMPLE_BYTES) throw new Error('recording export size limit');
          const sample = await tx.objectStore('bodies').get(key);
          if (!sample) throw new Error(`recording body unavailable: ${id}`);
          samples.push(sample);
        }
        await tx.done; return samples;
      });
    },
    clear(owner: string): Promise<void> {
      checkOwner(owner); epochs.set(owner, (epochs.get(owner) ?? 0) + 1);
      return enqueue(async () => {
        const value = await db(); const tx = value.transaction(['bodies', 'metadata', 'revisions'], 'readwrite');
        void tx.done.catch(() => undefined);
        const revision = await tx.objectStore('revisions').get(owner) ?? 0;
        await tx.objectStore('revisions').put(revision + 1, owner);
        for (const row of await tx.objectStore('metadata').getAll()) if (row.owner === owner) {
          const key: Key = [owner, row.id];
          await tx.objectStore('bodies').delete(key); await tx.objectStore('metadata').delete(key);
        }
        await tx.done;
      });
    },
    revision(owner: string): Promise<number> { checkOwner(owner); return enqueue(async () => (await db()).get('revisions', owner).then(value => value ?? 0)); },
    cleanup: () => enqueue(cleanup),
    close: () => enqueue(async () => { if (database) (await database).close(); database = undefined; }),
  };
}
