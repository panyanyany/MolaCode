import { composeState, connectionState, sessionRunRevision, sessionState, subscribeAuthToken, subscribeWorkspaceContext } from '../state';
import { isSkillAgent } from '../shared/skill-references';
import type { SkillBinding } from '../shared/skill-menu';
import type { AttachmentItem } from '../types';
import { send } from '../ws/connection';
import { getActiveTurnIdentity } from '../ws/handlers';
import { onWsEvent } from '../ws/events';
import { appendError } from './chat/errors';
import { finishGenerating } from './chat/streaming';
import { showToast } from './toast';
import { createSkillDraft } from './skill-draft';
import { createSkillMenuController } from './skill-menu';

interface PendingMessage {
  clientMessageId: string;
  sessionId: string;
  workspace: string;
  rawText: string;
  skillBindings?: SkillBinding[];
  attachments: AttachmentItem[];
}

/** 在输入区统一管理技能菜单、草稿归属和被拒绝的消息。普通消息沿用网站的待发送记录。 */
export function setupSkillComposer(options: {
  input: HTMLTextAreaElement;
  button: HTMLButtonElement;
  panel: HTMLElement;
  choose(query: string): void;
  getPending(): PendingMessage | null;
  clearPending(id: string): void;
  refreshDraft(): void;
}) {
  const { input, button, panel, choose } = options;
  const context = () => ({
    sessionId: sessionState.currentSessionId, agent: sessionState.currentAgent, cwd: sessionState.currentCwd,
  });
  const draft = createSkillDraft({
    input, send, choose, notify: showToast, context,
    connected: () => !!connectionState.authToken && connectionState.ws?.readyState === WebSocket.OPEN,
  });
  const menu = createSkillMenuController({ panel, button, input,
    enabled: () => !!sessionState.currentSessionId && isSkillAgent(sessionState.currentAgent),
    load: draft.load, cached: draft.cached, select: draft.select });
  const steering = new Map<string, { sessionId: string; bindings: SkillBinding[] }>();
  const contextKey = () => JSON.stringify(context());
  let owner = contextKey();
  let warmup: ReturnType<typeof setTimeout>;

  /** 等待会话切换稳定，避免快速浏览侧栏时逐个启动目录读取。 */
  function scheduleWarmup() {
    clearTimeout(warmup);
    if (!sessionState.currentSessionId || document.hidden) return;
    warmup = setTimeout(() => {
      if (!document.hidden && owner === contextKey()) void draft.prefetch();
    }, 250);
  }

  /** 失效时同时撤下可点击的旧选项，是否恢复草稿由回执独立判断。 */
  function invalidateMenu(reason: 'context' | 'rejected') {
    menu.closePanel();
    if (reason === 'context') draft.reset();
    else draft.clearCatalog();
  }

  function reset() {
    owner = contextKey();
    invalidateMenu('context');
    scheduleWarmup();
  }
  function syncContext() {
    if (owner !== contextKey()) reset();
  }
  subscribeWorkspaceContext(syncContext);
  document.addEventListener('webcoding-auth-restored', scheduleWarmup);
  document.addEventListener('visibilitychange', scheduleWarmup);
  subscribeAuthToken(() => {
    steering.clear();
    const pending = options.getPending();
    if (pending?.skillBindings) options.clearPending(pending.clientMessageId);
    reset();
  });

  /** 等待手打引用校验时，不把后来修改的附件、权限或回合带入原发送操作。 */
  const sendContext = () => JSON.stringify([
    contextKey(), sessionState.currentMode, sessionState.currentModel, sessionState.reasoningEffort,
    sessionState.codexProviderOverride, composeState.isGenerating, sessionState.currentSessionRunning,
    sessionRunRevision, getActiveTurnIdentity(sessionState.currentSessionId),
    composeState.pendingAttachments.map(item => item.id), composeState.uploadingAttachments.map(item => item.id),
  ]);
  function prepareSend(submit: (bindings?: SkillBinding[]) => void) {
    syncContext();
    const before = sendContext();
    void draft.prepareSend(bindings => {
      if (before === sendContext()) submit(bindings);
      else showToast('附件、会话设置或回合已改变，请确认后重新发送。');
    });
  }

  /** 追加的原文由现有回执处理器回填，仅在恢复成功时还原来源。 */
  function sendSteer(packet: {
    sessionId: string;
    clientMessageId: string;
    text: string;
    attachments?: unknown[];
    mode?: 'auto' | 'queue';
    skillBindings?: SkillBinding[];
  }) {
    // 切换会话不终止追加。保留绑定直至自己的回执到达或连接失效。
    if (packet.skillBindings) steering.set(packet.clientMessageId, { sessionId: packet.sessionId, bindings: packet.skillBindings });
    send(packet);
  }
  onWsEvent('steer_result', (result: { sessionId: string; clientMessageId: string; accepted: boolean; restored: boolean }) => {
    const pending = steering.get(result.clientMessageId);
    if (!pending || pending.sessionId !== result.sessionId) return;
    steering.delete(result.clientMessageId);
    if (result.accepted || result.sessionId !== sessionState.currentSessionId) return;
    invalidateMenu('rejected');
    if (result.restored) {
      draft.resetInput(pending.bindings);
      options.refreshDraft();
    }
  });
  onWsEvent('queued_message_cancelled', (packet: {
    sessionId: string;
    restoreToInput?: boolean;
    restored?: boolean;
    item?: { skillBindings?: SkillBinding[] };
  }) => {
    if (!packet?.restoreToInput || !packet?.restored || packet.sessionId !== sessionState.currentSessionId) return;
    if (packet.item?.skillBindings?.length) {
      draft.resetInput(packet.item.skillBindings);
      options.refreshDraft();
    }
  });
  onWsEvent('skill_usage', draft.updateUsage);
  onWsEvent('connection_disconnected', () => {
    clearTimeout(warmup);
    steering.clear();
    invalidateMenu('context');
  });

  // 迟到的拒绝不能结束新会话，也不能覆盖新草稿或新附件。
  onWsEvent('error', (packet: { code: string; clientMessageId: string; sessionId: string; message?: string }) => {
    const pending = options.getPending();
    if (packet?.code !== 'skill_rejected' || !pending || packet.clientMessageId !== pending.clientMessageId
      || packet.sessionId !== pending.sessionId) return;
    options.clearPending(pending.clientMessageId);
    if (pending.workspace !== contextKey()) return;
    invalidateMenu('rejected');
    if (composeState.isGenerating) finishGenerating(packet.sessionId, 'skill_rejected');
    if (!input.value && !composeState.pendingAttachments.length && !composeState.uploadingAttachments.length) {
      input.value = pending.rawText;
      draft.resetInput(pending.skillBindings);
      composeState.pendingAttachments = pending.attachments;
      options.refreshDraft();
    }
    appendError(packet.message || '技能引用失效，请重新选择。');
  });

  return { menu, syncContext, contextKey, prepareSend, sendSteer, resetDraft: draft.resetInput };
}
