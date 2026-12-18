import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { selectUsageRoots } from '../../srv/model-usage-service';
import { createModelUsageBackground } from '../../srv/model-usage-background';
import { createModelUsageRoutes } from '../../srv/model-usage-http';
import type { QuotaResult } from '../../src/shared/model-usage';
import type { SessionRuntimeRef } from '../../srv/session-sqlite-store';
import type { UsageIndex } from '../../srv/model-usage-index';
import { emptyUsageAgentIndex } from '../../srv/model-usage-index';

function ref(id: string, projectId: string | null, options: Partial<SessionRuntimeRef> = {}): SessionRuntimeRef {
  return {
    id, projectId, eventSequence: 1,
    codexThreadId: null, claudeSessionId: null, runtimeContexts: null,
    ...options,
  };
}

function indexFor(roots: { codex: string[]; agy: string[] }, checkedAt = 123): UsageIndex {
  const agent = (ids: string[]) => ({
    roots: ids,
    nodes: Object.fromEntries(ids.map(id => [id, {
      id, childIds: [], rows: [], missing: false, errors: [],
    }])),
    errorsByRoot: {},
  });
  return { checkedAt, errors: [], codex: agent(roots.codex), agy: agent(roots.agy) };
}

const quotaSuccess = (agent: 'codex' | 'agy', checkedAt = 123): QuotaResult => ({
  agent, windows: [{ group: 'weekly', label: '每周', remainingPercent: 75, resetsAt: null }], checkedAt,
});

test('scope 选择只使用请求范围内的 runtimeContexts，并按原生身份去重', () => {
  const refs = [
    ref('s1', 'p1', {
      codexThreadId: 'codex-one',
      runtimeContexts: {
        codex: { default: { runtimeId: 'codex-one' }, old: { runtimeId: 'codex-old' } },
        agy: { default: { runtimeId: 'agy-one' } },
      },
    }),
    ref('s2', 'p1', {
      codexThreadId: 'codex-two',
      runtimeContexts: {
        codex: { active: { runtimeId: 'codex-two' }, duplicate: { runtimeId: 'codex-old' } },
        agy: { active: { runtimeId: 'agy-two' } },
      },
    }),
  ];
  assert.deepEqual(selectUsageRoots(refs, 's1'), { codex: ['codex-old', 'codex-one'], agy: ['agy-one'] });
  assert.equal(selectUsageRoots(refs, 'missing'), null);
});

function response() {
  const res: any = { headers: {}, body: '', destroyed: false, writableEnded: false };
  res.writeHead = (status: number, headers: Record<string, unknown> = {}) => {
    res.status = status;
    Object.assign(res.headers, headers);
  };
  res.end = (body?: string) => { res.body = body || ''; res.writableEnded = true; };
  return res;
}

function request(token = 'active-token') {
  return { method: 'GET', headers: token ? { authorization: `Bearer ${token}` } : {} } as any;
}

