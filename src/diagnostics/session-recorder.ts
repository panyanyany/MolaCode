import { MAX_TRAFFIC_SAMPLE_BYTES, isRecordableTrafficFrame, sanitizeTrafficData, type TrafficEventKind, type TrafficEvent, type TrafficSample } from '../shared/traffic-recording';
import type { createRecordingStorage, RecordingFilter } from './recording-storage';
import { createSlowOperationBudget } from './slow-operation-budget';
import { prepareRecordingInitialState } from './recording-initial-state';
import { reportDiagnosticFailure, type DiagnosticFailureReporter } from '../shared/diagnostic-errors';

export type SlowRecordingCapture = {
  kind: TrafficEventKind; sessionId: string | null; requestId: string | null;
  durationMs: number; checkpointMs: number | null; sampleBytes: number | null;
};

type Context = { requestId?: string; sessionId?: string };
export type RecordingSlot = { commit(data: unknown, incomplete?: string[]): void; discard(reason: string): void };
export type RecordingCapture = ((kind: TrafficEventKind, data: unknown, context?: Context) => void) & {
  reserve(kind: TrafficEventKind, context: Context, rawBytes: number): RecordingSlot | null;
  onInvalidate(listener: () => void): () => void;
};
type CaptureControl = { epoch: number; valid: boolean; slots: Set<Reservation>; listeners: Set<() => void> };
type Reservation = { group: Group; event: TrafficEvent; weight: number; control: CaptureControl };
type Group = { id: string; startedAt: number; initial?: unknown; initialBytes: number; events: TrafficEvent[];
  bytes: number; seq: number; savedSeq: number; lastAt: number; batch: number; dirty: boolean; incomplete: Set<string>; pending: Set<Reservation> };
type Storage = ReturnType<typeof createRecordingStorage>;
export type SessionRecorder = ReturnType<typeof createSessionRecorder>;
const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const missingCheckpoint = { missing: true };
const missingCheckpointBytes = bytesOf(missingCheckpoint);
const groupOf = (id: string) => id.slice(0, id.lastIndexOf(':'));
const batchOf = (id: string) => Number(id.slice(id.lastIndexOf(':') + 1));
/** 导出、读取和写入共用错误分类，避免外层捕获覆盖配额错误。 */
const failureReason = (cause: unknown, fallback: string) => cause instanceof Error
  ? cause.name === 'QuotaExceededError' ? 'storage-quota-exceeded' : cause.message : fallback;

