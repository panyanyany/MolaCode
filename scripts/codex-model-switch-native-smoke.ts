import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createCodexAppServerManager } from '../srv/codex-app-server';
import { assertModelRejection, runModelSmokeWithCleanup } from './codex-model-switch-smoke-support';

/** 隔离真实模型切换；证据来自原生 turn_context，不信任气泡标签或模型自述。 */
async function main() {
  const argument = (key: string) => process.argv.find(value => value.startsWith(`--${key}=`))?.slice(key.length + 3);
  const from = argument('from'), to = argument('to');
  const defaultModel = argument('default');
  const expectRejection = process.argv.includes('--expect-rejection');
  if (!from || !to) throw new Error('请指定 --from=模型 --to=模型');
  const cwd = await mkdtemp(path.join(tmpdir(), 'codex-model-switch-'));
  const session = { id: `model-smoke-${randomUUID()}`, cwd, model: from, permissionMode: 'default', codexThreadId: '' };
  const children = new Set<ChildProcessWithoutNullStreams>(), groups = new Set<number>();
  const completed = new Map<string, any>(), failures: Error[] = [], requests: any[] = [];
  let rolloutPath = '';
  const manager = createCodexAppServerManager({
    spawnProcess(command: string, args: string[], options: any) {
      const child = spawn(command, args, { ...options, detached: true }) as ChildProcessWithoutNullStreams;
      children.add(child); if (child.pid) groups.add(child.pid);
      child.once('close', () => children.delete(child));
      let buffer = '';
      child.stdout.on('data', chunk => {
        buffer += chunk.toString();
        while (buffer.includes('\n')) {
          const end = buffer.indexOf('\n'), line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          if (!line.trim()) continue;
          const message = JSON.parse(line);
          if (message.result?.thread?.path) rolloutPath = message.result.thread.path;
        }
      });
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = ((chunk: any, ...rest: any[]) => {
        const message = JSON.parse(String(chunk));
        if (message.method) requests.push({ method: message.method, threadId: message.params?.threadId, model: message.params?.model });
        return write(chunk, ...rest);
      }) as typeof child.stdin.write;
      return child;
    },
    onTurnCompleted: (_state: any, event: any) => completed.set(event.turn_id, event),
    onProcessError: (_state: any, error: Error) => failures.push(error),
  });
  await runModelSmokeWithCleanup(async () => {
    for (const [index, model] of [from, to, ''].entries()) {
      // 第三轮跨进程恢复并返回默认，线程身份与第一轮保持一致。
      if (index === 2) await manager.closeAndWait(session.id);
      session.model = model;
      const runtimeSpec = defaultModel ? { appServerArgs: ['app-server', '--listen', 'stdio://', '-c', `model=${JSON.stringify(defaultModel)}`] } : {};
      const turnId = await manager.startTurn(session, runtimeSpec, 'Reply with OK only. Do not use tools or modify files.', `smoke-${randomUUID()}`);
      const threadId = manager.getState(session.id).threadId;
      if (session.codexThreadId) assert.equal(threadId, session.codexThreadId);
      session.codexThreadId = threadId;
      const deadline = Date.now() + 90_000;
      while (!completed.has(turnId) && !failures.length && Date.now() < deadline) await delay(100);
      if (failures.length) throw failures[0];
      const outcome = completed.get(turnId);
      if (outcome?.status !== 'completed') {
        console.log(JSON.stringify({ stage: 'turn-failed', selection: model || 'default', status: outcome?.status,
          error: outcome?.error?.message || '未收到正常完成回执' }));
      }
      if (index === 1 && expectRejection) {
        assertModelRejection(outcome);
        const turns = requests.filter(value => value.method === 'turn/start');
        assert.equal(turns.length, 2); assert.equal(turns[1].model, to);
        console.log(JSON.stringify({ stage: 'rejection-passed', noFallback: true, sameThread: true }));
        return;
      }
      assert.equal(outcome?.status, 'completed', '原生回合未正常完成');
      assert.ok(rolloutPath, '缺少原生rollout路径，不能用请求值代替验证');
      const contexts = (await readFile(rolloutPath, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
        .filter(record => record.type === 'turn_context' && record.payload?.turn_id === turnId);
      assert.ok(contexts.length, '缺少本轮原生模型记录');
      const request = requests.filter(value => value.method === 'turn/start').at(-1);
      assert.ok(request.model, '默认模型也必须解析成明确型号');
      for (const context of contexts) assert.equal(context.payload.model, request.model);
      console.log(JSON.stringify({ stage: 'turn-verified', index, selection: model || 'default',
        requestedModel: request.model, nativeModel: contexts.at(-1).payload.model, sameThread: true }));
    }
    assert.equal(requests.filter(value => value.method === 'thread/start').length, 1);
    assert.equal(requests.filter(value => value.method === 'thread/resume').length, 1);
    console.log(JSON.stringify({ stage: 'passed', turns: 3, sameThread: true, resumedDefault: true }));
  }, async () => {
    const errors: unknown[] = [];
    try {
      await manager.closeAndWait(session.id);
      if (session.codexThreadId) await manager.deleteThreads(session, [session.codexThreadId]);
    } catch (error) { errors.push(error); }
    manager.closeAll();
    for (const pid of groups) try { process.kill(-pid, 'SIGTERM'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') errors.push(error);
    }
    for (const child of children) child.kill('SIGKILL');
    await rm(cwd, { recursive: true, force: true });
    console.log(JSON.stringify({ stage: 'cleanup', remainingChildren: children.size, errors: errors.length }));
    if (errors.length) throw new AggregateError(errors, '隔离原生测试清理失败');
  });
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