async function handle(api: ReturnType<typeof createModelUsageRoutes>, route: string, token = 'active-token') {
  const req = request(token);
  const res = response();
  assert.equal(api.handle(req, res, new URL(`http://localhost${route}`)), true);
  for (let i = 0; i < 20 && !res.writableEnded; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(res.writableEnded, true, `响应未完成：${route}`);
  return res;
}

test('HTTP 请求只读内存快照；refresh=1、并发读取均不触发扫描或 CLI', async () => {
  let scans = 0;
  let quotaCalls = 0;
  let refsReads = 0;
  const api = createModelUsageRoutes({
    hasActiveToken: token => token === 'active-token',
    listRefs: () => { refsReads++; return [ref('s1', 'p1')]; },
    writeHeadWithSecurity: (res: any, status: number, headers = {}) => res.writeHead(status, headers),
    scanner: { scan: async () => { scans++; return indexFor({ codex: [], agy: [] }); }, close: () => {} } as any,
    quota: async agent => { quotaCalls++; return quotaSuccess(agent); },
  });
  try {
    const [usageA, usageB, quota] = await Promise.all([
      handle(api, '/api/model-usage?scope=session&sessionId=s1'),
      handle(api, '/api/model-usage?scope=session&sessionId=s1'),
      handle(api, '/api/model-usage/quota?agent=codex&refresh=1'),
    ]);
    assert.equal(usageA.status, 200);
    assert.deepEqual(JSON.parse(usageA.body), { rows: [], missing: 0, checkedAt: 0, errors: [], pending: true });
    assert.deepEqual(JSON.parse(usageB.body), JSON.parse(usageA.body));
    assert.deepEqual(JSON.parse(quota.body), { agent: 'codex', windows: [], checkedAt: 0, pending: true });
    assert.deepEqual({ scans, quotaCalls, refsReads }, { scans: 0, quotaCalls: 0, refsReads: 0 });
  } finally { api.close(); }
});

test('后台扫描完成后按范围投影；扫描重入合并且失败保留上次数据并标 stale', async () => {
  const refs = [
    ref('s1', 'p1', { codexThreadId: 'c1' }),
    ref('s2', 'p2', { runtimeContexts: { agy: { main: { runtimeId: 'a2' } } } }),
  ];
  let scans = 0;
  let fail = false;
  const background = createModelUsageBackground({
    listRefs: () => refs,
    scanner: {
      scan: async roots => {
        scans++;
        if (fail) throw new Error('scan failure');
        await new Promise(resolve => setTimeout(resolve, 1));
        return indexFor(roots, 1_000);
      },
      close: () => {},
    } as any,
    readQuota: async agent => quotaSuccess(agent),
    now: () => 1_001,
  });
  try {
    const first = background.refreshUsage();
    const joined = background.refreshUsage();
    await Promise.all([first, joined]);
    assert.equal(scans, 1);
    assert.equal(background.getUsage('session', 's1').pending, false);
    assert.equal(background.getUsage('session', 's1').checkedAt, 1_000);
    assert.equal(background.getUsage('session', 'missing').pending, true);

    // 更新失败不能让新会话范围提前覆盖旧索引。
    refs.splice(0, 1, ref('new', 'p1', { codexThreadId: 'new-thread' }));
    fail = true;
    await background.refreshUsage();
    assert.equal(background.getUsage('session', 'new').pending, true);
    const retained = background.getUsage('session', 's1');
    assert.equal(retained.checkedAt, 1_000);
    assert.equal(retained.stale, true);
  } finally { background.close(); }
});

test('Antigravity 父子索引连续失败时合入新根、复用关联后代并在恢复后清除 stale', async () => {
  let time = 10;
  const refs = [ref('s1', 'p1', { runtimeContexts: { agy: { main: { runtimeId: 'a' } } } })];
  const child = 'old-child';
  const scanner = {
    close() {},
    async scan(roots: { codex: string[]; agy: string[] }) {
      const index = indexFor(roots, time);
      const root = index.agy.nodes.a;
      if (time < 40) {
        root.childIds = time === 10 ? [child] : [];
        root.rows.push({ id: 'a', agent: 'agy', name: '', role: 'child', model: 'root', input: time, cached: 0, output: 0, reasoning: 0 });
        if (time !== 10) index.agy.errorsByRoot.a = ['Antigravity 本地索引不可用'];
        if (time === 10) index.agy.nodes[child] = { id: child, childIds: [], rows: [{ id: child, agent: 'agy', name: '', role: 'child', model: 'child', input: 5, cached: 0, output: 0, reasoning: 0 }], missing: false, errors: [] };
      } else {
        root.rows.push({ id: 'a', agent: 'agy', name: '', role: 'child', model: 'root', input: time, cached: 0, output: 0, reasoning: 0 });
      }
      if (time === 35 || time === 36) {
        root.rows = [];
        root.missing = true;
        root.errors = ['Antigravity 会话统计不可用'];
      }
      const newRoot = index.agy.nodes.b;
      if (newRoot && time < 40) index.agy.errorsByRoot.b = ['Antigravity 本地索引不可用'];
      if (newRoot) newRoot.rows.push({ id: 'b', agent: 'agy', name: '', role: 'child', model: 'new-root', input: time, cached: 0, output: 0, reasoning: 0 });
      return index;
    },
  };
  const bg = createModelUsageBackground({ now: () => time, listRefs: () => refs, scanner: scanner as any });
  try {
    await bg.refreshUsage();
    refs.push(ref('s2', 'p1', { runtimeContexts: { agy: { main: { runtimeId: 'b' } } } }));
    for (time of [20, 30]) await bg.refreshUsage();
    const a = bg.getUsage('session', 's1');
    assert.equal(a.stale, true);
    assert.deepEqual(a.rows.map(item => [item.id, item.input]), [['a', 30], [child, 5]]);
    const project = bg.getUsage('project', 's1');
    assert.equal(project.rows.filter(item => item.id === 'a').length, 1, '生产项目投影按根去重');
    assert.deepEqual(project.rows.map(item => item.id).sort(), ['a', 'b', child].sort());
    for (time of [35, 36]) {
      await bg.refreshUsage();
      const failed = bg.getUsage('session', 's1');
      assert.deepEqual(failed.rows.map(row => row.input), [30, 5]);
      assert.equal(failed.stale, true);
      assert.equal(failed.missing, 1);
      assert.ok(failed.errors.includes('Antigravity 会话统计不可用'));
      assert.equal(bg.getUsage('session', 's2').rows[0].input, time);
    }
    time = 40;
    await bg.refreshUsage();
    assert.equal(bg.getUsage('session', 's1').stale, false);
    assert.equal(bg.getUsage('session', 's1').rows.find(item => item.id === 'a')?.input, 40);
  } finally { bg.close(); }
});

test('首次 worker 失败返回安全失败状态并报告阶段原因，下一次扫描可恢复', async () => {
  let shouldFail = true;
  const failures: Array<[string, unknown]> = [];
  const bg = createModelUsageBackground({
    listRefs: () => [ref('s1', 'p1')],
    scanner: { async scan() { if (shouldFail) throw new TypeError('private path and details'); return indexFor({ codex: [], agy: [] }, 25); }, close() {} } as any,
    reportFailure: (stage, error) => failures.push([stage, error]),
  });
  try {
    await bg.refreshUsage();
    assert.deepEqual(bg.getUsage('session', 's1'), { checkedAt: 0, errors: ['用量统计暂不可用'], pending: false, rows: [], missing: 0 });
    assert.equal(failures[0][0], 'scan');
    assert.match(String(failures[0][1]), /private path/);
    shouldFail = false;
    await bg.refreshUsage();
    assert.equal(bg.getUsage('session', 's1').pending, false);
    assert.equal(bg.getUsage('session', 's1').checkedAt, 25);
  } finally { bg.close(); }
});

test('额度后台独立采集各渠道；单渠道失败保留成功缓存并标 stale', async () => {
  let now = 1_000;
  let failCodex = false;
  const background = createModelUsageBackground({
    listRefs: () => [], scanner: { scan: async () => indexFor({ codex: [], agy: [] }), close: () => {} } as any,
    readQuota: async agent => {
      if (agent === 'codex' && failCodex) throw new Error('codex failure');
      return quotaSuccess(agent, now);
    }, now: () => now,
  });
  try {
    await Promise.all([background.refreshQuota('codex'), background.refreshQuota('agy')]);
    assert.equal(background.getQuota('codex').checkedAt, now);
    assert.equal(background.getQuota('agy').checkedAt, now);
    now += 1;
    failCodex = true;
    await background.refreshQuota('codex');
    assert.equal(background.getQuota('codex').checkedAt, 1_000);
    assert.equal(background.getQuota('codex').stale, true);
    assert.equal(background.getQuota('agy').stale, false);
  } finally { background.close(); }
});

test('用量更新通知在快照提交后发出，覆盖 pending、失败、恢复且通知异常不影响快照', async () => {
  let time = 100;
  let scanFails = false;
  let quotaFails = false;
  const updates: unknown[] = [];
  let bg!: ReturnType<typeof createModelUsageBackground>;
  bg = createModelUsageBackground({
    listRefs: () => [ref('s1', 'p1', { codexThreadId: 'c1' })],
    scanner: { close() {}, async scan(roots) {
      if (scanFails) throw new Error('private scan detail');
      return indexFor(roots, time);
    } } as any,
    readQuota: async agent => {
      if (quotaFails) throw new Error('private quota detail');
      return quotaSuccess(agent, time);
    },
    now: () => time,
    notifyUpdate(update) {
      updates.push(update);
      if (update.resource === 'usage') assert.equal(bg.getUsage('session', 's1').pending, false);
      else assert.equal(bg.getQuota(update.agent).pending, false);
      throw new Error('broadcast failure must be isolated');
    },
  });
  try {
    await bg.refreshUsage();
    assert.deepEqual(updates, [{ type: 'model_usage_updated', resource: 'usage' }]);
    assert.equal(bg.getUsage('session', 's1').checkedAt, time);

    await bg.refreshQuota('codex');
    assert.deepEqual(updates.at(-1), { type: 'model_usage_updated', resource: 'quota', agent: 'codex' });
    assert.equal(bg.getQuota('codex').checkedAt, time);

    time++;
    scanFails = true;
    quotaFails = true;
    await bg.refreshUsage();
    await bg.refreshQuota('codex');
    assert.deepEqual(updates.slice(-2), [
      { type: 'model_usage_updated', resource: 'usage' },
      { type: 'model_usage_updated', resource: 'quota', agent: 'codex' },
    ]);
    assert.equal(bg.getUsage('session', 's1').checkedAt, 100);
    assert.equal(bg.getUsage('session', 's1').stale, true);
    assert.equal(bg.getQuota('codex').checkedAt, 100);
    assert.equal(bg.getQuota('codex').stale, true);

    time++;
    scanFails = false;
    quotaFails = false;
    await bg.refreshUsage();
    await bg.refreshQuota('codex');
    assert.equal(bg.getUsage('session', 's1').stale, false);
    assert.equal(bg.getQuota('codex').stale, false);
    assert.equal(updates.length, 6);
  } finally { await bg.close(); }
});

test('无人访问时后台预热一次，额度每分钟、用量每五分钟采集；关闭后停止', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const calls = { list: 0, scan: 0, codex: 0, agy: 0 };
  const background = createModelUsageBackground({
    listRefs() { calls.list++; return []; },
    scanner: {
      async scan() {
        calls.scan++;
        return { checkedAt: Date.now(), errors: [], codex: emptyUsageAgentIndex(), agy: emptyUsageAgentIndex() };
      }, close() {},
    } as any,
    readQuota: async agent => {
      calls[agent]++;
      return { agent, checkedAt: Date.now(), windows: [] };
    },
  });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  try {
    background.start();
    background.start();
    await tick(0);
    assert.deepEqual(calls, { list: 1, scan: 1, codex: 1, agy: 1 });
    for (let minute = 1; minute <= 11; minute++) {
      await tick(60_000);
      const usageRuns = 1 + Math.floor(minute / 5);
      assert.deepEqual(calls, { list: usageRuns, scan: usageRuns, codex: 1 + minute, agy: 1 + minute });
    }
    background.close();
    await tick(600_000);
    assert.deepEqual(calls, { list: 3, scan: 3, codex: 12, agy: 12 });
  } finally { background.close(); }
});

