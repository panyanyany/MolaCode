#!/usr/bin/env node

const crypto = require('crypto');

const args = process.argv.slice(2);

if (args[0] === 'serve') {
  require('./mock-opencode-service.js');
} else {
function getFlagValue(flag) {
  const index = args.indexOf(flag);
  if (index < 0) return '';
  return String(args[index + 1] || '');
}

function hasFlag(flag) {
  return args.includes(flag);
}

function getPromptText() {
  for (let index = args.length - 1; index >= 0; index -= 1) {
    const value = String(args[index] || '');
    if (!value || value.startsWith('--')) continue;
    if (index > 0 && args[index - 1] === '--file') continue;
    if (index > 0 && args[index - 1] === '--dir') continue;
    if (index > 0 && args[index - 1] === '--model') continue;
    if (index > 0 && args[index - 1] === '--session') continue;
    if (value === 'run' || value === 'json') continue;
    return value;
  }
  return '';
}

const providedSessionId = getFlagValue('--session').trim();
const model = getFlagValue('--model').trim();
const prompt = getPromptText();
const sessionID = providedSessionId || `opencode-${crypto.randomBytes(4).toString('hex')}`;

const events = [
  {
    type: 'background_task',
    sessionID,
    part: {
      id: 'bg-task-1',
      type: 'task',
      title: 'Inspecting delegated background task',
      status: 'running',
      metadata: {
        summary: 'Delegated worker launched by OpenCode mock',
      },
    },
  },
  {
    type: 'text',
    sessionID,
    part: {
      text: `mock opencode response${model ? ` via ${model}` : ''}${prompt ? ` for ${prompt}` : ''}`,
    },
  },
  {
    type: 'step_finish',
    sessionID,
    part: {
      tokens: { input: 12, cache: { read: 0 }, output: 6 },
      cost: 0,
    },
  },
];

for (const event of events) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

if (hasFlag('--continue') && !providedSessionId) {
  process.stderr.write('unexpected continue without session\n');
  process.exitCode = 1;
}

}
