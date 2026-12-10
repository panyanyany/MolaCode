// 显式登记一次性续接；登记成功后再执行 pnpm daemon restart。
import { resolveRuntimeDirs } from '../srv/runtime-paths';
import { registerRestartResume } from '../srv/restart-resume';
import { createSessionSqliteStore, isValidSessionId } from '../srv/session-sqlite-store';
import { ROOT_DIR } from './dev-process';

const [sessionId, text] = process.argv.slice(2);
if (!sessionId || !isValidSessionId(sessionId) || !text) {
  throw new Error('用法：pnpm restart:prepare <sessionId> <续接指令>（目录配置需与服务一致）');
}
const { configDir, sessionsDir } = resolveRuntimeDirs(ROOT_DIR, process.env);
// CLI 跨进程只读加载完整会话（registerRestartResume 需要基于 messages 计算 userVersion），
// 避免与运行中服务争抢 SQLite 写锁，也不能用仅含元数据的 getSessionMeta 导致 userVersion 退化成空数组哈希。
const store = createSessionSqliteStore({ sessionsDir, readOnly: true });
try {
  const session = store.loadSession(sessionId);
  if (!session || session.id !== sessionId) throw new Error('会话不存在或身份不匹配');
  console.log(JSON.stringify(registerRestartResume(configDir, session, text)));
} finally {
  store.close();
}
