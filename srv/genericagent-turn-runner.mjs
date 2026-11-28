#!/usr/bin/env node
import { spawn } from 'node:child_process';
import process from 'node:process';

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

function writeJson(proc, message) {
  proc.stdin.write(`${JSON.stringify(message)}\n`);
}

function parseLine(line) {
  const text = String(line || '').trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function contentPrompt(text) {
  return [{ type: 'text', text: String(text || '') }];
}

const rawInput = await readStdin();
let input;
try {
  input = JSON.parse(rawInput || '{}');
} catch (error) {
  console.error(`Invalid GenericAgent runner input: ${error?.message || error}`);
  process.exit(2);
}

const cwd = String(input.cwd || process.cwd());
const prompt = String(input.prompt || '');
const runtimeId = String(input.runtimeId || '').trim();
const bridgePath = String(process.env.GENERICAGENT_BRIDGE_PATH || './GenericAgent/frontends/genericagent_acp_bridge.py');
const python = String(process.env.GENERICAGENT_PYTHON || 'python3');

const bridge = spawn(python, [bridgePath], {
  cwd,
  env: { ...process.env, GA_PROJECT_ROOT: cwd },
  stdio: ['pipe', 'pipe', 'pipe'],
});

bridge.stderr.pipe(process.stderr);

let buffer = '';
let initialized = false;
let sessionReady = false;
let promptSent = false;
let promptDone = false;
let hadError = false;
let activeSessionId = runtimeId || '';

function sendPromptIfReady() {
  if (!sessionReady || promptSent || !activeSessionId) return;
  promptSent = true;
  writeJson(bridge, {
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: activeSessionId, prompt: contentPrompt(prompt) },
  });
}

function createSession() {
  writeJson(bridge, { jsonrpc: '2.0', id: 4, method: 'session/new', params: { cwd } });
}

function handleMessage(message) {
  if (!message) return;

  if (message.id === 2 && message.error) {
    createSession();
    return;
  }

  process.stdout.write(`${JSON.stringify(message)}\n`);
  if (message.error) hadError = true;

  if (message.id === 1 && !initialized) {
    initialized = true;
    if (runtimeId) {
      writeJson(bridge, { jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: runtimeId, cwd } });
    } else {
      createSession();
    }
    return;
  }

  if (message.id === 2) {
    if (message.result?.sessionId) {
      activeSessionId = String(message.result.sessionId);
      sessionReady = true;
      sendPromptIfReady();
      return;
    }
  }

  if (message.id === 4 && message.result?.sessionId) {
    activeSessionId = String(message.result.sessionId);
    sessionReady = true;
    sendPromptIfReady();
    return;
  }

  if (message.id === 4 && message.error) {
    promptDone = true;
    bridge.stdin.end();
    return;
  }

  if (message.id === 3 && (message.result || message.error)) {
    promptDone = true;
    bridge.stdin.end();
  }
}

bridge.stdout.setEncoding('utf8');
bridge.stdout.on('data', (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf('\n');
  while (index >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    handleMessage(parseLine(line));
    index = buffer.indexOf('\n');
  }
});

bridge.on('error', (error) => {
  console.error(`GenericAgent bridge spawn failed: ${error?.message || error}`);
  process.exitCode = 1;
});

bridge.on('close', (code, signal) => {
  if (buffer.trim()) handleMessage(parseLine(buffer));
  if (hadError) process.exitCode = code || 1;
  else if (!promptDone && code !== 0) process.exitCode = code || 1;
  else process.exitCode = 0;
});

writeJson(bridge, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });

