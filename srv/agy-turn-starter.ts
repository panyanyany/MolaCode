import fs from 'node:fs';
import path from 'node:path';
import { AgyAcpClient, AgyAcpError, type AgyAcpOptions } from './agy-acp';
import { acpRecord } from './agy-runtime';
import { applySavedAgyOptions, makeAgyPrompt, projectAgyOptions, type AgyAttachment } from './agy-session-options';
import type { AgySessionOptions } from '../src/shared/agy-session-options';
import type { createAgyPermissions } from './agy-permissions';
import type { LiveSteerOutcome, PlogFn, RuntimeEntryLike, SessionLike, ViewerLike } from './process-runner-types';

type AcpClient = Pick<AgyAcpClient, 'initialize' | 'request' | 'notify' | 'close'> & {
  isHealthy?: () => boolean;
  trySendRequest?: AgyAcpClient['trySendRequest'];
};
type AgySpec = { cwd: string; mode?: string; command?: string; resume?: boolean };
type SessionResponse = { sessionId?: string; configOptions?: unknown[] };
type PromptResult = { stopReason?: string };

type StarterDeps = {
  plog?: PlogFn;
  runDir: (id: string) => string;
  outputPath: (id: string) => string;
  activeProcesses: Map<string, RuntimeEntryLike>;
  buildStreamingEntry: (viewer: ViewerLike, session: SessionLike, spec: AgySpec, proc: null) => RuntimeEntryLike;
  collectLiveSessionViewers: (id: string, entry: RuntimeEntryLike) => void;
  broadcastRunningSessionStart: (session: SessionLike, entry: RuntimeEntryLike, state: { isRunning: boolean }) => void;
  loadSession: (id: string) => SessionLike | null;
  saveSession: (session: SessionLike) => void;
  getRuntimeSessionId: (session: SessionLike) => string | null;
  setRuntimeSessionId: (session: SessionLike, id: string) => void;
  processRuntimeEvent: (entry: RuntimeEntryLike, event: Record<string, unknown>, id: string) => void;
  finalizeProcess: (entry: RuntimeEntryLike, code: number | null, signal: string | null, error: string) => void;
  permissions?: ReturnType<typeof createAgyPermissions>;
  waitForSettings?: (sessionId: string) => Promise<void>;
  publishTurnModel?: (session: SessionLike, entry: RuntimeEntryLike) => void;
  publishOptions?: (sessionId: string, options: AgySessionOptions) => void;
  rememberOptions?: (sessionId: string, options: AgySessionOptions, nativeId: string, initial?: AgySessionOptions) => void;
  createClient?: (options: AgyAcpOptions) => AcpClient;
};

const PROMPT_TIMEOUT_MS = 30 * 60_000;
const CANCEL_GRACE_MS = 750;
const STOP_REASONS = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']);

/** ACP 终态必须明确，未知或缺失的结果按协议错误收尾。 */
function promptStopReason(result: PromptResult | null | undefined): string {
  const reason = result?.stopReason;
  if (!reason || !STOP_REASONS.has(reason)) throw new AgyAcpError('Antigravity ACP 回合终态无效', 'PROTOCOL_ERROR');
  return reason;
}

function failureMessage(error: unknown, resuming: boolean): string {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof AgyAcpError && error.code === 'ENOENT') return '找不到 agy。请确认 Antigravity CLI 已安装且 WebCoding 服务可以运行它。';
  if (/Authentication required|not authenticated|sign in|not logged in/iu.test(message)) {
    return 'Antigravity 登录不可用。请以 WebCoding 服务账号登录 agy 后重试。';
  }
  return resuming ? `Antigravity 原生会话续接失败：${message}` : message;
}

