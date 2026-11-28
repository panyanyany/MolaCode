import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

/** 每个子进程从空模块图开始，避免预先导入 state 掩盖循环依赖。 */
function runIsolated(source: string): void {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

test('独立导入持久缓存可初始化认证分区并读取，不触发state循环TDZ', () => {
  runIsolated(`
    import 'fake-indexeddb/auto';
    Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null } });
    Object.defineProperty(globalThis, 'location', { value: { protocol: 'http:', host: 'localhost' } });
    const loaded = await import('./src/session/session-cache-persistence.ts');
    const persistence = loaded.default ?? loaded;
    persistence.setSessionCacheOwner('fixture-token');
    if (await persistence.readPersistedSessionCache('missing') !== undefined) throw new Error('unexpected cache hit');
    persistence.setSessionCacheOwner(null);
  `);
});

test('调试面板单独导入无需认证状态、DOM或IndexedDB', () => {
  runIsolated(`
    for (const name of ['localStorage', 'indexedDB', 'document', 'location']) {
      Object.defineProperty(globalThis, name, { get() { throw new Error('unexpected browser access: ' + name); } });
    }
    const loaded = await import('./src/ui/session-debug-panel.ts');
    const panel = loaded.default ?? loaded;
    if (typeof panel.bindSessionDebugPanel !== 'function') throw new Error('missing panel API');
  `);
});
