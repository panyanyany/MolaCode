import type { ActiveSessionLoadState, SessionLoadContext } from '../types';
import type { SessionSynchronizer, SessionSyncStatus } from './session-synchronizer';
import { matchesSessionLoad } from './session-load-identity';
import { resolveSnapshotWritePolicy, type SnapshotWriteSnapshot } from './snapshot-write-policy';

/** HTTP 只为已应用且仍在缓存中的响应正文提交 validator。 */
export type SnapshotApplicationResult =
  | { outcome: 'rejected' }
  | { outcome: 'applied'; ownsRepresentation?: () => boolean };

type CorrectionSnapshot = SnapshotWriteSnapshot & { eventSequence?: unknown; loadRequestId?: unknown };

type RecoveryEffects = {
  getState: () => { currentSessionId: string | null; activeSessionLoad: ActiveSessionLoadState | null };
  open: (sessionId: string, options: { forceSync: true; blocking: false; context: SessionLoadContext }) => void;
  publish: (sessionId: string, status: SessionSyncStatus) => void;
  logFailure: (sessionId: string, reason: string) => void;
  notifyRetry: (sessionId: string) => void;
};

/** 集中处理校正请求的归属、启动和失败，界面只消费状态变化。 */
export function createSessionSyncRecovery(synchronizer: SessionSynchronizer, effects: RecoveryEffects) {
  return {
    needsSnapshot: (sessionId: string) => synchronizer.needsSnapshot(sessionId),

    start(sessionId: string): void {
      if (synchronizer.setSnapshotRecoveryStatus(sessionId, 'syncing')) effects.publish(sessionId, 'syncing');
    },

    request(sessionId: string): void {
      const { currentSessionId, activeSessionLoad } = effects.getState();
      if (sessionId !== currentSessionId || activeSessionLoad || synchronizer.getStatus(sessionId) === 'retry') return;
      effects.open(sessionId, { forceSync: true, blocking: false, context: { reason: 'event_correction' } });
    },

    inspectSnapshot(sessionId: string, snapshot: CorrectionSnapshot) {
      // 错误示范：仅按 sessionId 接受迟到响应，旧加载会结束当前的校正。
      if (!matchesSessionLoad(effects.getState().activeSessionLoad, snapshot)) return { kind: 'unrelated' } as const;
      const { eventSequence } = snapshot;
      const policy = resolveSnapshotWritePolicy(snapshot);
      if (!policy.replaceMessages || policy.lossyContent || typeof eventSequence !== 'number'
        || !Number.isSafeInteger(eventSequence) || eventSequence < synchronizer.getLastAppliedSeq(sessionId)) {
        return { kind: 'invalid' } as const;
      }
      return { kind: 'accepted', sequence: eventSequence } as const;
    },

    fail(sessionId: string, reason: string): boolean {
      if (!synchronizer.needsSnapshot(sessionId)) return false;
      if (synchronizer.setSnapshotRecoveryStatus(sessionId, 'retry')) {
        effects.logFailure(sessionId, reason);
        effects.publish(sessionId, 'retry');
        if (sessionId === effects.getState().currentSessionId) effects.notifyRetry(sessionId);
      }
      return true;
    },
  };
}
