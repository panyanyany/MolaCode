import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

const REQUEST_TIMEOUT_MS = 30_000;
const EXIT_GRACE_MS = 1_000;
const MAX_LINE_LENGTH = 32 * 1024 * 1024;

type RpcId = number | string;
type RpcRequest = {
  resolve: (value: unknown) => void;
  reject: (error: AgyAcpError) => void;
  timer: ReturnType<typeof setTimeout>;
};

export interface AgyAcpInitializeResult {
  protocolVersion: number;
  agentInfo?: { name: string; version?: string };
  agentCapabilities?: Record<string, unknown>;
  authMethods?: unknown[];
}

export interface AgyAcpOptions {
  cwd: string;
  command?: string;
  args?: string[];
  yolo?: boolean;
  timeoutMs?: number;
  onNotification?: (method: string, params: unknown) => void;
  onRequest?: (method: string, params: unknown) => unknown;
  onExit?: (error: AgyAcpError) => void;
}

export class AgyAcpError extends Error {
  constructor(message: string, readonly code?: string | number, readonly data?: unknown) {
    super(message);
    this.name = 'AgyAcpError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 一个客户端只持有一个原生进程，进程启动权限随实例固定。 */
export class AgyAcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly decoder = new StringDecoder('utf8');
  private readonly pending = new Map<number, RpcRequest>();
  private readonly closed: Promise<void>;
  private nextId = 0;
  private buffer = '';
  private failure?: AgyAcpError;
  private closing?: Promise<void>;

  constructor(private readonly options: AgyAcpOptions) {
    const args = [...(options.args ?? ['acp'])];
    if (options.yolo) args.push('--dangerously-skip-permissions');
    this.child = spawn(options.command ?? 'agy', args, { cwd: options.cwd, windowsHide: true });
    this.closed = new Promise(resolve => {
      this.child.once('close', (code, signal) => {
        this.fail(new AgyAcpError(`Antigravity ACP 进程已退出（${signal ?? code ?? 'unknown'}）`, 'PROCESS_EXIT'));
        resolve();
      });
    });
    this.child.once('error', (error: NodeJS.ErrnoException) => {
      this.fail(new AgyAcpError('Antigravity ACP 进程启动失败：' + error.message, error.code));
    });
    this.child.stdin.on('error', error => this.fail(new AgyAcpError('Antigravity ACP 输入流错误：' + error.message, 'IO_ERROR')));
    this.child.stdout.on('error', error => this.fail(new AgyAcpError('Antigravity ACP 输出流错误：' + error.message, 'IO_ERROR')));
    this.child.stdout.on('data', (chunk: Buffer) => this.consume(chunk));
    this.child.stderr.resume();
  }

  /** 与本机 CLI 协商 ACP v1，拒绝无法识别的握手结果。 */
  async initialize(params: Record<string, unknown> = {}): Promise<AgyAcpInitializeResult> {
    const result = await this.request<AgyAcpInitializeResult>('initialize', {
      clientCapabilities: {},
      ...params,
      protocolVersion: 1,
    });
    if (result?.protocolVersion !== 1) {
      const error = new AgyAcpError('Antigravity ACP 协议版本不受支持', 'PROTOCOL_ERROR');
      this.fail(error);
      throw error;
    }
    return result;
  }

  /** 以请求 ID 关联乱序响应，单个请求超时后忽略迟到响应。 */
  request<T = unknown>(method: string, params?: unknown, timeoutMs = this.options.timeoutMs ?? REQUEST_TIMEOUT_MS): Promise<T> {
    const dispatched = this.trySendRequest<T>(method, params, timeoutMs);
    if (dispatched.sent && 'promise' in dispatched) return dispatched.promise;
    return Promise.reject('error' in dispatched ? dispatched.error : new AgyAcpError('Antigravity ACP 请求发送失败', 'IO_ERROR'));
  }

  /** 发送请求并显式区分同步写入失败与长耗时异步响应，供实时追加确认是否真正写入 stdin。 */
  trySendRequest<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs = this.options.timeoutMs ?? REQUEST_TIMEOUT_MS,
  ): { sent: true; promise: Promise<T> } | { sent: false; error: Error } {
    if (this.failure) return { sent: false, error: this.failure };
    if (this.closing) return { sent: false, error: new AgyAcpError('Antigravity ACP 客户端正在关闭', 'CLIENT_CLOSED') };
    const id = ++this.nextId;
    let resolveFn!: (value: unknown) => void;
    let rejectFn!: (error: AgyAcpError) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolveFn = (value) => resolve(value as T);
      rejectFn = reject;
    });
    const timer = setTimeout(() => {
      this.pending.delete(id);
      rejectFn(new AgyAcpError(`Antigravity ACP 请求超时：${method}`, 'REQUEST_TIMEOUT'));
    }, timeoutMs);
    this.pending.set(id, { timer, resolve: resolveFn, reject: rejectFn });
    try {
      this.write({ id, method, params });
      return { sent: true, promise };
    } catch (error) {
      this.pending.delete(id);
      clearTimeout(timer);
      return { sent: false, error: error instanceof Error ? error : new Error(String(error)) };
    }
  }

  /** 发送无需等待回复的 ACP 通知。 */
  notify(method: string, params?: unknown): void {
    if (this.failure) throw this.failure;
    this.write({ method, params });
  }

  /** 判断原生连接是否仍可接收新的 JSON-RPC 请求（未退出且未开始关闭）。 */
  isHealthy(): boolean {
    return !this.failure && !this.closing;
  }

  /** 关闭时先拒绝在途请求，再有界等待进程退出。 */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = this.stop();
    this.fail(new AgyAcpError('Antigravity ACP 客户端已关闭', 'CLIENT_CLOSED'), false);
    return this.closing;
  }

  private async stop(): Promise<void> {
    this.child.stdin.end();
    this.child.kill();
    const forceExit = setTimeout(() => this.child.kill('SIGKILL'), EXIT_GRACE_MS);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.closed,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new AgyAcpError('等待 Antigravity ACP 退出超时', 'EXIT_TIMEOUT')), EXIT_GRACE_MS * 2);
        }),
      ]);
    } finally {
      clearTimeout(forceExit);
      clearTimeout(deadline);
    }
  }

  private write(message: Record<string, unknown>): void {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  /** 以完整行解码，保留分跨 stdout 数据块的 UTF-8 字符。 */
  private consume(chunk: Buffer): void {
    if (this.failure) return;
    this.buffer += this.decoder.write(chunk);
    let end = this.buffer.indexOf('\n');
    while (end !== -1 && end <= MAX_LINE_LENGTH && !this.failure) {
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      if (line) this.dispatch(line);
      end = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > MAX_LINE_LENGTH) {
      this.fail(new AgyAcpError('Antigravity ACP 消息超出大小限制', 'PROTOCOL_ERROR'));
    }
  }

  private dispatch(line: string): void {
    try {
      const message: unknown = JSON.parse(line);
      if (!isRecord(message) || message.jsonrpc !== '2.0') throw new Error('无效的 JSON-RPC 消息');
      const { id, method, params, result, error } = message;
      if (typeof method === 'string') {
        if (typeof id === 'number' || typeof id === 'string') {
          void this.reply(id, method, params);
        } else {
          this.options.onNotification?.(method, params);
        }
        return;
      }

      if (typeof id !== 'number') return;
      const request = this.pending.get(id);
      if (!request) return;
      clearTimeout(request.timer);
      this.pending.delete(id);

      if (isRecord(error) && typeof error.code === 'number' && typeof error.message === 'string') {
        request.reject(new AgyAcpError(error.message, error.code, error.data));
      } else if ('result' in message) {
        request.resolve(result);
      } else {
        request.reject(new AgyAcpError('Antigravity ACP JSON-RPC 响应缺少结果', 'PROTOCOL_ERROR'));
      }
    } catch {
      this.fail(new AgyAcpError('无法处理 Antigravity ACP JSON-RPC 消息', 'PROTOCOL_ERROR'));
    }
  }

  /** 由上层决定服务器请求的结果。未提供处理器时返回标准方法不存在错误。 */
  private async reply(id: RpcId, method: string, params: unknown): Promise<void> {
    try {
      if (!this.options.onRequest) throw new AgyAcpError('不支持的 Antigravity ACP 请求', -32601);
      const result = await this.options.onRequest(method, params);
      if (!this.failure) this.write({ id, result: result ?? null });
    } catch (error) {
      if (this.failure) return;
      const rpcError = error instanceof AgyAcpError && typeof error.code === 'number'
        ? { code: error.code, message: error.message }
        : { code: -32603, message: 'Antigravity ACP 请求处理失败' };
      this.write({ id, error: rpcError });
    }
  }

  /** 只传递第一次故障并清理待处理请求，避免进程错误和退出重复收尾。 */
  private fail(error: AgyAcpError, report = true): void {
    if (this.failure) return;
    this.failure = error;
    this.buffer = '';
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    if (report) {
      void this.close().catch(() => {});
      this.options.onExit?.(error);
    }
  }
}
