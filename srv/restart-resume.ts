// 计划重启续接：记录独立于会话运行目录，单实例启动后消费。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import type { SessionLike } from './process-runner-types';
import type { MessageSubmissionResult } from './message-submission';

const reasonCodes = ['expired', 'session_missing', 'busy', 'new_input', 'dispatch_interrupted', 'dispatch_rejected', 'dispatch_failed'] as const;
const recordSchema = z.object({
  id: z.string().uuid(), sessionId: z.string().regex(/^[A-Za-z0-9_-]+$/),
  sourceInstance: z.string().min(1), expiresAt: z.number().finite().positive(),
  userVersion: z.string().regex(/^[a-f0-9]{64}$/),
  text: z.string().max(16000).refine(value => !!value.trim(), '续接指令不能为空'),
  state: z.enum(['pending', 'dispatching', 'dispatched', 'skipped', 'uncertain']),
  reason: z.string().optional(), reasonCode: z.enum(reasonCodes).optional(),
  notified: z.boolean().optional(),
});
type ResumeRecord = z.infer<typeof recordSchema>;
export type RestartResumeLog = (level: 'INFO' | 'WARN' | 'ERROR', event: string, detail: Record<string, unknown>) => void;

/** 仅展开一层 cause，保留底层堆栈且不递归遍历可能循环的异常对象。 */
function errorCauseDetail(cause: unknown): unknown {
  return cause instanceof Error ? { message: cause.message, stack: cause.stack } : cause === undefined ? undefined : String(cause);
}

/** 保留原始错误和 cause，避免阶段隔离时丢掉排查堆栈。 */
export function restartErrorDetail(error: unknown): Record<string, unknown> {
  return error instanceof Error
    ? { message: error.message, stack: error.stack, cause: errorCauseDetail((error as Error & { cause?: unknown }).cause) }
    : { message: String(error) };
}

/** 只比较用户输入，允许旧任务在重启前继续写回复与 checkpoint。 */
export function restartUserVersion(session: SessionLike): string {
  return crypto.createHash('sha256').update(JSON.stringify((session.messages || []).filter(m => m.role === 'user'))).digest('hex');
}

/** 同目录原子替换，避免进程退出留下半份记录。 */
function writeRecord(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
}

/** 登记和恢复共用校验；坏记录改名隔离，不能阻塞其他会话登记。 */
function readRecords(configDir: string, log: RestartResumeLog): Array<{ file: string; record: ResumeRecord }> {
  const dir = path.join(configDir, 'restart-resume');
  if (!fs.existsSync(dir)) return [];
  const records: Array<{ file: string; record: ResumeRecord }> = [];
  for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.json'))) {
    const file = path.join(dir, name);
    let raw: string;
    try { raw = fs.readFileSync(file, 'utf8'); }
    catch (error) {
      // IO 故障不能伪装成坏 JSON 后继续登记，否则可能绕过已有待处理任务。
      throw Object.assign(new Error(`读取续接记录失败：${file}`), { cause: error });
    }
    try {
      const value: unknown = JSON.parse(raw);
      records.push({ file, record: recordSchema.parse(value) });
    } catch (error) {
      // 错误示范：吞掉解析错误后继续使用类型断言，会让非法状态永久隐身。
      log('ERROR', 'restart_resume_record_invalid', { file, ...restartErrorDetail(error) });
      if (error instanceof SyntaxError || error instanceof z.ZodError) {
        fs.renameSync(file, `${file}.invalid-${crypto.randomUUID()}`);
      }
    }
  }
  return records;
}

/** 过期必须转为可通知的终态，不再阻塞同会话的新登记。 */
function expireRecord(file: string, record: ResumeRecord): void {
  if (record.state === 'pending' && record.expiresAt < Date.now()) {
    record.state = 'skipped'; record.reasonCode = 'expired'; record.reason = '续接任务已过期';
    writeRecord(file, record);
  }
}

/** CLI 必须显式指定会话和续接指令，普通重启不登记任务。 */
export function registerRestartResume(configDir: string, session: SessionLike, text: string,
  log: RestartResumeLog = (level, event, detail) => console.error(level, event, detail)): ResumeRecord {
  // 必须传入含完整 messages 的会话对象；若误传 getSessionMeta 元数据，userVersion 会退化为 SHA256("[]")
  // 导致重启后被 recoverRestartResumes 误判为 new_input 并静默跳过。
  if (!Array.isArray(session?.messages)) {
    throw new Error('登记重启续接需要包含完整 messages 的会话对象，不能使用仅含元数据的记录');
  }
  const instanceFile = path.join(configDir, 'server-instance.json');
  // 首次部署钩子时旧服务尚无实例文件，仍允许显式登记本次发布。
  const sourceInstance = fs.existsSync(instanceFile)
    ? JSON.parse(fs.readFileSync(instanceFile, 'utf8')).id : 'pre-hook-deployment';
  const record = recordSchema.parse({
    id: crypto.randomUUID(), sessionId: session.id, sourceInstance,
    expiresAt: Date.now() + 30 * 60 * 1000, userVersion: restartUserVersion(session), text, state: 'pending',
  });
  for (const old of readRecords(configDir, log)) {
    expireRecord(old.file, old.record);
    if (old.record.sessionId === session.id && ['pending', 'dispatching'].includes(old.record.state)) {
      throw new Error(`该会话已有未消费的重启续接记录：${old.file}`);
    }
  }
  writeRecord(path.join(configDir, 'restart-resume', `${record.id}.json`), record);
  return record;
}

