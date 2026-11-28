#!/usr/bin/env node
import process from 'node:process';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveHermesEnv } from './hermes/env.mjs';
import { HermesGatewayClient } from './hermes/gateway-client.mjs';
import { normalizeGatewayEvent, runnerComplete, runnerError, runnerSession } from './hermes/event-normalizer.mjs';

const TURN_TIMEOUT_MS = Math.max(30000, Number(process.env.HERMES_TURN_TIMEOUT_MS || 600000));

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

function emit(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function parseInput(raw) {
  try { return JSON.parse(raw || '{}'); }
  catch (error) { throw new Error(`Invalid Hermes runner input: ${error?.message || error}`); }
}

function resolveHermesHome(env = process.env) {
  const configured = String(env.HERMES_HOME || '').trim();
  if (configured) return configured;
  const home = String(env.HOME || env.USERPROFILE || '').trim();
  return home ? join(home, '.hermes') : '';
}

async function findLatestPersistentSessionId(env = process.env) {
  const hermesHome = resolveHermesHome(env);
  if (!hermesHome) return '';
  const sessionsDir = join(hermesHome, 'sessions');
  let files;
  try { files = await readdir(sessionsDir); }
  catch { return ''; }
  let latest = null;
  for (const file of files) {
    const match = /^session_(.+)\.json$/.exec(file);
    if (!match) continue;
    try {
      const fileStat = await stat(join(sessionsDir, file));
      if (!latest || fileStat.mtimeMs > latest.mtimeMs) latest = { id: match[1], mtimeMs: fileStat.mtimeMs };
    } catch {}
  }
  return latest?.id || '';
}

let gateway = null;

try {
  const input = parseInput(await readStdin());
  const cwd = String(input.cwd || process.cwd());
  const prompt = String(input.prompt || '');
  const runtimeId = String(input.runtimeId || '').trim();
  const cols = Number.isFinite(Number(input.cols)) ? Number(input.cols) : 80;
  const hermesEnv = resolveHermesEnv({ ...input, cwd }, process.env);

  let completeTurn;
  const turnDone = new Promise((resolve) => { completeTurn = resolve; });
  const turnTimeout = setTimeout(() => {
    emit(runnerError('Hermes turn timed out', { timeoutMs: TURN_TIMEOUT_MS }));
    completeTurn();
    process.exitCode = 1;
  }, TURN_TIMEOUT_MS);
  turnTimeout.unref?.();
  gateway = new HermesGatewayClient({ ...hermesEnv, cwd });
  gateway.on('stderr', (line) => emit({ type: 'hermes_stderr', line }));
  gateway.on('event', (gatewayEvent) => {
    const runnerEvent = normalizeGatewayEvent(gatewayEvent);
    if (runnerEvent) emit(runnerEvent);
    if (gatewayEvent?.type === 'message.complete') {
      emit(runnerComplete(gatewayEvent.payload || {}));
      completeTurn();
    }
    if (gatewayEvent?.type === 'error') completeTurn();
  });
  gateway.on('close', () => completeTurn());
  gateway.start();

  let session;
  let resumed = false;
  let gatewaySessionId = '';
  if (runtimeId) {
    try {
      session = await gateway.request('session.resume', { session_id: runtimeId, cols });
      resumed = true;
    } catch (error) {
      // 中文注释：Hermes 原生会话可能被清理或不可恢复；此时新建会话比拼接旧历史更安全，避免伪造上下文。
      emit({ type: 'hermes_resume_failed', runtimeId, message: error?.message || String(error) });
    }
  }
  if (!session?.session_id) session = await gateway.request('session.create', { cols });
  gatewaySessionId = String(session.session_id || '');
  emit(runnerSession(gatewaySessionId, session.info || {}, resumed));

  await gateway.request('prompt.submit', { session_id: gatewaySessionId, text: prompt });
  await turnDone;
  const persistentSessionId = resumed ? runtimeId : await findLatestPersistentSessionId(hermesEnv.env);
  if (persistentSessionId && persistentSessionId !== gatewaySessionId) {
    emit({ type: 'hermes_session_persisted', sessionId: persistentSessionId, gatewaySessionId, resumed });
  }
  clearTimeout(turnTimeout);
} catch (error) {
  emit(runnerError(error?.message || String(error), { stderrTail: gateway?.stderrTail?.join('\n') || '' }));
  process.exitCode = 1;
} finally {
  gateway?.close();
}
