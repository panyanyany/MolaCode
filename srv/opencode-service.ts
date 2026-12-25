import { spawn, type ChildProcess } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createParser } from 'eventsource-parser';
import type { LiveSteerOutcome, RuntimeEntryLike, SessionLike } from './process-runner-types';

/** HTTP 运行配置是唯一输入来源，不再同时维护已废弃的 run 参数。 */
export type OpenCodeRunSpec = {
  command: string; cwd: string; env: NodeJS.ProcessEnv; useShell?: boolean;
  mode?: string; resume?: boolean;
  opencodeInput: {
    text: string; attachments?: { path: string; mime?: string; filename?: string }[];
    runtimeId?: string | null; variant?: string | null; model?: string | null;
  };
};
export type OpenCodeDelivery = { fallback: false; clientMessageId: string };

export type ServiceDeps = {
  plog?: import('./process-runner-types').PlogFn;
  acceptanceTimeoutMs?: number;
  spawn?: typeof spawn;
  spawned?: (entry: RuntimeEntryLike) => void;
  emit: (entry: RuntimeEntryLike, event: Record<string, any>) => void;
  finish: (entry: RuntimeEntryLike, code: number, signal: string | null, error: string) => void;
};

let lastMessageTimestamp = 0n;
/** 保持原生消息 ID 的时间排序；同毫秒多次生成也不能让随机尾部决定消息顺序。 */
function createNativeMessageId(): string {
  const now = BigInt(Date.now()) * 4096n;
  lastMessageTimestamp = now > lastMessageTimestamp ? now : lastMessageTimestamp + 1n;
  return `msg_${lastMessageTimestamp.toString(16).padStart(12, '0')}${randomBytes(7).toString('hex')}`;
}

/** 每次业务运行独占原生服务；HTTP 负责投递，SSE 负责输出，结束后回收子进程。 */
export class OpenCodeService {
  private states = new Map<string, OpenCodeRun>();
  constructor(private deps: ServiceDeps) {}

  /** 在入口占位后启动受管任务，供初始化期间的停止和追加访问。 */
  start(session: SessionLike, spec: OpenCodeRunSpec, entry: RuntimeEntryLike, onStarted: () => void): void {
    const run = new OpenCodeRun(session, spec, entry, this.deps, () => {
      if (this.states.get(session.id) === run) this.states.delete(session.id);
    });
    this.states.set(session.id, run);
    entry.stopOpenCode = () => run.stop();
    entry.steerOpenCode = (text: string, id: string) => run.steer(text, id);
    entry.steerAdapter = {
      tryLiveSteer: ({ text, clientMessageId }) => run.tryLiveSteer(text, clientMessageId),
    };
    void run.start(onStarted).catch(error => run.fail(error));
  }

  /** 服务退出时同时停止原生任务，避免留下独立运行的 serve。 */
  async closeAll(): Promise<void> {
    const results = await Promise.allSettled([...this.states.values()].map(run => run.stop()));
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason);
    // 等待全部运行完成清理，不能因第一个失败就让后端提前退出。
    if (failures.length) throw Object.assign(new Error('OpenCode 服务关闭失败'), { causes: failures });
  }
}

class OpenCodeRun {
  private proc?: ChildProcess;
  private base = '';
  private nativeId = '';
  private controller = new AbortController();
  private auth = `Basic ${Buffer.from(`opencode:${randomBytes(24).toString('hex')}`).toString('base64')}`;
  private closed = false;
  private stopping = false;
  private finishing?: Promise<void>;
  private stopTask?: Promise<void>;
  private pending = 0;
  private idle = false;
  private submitted = false;
  private admission: Promise<unknown> = Promise.resolve();
  private deliveries = new Map<string, Promise<OpenCodeDelivery>>();
  private parts = new Map<string, string>();
  private finishedParts = new Set<string>();
  private childSessions = new Set<string>();
  private ready!: Promise<void>;
  private waiting = 0;
  private assistantIds = new Set<string>();
  private userIds = new Set<string>();
  private lastUserId = '';
  private statusRevision = 0;
  private acceptUser?: { messageId: string; resolve: () => void };

