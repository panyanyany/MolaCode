// 原生服务的父进程监护：EOF/停止信号必须回收整棵任务树后才允许退出。
const { spawn } = require('node:child_process');
const { signalProcessTree } = require('./process-tree.cjs');
const child = spawn(process.argv[2], ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
  env: process.env, cwd: process.cwd(), shell: process.argv[3] === 'shell',
  detached: process.platform !== 'win32',
  stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true,
});
let stopping = false;
let timer;

/** 错误示范：只 child.kill() 会留下 shell 的孙进程，监护退出不代表任务已退出。 */
function signalTree(signal) {
  if (!child.pid) return;
  signalProcessTree(child.pid, signal);
}

/** 子进程退出后仍清理进程组，防止不响应 SIGTERM 的后代脱离监护。 */
function finish(code) {
  clearTimeout(timer);
  try { signalTree('SIGKILL'); }
  catch (error) { console.error(error.stack); process.exit(1); }
  process.exit(code);
}

/** EOF 表示网页后端已消失；正常停止和崩溃回收使用相同策略。 */
function stop() {
  if (stopping) return;
  stopping = true;
  try { signalTree('SIGTERM'); }
  catch (error) { console.error(error.stack); finish(1); return; }
  timer = setTimeout(() => {
    try { signalTree('SIGKILL'); }
    catch (error) { console.error(error.stack); finish(1); }
  }, 1200);
}
child.once('error', error => { console.error(error.stack); finish(1); });
child.once('exit', (code, signal) => finish(stopping ? 0 : code ?? (signal ? 1 : 0)));
process.stdin.resume();
process.stdin.once('end', stop);
process.stdin.once('error', stop);
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
