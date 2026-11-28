const { spawnSync } = require('node:child_process');

/** POSIX 要配合 detached 启动；Windows 使用系统 taskkill 覆盖 shell 和孙进程。 */
function signalProcessTree(pid, signal) {
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return; throw error; }
      throw new Error(`taskkill failed (${result.status}): ${result.stderr}`);
    }
    return;
  }
  try { process.kill(-pid, signal); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}
module.exports = { signalProcessTree };
