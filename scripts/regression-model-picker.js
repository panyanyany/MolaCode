const fs = require('fs');
const path = require('path');

async function runModelPickerRegressionCase(ctx, helpers) {
  const {
    assert,
    buildAgentMessagePayload,
    findProcessLogLines,
    withAuthedClient,
  } = helpers;
  const {
    logsDir,
    password,
    port,
    sessionsDir,
  } = ctx;

  await withAuthedClient(port, password, async ({ client }) => {
    const session = await client.sendAndWaitType(
      { type: 'new_session', agent: 'claude', cwd: '/tmp/model-picker-space', mode: 'yolo' },
      'session_info',
      (msg) => msg.agent === 'claude' && msg.cwd === '/tmp/model-picker-space',
    );

    const explicitModel = 'claude-sonnet-4-6';
    client.send({ type: 'set_session_model', sessionId: session.sessionId, agent: 'claude', model: explicitModel });
    await client.waitForType('model_changed', (msg) => msg.sessionId === session.sessionId && msg.model === explicitModel);

    client.send(buildAgentMessagePayload({
      text: 'run with explicit session model',
      sessionId: session.sessionId,
      mode: 'yolo',
      agent: 'claude',
    }));
    await client.waitForType('done', (msg) => msg.sessionId === session.sessionId);

    client.send({ type: 'set_session_model', sessionId: session.sessionId, agent: 'claude', model: 'default' });
    await client.waitForType('model_changed', (msg) => msg.sessionId === session.sessionId && msg.model === '');

    client.send(buildAgentMessagePayload({
      text: 'run after resetting model to default',
      sessionId: session.sessionId,
      mode: 'yolo',
      agent: 'claude',
    }));
    await client.waitForType('done', (msg) => msg.sessionId === session.sessionId);

    const spawnLines = findProcessLogLines(logsDir, session.sessionId, 'process_spawn');
    assert(spawnLines.length >= 2, 'Session model picker regression should emit at least two spawn events');

    const firstSpawn = JSON.parse(spawnLines[0]);
    const secondSpawn = JSON.parse(spawnLines[1]);
    const firstArgs = String(firstSpawn.args || '');
    const secondArgs = String(secondSpawn.args || '');
    assert(firstArgs.includes(`--model ${explicitModel}`), 'set_session_model should affect the next Claude spawn args');
    assert(!secondArgs.includes('--model'), 'set_session_model default should clear explicit Claude model args');

    const storedSession = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${session.sessionId}.json`), 'utf8'));
    assert(storedSession.model === null, 'Session model should persist as null after resetting to default');
    const userMessages = Array.isArray(storedSession.messages) ? storedSession.messages.filter((message) => message?.role === 'user') : [];
    assert(!userMessages.some((message) => String(message?.content || '').startsWith('/model')), 'set_session_model should not inject /model command messages into chat history');
  });
}

module.exports = {
  runModelPickerRegressionCase,
};