/** 每一轮持有独立的 ACP 进程，旧进程退出后才允许下一轮续接。 */
export function createAgyTurnStarter(deps: StarterDeps) {
  const tasks = new Map<string, { stop: () => Promise<void> }>();

  function start(viewer: ViewerLike, session: SessionLike, spec: AgySpec, text: string, onStarted: () => void, attachments: AgyAttachment[] = []): Promise<void> {
    const runDir = deps.runDir(session.id);
    fs.mkdirSync(runDir, { recursive: true });
    const outputPath = deps.outputPath(session.id);
    fs.writeFileSync(outputPath, '');
    fs.writeFileSync(path.join(runDir, 'agy-acp'), 'stdio');
    const entry = deps.buildStreamingEntry(viewer, session, spec, null);
    let nativeId: string | undefined;
    let client: AcpClient | undefined;
    let cancelling = false;
    let prompting = false;
    let closing = false;
    let resuming = false;
    let done: Promise<void>;
    let stopTask: Promise<void> | undefined;
    const inFlightPrompts = new Set<Promise<unknown>>();

    /** 追踪所有在途 prompt（首条及连续追加），并兜底异常避免未捕获拒绝。 */
    function trackPrompt<T>(promise: Promise<T>, steerClientMessageId?: string): Promise<T> {
      const tracked = promise.then(
        (value) => value,
        (error) => {
          // 单条追加的非进程级失败只记警告，不拉垮原本正常完成的主回合或错误暂停待发队列。
          if (steerClientMessageId && !cancelling) {
            deps.plog?.('WARN', 'agy_steer_prompt_failed', {
              sessionId: session.id,
              clientMessageId: steerClientMessageId,
              message: failureMessage(error, false),
            });
          }
          throw error;
        },
      );
      inFlightPrompts.add(tracked);
      void tracked.finally(() => {
        inFlightPrompts.delete(tracked);
      }).catch(() => {});
      return tracked;
    }

    // 先保存运行事件，再更新实时投影。启动恢复使用同一份事件。
    function recordEvent(event: Record<string, unknown>): void {
      const line = JSON.stringify(event) + '\n';
      fs.appendFileSync(outputPath, line);
      entry.outputOffset = (entry.outputOffset || 0) + line.length;
      deps.processRuntimeEvent(entry, event, session.id);
    }
    const cancelStartup = new AbortController();
    const startupCancelled = new Promise<void>(resolve => {
      cancelStartup.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    const steers = new Map<string, { text: string; outcome: LiveSteerOutcome }>();
    const permissionTurn = deps.permissions?.start(session.id);
    const yolo = session.permissionMode === 'yolo';

    // 启动、审批等待与输出阶段均可停止；停止后拒绝旧进程发来的事件。
    function stop(): Promise<void> {
      if (stopTask) return stopTask;
      cancelling = true;
      cancelStartup.abort();
      permissionTurn?.cancel();
      stopTask = (async () => {
        if (client && nativeId && prompting) {
          try {
            client.notify('session/cancel', { sessionId: nativeId });
            await new Promise(resolve => {
              const timer = setTimeout(resolve, CANCEL_GRACE_MS);
              void done.then(() => { clearTimeout(timer); resolve(undefined); }, () => { clearTimeout(timer); resolve(undefined); });
            });
          } catch {
            // 通知无法发送时仍应关闭旧进程。
          }
        }
        try {
          await client?.close();
        } finally {
          await done;
        }
      })();
      return stopTask;
    }

    entry.stopAgy = stop;
    // ACP 仍有在途 prompt 时，发往同一原生会话的新 prompt 即为实时追加；否则交由上层自动排队。
    const tryLiveSteer = async (nextText: string, clientMessageId: string): Promise<LiveSteerOutcome> => {
      const previous = steers.get(clientMessageId);
      if (previous) {
        if (previous.text !== nextText) throw new Error('此追加消息身份已用于其他内容。');
        return previous.outcome;
      }
      if (!client || !nativeId || !prompting || closing || cancelling || entry.finalized || inFlightPrompts.size === 0) {
        return { outcome: 'unavailable', reason: 'agy_turn_not_steerable' };
      }
      if (typeof client.isHealthy === 'function' && !client.isHealthy()) {
        return { outcome: 'unavailable', reason: 'agy_client_unhealthy' };
      }
      const params = { sessionId: nativeId, prompt: [{ type: 'text', text: nextText }] };
      let rawPromise: Promise<PromptResult>;
      if (typeof client.trySendRequest === 'function') {
        const dispatched = client.trySendRequest<PromptResult>('session/prompt', params, PROMPT_TIMEOUT_MS);
        if (!dispatched.sent || !('promise' in dispatched)) {
          deps.plog?.('WARN', 'agy_steer_write_failed', {
            sessionId: session.id,
            clientMessageId,
            message: failureMessage('error' in dispatched ? dispatched.error : new Error('write failed'), false),
          });
          return { outcome: 'unavailable', reason: 'agy_write_failed' };
        }
        rawPromise = dispatched.promise;
      } else {
        rawPromise = client.request<PromptResult>('session/prompt', params, PROMPT_TIMEOUT_MS);
      }
      const promptPromise = rawPromise.then(result => {
        if (cancelling || promptStopReason(result) === 'cancelled') throw new Error('Antigravity 追加已取消。');
        return result;
      });
      // 仅在 stdin 写入成功后才返回 steered；不等待整个 prompt 结束（ACP 会持续到该轮完成）。
      trackPrompt(promptPromise, clientMessageId);
      const outcome: LiveSteerOutcome = { outcome: 'steered', fallback: false };
      steers.set(clientMessageId, { text: nextText, outcome });
      return outcome;
    };
    entry.steerAdapter = {
      tryLiveSteer: ({ text: nextText, clientMessageId }) => tryLiveSteer(nextText, clientMessageId),
    };
    deps.collectLiveSessionViewers(session.id, entry);
    tasks.set(session.id, { stop });
    deps.activeProcesses.set(session.id, entry);

    done = Promise.resolve().then(async () => {
      let message = '';
      try {
        if (cancelling) return;
        const content = await makeAgyPrompt(text, attachments);
        // 设置请求属于另一条生命周期。停止本轮后，立即脱离对独立设置进程的等待。
        await Promise.race([deps.waitForSettings?.(session.id), startupCancelled]);
        if (cancelling) return;
        // 设置面板可能先于发送建立原生会话；等进程释放后读最新身份。
        const currentSession = deps.loadSession(session.id);
        if (!currentSession || currentSession.agent !== 'agy') throw new Error('Antigravity 会话已失效');
        const previousNativeId = deps.getRuntimeSessionId(currentSession);
        resuming = Boolean(previousNativeId);
        client = (deps.createClient ?? (options => new AgyAcpClient(options)))({
          cwd: spec.cwd,
          command: spec.command,
          yolo,
          onRequest(method, params) {
            if (method === 'session/request_permission') {
              if (prompting && !cancelling && !yolo && permissionTurn) return permissionTurn.request(nativeId, params);
              return { outcome: { outcome: 'cancelled' } };
            }
            throw new AgyAcpError('Antigravity ACP 请求尚不支持', -32601);
          },
          onNotification(method, raw) {
            const params = acpRecord(raw);
            if (method !== 'session/update' || !prompting || cancelling || params.sessionId !== nativeId || entry.finalized) return;
            const update = acpRecord(params.update);
            if (!['agent_message_chunk', 'tool_call', 'tool_call_update'].includes(String(update.sessionUpdate))) return;
            recordEvent({ type: 'agy_update', update });
          },
        });
        const handshake = await client.initialize();
        const promptCapabilities = acpRecord(handshake?.agentCapabilities?.promptCapabilities);
        if (attachments.length && promptCapabilities.image !== true) throw new Error('当前 Antigravity ACP 会话不支持图片。');
        if (cancelling) return;
        const args = { cwd: spec.cwd, mcpServers: [] };
        const result = previousNativeId
          ? await client.request<SessionResponse>('session/resume', { ...args, sessionId: previousNativeId })
          : await client.request<SessionResponse>('session/new', args);
        if (typeof result?.sessionId !== 'string' || !result.sessionId || (previousNativeId && result.sessionId !== previousNativeId)) {
          throw new AgyAcpError('原生会话身份无效或发生变化', 'SESSION_ID_MISMATCH');
        }
        nativeId = result.sessionId;
        resuming = false;
        if (cancelling) return;
        if (!previousNativeId) {
          const current = deps.loadSession(session.id);
          if (!current || current.agent !== 'agy') throw new Error('Antigravity 会话已失效');
          deps.setRuntimeSessionId(current, nativeId);
          deps.saveSession(current);
        }
        // 续接会保留原生模式，每轮应用 WebCoding 的会话设置。
        const mode = session.permissionMode === 'plan' ? 'plan' : 'default';
        const nativeMode = result.configOptions?.map(acpRecord).find(option => option.id === 'mode')?.currentValue;
        if (nativeMode !== mode) {
          await client.request('session/set_config_option', { sessionId: nativeId, configId: 'mode', value: mode });
        }
        if (cancelling) return;
        const initialOptions = projectAgyOptions(result.configOptions);
        const options = await applySavedAgyOptions(
          client.request.bind(client), nativeId, initialOptions, currentSession.agyOptionsSelection,
        );
        if (cancelling) return;
        entry.agyOptions = options;
        // 同步缓存与会话快照，确保回合结束后下次进入该会话可直接渲染模型与思考强度。
        deps.rememberOptions?.(session.id, options, nativeId, !previousNativeId ? initialOptions : undefined);
        if (options.model?.current) {
          const { current, choices } = options.model;
          recordEvent({ type: 'agy_model', model: current, displayModel: choices.find(choice => choice.value === current)?.label || current });
          const latestSession = deps.loadSession(session.id);
          if (latestSession) deps.publishTurnModel?.(latestSession, entry);
        }
        deps.publishOptions?.(session.id, options);
        prompting = true;
        const prompt = trackPrompt(client.request<PromptResult>('session/prompt', { sessionId: nativeId, prompt: content }, PROMPT_TIMEOUT_MS));
        onStarted();
        const resultReason = promptStopReason(await prompt);
        entry.agyStopReason = resultReason;
        if (!cancelling && resultReason === 'cancelled') throw new Error('Antigravity 原生回合已取消。');
      } catch (error) {
        if (!cancelling) message = failureMessage(error, resuming);
      } finally {
        // 循环排空所有在途 prompt（含首个结束后仍运行中的连续追加），归零后再原子关闭窗口。
        while (inFlightPrompts.size > 0) {
          await Promise.allSettled([...inFlightPrompts]);
        }
        closing = true;
        prompting = false;
        permissionTurn?.cancel();
        if (client && nativeId && !cancelling) {
          try {
            await client.request('session/close', { sessionId: nativeId }, 1000);
            entry.agyNativeClose = 'closed';
          } catch (error) {
            entry.agyNativeClose = 'failed';
            deps.plog?.('WARN', 'agy_native_session_close_failed', {
              sessionId: session.id, messageId: entry.assistantMessageId ?? null,
              message: error instanceof Error ? error.message : String(error),
              stack: error instanceof Error ? error.stack : null,
            });
          }
        }
        try {
          await client?.close();
        } catch (error) {
          message ||= failureMessage(error, false);
        }
        tasks.delete(session.id);
        deps.finalizeProcess(entry, message ? 1 : 0, cancelling ? 'SIGTERM' : null, message);
      }
    });
    deps.broadcastRunningSessionStart(session, entry, { isRunning: true });
    return done;
  }

  return { start, closeAll: () => Promise.all([...tasks.values()].map(task => task.stop())).then(() => {}) };
}
