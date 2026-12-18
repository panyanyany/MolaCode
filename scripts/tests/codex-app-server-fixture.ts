import { EventEmitter } from 'node:events';

/** 协议测试共享的子进程替身，保留请求、回包和退出信号供断言。 */
export class FakeProcess extends EventEmitter {
  pid = 4321;
  exitCode = null;
  requests: any[] = [];
  turnCount = 0;
  killSignals: string[] = [];
  steerError: { code?: string; message: string } | null = null;
  injectError: { code?: number; message: string } | null = null;
  notifyThreadStarted = false;
  stdin = {
    write: (raw: string) => {
      const message = JSON.parse(raw);
      this.requests.push(message);
      queueMicrotask(() => this.respond(message));
      return true;
    },
  };
  stdout = new EventEmitter();
  stderr = new EventEmitter();

  respond(message: any): void {
    if (message.method === 'config/read') {
      this.emitLine({ id: message.id, result: { config: { model: 'fixture-default-model' } } });
      return;
    }
    if (message.method === 'initialize') {
      this.emitLine({ jsonrpc: '2.0', id: message.id, result: { userAgent: 'fake' } });
      return;
    }
    if (message.method === 'thread/start') {
      if (this.notifyThreadStarted) this.emitLine({ method: 'thread/started', params: { thread: { id: 'thread-1' } } });
      this.emitLine({ jsonrpc: '2.0', id: message.id, result: { thread: { id: 'thread-1' } } });
      return;
    }
    if (message.method === 'thread/resume') {
      this.emitLine({ jsonrpc: '2.0', id: message.id, result: { thread: { id: message.params.threadId } } });
      return;
    }
    if (message.method === 'thread/inject_items') {
      if (this.injectError) this.emitLine({ jsonrpc: '2.0', id: message.id, error: this.injectError });
      else this.emitLine({ jsonrpc: '2.0', id: message.id, result: {} });
      return;
    }
    if (message.method === 'turn/start') {
      this.turnCount += 1;
      const turnId = `turn-${this.turnCount}`;
      this.emitLine({ jsonrpc: '2.0', id: message.id, result: { turn: { id: turnId } } });
      this.emitLine({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: turnId } } });
      return;
    }
    if (message.method === 'turn/steer') {
      if (this.steerError) {
        this.emitLine({ jsonrpc: '2.0', id: message.id, error: this.steerError });
        return;
      }
      this.emitLine({ jsonrpc: '2.0', id: message.id, result: { turnId: message.params.expectedTurnId } });
    }
  }

  emitLine(message: any): void {
    this.stdout.emit('data', `${JSON.stringify(message)}\n`);
  }

  kill(signal?: string): void {
    this.killSignals.push(signal || '');
  }
}
