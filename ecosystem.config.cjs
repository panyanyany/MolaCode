const path = require('node:path');

const rootDir = __dirname;
const tsxCli = path.join(rootDir, 'node_modules/tsx/dist/cli.mjs');

module.exports = {
  apps: [
    {
      name: 'webcoding-server',
      cwd: rootDir,
      script: tsxCli,
      interpreter: process.execPath,
      args: 'server.ts',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      restart_delay: 3000,
      min_uptime: 5000,
      max_restarts: 10,
      max_memory_restart: '512M',
      kill_timeout: 15000,
      listen_timeout: 10000,
      wait_ready: false,
      env: {
        NODE_ENV: 'production',
        PORT: 8002,
        CC_WEB_CONFIG_DIR: './config-ts',
        CC_WEB_SESSIONS_DIR: './sessions-ts',
        CC_WEB_LOGS_DIR: './logs-ts',
      },
      out_file: './logs-ts/pm2-server-out.log',
      error_file: './logs-ts/pm2-server-error.log',
      time: true,
    },
  ],
};
