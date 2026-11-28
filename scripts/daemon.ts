// pnpm daemon 入口（替代旧 start-daemon.sh）：将生产服务管理统一转发给 PM2。
// start 时若应用已存在则 restart --update-env，否则从 ecosystem.config.cjs 启动。
import {
  buildDaemonManagedActionArgs,
  buildDaemonStartArgs,
  buildPm2Command,
  normalizeDaemonAction,
  pm2AppExists,
  ROOT_DIR,
  runCommandToCompletion,
} from './dev-process';

async function main(): Promise<void> {
  const { action, error } = normalizeDaemonAction(process.argv[2]);

  if (error) {
    console.error(error);
    process.exit(2);
  }

  const pm2Args = action === 'start'
    ? buildDaemonStartArgs(pm2AppExists(ROOT_DIR))
    : buildDaemonManagedActionArgs(action);
  const code = await runCommandToCompletion(buildPm2Command(pm2Args, ROOT_DIR));
  process.exitCode = code;
}

void main();
