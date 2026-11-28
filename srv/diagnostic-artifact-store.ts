import { DiagnosticError } from '../src/shared/diagnostic-errors';
import { constants } from 'node:fs';
import { mkdir, chmod, lstat, open, readdir, rename, rm } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { MAX_TRAFFIC_SAMPLE_BYTES, validateTrafficSample } from '../src/shared/traffic-recording';

export type DiagnosticArtifact = { id: string; bytes: number; createdAt: number };
type StoredMetadata = DiagnosticArtifact & { owner: string; requestKey: string };
type SaveOptions = { signal?: AbortSignal; isLive?: () => boolean };
type StoreOptions = { directory: string; maxBytes?: number; maxSampleBytes?: number; ttlMs?: number; now?: () => number };
const validId = (value: string) => /^[a-f0-9]{32}$/.test(value);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
/** 只有已证明损坏的条目可以清理；基础设施读取异常不属于损坏。 */
class InvalidArtifactError extends DiagnosticError {
  constructor(message: string, code: 'invalid_request' | 'size_limit' = 'invalid_request') { super(code, message); }
}

/** 临时样本仅保存在私有目录；凭据由调用方先散列，不能作为元数据传入。 */
export function createDiagnosticArtifactStore(options: StoreOptions) {
  const { directory } = options, now = options.now ?? Date.now;
  const maxBytes = options.maxBytes ?? 200 * 1024 * 1024;
  const maxSampleBytes = Math.min(options.maxSampleBytes ?? MAX_TRAFFIC_SAMPLE_BYTES, MAX_TRAFFIC_SAMPLE_BYTES, maxBytes);
  const ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;
  if (![maxBytes, maxSampleBytes, ttlMs].every(value => Number.isFinite(value) && value > 0)) throw new Error('invalid artifact limits');
  let saving = false, activePartial: string | undefined;

  /** 根目录拒绝符号链接，文件均用 O_NOFOLLOW 打开。 */
  async function prepare() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory()) throw new Error('invalid artifact directory');
    await chmod(directory, 0o700);
  }
  async function readBounded(path: string, limit: number) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > limit) throw new InvalidArtifactError('artifact size limit', 'size_limit');
      const body = await file.readFile();
      if (body.length > limit) throw new InvalidArtifactError('artifact size limit', 'size_limit');
      return body;
    } finally { await file.close(); }
  }
  /** 每次写入、读取及显式维护都清理失效样本，按创建顺序统一淘汰。 */
  async function entries(): Promise<StoredMetadata[]> {
    await prepare();
    const records: StoredMetadata[] = [];
    for (const name of await readdir(directory)) {
      if (name === activePartial) continue;
      const path = join(directory, name);
      try {
        if (!validId(name) || !(await lstat(path)).isDirectory()) throw new InvalidArtifactError('invalid artifact');
        const meta = JSON.parse((await readBounded(join(path, 'metadata.json'), 2048)).toString()) as StoredMetadata;
        if (!meta || typeof meta !== 'object' || Object.keys(meta).sort().join(',') !== 'bytes,createdAt,id,owner,requestKey'
          || meta.id !== name || !/^[a-f0-9]{64}$/.test(meta.owner) || !/^[a-f0-9]{64}$/.test(meta.requestKey)
          || !Number.isSafeInteger(meta.bytes) || meta.bytes <= 0 || meta.bytes > maxSampleBytes
          || !Number.isFinite(meta.createdAt) || meta.createdAt > now() || now() - meta.createdAt >= ttlMs) throw new InvalidArtifactError('expired artifact');
        const info = await lstat(join(path, 'body.json'));
        if (!info.isFile() || info.size !== meta.bytes) throw new InvalidArtifactError('invalid artifact body');
        records.push(meta);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        // 错误示范：读取失败不等于数据损坏，catch 后统一 rm 会误删有效现场证据。
        if (!(error instanceof InvalidArtifactError || error instanceof SyntaxError || code === 'ENOENT' || code === 'ELOOP')) {
          throw Object.assign(new Error('artifact metadata read failed'), { cause: error });
        }
        await rm(path, { recursive: true, force: true });
      }
    }
    records.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    let bytes = records.reduce((sum, record) => sum + record.bytes, 0);
    while (bytes > maxBytes && records.length) {
      const oldest = records.shift()!;
      bytes -= oldest.bytes;
      await rm(join(directory, oldest.id), { recursive: true, force: true });
    }
    return records;
  }
  function checkOwner(owner: string) {
    if (!/^[a-f0-9]{64}$/.test(owner)) throw new DiagnosticError('unauthorized', 'invalid owner digest');
  }
  function checkLive(options: SaveOptions) {
    if (options.signal?.aborted) throw new DiagnosticError('request_expired', 'artifact upload aborted');
    if (options.isLive && !options.isLive()) throw new DiagnosticError('unauthorized', 'artifact authorization expired');
  }
  /** 等待下一块时也响应取消，避免断线后悬挂的流继续占据唯一上传槽。 */
  async function nextChunk(iterator: AsyncIterator<Uint8Array>, options: SaveOptions) {
    checkLive(options);
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([iterator.next(), new Promise<never>((_, reject) => {
        onAbort = () => reject(new DiagnosticError('request_expired', 'artifact upload aborted'));
        options.signal?.addEventListener('abort', onAbort, { once: true });
        if (options.signal?.aborted) onAbort();
      })]);
    } finally { if (onAbort) options.signal?.removeEventListener('abort', onAbort); }
  }
  /** 流式落临时文件，完整校验后原子改名；并发上传直接报忙，禁止无限排队。 */
  async function save(owner: string, requestId: string, body: AsyncIterable<Uint8Array>, options: SaveOptions = {}): Promise<DiagnosticArtifact> {
    checkOwner(owner);
    if (!requestId || requestId.length > 256) throw new DiagnosticError('invalid_request', 'invalid request id');
    if (saving) throw new DiagnosticError('busy', 'artifact upload busy');
    saving = true;
    const id = randomBytes(16).toString('hex'), partial = `.partial-${id}`;
    const path = join(directory, partial), finalPath = join(directory, id);
    const requestKey = digest(requestId);
    let committed = false, iterator: AsyncIterator<Uint8Array> | undefined;
    activePartial = partial;
    try {
      checkLive(options);
      if ((await entries()).some(item => item.owner === owner && item.requestKey === requestKey)) throw new DiagnosticError('duplicate_request', 'duplicate request');
      await mkdir(path, { mode: 0o700 });
      const file = await open(join(path, 'body.json'), 'wx', 0o600);
      let bytes = 0;
      try {
        iterator = body[Symbol.asyncIterator]();
        for (;;) {
          const next = await nextChunk(iterator, options);
          if (next.done) break;
          if (!(next.value instanceof Uint8Array)) throw new DiagnosticError('invalid_request', 'invalid artifact chunk');
          bytes += next.value.byteLength;
          if (bytes > maxSampleBytes) throw new DiagnosticError('size_limit', 'artifact sample size limit');
          await file.writeFile(next.value);
        }
        await file.sync();
      } finally { await file.close(); }
      try {
        validateTrafficSample(JSON.parse((await readBounded(join(path, 'body.json'), maxSampleBytes)).toString()), { requireComplete: false });
      } catch (cause) {
        if (cause instanceof DiagnosticError) throw cause;
        // schema/样本校验是明确的输入错误；系统 I/O 错误保持原有 500 和堆栈。
        if ((cause as NodeJS.ErrnoException)?.code) throw cause;
        throw new DiagnosticError('invalid_request', cause instanceof Error ? cause.message : 'invalid sample', { cause });
      }
      const metadata: StoredMetadata = { id, bytes, createdAt: now(), owner, requestKey };
      const meta = await open(join(path, 'metadata.json'), 'wx', 0o600);
      try { await meta.writeFile(JSON.stringify(metadata)); await meta.sync(); } finally { await meta.close(); }
      checkLive(options);
      await rename(path, finalPath);
      committed = true;
      if (!(await entries()).some(item => item.id === id)) throw new DiagnosticError('request_expired', 'artifact expired before commit completed');
      checkLive(options);
      return { id, bytes, createdAt: metadata.createdAt };
    } catch (error) {
      await rm(committed ? finalPath : path, { recursive: true, force: true });
      // 不能等待一个已卡住的生成器退出；取消信号由上层同时中断 HTTP 流。
      if (iterator?.return) void iterator.return().catch(() => {});
      throw error;
    } finally { saving = false; activePartial = undefined; }
  }
  /** 读取也验证所有者与保留期限；公开结果不包含 owner 或 request 指纹。 */
  async function read(owner: string, id: string): Promise<{ metadata: DiagnosticArtifact; body: Buffer }> {
    checkOwner(owner);
    if (!validId(id)) throw new DiagnosticError('invalid_request', 'invalid artifact id');
    const item = (await entries()).find(record => record.id === id && record.owner === owner);
    if (!item) throw new DiagnosticError('not_found', 'artifact not found');
    const body = await readBounded(join(directory, id, 'body.json'), maxSampleBytes);
    if (now() - item.createdAt >= ttlMs) {
      await rm(join(directory, id), { recursive: true, force: true });
      throw new DiagnosticError('not_found', 'artifact not found');
    }
    return { metadata: { id, bytes: item.bytes, createdAt: item.createdAt }, body };
  }
  /** 上传提交后若调用刚好过期，仅删除该所有者的确切样本。 */
  async function remove(owner: string, id: string): Promise<void> {
    checkOwner(owner);
    if (!validId(id)) throw new DiagnosticError('invalid_request', 'invalid artifact id');
    const item = (await entries()).find(record => record.id === id && record.owner === owner);
    if (!item) throw new DiagnosticError('not_found', 'artifact not found');
    await rm(join(directory, id), { recursive: true, force: true });
  }
  return { save, read, remove, cleanup: async () => { await entries(); } };
}