test('快照恢复汇总与最小根映射，文件权限为 0600，冷缓存标 stale，关闭清理扫描器', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-usage-background-'));
  const refs = [ref('s1', 'p1', { codexThreadId: 'native-root' })];
  let closed = 0;
  const create = () => createModelUsageBackground({
    configDir, listRefs: () => refs,
    scanner: { scan: async roots => indexFor(roots, 1_000), close: () => { closed++; } } as any,
    readQuota: async agent => quotaSuccess(agent), now: () => 500_001,
  });
  const first = create();
  await first.refreshUsage();
  first.close();
  const snapshotPath = path.join(configDir, 'model-usage-snapshot-v1.json');
  assert.equal(fs.statSync(snapshotPath).mode & 0o777, 0o600);
  const raw = fs.readFileSync(snapshotPath, 'utf8');
  assert.equal(raw.includes('runtimeContexts'), false);
  assert.equal(raw.includes('native-root'), true);

  const restored = create();
  try {
    const result = restored.getUsage('session', 's1');
    assert.equal(result.checkedAt, 1_000);
    assert.equal(result.stale, true);
  } finally { restored.close(); }
  assert.equal(closed, 2);
  fs.rmSync(configDir, { recursive: true, force: true });
});

test('HTTP 拒绝鉴权失败和未知范围', async () => {
  const api = createModelUsageRoutes({
    hasActiveToken: token => token === 'active-token', listRefs: () => [],
    writeHeadWithSecurity: (res: any, status: number, headers = {}) => res.writeHead(status, headers),
    scanner: { scan: async () => indexFor({ codex: [], agy: [] }), close: () => {} } as any,
  });
  try {
    assert.equal((await handle(api, '/api/model-usage?scope=session&sessionId=s1', '')).status, 401);
    assert.equal((await handle(api, '/api/model-usage?scope=unknown&sessionId=s1')).status, 400);
  } finally { api.close(); }
});

