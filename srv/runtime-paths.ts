// 运行时目录与存储路径的边界归一。
// 外部注入的 CC_WEB_*_DIR 允许是相对路径，服务进程内消费时恰好因 cwd 等于仓库根目录而“碰巧可用”；
// 但一旦交给在不同 cwd 下启动的子进程（如 opencode --dir/--file），相对路径就会按错误目录解析。
// 统一在装配边界用 path.resolve 收敛为绝对路径，后续代码即可信任其绝对值。

import path from 'node:path';

export type RuntimeDirEnv = {
  CC_WEB_CONFIG_DIR?: string;
  CC_WEB_SESSIONS_DIR?: string;
  CC_WEB_LOGS_DIR?: string;
  CC_WEB_PUBLIC_DIR?: string;
};

/** 把四个运行目录配置归一为绝对路径；缺失时回退到 rootDir 下的默认目录。 */
export function resolveRuntimeDirs(rootDir: string, env: RuntimeDirEnv = {}) {
  return {
    configDir: path.resolve(rootDir, env.CC_WEB_CONFIG_DIR || 'config-ts'),
    sessionsDir: path.resolve(rootDir, env.CC_WEB_SESSIONS_DIR || 'sessions-ts'),
    logsDir: path.resolve(rootDir, env.CC_WEB_LOGS_DIR || 'logs-ts'),
    publicDir: path.resolve(rootDir, env.CC_WEB_PUBLIC_DIR || 'public'),
  };
}

/** 磁盘上存量记录可能保存相对路径（历史上以仓库根为基准）；消费前统一归一，绝对路径原样保留。
 *  契约：这些路径允许「相对或绝对」两种格式，读取方必须经本函数归一，不得直读原值。 */
export function resolveStoredPath(rootDir: string, storedPath: string): string {
  return path.isAbsolute(storedPath) ? storedPath : path.resolve(rootDir, storedPath);
}