/** 发布当前实例身份，登记命令据此确认任务来自旧进程。 */
export function publishRestartInstance(configDir: string, id: string): void {
  writeRecord(path.join(configDir, 'server-instance.json'), { id, pid: process.pid });
}

type RecoveryDeps = {
  configDir: string; instanceId: string;
  loadSession: (id: string) => SessionLike | null;
  isBusy: (id: string) => boolean;
  dispatch: (sessionId: string, text: string, requestId: string) => MessageSubmissionResult;
  log: RestartResumeLog;
  notify: (sessionId: string, reason: string, taskId: string) => void;
};

/** 投递与通知分别确认，通知重试绝不能重新启动 Agent。 */
function notifyResult(file: string, record: ResumeRecord, deps: RecoveryDeps): void {
  if (!['skipped', 'uncertain'].includes(record.state) || record.notified) return;
  // 错误示范：只保存任务终态就跳过后续扫描，会永久丢失保存失败的通知。
  deps.notify(record.sessionId, record.reason || record.state, record.id);
  record.notified = true;
  writeRecord(file, record);
}

/** 仅决定本次任务是否可以投递，明确区分每个预期内跳过原因。 */
function skipReason(record: ResumeRecord, session: SessionLike | null, busy: boolean): Pick<ResumeRecord, 'reasonCode' | 'reason'> | null {
  if (!session) return { reasonCode: 'session_missing', reason: '会话不存在或已删除' };
  if (busy) return { reasonCode: 'busy', reason: '会话正在运行或服务正在退出' };
  if (restartUserVersion(session) !== record.userVersion) return { reasonCode: 'new_input', reason: '会话已有新的用户输入' };
  return null;
}

/** 同步占用后投递；崩溃窗口保守处理，不自动重放可能有副作用的请求。 */
function dispatchRecord(file: string, record: ResumeRecord, deps: RecoveryDeps): void {
  const session = deps.loadSession(record.sessionId);
  const requestId = `restart-resume:${record.id}`;
  if (session?.messages?.some(m => m.clientMessageId === requestId)) {
    record.state = 'dispatched'; return;
  }
  const skipped = skipReason(record, session, deps.isBusy(record.sessionId));
  if (skipped) { record.state = 'skipped'; Object.assign(record, skipped); return; }
  record.state = 'dispatching';
  writeRecord(file, record);
  try {
    const result = deps.dispatch(record.sessionId,
      `【计划重启续接】服务已重新启动。${record.text}\n这是一次性启动回执，请继续验证并报告结果，不要再次执行重启。`, requestId);
    if (result.accepted === true) record.state = 'dispatched';
    else {
      record.state = result.persisted ? 'uncertain' : 'skipped';
      record.reasonCode = 'dispatch_rejected'; record.reason = result.reason;
      deps.log('WARN', 'restart_resume_dispatch_rejected', { id: record.id, sessionId: record.sessionId, ...result });
    }
  } catch (error) {
    record.state = 'uncertain'; record.reasonCode = 'dispatch_failed';
    record.reason = error instanceof Error ? error.message : String(error);
    deps.log('ERROR', 'restart_resume_dispatch_failed', { id: record.id, sessionId: record.sessionId, ...restartErrorDetail(error) });
  }
}

/** 就绪后扫描；终态任务只补通知，非法记录不会阻塞其他任务。 */
export function recoverRestartResumes(deps: RecoveryDeps): void {
  for (const { file, record } of readRecords(deps.configDir, deps.log)) {
    let stage = 'recover';
    try {
      if (record.sourceInstance === deps.instanceId || record.state === 'dispatched'
        || (['skipped', 'uncertain'].includes(record.state) && record.notified)) continue;
      expireRecord(file, record);
      if (record.state === 'dispatching') {
        record.state = 'uncertain'; record.reasonCode = 'dispatch_interrupted'; record.reason = '上次投递过程中服务退出，请人工确认';
      } else if (record.state === 'pending') dispatchRecord(file, record, deps);
      writeRecord(file, record);
      stage = 'notify';
      notifyResult(file, record, deps);
      deps.log('INFO', 'restart_resume_result', { id: record.id, sessionId: record.sessionId, state: record.state, reasonCode: record.reasonCode, reason: record.reason, notified: record.notified });
    } catch (error) {
      deps.log('ERROR', 'restart_resume_failed', { file, id: record.id, sessionId: record.sessionId, stage, ...restartErrorDetail(error) });
    }
  }
}