test('一个渠道失效时保留原时间，另一渠道及其项目按新快照更新', async () => {
  let time = 1_000;
  const bg = createModelUsageBackground({
    now: () => time,
    listRefs: () => [ref('s1', 'p1', { codexThreadId: 'c' }),
      ref('s2', 'p2', { runtimeContexts: { agy: { main: { runtimeId: 'a' } } } })],
    scanner: { close() {}, async scan(roots) {
      const index = indexFor(roots, time);
      for (const agent of ['codex', 'agy'] as const) {
        const id = roots[agent][0];
        index[agent].nodes[id].rows.push({ id, agent, name: '', role: 'main', model: 'model',
          input: time, cached: 0, output: 0, reasoning: 0 });
      }
      if (time === 2_000) {
        index.codex.nodes = {};
        index.codex.errorsByRoot.c = ['Codex 本地统计不可用'];
      }
      return index;
    } },
  });
  try {
    await bg.refreshUsage();
    time = 2_000;
    await bg.refreshUsage();
    const codex = bg.getUsage('session', 's1');
    assert.equal(codex.stale, true);
    assert.equal(codex.checkedAt, 1_000);
    const agy = bg.getUsage('project', 's2');
    assert.equal(agy.stale, false);
    assert.equal(agy.checkedAt, 2_000);
    assert.deepEqual(bg.getUsage('all', '').rows.map(row => row.input), [1_000, 2_000]);
    time = 3_000;
    await bg.refreshUsage();
    assert.equal(bg.getUsage('all', '').stale, false);
  } finally { bg.close(); }
});

test('关停立即取消两个额度采集，重复关闭共用一次收尾并等待在途任务', async () => {
  const aborted: string[] = [];
  const cleanup = Promise.withResolvers<void>();
  let scannerCloses = 0;
  const bg = createModelUsageBackground({
    listRefs: () => [],
    scanner: { scan: async roots => indexFor(roots), close() { scannerCloses++; } },
    readQuota: async (agent, signal) => {
      signal!.addEventListener('abort', () => aborted.push(agent), { once: true });
      await cleanup.promise;
      return quotaSuccess(agent);
    },
  });
  bg.start();
  const closing = bg.close();
  assert.equal(bg.close(), closing);
  assert.equal(scannerCloses, 1);
  assert.deepEqual(aborted.sort(), ['agy', 'codex']);
  let closed = false;
  void closing.then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  cleanup.resolve();
  await closing;
  assert.equal(closed, true);
  assert.equal(bg.getQuota('codex').checkedAt, 0);
});
