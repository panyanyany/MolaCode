#!/usr/bin/env node

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { runRuntimeActivityRegressionCase } = require('./regression-runtime-activity-case');

const REPO_DIR = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(REPO_DIR, 'server.ts');
const MOCK_CLAUDE = path.join(REPO_DIR, 'scripts', 'mock-claude.js');
const MOCK_CODEX = path.join(REPO_DIR, 'scripts', 'mock-codex.js');
const MOCK_OPENCODE = path.join(REPO_DIR, 'scripts', 'mock-opencode.js');
const WS_CONNECT_TIMEOUT_MS = 10000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function mkdirp(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function probePort(port, host = '127.0.0.1', timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function waitForPort(port, timeoutMs = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await probePort(port)) return;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for port ${port}`);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function ensureMessageWaiters(ws) {
  if (!ws.__ccMessageWaiters) ws.__ccMessageWaiters = new Set();
  return ws.__ccMessageWaiters;
}

function ensureConsumedMessageIndexes(ws) {
  if (!ws.__ccConsumedMessageIndexes) ws.__ccConsumedMessageIndexes = new Set();
  return ws.__ccConsumedMessageIndexes;
}

function notifyMessageWaiters(ws, msg, msgIndex) {
  const waiters = ensureMessageWaiters(ws);
  for (const waiter of Array.from(waiters)) {
    let matched = false;
    try {
      matched = !!waiter.predicate(msg);
    } catch (error) {
      waiters.delete(waiter);
      waiter.reject(error);
      continue;
    }
    if (!matched) continue;
    waiters.delete(waiter);
    waiter.resolve(msg, msgIndex);
  }
}

function rejectMessageWaiters(ws, error) {
  const waiters = ensureMessageWaiters(ws);
  for (const waiter of Array.from(waiters)) {
    waiters.delete(waiter);
    waiter.reject(error);
  }
}

function nextMessage(messages, ws, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const consumedIndexes = ensureConsumedMessageIndexes(ws);
    for (let i = 0; i < messages.length; i += 1) {
      if (consumedIndexes.has(i)) continue;
      if (!predicate(messages[i])) continue;
      consumedIndexes.add(i);
      resolve(messages[i]);
      return;
    }
    const waiters = ensureMessageWaiters(ws);
    let timeout = null;
    const waiter = {
      predicate,
      resolve: (msg, msgIndex) => {
        if (timeout) clearTimeout(timeout);
        if (Number.isInteger(msgIndex)) consumedIndexes.add(msgIndex);
        resolve(msg);
      },
      reject: (error) => {
        if (timeout) clearTimeout(timeout);
        reject(error);
      },
    };
    waiters.add(waiter);
    timeout = setTimeout(() => {
      waiters.delete(waiter);
      const tailTypes = messages.slice(-12).map((msg) => msg && msg.type).filter(Boolean).join(', ');
      reject(new Error(`Timed out waiting for expected WebSocket message tail=[${tailTypes}]`));
    }, timeoutMs);
  });
}

function typeMatcher(type, predicate = null) {
  return (msg) => msg.type === type && (!predicate || predicate(msg));
}

function wsSendJson(ws, payload) {
  ws.send(JSON.stringify(payload));
}

function buildAgentMessagePayload({ text, sessionId, mode, agent, attachments }) {
  return {
    type: 'message',
    text,
    sessionId,
    mode,
    agent,
    ...(attachments ? { attachments } : {}),
  };
}

function createScenarioClient(messages, ws) {
  return {
    send(payload) {
      wsSendJson(ws, payload);
    },
    waitForType(type, predicate = null, timeoutMs) {
      return nextMessage(messages, ws, typeMatcher(type, predicate), timeoutMs);
    },
    async sendAndWaitType(payload, type, predicate = null, timeoutMs) {
      wsSendJson(ws, payload);
      return nextMessage(messages, ws, typeMatcher(type, predicate), timeoutMs);
    },
  };
}

function connectWsOnce(port, password, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const messages = [];
    ensureMessageWaiters(ws);
    ensureConsumedMessageIndexes(ws);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.terminate(); } catch {}
      reject(new Error('Timed out waiting for WebSocket auth_result'));
    }, timeoutMs);
    const done = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'auth', password }));
    });
    ws.on('message', (buf) => {
      let msg;
      try {
        msg = JSON.parse(String(buf));
      } catch (error) {
        done(() => reject(error));
        return;
      }
      messages.push(msg);
      notifyMessageWaiters(ws, msg, messages.length - 1);
      if (msg.type === 'auth_result' && msg.success) done(() => resolve({ ws, messages, token: msg.token }));
      if (msg.type === 'auth_result' && !msg.success) done(() => reject(new Error('Auth failed')));
    });
    ws.on('error', (error) => {
      rejectMessageWaiters(ws, error);
      done(() => reject(error));
    });
    ws.on('close', () => {
      rejectMessageWaiters(ws, new Error('WebSocket closed'));
      if (!settled) done(() => reject(new Error('WebSocket closed before auth_result')));
    });
  });
}

async function connectWs(port, password, timeoutMs = WS_CONNECT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    const remaining = Math.max(300, deadline - Date.now());
    try {
      return await connectWsOnce(port, password, Math.min(3000, remaining));
    } catch (error) {
      lastError = error;
      await sleep(120);
    }
  }
  throw lastError || new Error('Timed out waiting for WebSocket auth_result');
}

async function closeWs(ws, timeoutMs = 800) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    ws.once('close', () => {
      clearTimeout(timer);
      finish();
    });
    try {
      if (ws.readyState === WebSocket.CLOSING) return;
      ws.close();
    } catch {
      clearTimeout(timer);
      finish();
    }
  });
}

async function withAuthedClient(port, password, fn) {
  const { ws, messages, token } = await connectWs(port, password, WS_CONNECT_TIMEOUT_MS);
  const client = createScenarioClient(messages, ws);
  await client.waitForType('session_list');
  try {
    return await fn({ client, messages, token, ws });
  } finally {
    await closeWs(ws);
  }
}

async function startServer(env) {
  const child = spawn('pnpm', ['exec', 'tsx', SERVER_PATH], {
    cwd: REPO_DIR,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  await waitForPort(env.PORT, 10000);
  return { child, stdout: () => stdout, stderr: () => stderr };
}

async function stopServer(handle) {
  const child = handle?.child || handle;
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGTERM'); } catch {}
    await sleep(1200);
  }
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL'); } catch {}
    await sleep(800);
  }
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-runtime-activity-'));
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
    await runRuntimeActivityRegressionCase(
      { port, password, sessionsDir, logsDir, tempRoot },
      { assert, buildAgentMessagePayload, withAuthedClient },
    );
    console.log('ok - runtime activity regression');
  } catch (error) {
    const stdoutTail = serverHandle.stdout().slice(-1200);
    const stderrTail = serverHandle.stderr().slice(-1200);
    const extra = `${stdoutTail ? `\n--- server stdout tail ---\n${stdoutTail}` : ''}${stderrTail ? `\n--- server stderr tail ---\n${stderrTail}` : ''}`;
    console.error(`not ok - runtime activity regression\n${error.stack || error.message}${extra}`);
    process.exitCode = 1;
  } finally {
    await stopServer(serverHandle);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  REPO_DIR,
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
};
