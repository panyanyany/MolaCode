// 原生协议隔离验收：仅连接本地模拟模型，不使用真实模型额度。
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OpenCodeService } from '../srv/opencode-service';
import type { RuntimeEntryLike } from '../srv/process-runner-types';

/** 阻塞首轮模型请求，验证运行中追加会进入下一轮原生上下文。 */
async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-native-probe-'));
  const calls: unknown[] = [];
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const model = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    calls.push(JSON.parse(raw));
    const index = calls.length;
    if (index === 1) { entered(); await gate; }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: `reply ${index}` }, null], [{}, 'stop']]) {
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-probe', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'probe', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  const events: Record<string, any>[] = [];
  let finished!: (result: { code: number; error: string }) => void;
  const completed = new Promise<{ code: number; error: string }>(resolve => { finished = resolve; });
  const service = new OpenCodeService({
    emit: (_entry, event) => events.push(event),
    finish: (entry, code, _signal, error) => { entry.finalized = true; finished({ code, error }); },
    plog: (_level, event, payload) => console.error(event, payload),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
    const port = (model.address() as { port: number }).port;
    const env = { ...process.env };
    // 错误示范：继承真实 provider 配置会让隔离验收误用用户模型或原生历史。
    for (const key of Object.keys(env)) if (key.startsWith('OPENCODE_')) delete env[key];
    for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']) env[key] = path.join(root, key);
    env.OPENCODE_DISABLE_MODELS_FETCH = '1';
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      model: 'probe/probe', small_model: 'probe/probe',
      provider: { probe: { npm: '@ai-sdk/openai-compatible', name: 'Probe', options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'mock' }, models: { probe: { name: 'probe', limit: { context: 32000, output: 1000 } } } } },
      agent: { title: { disable: true }, summary: { disable: true } }, permission: 'deny',
    });
    const entry: RuntimeEntryLike = { sessionId: 'native-probe' };
    const run = async () => {
      service.start({ id: entry.sessionId, model: 'probe/probe', permissionMode: 'yolo' }, {
        command: process.env.OPENCODE_PROBE_COMMAND || 'opencode', env, cwd: root,
        useShell: process.platform === 'win32',
        opencodeInput: { text: 'FIRST', model: 'probe/probe' },
      }, entry, () => {});
      // 启动失败要立即报错，不能一直等模拟模型收到请求。
      await Promise.race([started, completed.then(result => { throw new Error(result.error || '原生服务提前退出'); })]);
      await entry.steerOpenCode!('SECOND_ADDED_WHILE_BUSY', 'probe-followup');
      release();
      const result = await completed;
      assert.equal(result.code, 0, result.error);
      assert.ok(calls.length >= 2);
      assert.ok(JSON.stringify(calls[1]).includes('SECOND_ADDED_WHILE_BUSY'));
      assert.equal(events.filter(event => event.type === 'text').length, 2);
      assert.ok(entry.proc.exitCode !== null || entry.proc.signalCode !== null);
      console.log(JSON.stringify({ passed: true, modelCalls: calls.length, followupInModel: true, childExited: true }));
    };
    await Promise.race([run(), new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('原生隔离验收超时')), 45000); })]);
  } finally {
    clearTimeout(timer);
    release();
    try { await service.closeAll(); }
    finally { model.closeAllConnections(); model.close(); fs.rmSync(root, { recursive: true, force: true }); }
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
