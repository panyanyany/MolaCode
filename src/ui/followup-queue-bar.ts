// 输入区上方的待发送队列条：展示服务端内存态 Follow-up 队列，支持编辑退回草稿、取消、继续发送与清空。

import type { QueuePausedReason, QueuedFollowUpSummary, SessionQueueSnapshot } from '../shared/followup-queue';

const EMPTY_QUEUE: SessionQueueSnapshot = { items: [], pausedReason: null };
const queueStates = new Map<string, SessionQueueSnapshot>();

interface FollowUpQueueBarOptions {
  getContainer: () => HTMLElement | null;
  getCurrentSessionId: () => string | null;
  onCancel: (sessionId: string, clientMessageId: string, restoreToInput: boolean) => void;
  onResume: (sessionId: string) => void;
  onClear: (sessionId: string) => void;
}

let barOptions: FollowUpQueueBarOptions | null = null;

export function setupFollowUpQueueBar(options: FollowUpQueueBarOptions): void {
  barOptions = options;
  renderFollowUpQueueBar(options.getCurrentSessionId());
}

export function getSessionQueueState(sessionId: string | null | undefined): SessionQueueSnapshot {
  if (!sessionId) return EMPTY_QUEUE;
  return queueStates.get(sessionId) ?? EMPTY_QUEUE;
}

export function setSessionQueueState(
  sessionId: string | null | undefined,
  snapshot: { items?: QueuedFollowUpSummary[]; pausedReason?: QueuePausedReason },
): void {
  if (!sessionId) return;
  const items = Array.isArray(snapshot.items) ? snapshot.items : [];
  const pausedReason: QueuePausedReason = snapshot.pausedReason === 'user_abort' || snapshot.pausedReason === 'turn_failed'
    ? snapshot.pausedReason
    : null;
  if (items.length === 0) {
    queueStates.delete(sessionId);
  } else {
    queueStates.set(sessionId, { items, pausedReason });
  }
  if (barOptions && barOptions.getCurrentSessionId() === sessionId) {
    renderFollowUpQueueBar(sessionId);
  }
}

/** 实时追加降级入队但 session_queue_updated 尚未到达时，幂等补入本端队列视图避免闪烁。 */
export function upsertQueuedItemOptimistic(
  sessionId: string | null | undefined,
  item: QueuedFollowUpSummary | undefined,
): void {
  if (!sessionId || !item?.clientMessageId) return;
  const current = getSessionQueueState(sessionId);
  if (current.items.some((entry) => entry.clientMessageId === item.clientMessageId)) return;
  setSessionQueueState(sessionId, {
    items: [...current.items, item],
    pausedReason: current.items.length === 0 ? null : current.pausedReason,
  });
}

export function clearAllQueueStates(): void {
  queueStates.clear();
  if (barOptions) renderFollowUpQueueBar(barOptions.getCurrentSessionId());
}

function summarizeText(item: QueuedFollowUpSummary): string {
  const normalized = String(item.text || '').replace(/\s+/g, ' ').trim();
  if (normalized) return normalized;
  return item.attachmentCount > 0 ? '（仅附件消息）' : '（空消息）';
}

function pausedLabel(reason: Exclude<QueuePausedReason, null>): string {
  return reason === 'user_abort'
    ? '已暂停：上一轮已停止，确认后继续发送'
    : '已暂停：上一轮执行失败，请检查后继续发送';
}

export function renderFollowUpQueueBar(sessionId: string | null | undefined): void {
  const container = barOptions?.getContainer();
  if (!container || !barOptions) return;
  if (sessionId && barOptions.getCurrentSessionId() !== sessionId) return;
  const state = getSessionQueueState(sessionId);
  container.innerHTML = '';
  if (!sessionId || state.items.length === 0) {
    container.hidden = true;
    return;
  }
  container.hidden = false;

  const header = document.createElement('div');
  header.className = 'followup-queue-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'followup-queue-title-wrap';
  const title = document.createElement('span');
  title.className = 'followup-queue-title';
  title.textContent = `待发送队列（${state.items.length}）`;
  titleWrap.appendChild(title);

  const status = document.createElement('span');
  status.className = state.pausedReason ? 'followup-queue-status is-paused' : 'followup-queue-status';
  status.textContent = state.pausedReason ? pausedLabel(state.pausedReason) : '本轮结束后自动发送';
  titleWrap.appendChild(status);
  header.appendChild(titleWrap);

  const headerActions = document.createElement('div');
  headerActions.className = 'followup-queue-header-actions';
  if (state.pausedReason) {
    const resumeBtn = document.createElement('button');
    resumeBtn.type = 'button';
    resumeBtn.className = 'followup-queue-btn is-primary';
    resumeBtn.textContent = '继续发送';
    resumeBtn.addEventListener('click', () => barOptions?.onResume(sessionId));
    headerActions.appendChild(resumeBtn);
  }
  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'followup-queue-btn';
  clearBtn.textContent = '清空';
  clearBtn.addEventListener('click', () => barOptions?.onClear(sessionId));
  headerActions.appendChild(clearBtn);
  header.appendChild(headerActions);
  container.appendChild(header);

  const list = document.createElement('div');
  list.className = 'followup-queue-list';
  state.items.forEach((item, index) => {
    const row = document.createElement('div');
    row.className = 'followup-queue-item';
    row.dataset.clientMessageId = item.clientMessageId;

    const indexEl = document.createElement('span');
    indexEl.className = 'followup-queue-index';
    indexEl.textContent = `#${index + 1}`;
    row.appendChild(indexEl);

    const textEl = document.createElement('span');
    textEl.className = 'followup-queue-text';
    textEl.textContent = summarizeText(item);
    textEl.title = item.text || '';
    row.appendChild(textEl);

    if (item.attachmentCount > 0) {
      const badge = document.createElement('span');
      badge.className = 'followup-queue-attachment-badge';
      badge.textContent = `${item.attachmentCount} 个附件`;
      row.appendChild(badge);
    }

    const actions = document.createElement('div');
    actions.className = 'followup-queue-item-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'followup-queue-btn';
    editBtn.textContent = '编辑';
    editBtn.title = '撤回到输入框编辑';
    editBtn.setAttribute('aria-label', `编辑第 ${index + 1} 条排队消息`);
    editBtn.addEventListener('click', () => barOptions?.onCancel(sessionId, item.clientMessageId, true));
    actions.appendChild(editBtn);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'followup-queue-btn is-danger';
    removeBtn.textContent = '取消';
    removeBtn.title = '移出待发送队列';
    removeBtn.setAttribute('aria-label', `取消第 ${index + 1} 条排队消息`);
    removeBtn.addEventListener('click', () => barOptions?.onCancel(sessionId, item.clientMessageId, false));
    actions.appendChild(removeBtn);

    row.appendChild(actions);
    list.appendChild(row);
  });
  container.appendChild(list);
}
