import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';

export class HermesGatewayClient extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.proc = null;
    this.reqId = 0;
    this.pending = new Map();
    this.stderrTail = [];
  }

  start() {
    const { python, root, cwd, env } = this.options;
    this.proc = spawn(python, ['-m', 'tui_gateway.entry'], {
      cwd: root,
      env: { ...env, HERMES_CWD: cwd },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    createInterface({ input: this.proc.stdout }).on('line', (line) => this.handleLine(line));
    createInterface({ input: this.proc.stderr }).on('line', (line) => this.handleStderr(line));
    this.proc.on('error', (error) => this.rejectAll(error));
    this.proc.on('close', (code, signal) => {
      const error = new Error(`Hermes gateway exited${code === null ? '' : ` (${code})`}${signal ? ` ${signal}` : ''}`);
      this.rejectAll(error);
      this.emit('close', { code, signal, stderrTail: this.stderrTail.join('\n') });
    });
  }

  request(method, params = {}, timeoutMs = 120000) {
    if (!this.proc?.stdin || this.proc.killed) return Promise.reject(new Error('Hermes gateway not running'));
    const id = `h${++this.reqId}`;
    const payload = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Hermes request timeout: ${method}`));
      }, timeoutMs);
      timeout.unref?.();
      this.pending.set(id, { resolve, reject, timeout });
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  close() {
    try { this.proc?.stdin?.end(); } catch {}
    try { this.proc?.kill('SIGTERM'); } catch {}
  }

  handleLine(line) {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    if (frame?.method === 'event') {
      this.emit('event', frame.params || {});
      return;
    }
    const pending = this.pending.get(String(frame?.id || ''));
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.pending.delete(String(frame.id));
    if (frame.error) pending.reject(new Error(frame.error.message || 'Hermes request failed'));
    else pending.resolve(frame.result);
  }

  handleStderr(line) {
    const text = String(line || '').trim();
    if (!text) return;
    this.stderrTail.push(text);
    if (this.stderrTail.length > 40) this.stderrTail.shift();
    this.emit('stderr', text);
  }

  rejectAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
