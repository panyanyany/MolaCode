import assert from 'node:assert/strict';
import test from 'node:test';
import filesystem from 'node:fs/promises';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDiagnosticArtifactStore } from '../../srv/diagnostic-artifact-store';

const owner = 'a'.repeat(64), other = 'b'.repeat(64);
const sample = Buffer.from(JSON.stringify({ version: 1, sourceId: 'page', startedAt: 1,
  initialState: { sessionId: 'session' }, events: [], incomplete: ['network-interrupted'] }));
/** 用真实分块流模拟 HTTP 接收；不替换存储实现。 */
async function* chunks(body = sample) { yield body.subarray(0, 20); yield body.subarray(20); }

test('诊断维护遇到 I/O 错误保留有效样本并暴露原始原因', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'diagnostic-store-'));
  try {
    const store = createDiagnosticArtifactStore({ directory });
    const saved = await store.save(owner, 'io-error', chunks());
    const originalOpen = filesystem.open;
    const failure = Object.assign(new Error('metadata read failed'), { code: 'EIO' });
    const mocked = t.mock.method(filesystem, 'open', async (...args: Parameters<typeof filesystem.open>) => {
      if (String(args[0]).endsWith('metadata.json')) throw failure;
      return originalOpen(...args);
    });
    await assert.rejects(store.cleanup(), error => error instanceof Error && error.cause === failure);
    mocked.mock.restore();
    assert.deepEqual((await store.read(owner, saved.id)).body, sample);
  } finally { t.mock.restoreAll(); await rm(directory, { recursive: true, force: true }); }
});

test('诊断样本原子落盘、私有权限、重启恢复、所有者与请求身份隔离', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'diagnostic-store-'));
  try {
    const store = createDiagnosticArtifactStore({ directory });
    const saved = await store.save(owner, 'request-1', chunks());
    assert.equal(saved.bytes, sample.length);
    assert.match(saved.id, /^[a-f0-9]{32}$/);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal((await stat(join(directory, saved.id, 'body.json'))).mode & 0o777, 0o600);
    assert.deepEqual((await store.read(owner, saved.id)).body, sample);
    await assert.rejects(store.read(other, saved.id), /not found/);
    await assert.rejects(store.read(owner, '../secret'), /invalid artifact/);
    await assert.rejects(store.save('raw-token', 'request-2', chunks()), /owner digest/);
    const restarted = createDiagnosticArtifactStore({ directory });
    assert.deepEqual((await restarted.read(owner, saved.id)).metadata, saved);
    await assert.rejects(restarted.save(owner, 'request-1', chunks()), /duplicate request/);
    const metadata = await readFile(join(directory, saved.id, 'metadata.json'), 'utf8');
    assert.equal(metadata.includes('request-1'), false);
    await assert.rejects(store.remove(other, saved.id), /not found/);
    await store.remove(owner, saved.id);
    await assert.rejects(store.read(owner, saved.id), /not found/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('诊断接收失败、失效与中断清理临时文件，上传并发不无限排队', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'diagnostic-store-'));
  try {
    const store = createDiagnosticArtifactStore({ directory, maxSampleBytes: sample.length });
    await assert.rejects(store.save(owner, 'oversize', chunks(Buffer.alloc(sample.length + 1))), /size limit/);
    await assert.rejects(store.save(owner, 'malformed', chunks(Buffer.from('{}'))), /initialState|version|sourceId/);
    const unsafe = Buffer.from(sample.toString().replace('"session"', '"session", "token":"secret"'));
    await assert.rejects(createDiagnosticArtifactStore({ directory }).save(owner, 'unsafe', chunks(unsafe)), /unsanitized/);
    await assert.rejects(store.save(owner, 'revoked', chunks(), { isLive: () => false }), /authorization/);
    async function* broken() { yield sample.subarray(0, 20); throw new Error('disconnected'); }
    await assert.rejects(store.save(owner, 'broken', broken()), /disconnected/);
    const signal = new AbortController();
    async function* stalled() { yield sample.subarray(0, 20); await new Promise(() => {}); }
    const pending = store.save(owner, 'cancelled', stalled(), { signal: signal.signal });
    await assert.rejects(store.save(owner, 'busy', chunks()), /busy/);
    signal.abort();
    await assert.rejects(pending, /aborted/);
    let live = true;
    async function* revoked() { yield sample; live = false; }
    await assert.rejects(store.save(owner, 'late-revoked', revoked(), { isLive: () => live }), /authorization/);
    assert.deepEqual(await readdir(directory), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('诊断样本总容量 FIFO、读取过期与启动清理执行同一保留规则', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'diagnostic-store-'));
  let now = 100;
  try {
    const store = createDiagnosticArtifactStore({ directory, maxBytes: sample.length * 2, ttlMs: 50, now: () => now });
    const first = await store.save(owner, 'first', chunks());
    now++;
    const second = await store.save(owner, 'second', chunks());
    now++;
    await store.save(owner, 'third', chunks());
    await assert.rejects(store.read(owner, first.id), /not found/);
    assert.deepEqual((await store.read(owner, second.id)).body, sample);
    now = 200;
    await assert.rejects(store.read(owner, second.id), /not found/);
    await mkdir(join(directory, '.partial-crashed'));
    await writeFile(join(directory, '.partial-crashed', 'body.json'), 'partial');
    await createDiagnosticArtifactStore({ directory, now: () => now, ttlMs: 50 }).cleanup();
    assert.deepEqual(await readdir(directory), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
