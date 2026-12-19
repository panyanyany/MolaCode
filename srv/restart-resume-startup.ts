// 启动适配器：就绪检查、内部投递与持久化通知由此统一装配。
import crypto from 'node:crypto';
import type { SessionLike } from './process-runner-types';
import type { MessageSubmissionResult } from './message-submission';
import { publishRestartInstance, recoverRestartResumes, restartErrorDetail, type RestartResumeLog } from './restart-resume';
import { advanceSessionNotification } from './session-read-state';

type StartupDeps = {
  configDir: string; host: string; port: number;
  loadSession: (id: string) => SessionLike | null;
  saveSession: (session: SessionLike) => void;
  isBusy: (id: string) => boolean;
  submitMessage: (msg: { sessionId: string; text: string; clientMessageId: string }) => MessageSubmissionResult;
  log: RestartResumeLog;
  checkReady?: (url: string) => Promise<void>;
};

/** 通配监听通过回环自检；固定 IPv6 地址按 URL 规则加方括号。 */
export function restartReadinessUrl(host: string, port: number): string {
  const target = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  return `http://${target.includes(':') ? `[${target}]` : target}:${port}/`;
}

/** 仅确认网站 HTTP 入口可用，不改变既有认证和路由。 */
async function checkHttpReady(url: string): Promise<void> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`HTTP readiness ${response.status}`);
}

/** 通知与任务各自确认；若通知已落盘但确认写入失败，再次恢复也不重复追加。 */
export function saveRestartNotification(deps: Pick<StartupDeps, 'loadSession' | 'saveSession'>,
  sessionId: string, reason: string, taskId: string): void {
  const session = deps.loadSession(sessionId);
  if (!session) return;
  const messageId = `restart-resume-notice:${taskId}`;
  if (session.messages?.some(message => message.messageId === messageId)) return;
  const current = structuredClone(session);
  current.messages = [...(current.messages || []), {
    role: 'system', messageId, timestamp: new Date().toISOString(),
    content: `计划重启续接未自动执行：${reason}。请检查任务状态后手动继续。`,
  }];
  advanceSessionNotification(current);
  deps.saveSession(current);
}

/** 监听成功后调用一次；阶段失败保留原始堆栈与未完成记录，不伪装成其他故障。 */
export async function resumeAfterServerReady(deps: StartupDeps): Promise<void> {
  const instanceId = crypto.randomUUID();
  let stage = 'publish-instance';
  try {
    publishRestartInstance(deps.configDir, instanceId);
    stage = 'http-readiness';
    await (deps.checkReady || checkHttpReady)(restartReadinessUrl(deps.host, deps.port));
    stage = 'recover';
    recoverRestartResumes({
      ...deps, instanceId,
      dispatch: (sessionId, text, clientMessageId) => deps.submitMessage({ sessionId, text, clientMessageId }),
      notify: (sessionId, reason, taskId) => saveRestartNotification(deps, sessionId, reason, taskId),
    });
  } catch (error) {
    deps.log('ERROR', 'restart_resume_startup_failed', { stage, ...restartErrorDetail(error) });
  }
}
