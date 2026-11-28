import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCodexAppServerManager } from '../../srv/codex-app-server';
import { setupProcessRunner } from '../../srv/process-runner';

/** 模拟协议传输，消息入口、附件解析、启动器和 manager 使用真实实现。 */
class ProtocolProcess extends EventEmitter {
  pid = 9876;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  requests: any[] = [];
  turnCount = 0;
  failTurn = false;
  holdResume = false;
  holdClose = false;
  kills = 0;
  stdin = { write: (raw: string) => {
    const message = JSON.parse(raw);
    this.requests.push(message);
    queueMicrotask(() => {
      if (!message.id) return;
      let result: any = {};
      if (message.method === 'config/read') result = { config: { model: 'fixture-default-model' } };
      if (message.method === 'thread/resume') {
        if (this.holdResume) return;
        result = { thread: { id: message.params.threadId } };
      }
      if (message.method === 'turn/start') {
        if (this.failTurn) {
          this.line({ id: message.id, error: { code: -32600, message: '图片输入失败' } });
          return;
        }
        result = { turn: { id: `turn-${++this.turnCount}` } };
      }
      this.line({ id: message.id, result });
    });
    return true;
  } };
  line(value: any) { this.stdout.emit('data', `${JSON.stringify(value)}\n`); }
  kill() {
    this.kills += 1;
    if (!this.holdClose) queueMicrotask(() => this.emit('close', 0, 'SIGTERM'));
  }
}