/** 有界异步录制器：检查点只保存一次，后续批次仅保存新事件。 */
export function createSessionRecorder(options: { storage: Storage; sourceId: string; getInitialState: () => unknown;
  report?: DiagnosticFailureReporter;
  onSlowCapture?: (sample: SlowRecordingCapture) => void;
  performanceNow?: () => number;
  now?: () => number; flushIntervalMs?: number; maxQueueBytes?: number; maxEventBytes?: number; checkpointIntervalMs?: number;
  setTimer?: (callback: () => void, delay: number) => unknown; clearTimer?: (timer: unknown) => void }) {
  const { storage, sourceId, getInitialState, now = Date.now, flushIntervalMs = 1000,
    maxQueueBytes = MAX_TRAFFIC_SAMPLE_BYTES, maxEventBytes = MAX_TRAFFIC_SAMPLE_BYTES, checkpointIntervalMs = 60_000 } = options;
  if (!sourceId || sourceId.length > 64 || !(maxQueueBytes >= 64 && maxQueueBytes <= MAX_TRAFFIC_SAMPLE_BYTES)) throw new Error('invalid recorder options');
  const performanceNow = options.performanceNow ?? (() => performance.now());
  const sampleSlowCapture = createSlowOperationBudget();
  const setTimer = options.setTimer ?? ((fn, delay) => setTimeout(fn, delay));
  const clearTimer = options.clearTimer ?? (timer => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let owner: string | null = null, token: string | null = null, epoch = 0, revision = 0;
  let groups: Group[] = [], active: Group | undefined, queuedBytes = 0, counter = 0;
  let error: string | null = null, lastFlushAt: number | null = null, timer: unknown, running: Promise<void> | undefined;
  let disposed = false, initializingGap = false, checkpointBlockedByQueue = false;
  const listeners = new Set<() => void>(); const requests = new Map<string, 'http' | 'cache'>();
  let identityReady: Promise<void> = Promise.resolve();
  const pendingGaps = new Set<string>(), probes = new Set<number>();
  const reportedStages = new Map<string, number>();
  /** 错误示范：旁路捕获不能打断聊天，但只保留通用缺口码会永久丢失排障堆栈。 */
  const reportCaptureFailure = (stage: 'recording_initial_state' | 'recording_capture', cause: unknown) => {
    const previous = reportedStages.get(stage), at = now();
    if (previous !== undefined && at - previous < checkpointIntervalMs) return;
    reportedStages.set(stage, at);
    reportDiagnosticFailure({ code: `${stage}_failed`, stage }, cause, options.report);
  };
  const captures = new Set<CaptureControl>(), settlementWaiters = new Set<() => void>();
  const wake = () => { for (const resolve of [...settlementWaiters]) resolve(); };
  const release = (control: CaptureControl) => { if (!control.slots.size && !control.listeners.size) captures.delete(control); };
  const notify = () => { for (const listener of listeners) { try { listener(); } catch { /* 面板异常不得打断聊天。 */ } } };
  const cancelTimer = () => { if (timer !== undefined) clearTimer(timer); timer = undefined; };
  const reset = () => {
    for (const control of [...captures]) invalidate(control, 'recording-identity-changed');
    wake(); cancelTimer();
    groups = []; active = undefined; queuedBytes = 0;
    requests.clear(); probes.clear(); pendingGaps.clear();
    initializingGap = false; checkpointBlockedByQueue = false;
  };
  const fail = (reason: string, gap = true) => { error = reason; if (active && gap) { active.incomplete.add(reason); active.dirty = true; } notify(); };
  const schedule = () => { if (timer === undefined && !disposed) timer = setTimer(() => { timer = undefined; void flush().catch(() => undefined); }, flushIntervalMs); };

  /** 容量满时允许丢记录，但终结事件必须释放关联，否则后续检查点会误报请求仍在途。 */
  const settleRequest = (kind: TrafficEventKind, requestId?: string): boolean => {
    if (!requestId || (kind !== 'http-end' && kind !== 'http-error' && kind !== 'cache-result')) return false;
    return requests.delete(requestId);
  };

  /** 只替换原占位，绝不把尚未清理的正文交给事件或存储。 */
  function settle(slot: Reservation, data: unknown, incomplete: string[] = [], invalidating = false) {
    if (!slot.group.pending.has(slot) || (!invalidating && slot.control.epoch !== epoch)) return;
    const clean = sanitizeTrafficData(data), group = slot.group;
    slot.event.data = clean.value;
    for (const reason of [...clean.incomplete, ...incomplete.slice(0, 16)]) group.incomplete.add(reason.slice(0, 120));
    let weight = bytesOf(slot.event);
    if (weight > maxEventBytes || queuedBytes + weight - slot.weight > maxQueueBytes) {
      slot.event.data = null; weight = bytesOf(slot.event); group.incomplete.add('queue-overflow'); fail('queue-overflow');
    }
    queuedBytes += weight - slot.weight; group.bytes += weight - slot.weight; group.dirty = true;
    group.pending.delete(slot); slot.control.slots.delete(slot); release(slot.control); wake(); schedule(); notify();
  }
  /** 先通知请求闭包释放原文，再结算其所有占位；清空和身份切换同步执行。 */
  function invalidate(control: CaptureControl, reason: string) {
    control.valid = false;
    for (const slot of control.slots) slot.group.incomplete.add(reason);
    for (const listener of [...control.listeners]) { try { listener(); } catch { /* 清理故障不能打断聊天。 */ } }
    control.listeners.clear();
    for (const slot of [...control.slots]) settle(slot, null, [reason], true);
    captures.delete(control); wake();
  }
  /** 每次只等待同一导出截止点的剩余时间，无关结算不能续期私有原文。 */
  function waitForSlots(slots: Reservation[], deadlineAt: number): Promise<void> {
    return new Promise(resolve => {
      const deadline: { timer?: unknown } = {};
      const done = () => { settlementWaiters.delete(done); clearTimer(deadline.timer); resolve(); };
      settlementWaiters.add(done);
      deadline.timer = setTimer(() => {
        for (const control of new Set(slots.filter(slot => slot.group.pending.has(slot)).map(slot => slot.control))) invalidate(control, 'recording-reservation-timeout');
        done();
      }, Math.max(0, deadlineAt - now()));
    });
  }

  /** 只对单批次编码；持久代际不匹配时丢弃旧组并等待下一个新检查点。 */
  function flush(): Promise<void> {
    if (running) return running;
    cancelTimer(); const capturedEpoch = epoch, capturedOwner = owner;
    running = (async () => {
      if (!capturedOwner) return;
      for (const group of [...groups]) {
        if (!group.dirty || capturedEpoch !== epoch) continue;
        if (group.pending.size) {
          const current = await storage.revision(capturedOwner);
          if (capturedEpoch !== epoch) return;
          if (current !== revision) { reset(); ++epoch; revision = current; fail('recording-cleared-remotely'); return; }
          break;
        }
        const events = group.events.splice(0), eventBytes = group.bytes, savedSeq = group.seq; group.bytes = 0; group.dirty = false;
        const initialBytes = group.initialBytes;
        const sample: TrafficSample = { version: 1, sourceId, startedAt: group.startedAt,
          initialState: group.batch === 0 ? group.initial : { continuationOf: `${group.id}:00000000` }, events,
          incomplete: [...group.incomplete, ...(group.batch ? ['continuation-needs-checkpoint'] : [])] };
        try {
          const accepted = await storage.put(capturedOwner, `${group.id}:${String(group.batch).padStart(8, '0')}`, sample, revision);
          if (capturedEpoch !== epoch) return;
          if (!accepted) {
            const current = await storage.revision(capturedOwner);
            if (capturedEpoch !== epoch) return;
            if (current !== revision) { reset(); ++epoch; revision = current; fail('recording-cleared-remotely'); return; }
            // false 是硬拒绝；重排过期/超大片段会永久堵塞后续录制，因此丢弃整组并留缺口。
            for (const control of new Set([...group.pending].map(slot => slot.control))) invalidate(control, 'recording-storage-rejected');
            queuedBytes -= eventBytes + initialBytes + group.bytes;
            groups = groups.filter(value => value !== group);
            if (active === group) active = undefined;
            pendingGaps.add('recording-storage-rejected'); fail('recording-storage-rejected');
            throw new Error('recording-storage-rejected');
          }
          queuedBytes -= eventBytes + initialBytes; group.initial = undefined; group.initialBytes = 0; group.batch++; group.savedSeq = savedSeq;
          lastFlushAt = now(); if (group !== active && !group.dirty) groups = groups.filter(value => value !== group);
        } catch (cause) {
          if (capturedEpoch === epoch && groups.includes(group)) { group.events.unshift(...events); group.bytes += eventBytes; group.dirty = true;
            fail(failureReason(cause, 'storage-write-failed')); }
          throw cause;
        }
      }
      notify();
    })().finally(() => { running = undefined; groups = groups.filter(group => group === active || group.dirty); if (groups.find(group => group.dirty)?.pending.size === 0) schedule(); });
    return running;
  }

  const result = {
    setOwnerToken(next: string | null): Promise<void> {
      if (disposed) return Promise.resolve();
      if (next === token) return identityReady;
      const previousToken = token, previousOwner = owner; token = next; owner = null; const capturedEpoch = ++epoch; reset(); notify();
      const digest = async (value: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))].map(byte => byte.toString(16).padStart(2, '0')).join('');
      identityReady = (async () => {
      try {
        if (previousToken && previousToken !== next) await storage.clear(previousOwner ?? await digest(previousToken));
        if (!next) return;
        const nextOwner = await digest(next), nextRevision = await storage.revision(nextOwner);
        if (capturedEpoch === epoch && !disposed) { owner = nextOwner; revision = nextRevision; error = null; notify(); }
      } catch (cause) { if (capturedEpoch === epoch) fail(cause instanceof Error ? cause.message : 'owner-initialization-failed'); }
      })();
      return identityReady;
    },
    record(kind: TrafficEventKind, data: unknown, context: Context = {}, reservation?: { control: CaptureControl; rawBytes: number }): Reservation | undefined {
      if (disposed || ((kind === 'ws-send' || kind === 'ws-receive') && !isRecordableTrafficFrame(data))) return;
      if (!owner) { if (token) initializingGap = true; return; }
      const startedAt = options.onSlowCapture ? performanceNow() : 0;
      let checkpointMs: number | null = null;
      let sampleBytes: number | null = null;
      try {
        const frame = data && typeof data === 'object' ? data as { type?: unknown; ts?: unknown; state?: unknown } : {};
        // 初态可能较大；先固定检查点时基，让准备耗时保留在事件的相对时间中。
        const capturedAt = now();
        if (!active || capturedAt - active.startedAt >= checkpointIntervalMs) {
          // 错误示范：先构建完整初态再查容量，会让队列满时的每帧都在主线程重复脱敏和序列化。
          if (queuedBytes + missingCheckpointBytes > maxQueueBytes) {
            settleRequest(kind, context.requestId);
            if (kind === 'ws-receive' && frame.type === 'pong' && typeof frame.ts === 'number') probes.delete(frame.ts);
            if (kind === 'connection' && (frame.state === 'open' || frame.state === 'close')) probes.clear();
            if (!checkpointBlockedByQueue) {
              checkpointBlockedByQueue = true;
              if (!active) pendingGaps.add('queue-overflow');
              fail('queue-overflow');
              schedule();
            }
            return;
          }
          checkpointBlockedByQueue = false;
          const initial = prepareRecordingInitialState(getInitialState, cause => reportCaptureFailure('recording_initial_state', cause));
          let initialBytes = bytesOf(initial.value);
          if (options.onSlowCapture) checkpointMs = Math.round(performanceNow() - startedAt);
          if (initialBytes + queuedBytes > maxQueueBytes) {
            initial.value = missingCheckpoint; initial.incomplete.push('initial-state-too-large'); initialBytes = missingCheckpointBytes;
          }
          active = { id: `${sourceId}:${capturedAt.toString(36)}-${counter++}-${crypto.randomUUID().slice(0, 8)}`, startedAt: capturedAt,
            initial: initial.value, initialBytes, events: [], bytes: 0, seq: 0, savedSeq: 0, lastAt: 0, batch: 0, dirty: true, incomplete: new Set(initial.incomplete), pending: new Set() };
          groups.push(active); queuedBytes += initialBytes;
          for (const gap of pendingGaps) active.incomplete.add(gap);
          pendingGaps.clear();
          if (initializingGap) { active.incomplete.add('recording-identity-initializing'); initializingGap = false; }
          if ([...requests.values()].includes('http')) active.incomplete.add('checkpoint-during-http');
          if ([...requests.values()].includes('cache')) active.incomplete.add('checkpoint-during-io');
          if (probes.size) active.incomplete.add('checkpoint-during-probe');
        }
        // 探测时钟仅在顶层 ping/pong 配对；固定上限防止异常流量积累无界身份表。
        if (kind === 'ws-send' && frame.type === 'ping') {
          if (typeof frame.ts !== 'number' || !Number.isFinite(frame.ts)) active.incomplete.add('invalid-probe-clock');
          else {
            if (probes.size >= 64 && !probes.has(frame.ts)) {
              const oldest = probes.values().next().value;
              if (oldest !== undefined) probes.delete(oldest);
              active.incomplete.add('probe-tracking-overflow');
            }
            probes.add(frame.ts);
          }
        }
        if (kind === 'ws-receive' && frame.type === 'pong' &&
          (typeof frame.ts !== 'number' || !probes.delete(frame.ts))) active.incomplete.add('orphan-probe-response');
        if (kind === 'connection' && ['open', 'close'].includes(String(frame.state))) probes.clear();
        const clean = sanitizeTrafficData({ data, ...context });
        for (const reason of clean.incomplete) active.incomplete.add(reason);
        const event: TrafficEvent = { seq: ++active.seq, at: active.lastAt = Math.max(0, now() - active.startedAt, active.lastAt), kind,
          ...(clean.value as { data: unknown; requestId?: string; sessionId?: string }) };
        const bytes = bytesOf(event) + (reservation?.rawBytes ?? 0);
        sampleBytes = bytes;
        if (kind === 'http-request' && context.requestId) requests.set(context.requestId, 'http');
        if (kind === 'cache-request' && context.requestId) requests.set(context.requestId, 'cache');
        if (['http-headers', 'http-chunk', 'http-end', 'http-error'].includes(kind) && context.requestId && !requests.has(context.requestId)) active.incomplete.add('orphan-http-response');
        if (!settleRequest(kind, context.requestId) && kind === 'cache-result' && context.requestId) active.incomplete.add('orphan-cache-response');
        if (bytes > maxEventBytes || queuedBytes + bytes > maxQueueBytes) {
          fail(bytes > maxEventBytes ? 'event-too-large' : 'queue-overflow'); schedule(); return;
        }
        active.events.push(event); active.bytes += bytes; active.dirty = true; queuedBytes += bytes;
        const slot = reservation ? { group: active, event, weight: bytes, control: reservation.control } : undefined;
        if (slot) { active.pending.add(slot); slot.control.slots.add(slot); captures.add(slot.control); }
        schedule(); notify(); return slot;
      } catch (cause) { reportCaptureFailure('recording_capture', cause); fail('recording-capture-failed'); }
      finally {
        // 旁路只记录已估算的字节和耗时，不能为慢日志再次遍历完整快照。
        const durationMs = options.onSlowCapture ? sampleSlowCapture(startedAt, performanceNow()) : null;
        if (durationMs !== null) {
          try { options.onSlowCapture?.({ kind, sessionId: context.sessionId ?? null, requestId: context.requestId ?? null,
            durationMs, checkpointMs, sampleBytes }); }
          catch (cause) { reportCaptureFailure('recording_capture', cause); }
        }
      }
    },
    flush,
    /** 异步请求复用开始时的身份代际；迟到正文不能进入新身份的录制。 */
    createCapture(): RecordingCapture {
      const control: CaptureControl = { epoch, valid: true, slots: new Set(), listeners: new Set() };
      const valid = () => control.valid && control.epoch === epoch && !disposed;
      return Object.assign((kind: TrafficEventKind, data: unknown, context?: Context) => { if (valid()) result.record(kind, data, context); }, {
        reserve(kind: TrafficEventKind, context: Context, rawBytes: number): RecordingSlot | null {
          if (!valid()) return null;
          if (!Number.isSafeInteger(rawBytes) || rawBytes < 0) { fail('invalid-reservation-size'); return null; }
          const slot = result.record(kind, { pending: true }, context, { control, rawBytes });
          if (!slot || !valid() || !slot.group.pending.has(slot)) return null;
          return { commit: (data, incomplete) => settle(slot, data, incomplete),
            discard: reason => settle(slot, null, [reason || 'recording-reservation-discarded']) };
        },
        onInvalidate(listener: () => void) {
          if (!valid()) { try { listener(); } catch { /* 迟到清理不应打断聊天。 */ } return () => undefined; }
          control.listeners.add(listener); captures.add(control);
          return () => { control.listeners.delete(listener); release(control); };
        },
      });
    },
    getStatus() { return { sourceId, recording: !!owner && !disposed, queuedBytes, error, lastFlushAt,
      incomplete: [...new Set([...pendingGaps, ...groups.flatMap(group => [...group.incomplete])])] }; },
    async listSegments(filter: RecordingFilter = {}) {
      try { return owner ? await storage.list(owner, filter) : []; }
      catch (cause) { fail(failureReason(cause, 'recording-list-failed'), false); throw cause; }
    },
    async exportSample(filter: RecordingFilter = {}): Promise<TrafficSample> {
      const capturedOwner = owner, capturedEpoch = epoch, deadlineAt = now() + 30_000;
      if (!capturedOwner) throw new Error('recording identity unavailable');
      try {
        // 固定调用边界；等待既有 flush 后，还要提交此前已经入队的新事件。
        const boundary = groups.map(group => ({ group, seq: group.seq }));
        do {
          await flush();
          if (capturedEpoch !== epoch || capturedOwner !== owner) throw new Error('recording identity changed');
          if (boundary.some(({ group, seq }) => group.savedSeq < seq && !groups.includes(group))) throw new Error('recording cleared during export');
          // 同组更晚的槽也会挡住整批flush，必须等待它，不能反复轮询或忙等。
          const pending = boundary.flatMap(({ group }) => [...group.pending]);
          if (pending.length) await waitForSlots(pending, deadlineAt);
        } while (boundary.some(({ group, seq }) => group.savedSeq < seq));
        // 内部导出不能沿用面板/协议的1000条列表上限，否则可能静默丢失尾批次。
        const all = await storage.list(capturedOwner, { limit: Number.MAX_SAFE_INTEGER });
        const selected = all.filter(row => row.sourceId === sourceId && (!filter.sessionId || row.sessionIds.includes(filter.sessionId)) &&
          (filter.from === undefined || row.endedAt >= filter.from) && (filter.to === undefined || row.startedAt <= filter.to));
        // 共享容量不代表共享目标；无匹配也不能回退其他标签页，刷新由宿主复用来源。
        if (!selected.length) throw new Error('no recording segments');
        const ids = [...new Set(selected.map(row => groupOf(row.id)))];
        if (ids.length > 1 && (filter.sessionId !== undefined || filter.from !== undefined || filter.to !== undefined)) throw new Error('ambiguous recording groups; narrow time/session range');
        const id = ids[ids.length - 1], rows = all.filter(row => groupOf(row.id) === id).sort((a, b) => batchOf(a.id) - batchOf(b.id));
        const parts = await storage.readMany(capturedOwner, rows.map(row => row.id));
        if (epoch !== capturedEpoch || owner !== capturedOwner) throw new Error('recording identity changed');
        const complete = rows.every((row, index) => batchOf(row.id) === index);
        const incomplete = new Set([...pendingGaps, ...parts.flatMap(part => part.incomplete)]);
        if (complete) incomplete.delete('continuation-needs-checkpoint'); else incomplete.add('missing-recording-batch');
        const pending = new Map<string, 'http' | 'cache'>();
        for (const event of parts.flatMap(part => part.events)) {
          if (event.kind === 'http-request' && event.requestId) pending.set(event.requestId, 'http');
          if (event.kind === 'cache-request' && event.requestId) pending.set(event.requestId, 'cache');
          if (['http-end', 'http-error'].includes(event.kind) && event.requestId) pending.delete(event.requestId);
          if (event.kind === 'cache-result' && event.requestId) pending.delete(event.requestId);
        }
        if ([...pending.values()].includes('http')) incomplete.add('pending-http-request');
        if ([...pending.values()].includes('cache')) incomplete.add('pending-cache-request');
        return { version: 1, sourceId: parts[0].sourceId, startedAt: parts[0].startedAt,
          initialState: complete ? parts[0].initialState : { missing: true }, events: parts.flatMap(part => part.events), incomplete: [...incomplete] };
      } catch (cause) { fail(failureReason(cause, 'export-failed'), false); throw cause; }
    },
    async clear(): Promise<void> {
      const capturedOwner = owner, capturedEpoch = ++epoch; reset(); error = null;
      try { if (capturedOwner) { await storage.clear(capturedOwner); const next = await storage.revision(capturedOwner); if (capturedEpoch === epoch) revision = next; } }
      catch (cause) { fail(failureReason(cause, 'recording-clear-failed'), false); throw cause; }
      notify();
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async dispose(): Promise<void> { disposed = true; ++epoch; reset(); owner = null; token = null; listeners.clear(); await running?.catch(() => undefined); },
  };
  return result;
}

let installed: SessionRecorder | null = null;
/** 安装只在应用启动时执行；模块导入不访问浏览器、认证或数据库。 */
export function installSessionRecorder(recorder: SessionRecorder | null): void { installed = recorder; }
export function getSessionRecorder(): SessionRecorder | null { return installed; }
/** 请求入口取得后须复用同一 capture，身份变化时自动失效。 */
export function getRecordingCapture(): RecordingCapture { return installed?.createCapture() ?? Object.assign(() => undefined, {
  reserve: () => null, onInvalidate: () => () => undefined,
}); }
/** 捕获失败由录制器状态呈现，不能向聊天流程抛出异常。 */
export function recordTraffic(kind: TrafficEventKind, data: unknown, context?: Context): void { installed?.record(kind, data, context); }
