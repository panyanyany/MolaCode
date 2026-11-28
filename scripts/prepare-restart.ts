// 显式登记一次性续接；登记成功后再执行 pnpm daemon restart。
import fs from 'node:fs';
import path from 'node:path';
import { resolveRuntimeDirs } from '../srv/runtime-paths';
import { registerRestartResume } from '../srv/restart-resume';
import { ROOT_DIR } from './dev-process';

const [sessionId, text] = process.argv.slice(2);
if (!sessionId || !/^[a-zA-Z0-9_-]+$/.test(sessionId) || !text) {
  throw new Error('用法：pnpm restart:prepare <sessionId> <续接指令>（目录配置需与服务一致）');
}
const { configDir, sessionsDir } = resolveRuntimeDirs(ROOT_DIR, process.env);
const session = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sessionId}.json`), 'utf8'));
if (session.id !== sessionId) throw new Error('会话身份不匹配');
console.log(JSON.stringify(registerRestartResume(configDir, session, text)));