/** 创建隔离磁盘附件和会话，不查询网络或调用真实模型。 */
function createHarness(onRuntimeEvent: (event: any) => void = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-turn-pipeline-'));
  const attachmentsDir = path.join(root, 'attachments');
  fs.mkdirSync(attachmentsDir);
  fs.writeFileSync(path.join(attachmentsDir, 'image.png'), 'fixture');
  fs.writeFileSync(path.join(attachmentsDir, 'image.json'), JSON.stringify({
    id: 'image', filename: 'image.png', path: 'attachments/image.png', mime: 'image/png',
  }));
  const proc = new ProtocolProcess();
  let spawns = 0;
  const logs: any[] = [];
  const manager = createCodexAppServerManager({
    spawnProcess: () => { spawns += 1; return spawns === 1 ? proc : new ProtocolProcess(); },
    plog: (level: string, event: string, details: any) => logs.push({ level, event, ...details }),
  });
  const session: any = { id: 'session-pipeline', agent: 'codex', cwd: root, codexThreadId: 'thread-existing', messages: [] };
  const viewer: any = { readyState: 1, sessionEventAcks: new Map(), send() {} };
  const activeProcesses = new Map();
  const sent: any[] = [];
  const runner = setupProcessRunner({
    rootDir: root, sessionsDir: root, attachmentsDir, maxMessageAttachments: 4, initialHistoryCount: 12,
    activeProcesses, wsSessionMap: new Map([[viewer, session.id]]), codexAppServer: manager,
    loadSession: () => session, saveSession() {}, sendSessionList() {},
    getAuthenticatedClients: () => [], getProjects: () => [],
    getSessionAgent: () => 'codex', sessionModelLabel: () => '', buildSessionRuntimeMeta: () => ({}),
    buildSessionModelMeta: () => ({}), resolveSessionDisplayModel: () => '',
    getRuntimeSessionId: () => session.codexThreadId,
    runtime: { processRuntimeEvent: (_entry: any, event: any) => onRuntimeEvent(event), buildCodexSpawnSpec: () => ({ cwd: root, providerSignature: 'local', resume: true }) },
    plog: (level: string, event: string, details: any) => logs.push({ level, event, ...details }),
    wsSend: (_viewer: any, message: any) => sent.push(message),
    sendNotification() {}, shouldSendTaskCompletionNotification: () => false,
    sessionEventStore: { appendAndCommit: (_session: any, event: any, commit: any) => {
      const stored = { ...event, sessionSeq: 1 }; commit(stored); return stored;
    } },
  });
  return { root, proc, manager, runner, session, viewer, activeProcesses, logs, sent,
    spawns: () => spawns,
    cleanup() { manager.closeAll(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}

/** 等待协议微任务完成，避免依赖固定延时。 */
async function flush() { await new Promise((resolve) => setImmediate(resolve)); }

test('real runner forwards resolved images and reuses the thread through text-image-text turns', async () => {
  const h = createHarness();
  try {
    for (const [index, text] of ['文字', '看图片', '', '继续文字'].entries()) {
      h.runner.handleMessage(h.viewer, { sessionId: h.session.id, text, clientMessageId: `message-${index}`,
        attachments: index === 1 || index === 2 ? [{ id: 'image', path: '/untrusted/browser.png' }] : [],
      });
      await flush();
      const request = h.proc.requests.filter((r) => r.method === 'turn/start').at(-1);
      assert.equal(request.params.clientUserMessageId, `message-${index}`);
      assert.deepEqual(request.params.input, [
        ...(text ? [{ type: 'text', text, textElements: [] }] : []),
        ...(index === 1 || index === 2 ? [{ type: 'localImage', path: path.join(h.root, 'attachments/image.png') }] : []),
      ]);
      assert.equal(h.activeProcesses.get(h.session.id)?.proc, h.proc);
      h.proc.line({ method: 'turn/completed', params: { turn: { id: `turn-${index + 1}`, status: 'completed' } } });
      await flush();
      assert.equal(h.activeProcesses.size, 0, JSON.stringify(h.logs.slice(-6)));
    }
    assert.equal(h.spawns(), 1);
    assert.equal(h.proc.requests.filter((r) => r.method === 'thread/resume').length, 1);
  } finally { h.cleanup(); }
});

test('image turn failures keep the original code and stack and finish the real runner', async () => {
  const h = createHarness();
  try {
    h.proc.failTurn = true;
    h.runner.handleMessage(h.viewer, { sessionId: h.session.id, text: '失败图片', attachments: [{ id: 'image' }] });
    await flush();
    assert.equal(h.activeProcesses.size, 0);
    const failure = h.logs.find((log) => log.event === 'codex_app_server_turn_start_failed');
    assert.equal(failure.code, -32600);
    assert.match(failure.stack, /图片输入失败/);
    assert.ok(h.sent.some((message) => message.type === 'done'));
    assert.equal(h.spawns(), 1);
  } finally { h.cleanup(); }
});

test('activity marker write failure stops without spawning an exec fallback', async () => {
  const h = createHarness();
  try {
    // 把 run 目录占成普通文件，使 marker 写入稳定失败。
    fs.writeFileSync(path.join(h.root, `${h.session.id}-run`), 'blocked');
    h.runner.handleMessage(h.viewer, { sessionId: h.session.id, text: '图片', attachments: [{ id: 'image' }] });
    await flush();
    assert.equal(h.spawns(), 0);
    assert.equal(h.activeProcesses.size, 0);
    const failure = h.logs.find((log) => log.event === 'codex_app_server_turn_start_failed');
    assert.equal(failure.stage, 'activity-marker');
    assert.ok(failure.stack);
  } finally { h.cleanup(); }
});

test('abort during startup prevents a turn from being sent', async () => {
  const h = createHarness();
  try {
    h.runner.handleMessage(h.viewer, { sessionId: h.session.id, text: '取消图片', attachments: [{ id: 'image' }] });
    h.runner.handleAbort(h.viewer, { sessionId: h.session.id });
    await flush();
    assert.equal(h.activeProcesses.size, 0);
    assert.equal(h.proc.requests.filter((r) => r.method === 'turn/start').length, 0);
    assert.equal(h.logs.filter((log) => log.event === 'codex_app_server_turn_start_failed').length, 0);
  } finally { h.cleanup(); }
});

// 取消后立即重发不能与旧准备流程交叉绑定，也不能恢复两次持锁线程。
test('immediate resend after cancellation has one correctly bound active turn', async () => {
  const h = createHarness();
  try {
    h.runner.handleMessage(h.viewer, { sessionId: h.session.id, text: '旧请求' });
    h.runner.handleAbort(h.viewer, { sessionId: h.session.id });
    h.runner.handleMessage(h.viewer, { sessionId: h.session.id, text: '新请求' });
    await flush();
    const replacement = h.manager.getState(h.session.id).proc;
    const turns = replacement.requests.filter((r: any) => r.method === 'turn/start');
    assert.equal(h.proc.requests.filter((r) => r.method === 'turn/start').length, 0);
    assert.equal(turns.length, 1);
    assert.equal(turns[0].params.input[0].text, '新请求');
    assert.equal(h.activeProcesses.get(h.session.id)?.proc, replacement);
  } finally { h.cleanup(); }
});

// 错误示范：对每个 Buffer 单独转字符串，即使 JSON 合法也会损坏跨块中文和 emoji。
test('stdio preserves UTF-8 characters split across buffers and multiple CRLF frames', async () => {
  const texts: string[] = [];
  const h = createHarness((event) => { if (event.item?.text) texts.push(event.item.text); });
  try {
    h.runner.handleMessage(h.viewer, { sessionId: h.session.id, text: '字符边界' });
    await flush();
    const expected = ['中文🙂', '补充🚀'];
    const bytes = Buffer.from(expected.map((delta) => JSON.stringify({
      method: 'item/agentMessage/delta', params: { turnId: 'turn-1', itemId: 'message-utf8', delta },
    })).join('\r\n') + '\r\n');
    for (const byte of bytes) h.proc.stdout.emit('data', Buffer.from([byte]));
    assert.deepEqual(texts, expected);
    assert.equal(h.logs.filter((log) => log.event === 'codex_app_server_protocol_parse_failed').length, 0);
  } finally { h.cleanup(); }
});

test('malformed JSON is a parse error while the next valid frame can still be processed', async () => {
  const texts: string[] = [];
  const h = createHarness((event) => { if (event.item?.text) texts.push(event.item.text); });
  try {
    h.runner.handleMessage(h.viewer, { sessionId: h.session.id, text: '解析隔离' });
    await flush();
    h.proc.stdout.emit('data', '{invalid JSON}\n');
    h.proc.line({ method: 'item/agentMessage/delta', params: { turnId: 'turn-1', itemId: 'message-valid', delta: '有效事件' } });
    assert.deepEqual(texts, ['有效事件']);
    assert.equal(h.logs.filter((log) => log.event === 'codex_app_server_protocol_parse_failed').length, 1);
    assert.equal(h.logs.filter((log) => log.event === 'codex_app_server_event_dispatch_failed').length, 0);
    assert.equal(h.activeProcesses.size, 1);
  } finally { h.cleanup(); }
});

for (const method of ['item/agentMessage/delta', 'turn/completed']) {
  test(`valid ${method} callback failure logs its cause and finalizes exactly once`, async () => {
    const error = Object.assign(new Error('runtime callback fixture'), { code: 'RUNTIME_FIXTURE' });
    const h = createHarness(() => { throw error; });
    try {
      h.runner.handleMessage(h.viewer, { sessionId: h.session.id, text: '业务异常' });
      await flush();
      const entry = h.activeProcesses.get(h.session.id);
      const params = method === 'turn/completed'
        ? { threadId: 'thread-existing', turn: { id: 'turn-1', status: 'completed' } }
        : { threadId: 'thread-existing', turnId: 'turn-1', itemId: 'message-fault', delta: '有效 JSON' };
      h.proc.line({ method, params });
      // 同一进程迟到的完成事件、error 和 close 不能再次收尾或被当成新回合。
      h.proc.line({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
      h.proc.emit('error', new Error('late process error'));
      await flush();
      const failure = h.logs.find((log) => log.event === 'codex_app_server_event_dispatch_failed');
      assert.ok(failure);
      assert.equal(failure.method, method);
      assert.equal(failure.threadId, 'thread-existing');
      assert.equal(failure.turnId, 'turn-1');
      assert.equal(failure.code, 'RUNTIME_FIXTURE');
      assert.equal(failure.stack, error.stack);
      assert.equal(h.logs.filter((log) => log.event === 'codex_app_server_protocol_parse_failed').length, 0);
      assert.equal(h.logs.filter((log) => log.event === 'codex_app_server_process_error').length, 1);
      assert.equal(entry.finalized, true);
      assert.equal(h.activeProcesses.size, 0);
      assert.equal(h.sent.filter((message) => message.type === 'done').length, 1);
      assert.equal(h.session.messages.filter((message: any) => message.role === 'system').length, 1);
      assert.match(h.session.messages.at(-1).content, /runtime callback fixture/);
      assert.equal(h.proc.kills, 1);
      assert.equal(h.spawns(), 1);
      assert.equal(h.session.codexThreadId, 'thread-existing');
    } finally { h.cleanup(); }
  });
}

test('resume timeout cleans the real runner without sending or automatically retrying a turn', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = createHarness();
  try {
    h.proc.holdResume = true;
    h.runner.handleMessage(h.viewer, { sessionId: h.session.id, text: '待恢复任务' });
    await flush();
    const entry = h.activeProcesses.get(h.session.id);
    const marker = path.join(h.root, `${h.session.id}-run`, 'codex-active.json');
    assert.equal(fs.existsSync(marker), true);
    assert.equal(h.proc.requests.find((request) => request.method === 'thread/resume').params.excludeTurns, true);
    t.mock.timers.tick(30_000);
    await flush();
    assert.equal(entry.finalized, true);
    assert.equal(h.activeProcesses.size, 0);
    assert.equal(h.manager.getState(h.session.id), null);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(h.proc.requests.filter((request) => request.method === 'turn/start').length, 0);
    assert.equal(h.session.codexThreadId, 'thread-existing');
    assert.equal(h.spawns(), 1);
    assert.equal(h.sent.filter((message) => message.type === 'done').length, 1);
    assert.match(h.session.messages.at(-1).content, /恢复会话超时.*本轮任务尚未启动/);
    assert.doesNotMatch(h.session.messages.at(-1).content, /网络|代理|证书/);
    const failure = h.logs.find((log) => log.event === 'codex_app_server_turn_start_failed');
    assert.match(failure.stack, /Codex app-server request timed out: thread\/resume/);
    t.mock.timers.tick(30_000);
    await flush();
    assert.equal(h.spawns(), 1);
    assert.equal(h.sent.filter((message) => message.type === 'done').length, 1);
    // 只有显式提交新请求，才恢复原线程并发送一次新 turn。
    h.runner.handleMessage(h.viewer, { sessionId: h.session.id, text: '用户手动重试' });
    await flush();
    const replacement = h.manager.getState(h.session.id).proc;
    assert.equal(replacement.requests.find((request: any) => request.method === 'thread/resume').params.threadId, 'thread-existing');
    assert.equal(replacement.requests.filter((request: any) => request.method === 'turn/start').length, 1);
  } finally { h.cleanup(); t.mock.timers.reset(); }
});

test('waiting for a stuck old process reports a local close timeout and never spawns a replacement', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = createHarness();
  try {
    h.proc.holdClose = true;
    h.runner.handleMessage(h.viewer, { sessionId: h.session.id, text: '先开始' });
    await flush();
    h.proc.line({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    await flush();
    h.manager.close(h.session.id);
    h.runner.handleMessage(h.viewer, { sessionId: h.session.id, text: '等待旧进程退出' });
    await flush();
    t.mock.timers.tick(30_000);
    await flush();
    assert.equal(h.activeProcesses.size, 0);
    assert.equal(h.spawns(), 1);
    assert.equal(h.proc.requests.filter((request) => request.method === 'turn/start').length, 1);
    assert.match(h.session.messages.at(-1).content, /旧进程退出超时.*本轮任务尚未启动/);
    assert.doesNotMatch(h.session.messages.at(-1).content, /网络|代理|证书/);
  } finally {
    h.proc.emit('close', 0, 'SIGTERM');
    h.cleanup(); t.mock.timers.reset();
  }
});
