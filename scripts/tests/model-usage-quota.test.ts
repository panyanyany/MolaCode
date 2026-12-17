import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { parseAgyQuotaPayload, parseCodexQuotaPayload, readQuotaWithDeps } from '../../srv/model-usage-quota';

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stdin: Writable;
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor(onRequest?: (message: any, child: FakeChild) => void) {
    super();
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        if (onRequest) onRequest(JSON.parse(String(chunk)), this);
        callback();
      },
    });
  }

  reply(value: unknown) { queueMicrotask(() => this.stdout.write(`${JSON.stringify(value)}\n`)); }
  finish(code = 0) {
    this.exitCode = code;
    queueMicrotask(() => this.emit('close', code, null));
  }
  kill() {
    this.killed = true;
    this.finish(0);
    return true;
  }
}

test('Codex 限额解析多桶并按周期去重、将 reset 秒转换为毫秒', () => {
  const windows = parseCodexQuotaPayload({
    rateLimits: { primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: 1_800_000_000 } },
    rateLimitsByLimitId: {
      codex: {
        primary: { usedPercent: 25, windowDurationMins: 10080, resetsAt: 1_800_000_000 },
        secondary: { usedPercent: 50, windowDurationMins: 300, resetsAt: null },
      },
      codex_alias: { primary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1_800_000_000 } },
    },
  });
  assert.deepEqual(windows, [
    { group: 'codex', label: '每周', remainingPercent: 75, resetsAt: 1_800_000_000_000 },
    { group: 'codex', label: '5 小时', remainingPercent: 50, resetsAt: null },
    { group: 'codex_alias', label: '每周', remainingPercent: 90, resetsAt: 1_800_000_000_000 },
  ]);
  assert.deepEqual(parseCodexQuotaPayload({
    rateLimitsByLimitId: {},
    rateLimits: { primary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: null } },
  }), [{ group: 'codex', label: '每周', remainingPercent: 90, resetsAt: null }]);
});

test('Codex 额度读取遵循 CODEX_PATH，并在取消后回收子进程', async () => {
  const previousPath = process.env.CODEX_PATH;
  process.env.CODEX_PATH = '/custom/mock-codex';
  const controller = new AbortController();
  let child!: FakeChild;
  try {
    const spawnProcess = (command: string) => {
      assert.equal(command, '/custom/mock-codex');
      child = new FakeChild();
      return child as any;
    };
    const pending = readQuotaWithDeps('codex', spawnProcess as any, controller.signal);
    controller.abort();
    const result = await pending;
    assert.ok(result.error);
    assert.equal(child.killed, true);
  } finally {
    if (previousPath === undefined) delete process.env.CODEX_PATH;
    else process.env.CODEX_PATH = previousPath;
  }
});

test('agy 限额解析 weekly 与 5h 窗口并将 1970 reset 视为无时间', () => {
  const windows = parseAgyQuotaPayload({ command: { data: { groups: [
    { name: 'Gemini Models', buckets: [
      { window: 'weekly', remaining_fraction: 0.625, reset_time: '2026-12-18T12:30:00.000Z' },
      { window: '5h', remaining_fraction: 0, reset_time: '1970-01-01T00:00:00.000Z' },
      { window: 'weekly', remaining_fraction: 1.5, reset_time: null },
    ] },
  ] } } });
  assert.deepEqual(windows, [
    { group: 'Gemini Models', label: '每周', remainingPercent: 62.5, resetsAt: Date.parse('2026-12-18T12:30:00.000Z') },
    { group: 'Gemini Models', label: '5 小时', remainingPercent: 0, resetsAt: null },
    { group: 'Gemini Models', label: '每周', remainingPercent: 100, resetsAt: null },
  ]);
});

test('readQuota 通过 app-server 初始化、读取账户额度并清理进程', async () => {
  const methods: string[] = [];
  let child!: FakeChild;
  const spawnProcess = (_command: string, args: string[]) => {
    assert.deepEqual(args, ['app-server', '--stdio']);
    child = new FakeChild((request, proc) => {
      if (!request.id) { methods.push(request.method); return; }
      methods.push(request.method);
      const result = request.method === 'account/rateLimits/read' ? {
        rateLimits: null,
        rateLimitsByLimitId: { codex: { primary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: 1_900_000_000 } } },
      } : {};
      proc.reply({ id: request.id, result });
    });
    return child as any;
  };

  const result = await readQuotaWithDeps('codex', spawnProcess as any);
  assert.deepEqual(methods, ['initialize', 'initialized', 'account/rateLimits/read']);
  assert.deepEqual(result.windows, [{ group: 'codex', label: '每周', remainingPercent: 80, resetsAt: 1_900_000_000_000 }]);
  assert.equal(result.error, undefined);
  assert.equal(child.killed, true);
});

test('readQuota 执行 agy usage --json 并仅返回投影字段', async () => {
  let child!: FakeChild;
  const spawnProcess = (command: string, args: string[]) => {
    assert.equal(command, 'agy');
    assert.deepEqual(args, ['usage', '--json']);
    child = new FakeChild();
    child.reply({ command: { data: { groups: [{ name: 'Claude and GPT models', buckets: [
      { window: '5h', remaining_fraction: 0.4, reset_time: '1970-01-01T00:00:00Z' },
    ] }] } } });
    child.finish(0);
    return child as any;
  };

  const result = await readQuotaWithDeps('agy', spawnProcess as any);
  assert.equal(result.agent, 'agy');
  assert.deepEqual(result.windows, [{ group: 'Claude and GPT models', label: '5 小时', remainingPercent: 40, resetsAt: null }]);
  assert.equal(result.error, undefined);
  assert.equal(child.killed, false);
});

test('读取失败时不返回原始子进程错误或输出', async () => {
  const spawnProcess = () => {
    const child = new FakeChild();
    queueMicrotask(() => child.emit('error', new Error('secret token must not escape')));
    return child as any;
  };
  const result = await readQuotaWithDeps('agy', spawnProcess as any);
  assert.deepEqual(result.windows, []);
  assert.equal(result.error, '额度读取失败，请检查本机 Agent 登录状态后重试。');
  assert.doesNotMatch(JSON.stringify(result), /secret token/);
});

test('Codex 管道提前关闭只影响本次额度查询', async () => {
  const child = new FakeChild(() => queueMicrotask(() => child.stdin.emit('error', new Error('EPIPE'))));
  const result = await readQuotaWithDeps('codex', (() => child) as any);
  assert.deepEqual(result.windows, []);
  assert.ok(result.error);
  assert.equal(child.killed, true);
});
