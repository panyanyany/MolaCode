import { randomUUID } from 'node:crypto';
import type { AgyPermissionOption, AgyPermissionView } from '../src/shared/agy-permissions';
import { acpRecord } from './agy-runtime';

type Outcome = { outcome: { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string } };
type Pending = { view: AgyPermissionView; resolve: (result: Outcome) => void };
const cancelled: Outcome = { outcome: { outcome: 'cancelled' } };
const MAX_PENDING = 8;

/** 审批生命周期归当前回合所有；随机公开身份在进程重启后不会复用。 */
export function createAgyPermissions(publish: (sessionId: string) => void) {
  const turns = new Map<string, ReturnType<typeof start>>();

  function start(sessionId: string) {
    turns.get(sessionId)?.cancel();
    const pending = new Map<string, Pending>();
    const turn = {
      snapshot: () => Array.from(pending.values(), item => item.view),
      request(nativeId: string | undefined, value: unknown): Promise<Outcome> {
        const raw = acpRecord(value);
        if (!nativeId || raw.sessionId !== nativeId || turns.get(sessionId) !== turn || pending.size >= MAX_PENDING) {
          return Promise.resolve(cancelled);
        }

        // 仅传单次授权，持久 allow/deny 规则仍由 agy 本机设置维护。
        const options: AgyPermissionOption[] = [];
        const optionIds = new Set<string>();
        for (const candidate of Array.isArray(raw.options) ? raw.options : []) {
          const { optionId, kind, name } = acpRecord(candidate);
          if ((kind !== 'allow_once' && kind !== 'reject_once') || typeof optionId !== 'string'
            || !optionId || optionId.length > 256 || optionIds.has(optionId)) continue;
          optionIds.add(optionId);
          options.push({ optionId, kind, name: typeof name === 'string' ? name.slice(0, 120) : '' });
        }
        if (!options.some(option => option.kind === 'allow_once') || !options.some(option => option.kind === 'reject_once')) {
          return Promise.resolve(cancelled);
        }

        const tool = acpRecord(raw.toolCall);
        const input = acpRecord(tool.rawInput);
        const title = typeof tool.title === 'string' ? tool.title : 'Antigravity 工具请求';
        const detail = [input.CommandLine, input.command, input.TargetFile, input.FilePath, input.path, input.file_path]
          .filter((field): field is string => typeof field === 'string' && field !== title)
          .join('\n');
        // 审批不能藏起超长命令的末尾，无法完整展示时取消本次请求。
        if (title.length > 4096 || detail.length > 4096) return Promise.resolve(cancelled);
        const view = { requestId: randomUUID(), title, detail, options };
        return new Promise(resolve => {
          pending.set(view.requestId, { view, resolve });
          publish(sessionId);
        });
      },
      answer(requestId: string, optionId: string): boolean {
        const item = pending.get(requestId);
        if (!item || !item.view.options.some(option => option.optionId === optionId)) return false;
        pending.delete(requestId);
        item.resolve({ outcome: { outcome: 'selected', optionId } });
        publish(sessionId);
        return true;
      },
      cancel(): void {
        if (turns.get(sessionId) !== turn) return;
        turns.delete(sessionId);
        if (!pending.size) return;
        for (const item of pending.values()) item.resolve(cancelled);
        pending.clear();
        publish(sessionId);
      },
    };
    turns.set(sessionId, turn);
    return turn;
  }

  return {
    start,
    snapshot: (sessionId: string): AgyPermissionView[] => turns.get(sessionId)?.snapshot() ?? [],
    answer: (sessionId: string, requestId: string, optionId: string): boolean =>
      turns.get(sessionId)?.answer(requestId, optionId) ?? false,
  };
}
