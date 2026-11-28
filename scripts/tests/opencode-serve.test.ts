import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

for (const action of ['eof', 'signal']) test(`OpenCode 监护在 ${action} 后回收原生子进程`, { skip: process.platform === 'win32', timeout: 10000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-watchdog-'));
  const native = path.join(dir, 'native.cjs');
  // 模拟不响应 SIGTERM 的服务，必须走升级回收，避免后端异常退出后留下任务。
  fs.writeFileSync(native, '#!/usr/bin/env node\nconsole.log(process.pid);process.on("SIGTERM",()=>{});setInterval(()=>{},1000);\n', { mode: 0o755 });
  const wrapper = spawn(process.execPath, [fileURLToPath(new URL('../../srv/opencode-serve.cjs', import.meta.url)), native, 'direct'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = once(wrapper, 'exit');
  let pid = 0;
  t.after(() => {
    wrapper.kill('SIGKILL');
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出无需重复清理。 */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const [chunk] = await once(wrapper.stdout!, 'data');
  pid = Number(String(chunk).trim());
  assert.ok(pid > 0);
  if (action === 'eof') wrapper.stdin!.end(); else wrapper.kill('SIGTERM');
  const [code] = await closed;
  assert.equal(code, 0);
  assert.throws(() => process.kill(pid, 0), (error: any) => error.code === 'ESRCH');
});

for (const transport of ['direct', 'shell']) test(`OpenCode ${transport} 启动回收整棵进程树`, { timeout: 10000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-tree-'));
  const native = path.join(dir, 'native.cjs');
  const descendant = path.join(dir, 'descendant.cjs');
  // 孙进程拒绝温和退出；必须由进程组或 taskkill /T 真正终止。
  fs.writeFileSync(descendant, 'process.on("SIGTERM",()=>{});process.send("ready");setInterval(()=>{},1000);');
  fs.writeFileSync(native, `#!/usr/bin/env node\nconst {fork}=require('node:child_process');const child=fork(${JSON.stringify(descendant)},[],{stdio:['ignore','ignore','ignore','ipc']});child.once('message',()=>console.log(JSON.stringify([process.pid,child.pid])));setInterval(()=>{},1000);`, { mode: 0o755 });
  let command = native;
  let mode = transport;
  if (process.platform === 'win32') {
    command = path.join(dir, 'native.cmd');
    fs.writeFileSync(command, `@"${process.execPath}" "${native}"\r\n`);
    mode = 'shell';
  }
  const wrapper = spawn(process.execPath, [fileURLToPath(new URL('../../srv/opencode-serve.cjs', import.meta.url)), command, mode], { stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = once(wrapper, 'exit');
  let pids: number[] = [];
  t.after(() => {
    wrapper.kill('SIGKILL');
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出。 */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const [chunk] = await once(wrapper.stdout!, 'data');
  pids = JSON.parse(String(chunk).trim());
  wrapper.stdin!.end();
  assert.equal((await closed)[0], 0);
  for (const pid of pids) {
    if (process.platform === 'win32') {
      assert.throws(() => process.kill(pid, 0));
    } else {
      // 容器 PID 1 可能延迟收割孤儿僵尸；Z 已不可执行，不能误判为存活任务。
      const { execFileSync } = await import('node:child_process');
      let state = '';
      try { state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim(); }
      catch (error) { if ((error as { status?: number }).status !== 1) throw error; }
      assert.ok(!state || state.startsWith('Z'), `任务 ${pid} 仍在运行: ${state}`);
    }
  }
});