  constructor(private session: SessionLike, private spec: OpenCodeRunSpec, private entry: RuntimeEntryLike,
    private deps: ServiceDeps, private onClosed: () => void) {}

  /** 所有请求都绑定目录与随机认证，不把服务地址或密码送到浏览器。 */
  private async request(route: string, data?: unknown, timeout = 15000): Promise<any> {
    const res = await fetch(`${this.base}${route}${route.includes('?') ? '&' : '?'}directory=${encodeURIComponent(this.spec.cwd)}`, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { Authorization: this.auth, 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(timeout)]),
    });
    if (!res.ok) throw new Error(`OpenCode HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
    const raw = await res.text();
    return raw ? JSON.parse(raw) : null;
  }

  /** 初始输入也进入投递队列，保证启动期间追加不会抢到它前面。 */
  async start(onStarted: () => void): Promise<void> {
    this.ready = this.prepare();
    this.admission = this.ready.then(() => this.submit(this.spec.opencodeInput.text, this.spec.opencodeInput.attachments || [], ''));
    await this.admission;
    if (!this.closed) onStarted();
  }

  /** 建立认证服务、原生会话和订阅，沿用会话目录及 Provider 配置。 */
  private async prepare(): Promise<void> {
    const env = { ...this.spec.env, OPENCODE_SERVER_PASSWORD: Buffer.from(this.auth.slice(6), 'base64').toString().slice('opencode:'.length) };
    this.proc = (this.deps.spawn || spawn)(process.execPath, [fileURLToPath(new URL('./opencode-serve.cjs', import.meta.url)), this.spec.command, this.spec.useShell ? 'shell' : 'direct'], {
      cwd: this.spec.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    this.entry.proc = this.proc;
    this.entry.pid = this.proc.pid || null;
    let stderr = '';
    this.proc.stderr?.on('data', data => { stderr = (stderr + String(data)).slice(-4000); });
    this.proc.once('exit', (code, signal) => {
      if (!this.closed) {
        const error = new Error(stderr || `OpenCode 服务意外退出：${signal || code}`);
        this.logFailure('process-exit', error);
        void this.finish(code || 1, signal, error.message).catch(error => this.logFailure('dispose', error));
      }
    });
    await new Promise<void>((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => done(new Error('OpenCode 服务启动超时')), 20000);
      const done = (error?: Error) => { clearTimeout(timer); error ? reject(error) : resolve(); };
      this.proc!.once('error', done);
      this.proc!.once('exit', () => done(new Error(stderr || 'OpenCode 服务启动失败')));
      this.proc!.stdout?.on('data', data => {
        output = (output + String(data)).slice(-4000);
        const match = output.match(/opencode server listening on (https?:\/\/127\.0\.0\.1:\d+)/);
        if (match && !this.base) { this.base = match[1]; done(); }
      });
      try { this.deps.spawned?.(this.entry); } catch (error) { done(error instanceof Error ? error : new Error(String(error))); }
    });
    if (this.closed) throw new Error('OpenCode 启动已取消');
    if (this.spec.opencodeInput.runtimeId) {
      this.nativeId = this.spec.opencodeInput.runtimeId;
      await this.request(`/session/${this.nativeId}`);
    } else {
      const session = await this.request('/session', { title: this.session.title });
      this.nativeId = session.id;
    }
    this.childSessions.add(this.nativeId);
    this.deps.emit(this.entry, { type: 'session_started', sessionID: this.nativeId });
    const headerTimeout = setTimeout(() => this.controller.abort(new Error('OpenCode 事件订阅超时')), 15000);
    let response: Response;
    try {
      response = await fetch(`${this.base}/event?directory=${encodeURIComponent(this.spec.cwd)}`, {
        headers: { Authorization: this.auth }, signal: this.controller.signal,
      });
    } finally { clearTimeout(headerTimeout); }
    if (!response.ok || !response.body) throw new Error(`OpenCode 事件订阅失败：${response.status}`);
    void this.readEvents(response.body).catch(error => { if (!this.closed) this.fail(error); });
  }

  /** 统一追加入口：关闭或收尾竞态返回 unavailable 供上层排队，协议错误照常拒绝。 */
  async tryLiveSteer(text: string, id: string): Promise<LiveSteerOutcome> {
    if (this.closed || this.stopping || this.finishing || this.entry.finalized) {
      return { outcome: 'unavailable', reason: 'opencode_turn_closing' };
    }
    try {
      await this.steer(text, id);
      return { outcome: 'steered', fallback: false };
    } catch (error) {
      // 仅发起 HTTP 请求前明确的 OPENCODE_TURN_CLOSED 才降级排队，避免误重排已提交消息或吞掉协议错误。
      if ((error as { code?: unknown })?.code === 'OPENCODE_TURN_CLOSED') {
        return { outcome: 'unavailable', reason: 'opencode_turn_closing' };
      }
      throw error;
    }
  }

  /** 只串行投递阶段，不等待整个任务结束；重复 clientMessageId 共用同一次投递。 */
  steer(text: string, id: string): Promise<OpenCodeDelivery> {
    if (!id) return Promise.reject(new Error('追加消息缺少身份标识'));
    const previous = this.deliveries.get(id);
    if (previous) return previous;
    this.waiting++;
    const task = this.admission.catch(() => {}).then(async () => {
      await this.ready;
      return this.submit(text, [], id);
    }).finally(() => { this.waiting--; this.maybeFinish(); });
    this.deliveries.set(id, task);
    this.admission = task;
    return task;
  }

  /** 确认原生用户消息已落库后才返回 accepted，HTTP 拒绝不阻塞后续输入。 */
  private async submit(text: string, attachments: NonNullable<OpenCodeRunSpec['opencodeInput']['attachments']>, clientId: string): Promise<OpenCodeDelivery> {
    if (this.closed || this.stopping || this.entry.finalized) {
      throw Object.assign(new Error('OpenCode 当前任务已结束，请重新发送。'), { code: 'OPENCODE_TURN_CLOSED' });
    }
    const wasIdle = this.idle;
    const statusRevision = this.statusRevision;
    let admitted = false;
    this.pending++;
    this.revision++;
    this.idle = false;
    try {
      const modelRef = String(this.spec.opencodeInput.model || '');
      const slash = modelRef.indexOf('/');
      const parts: any[] = text ? [{ type: 'text', text }] : [];
      for (const attachment of attachments || []) {
        // 原生服务与网页在同机运行，附件使用文件 URL，保持现有图片输入语义。
        parts.push({ type: 'file', url: pathToFileURL(attachment.path).href, mime: attachment.mime, filename: attachment.filename });
      }
      // 204 只代表异步入口接受请求；等待原生 user 事件确认落库，再放行下一条投递。
      let timer: ReturnType<typeof setTimeout>;
      let accepted!: () => void;
      const messageId = createNativeMessageId();
      const persisted = new Promise<void>((resolve, reject) => {
        accepted = resolve;
        timer = setTimeout(() => reject(new Error('OpenCode 消息保存确认超时，请检查历史后重试。')), this.deps.acceptanceTimeoutMs ?? 15000);
      });
      // 提前挂拒绝处理，避免 HTTP 失败时遗留的等待 Promise 变成未处理异常。
      void persisted.catch(() => {});
      this.acceptUser = { messageId, resolve: accepted };
      try {
        await this.request(`/session/${this.nativeId}/prompt_async`, {
          messageID: messageId, parts,
          ...(slash > 0 ? { model: { providerID: modelRef.slice(0, slash), modelID: modelRef.slice(slash + 1) } } : {}),
          ...(this.spec.opencodeInput.variant ? { variant: this.spec.opencodeInput.variant } : {}),
        });
        await persisted;
        if (this.closed) throw new Error('OpenCode 任务已停止，消息投递结果请检查历史。');
        admitted = true;
        this.submitted = true;
        return { fallback: false, clientMessageId: clientId };
      } finally { clearTimeout(timer!); this.acceptUser = undefined; }
    } finally {
      // HTTP 明确拒绝且未发生状态事件时恢复原 idle，避免结束边缘一次拒绝让服务永远等待。
      if (!admitted && this.statusRevision === statusRevision) this.idle = wasIdle;
      this.pending--;
      this.maybeFinish();
    }
  }

  /** 成熟 SSE 解析器处理跨块 UTF-8、CRLF 和多行 data，避免自行拆行丢事件。 */
  private async readEvents(body: ReadableStream<Uint8Array>): Promise<void> {
    const parser = createParser({ onEvent: event => {
      try { this.event(JSON.parse(event.data)); } catch (error) { this.fail(error); }
    } });
    const reader = body.pipeThrough(new TextDecoderStream()).getReader();
    try {
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) { if (!this.closed) throw new Error('OpenCode 事件连接已断开，任务输出无法确认。'); break; }
        parser.feed(value);
      }
    } finally { reader.releaseLock(); }
  }

  /** 将原生 SSE 投影成既有 runtime 事件，保持 assistant 身份与正文去重。 */
  private event(event: any): void {
    if (this.closed) return;
    const props = event.properties || {};
    const part = props.part;
    if (event.type === 'message.updated' && props.info?.sessionID === this.nativeId) {
      if (props.info.role === 'assistant') this.assistantIds.add(props.info.id);
      if (props.info.role === 'user' && !this.userIds.has(props.info.id)) {
        this.userIds.add(props.info.id);
        // 错误示范：任意 user 事件确认当前投递，会让上一条超时后的迟到事件串单。
        if (this.acceptUser?.messageId === props.info.id) {
          this.lastUserId = props.info.id;
          this.acceptUser.resolve();
        }
      }
    }
    if (event.type === 'session.created' && this.childSessions.has(props.info?.parentID)) this.childSessions.add(props.info.id);
    if (event.type === 'permission.asked' && this.childSessions.has(props.sessionID)) {
      // 保持 CLI 的非交互行为：yolo 放行，其他模式拒绝；不应答无关会话。
      void this.request(`/permission/${props.id}/reply`, { reply: this.session.permissionMode === 'yolo' ? 'once' : 'reject' }).catch(error => this.fail(error));
    }
    if ((props.sessionID || part?.sessionID) !== this.nativeId) return;
    if (event.type === 'session.error') this.deps.emit(this.entry, { type: 'error', sessionID: this.nativeId, error: props.error });
    if (event.type === 'session.status') {
      this.statusRevision++;
      this.idle = props.status?.type === 'idle';
      this.maybeFinish();
    }
    if (event.type !== 'message.part.updated' || !part || !this.assistantIds.has(part.messageID)) return;
    if (part.type === 'text') {
      // 只投影 assistant 文本，用户消息也会产生 part.updated，不能回显为回复。
      if (!part.time?.end) return;
      const previous = this.parts.get(part.id) || '';
      const text = String(part.text || '');
      this.parts.set(part.id, text);
      if (text.startsWith(previous) && text.length > previous.length) this.deps.emit(this.entry, { type: 'text', sessionID: this.nativeId, part: { ...part, text: text.slice(previous.length) } });
    } else if (part.type === 'tool') {
      if (!['completed', 'error'].includes(part.state?.status) || this.finishedParts.has(part.id)) return;
      this.finishedParts.add(part.id);
      this.deps.emit(this.entry, { type: 'tool_use', sessionID: this.nativeId, part });
    } else if (part.type === 'step-finish' && !this.finishedParts.has(part.id)) {
      this.finishedParts.add(part.id);
      this.deps.emit(this.entry, { type: 'step_finish', sessionID: this.nativeId, part });
    }
  }

  private checking = false;
  private revision = 0;
  /** idle 后核对最后的用户消息确有完成回复，防止结束竞态把已保存追加误报为已处理。 */
  private maybeFinish(): void {
    if (!this.idle || !this.submitted || this.pending || this.waiting || this.closed || this.stopping || this.checking) return;
    this.checking = true;
    const revision = this.revision;
    void this.request(`/session/${this.nativeId}/message?limit=1`).then(messages => {
      if (!this.idle || this.pending || this.waiting || this.closed || this.stopping || revision !== this.revision) return;
      const answered = messages.some((message: any) => message.info.role === 'assistant' && message.info.parentID === this.lastUserId && message.info.time?.completed);
      if (!answered && !this.entry.lastError) throw new Error('OpenCode 消息已保存，但任务结束时未确认回复；请检查历史后手动重试。');
      return this.finish(this.entry.lastError ? 1 : 0, null, this.entry.lastError || '');
    }).catch(error => this.fail(error)).finally(() => { this.checking = false; this.maybeFinish(); });
  }

  /** 连接或协议失败只收尾一次，禁止自动重放可能已执行的消息。 */
  fail(error: unknown): void {
    if (this.closed) return;
    this.logFailure('runtime', error);
    void this.finish(1, null, error instanceof Error ? error.message : String(error)).catch(error => this.logFailure('dispose', error));
  }

  /** 对外保留简短错误，对内保留阶段、身份、堆栈和原因链。 */
  private logFailure(stage: string, error: unknown): void {
    this.deps.plog?.('ERROR', 'opencode_service_failed', {
      sessionId: this.session.id, nativeId: this.nativeId, stage,
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : null,
      code: (error as NodeJS.ErrnoException)?.code,
      cause: (error as { cause?: unknown })?.cause,
    });
  }

  /** 停止先取消原生任务，再等待监护进程回收；并发关闭共用结果。 */
  stop(): Promise<void> {
    if (this.stopTask) return this.stopTask;
    if (this.finishing) return this.finishing;
    this.stopping = true;
    this.stopTask = (async () => {
      if (this.nativeId && this.base) {
        try { await this.request(`/session/${this.nativeId}/abort`, {}, 2000); }
        catch (error) {
          // 服务确已退出属于预期关闭，其余失败必须保留证据，仍继续回收。
          if (this.proc && (this.proc.exitCode !== null || this.proc.signalCode !== null)) return this.finish(0, 'SIGTERM', '');
          this.logFailure('abort', error);
          await this.finish(1, 'SIGTERM', error instanceof Error ? error.message : String(error));
          throw error;
        }
      }
      await this.finish(0, 'SIGTERM', '');
    })();
    return this.stopTask;
  }

  private finish(code: number, signal: string | null, error: string): Promise<void> {
    if (this.finishing) return this.finishing;
    this.closed = true;
    this.finishing = this.dispose(code, signal, error);
    return this.finishing;
  }

  /** 等待真实退出后才释放会话，重启和历史重置不会与旧进程交叉。 */
  private async dispose(code: number, signal: string | null, error: string): Promise<void> {
    this.acceptUser?.resolve();
    this.controller.abort();
    let cleanupError: Error | undefined;
    if (this.proc?.pid && this.proc.exitCode === null && this.proc.signalCode === null) {
      const proc = this.proc;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanupError = new Error('OpenCode 监护回收超时，已强制终止；任务进程树退出未确认');
          try { proc.kill('SIGKILL'); } catch (error) { reject(error); }
        }, 3000);
        proc.once('exit', (exitCode, exitSignal) => {
          clearTimeout(timer);
          if (exitCode !== 0) cleanupError ||= new Error(`OpenCode 监护回收失败：${exitSignal || exitCode}`);
          resolve();
        });
        // EOF 可在监护脚本尚未执行时排队；直接 SIGTERM 会在安装 handler 前杀掉它。
        try { proc.stdin!.end(); }
        catch (error) { clearTimeout(timer); reject(error); }
      });
    }
    if (cleanupError) {
      this.logFailure('dispose', cleanupError);
      code = 1;
      error = cleanupError.message;
    }
    this.onClosed();
    this.deps.finish(this.entry, code, signal, error);
    if (cleanupError) throw cleanupError;
  }
}
