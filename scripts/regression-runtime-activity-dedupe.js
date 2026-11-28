#!/usr/bin/env node

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  MOCK_CLAUDE,
  MOCK_CODEX,
  MOCK_OPENCODE,
  assert,
  buildAgentMessagePayload,
  getFreePort,
  mkdirp,
  startServer,
  stopServer,
  withAuthedClient,
} = require('./regression-runtime-activity');

async function runCodexToolRenderedDedupeCase(ctx) {
  const { port, password } = ctx;
  await withAuthedClient(port, password, async ({ client, messages }) => {
    const cwd = path.join(os.tmpdir(), 'webcoding-runtime-activity-dedupe-codex');
    mkdirp(cwd);

    const session = await client.sendAndWaitType(
      { type: 'new_session', agent: 'codex', cwd, mode: 'yolo' },
      'session_info',
      (msg) => msg.agent === 'codex' && msg.cwd === cwd,
    );

    client.send(buildAgentMessagePayload({
      text: 'pwd',
      sessionId: session.sessionId,
      mode: 'yolo',
      agent: 'codex',
    }));

    const toolStart = await client.waitForType(
      'tool_start',
      (msg) => msg.sessionId === session.sessionId && msg.kind === 'command_execution',
      8000,
    );
    await client.waitForType(
      'tool_end',
      (msg) => msg.sessionId === session.sessionId && msg.toolUseId === toolStart.toolUseId,
      8000,
    );
    await client.waitForType('done', (msg) => msg.sessionId === session.sessionId, 8000);

    assert(
      !messages.some((msg) => msg.type === 'runtime_activity' && msg.sessionId === session.sessionId),
      'Codex command_execution already renders as tool_call and must not also emit runtime_activity',
    );
  });
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-runtime-activity-dedupe-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  mkdirp(configDir);
  mkdirp(sessionsDir);
  mkdirp(logsDir);
  mkdirp(homeDir);

  const port = await getFreePort();
  const password = 'Regression!234';
  const serverEnv = {
    PORT: String(port),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
    OPENCODE_PATH: MOCK_OPENCODE,
  };

  const serverHandle = await startServer(serverEnv);
  try {
    await runCodexToolRenderedDedupeCase({ port, password, tempRoot, sessionsDir, logsDir });
    console.log('ok - runtime activity dedupe regression');
  } catch (error) {
    const stdoutTail = serverHandle.stdout().slice(-1200);
    const stderrTail = serverHandle.stderr().slice(-1200);
    const extra = `${stdoutTail ? `\n--- server stdout tail ---\n${stdoutTail}` : ''}${stderrTail ? `\n--- server stderr tail ---\n${stderrTail}` : ''}`;
    console.error(`not ok - runtime activity dedupe regression\n${error.stack || error.message}${extra}`);
    process.exitCode = 1;
  } finally {
    await stopServer(serverHandle);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
