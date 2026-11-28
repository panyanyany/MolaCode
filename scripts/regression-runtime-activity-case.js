const fs = require('fs');
const os = require('os');
const path = require('path');

async function runRuntimeActivityRegressionCase(ctx, helpers) {
  const {
    assert,
    buildAgentMessagePayload,
    withAuthedClient,
  } = helpers;
  const {
    password,
    port,
  } = ctx;

  await withAuthedClient(port, password, async ({ client, messages }) => {
    const cwd = path.join(os.tmpdir(), 'webcoding-runtime-activity');
    fs.mkdirSync(cwd, { recursive: true });
    const session = await client.sendAndWaitType(
      { type: 'new_session', agent: 'opencode', cwd, mode: 'yolo' },
      'session_info',
      (msg) => msg.agent === 'opencode' && msg.cwd === cwd,
    );

    client.send(buildAgentMessagePayload({
      text: 'trigger runtime activity visibility',
      sessionId: session.sessionId,
      mode: 'yolo',
      agent: 'opencode',
    }));

    const activity = await client.waitForType(
      'runtime_activity',
      (msg) => msg.sessionId === session.sessionId && msg.agent === 'opencode',
      8000,
    );
    await client.waitForType('done', (msg) => msg.sessionId === session.sessionId, 8000);

    assert(activity.kind === 'background_task', 'Unknown OpenCode background event should normalize to background_task');
    assert(activity.status === 'running', 'OpenCode runtime activity should preserve running status');
    assert(!messages.some((msg) => msg.type === 'tool_start' && msg.toolUseId === 'bg-task-1'), 'Non-tool runtime activity must not emit tool_start');
    assert(messages.some((msg) => msg.type === 'text_delta' && msg.sessionId === session.sessionId), 'Existing OpenCode text flow should still work');
  });
}

module.exports = {
  runRuntimeActivityRegressionCase,
};
