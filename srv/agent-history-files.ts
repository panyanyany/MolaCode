import { readdir, rm, readFile, lstat } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import type { SessionLike } from './process-runner-types';

/** 仅 ENOENT 表示幂等删除已完成，权限和磁盘错误必须保留原始堆栈。 */
async function directories(path: string) {
  try { return await readdir(path, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

/** Claude 的会话文件与同 ID 子代理目录位于 projects/<项目键>/；不匹配标题或路径前缀。 */
export async function deleteClaudeHistory(projectsRoot: string, ids: string[]): Promise<void> {
  for (const project of await directories(projectsRoot)) {
    if (!project.isDirectory()) continue;
    for (const id of ids) {
      await rm(join(projectsRoot, project.name, `${id}.jsonl`), { force: true });
      await rm(join(projectsRoot, project.name, id), { recursive: true, force: true });
    }
  }
}

/** GenericAgent 没有已接入的删除 RPC；按已记录的会话存储契约校验身份后，仅删除该 ID 目录。 */
export async function deleteGenericAgentHistory(session: SessionLike, ids: string[], env: NodeJS.ProcessEnv): Promise<void> {
  if (!session.cwd) throw new Error('GenericAgent 会话缺少项目目录，无法安全定位原生记录');
  const bridge = env.GENERICAGENT_BRIDGE_PATH || './GenericAgent/frontends/genericagent_acp_bridge.py';
  const projectTemp = join(session.cwd, '.ga-temp');
  const projectRoot = await lstat(projectTemp).catch(error => {
    if (error.code === 'ENOENT') return undefined; throw error;
  });
  const root = env.GA_TEMP_ROOT || (projectRoot ? projectTemp : join(dirname(dirname(bridge)), 'temp'));
  for (const id of ids) {
    const target = join(root, 'sessions', id);
    let info;
    try { info = await lstat(target); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('GenericAgent 原生记录目录身份无效');
    const meta = JSON.parse(await readFile(join(target, 'session.json'), 'utf8'));
    if (meta.sessionId !== id || typeof meta.projectRoot !== 'string' || resolve(meta.projectRoot) !== resolve(session.cwd)) {
      throw new Error('GenericAgent 原生记录与当前项目/会话不匹配，未删除');
    }
    await rm(target, { recursive: true });
  }
}
