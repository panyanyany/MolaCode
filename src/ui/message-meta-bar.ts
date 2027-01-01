import { replyNow } from '../session/reply-time';
import { bindReplyClock } from './reply-clock';
import { createMessageActionMenu } from './message-meta-actions';
import { rebuildCurrentSession, truncateSessionForEdit } from './chat/context';
import { buildMessageAnchor, hasMessageAnchor } from './message-anchor';
import { logAssistantCopyResolve, logAssistantCopyWrite, logAssistantRebuildMenuClick } from './message-meta-debug';
import { listPendingTasks, pendingTaskLabel } from '../shared/pending-tasks';

type CopyTextFn = (text: string, onCopied?: () => void, onFailed?: () => void) => void;
type QuickMessageFn = (text: string) => boolean;

type MessageSegmentLike = {
  text?: unknown;
  content?: unknown;
};

type MessageLike = {
  content?: unknown;
  segments?: unknown;
  model?: unknown;
  displayModel?: unknown;
  status?: unknown;
  timestamp?: unknown;
  clientMessageId?: unknown;
  deliveryStatus?: 'sending' | 'unconfirmed' | 'failed';
  firstResponseAt?: unknown;
  lastAppendedAt?: unknown;
  completedAt?: unknown;
  /** 本轮用户消息发出的时间：用来算「等了多久」，firstResponseAt 只覆盖输出阶段。 */
  turnStartedAt?: unknown;
  toolCalls?: unknown;
};

type UserMetaOptions = {
  copyText: CopyTextFn;
  content: string;
  message?: MessageLike | null;
  saveQuickMessage: QuickMessageFn;
  hasQuickMessage: QuickMessageFn;
};

type AssistantMetaOptions = {
  copyText: CopyTextFn;
  message: MessageLike | null;
};

const META_BAR_SELECTOR = '.msg-meta-bar';
const META_LEFT_SELECTOR = '.msg-meta-left';
function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0 || hours > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(' ');
}

function parseTime(value: unknown): number | null {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return null;
  const time = new Date(raw).getTime();
  return Number.isNaN(time) ? null : time;
}

function formatClock(value: unknown): string {
  const time = parseTime(value);
  if (time === null) return '';
  return formatClockTime(time);
}

function formatClockTime(time: number): string {
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function collectSegmentText(segments: unknown): string {
  if (!Array.isArray(segments)) return '';
  return segments
    .map((segment) => {
      if (!segment) return '';
      const item = segment as MessageSegmentLike;
      if (typeof item.text === 'string') return item.text;
      if (typeof item.content === 'string') return item.content;
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

export function extractCopyText(message: MessageLike | null | undefined, fallbackContent = ''): string {
  const content = normalizeText(message?.content);
  if (content) return content;
  const segmentText = collectSegmentText(message?.segments);
  if (segmentText) return segmentText;
  return normalizeText(fallbackContent);
}

export function formatReplyTiming(message: MessageLike | null | undefined, now = replyNow()): string {
  const start = parseTime(message?.timestamp);
  const first = parseTime(message?.firstResponseAt);
  const completed = parseTime(message?.completedAt);
  const turnStart = parseTime(message?.turnStartedAt);
  const status = String(message?.status || '');
  const streaming = status === 'streaming';
  const last = (streaming ? null : completed) ?? parseTime(message?.lastAppendedAt);
  const label = streaming ? '更新' : status === 'failed' ? '中断' : '完成';
  const parts: string[] = [];

  // 「等了多久」只能从本轮开始时间算起：firstResponseAt 是首个内容到达的时刻，
  // 曾出现「模型等了 44 分钟才一次性吐出全部内容」却显示成「完成（0s）」的误读。
  const waitMs = turnStart !== null && first !== null ? first - turnStart : null;
  if (first !== null) {
    const waitText = waitMs !== null && waitMs >= 1000 ? `（等待 ${formatDuration(waitMs)}）` : '';
    parts.push(`首响 ${formatClockTime(first)}${waitText}`);
  } else if (streaming && turnStart !== null) {
    // 还没有首响时显示等待中，而不是「回复时间 --:--:--」。
    const waited = formatDuration(now - turnStart);
    parts.push(waited ? `等待中 ${waited}` : '等待中');
  }
  // 新记录按整轮起止时间计算，旧终态缺少完成时间，保留原有输出跨度。
  const origin = streaming || completed !== null ? turnStart ?? start ?? first : start;
  if (streaming && first !== null && last === null && origin !== null) {
    parts.push('已耗时 ' + formatDuration(Math.max(0, now - origin)));
  }
  if (last !== null) {
    const end = streaming ? Math.max(now, last) : last;
    const spanMs = origin !== null ? end - origin : 0;
    const spanText = formatDuration(spanMs);
    // 亚秒跨度不显示耗时（0s 没有信息量，还会让人以为这一轮瞬间完成）。
    // 错误示范：对仍在流式的消息也写「完成」——它显示的其实是「最近一次追加内容的时间」，
    // 用户会误以为这一轮已经结束（曾把卡住时的 lastAppendedAt 误读成完成时间）。
    const durationText = spanMs >= 1000 && spanText
      ? `（${streaming ? '已耗时 ' : ''}${spanText}）`
      : '';
    // 一次性输出完的消息首响与最后追加同一时刻：再写一遍「完成 <同刻>」只是重复同一时间戳，
    // 旧实现此时不输出完成段，这里保持同一呈现。
    const redundantSameInstant = first !== null && last === first && !durationText;
    if (!redundantSameInstant) {
      parts.push(`${label} ${formatClockTime(last)}${durationText}`);
    }
  }
  // 主会话把活派给子代理后自己不再产出事件，界面会看着像卡住：这里显式说明在等谁。
  const pendingTasks = streaming ? listPendingTaskLabels(message?.toolCalls) : [];
  if (pendingTasks.length > 0) {
    const silentSince = last ?? turnStart;
    const waited = silentSince !== null ? formatDuration(now - silentSince) : '';
    parts.push(`等待子代理 ${pendingTasks.length} 个${pendingTasks.length <= 2 ? `（${pendingTasks.join(' / ')}）` : ''}${waited ? ` · 已 ${waited}` : ''}`);
  }
  if (parts.length > 0) return parts.join(' · ');
  const clock = formatClock(message?.lastAppendedAt || message?.firstResponseAt || message?.timestamp);
  return clock ? `回复时间 ${clock}` : '回复时间 --:--:--';
}

/**
 * 未完成的 task 标签：done 为 false 时说明子代理还在跑（子代理细节不进主会话事件流）。
 * 判定规则与服务端空闲看门狗共用 src/shared/pending-tasks.ts，避免两侧口径分叉。
 */
function listPendingTaskLabels(toolCalls: unknown): string[] {
  return listPendingTasks(toolCalls)
    .map((task) => pendingTaskLabel(task))
    .filter((label) => !!label);
}

/**
 * 历史消息没有服务端投影的 `turnStartedAt` 时，按列表顺序用前一条 user 消息的时间补齐。
 * 单次遍历、就地标注：新消息已带该字段，这里只服务旧数据（避免等待时长被算成 0）。
 */
export function annotateTurnStartedAtMessages(messages: readonly unknown[] | null | undefined): void {
  const list = Array.isArray(messages) ? messages : [];
  let lastUserTimestamp = '';
  for (const message of list) {
    if (!message || typeof message !== 'object') continue;
    const role = String((message as { role?: unknown }).role || '');
    if (role === 'user') {
      lastUserTimestamp = String((message as { timestamp?: unknown }).timestamp || '').trim();
      continue;
    }
    if (role !== 'assistant') continue;
    if (!lastUserTimestamp) continue;
    const prevMs = Date.parse(lastUserTimestamp);
    if (!Number.isFinite(prevMs)) continue;
    const stored = String((message as { turnStartedAt?: unknown }).turnStartedAt || '').trim();
    const storedMs = Date.parse(stored);
    // 本轮起点不可能晚于用户发出消息的时刻；服务重启恢复等场景会把起点写成更晚的重启时刻，
    // 这里取更早的那个，保证「等待时长」不会因为坏值变成 0。
    if (!Number.isFinite(storedMs) || prevMs < storedMs) {
      (message as { turnStartedAt?: unknown }).turnStartedAt = lastUserTimestamp;
    }
  }
}

export function formatReplyModel(message: MessageLike | null | undefined): string {
  const model = normalizeText(message?.displayModel) || normalizeText(message?.model);
  return `模型 ${model || '未知'}`;
}

function formatAssistantMetaLeft(message: MessageLike | null | undefined): string {
  return [formatReplyTiming(message), formatReplyModel(message)].filter(Boolean).join(' · ');
}

function createMetaBar(): { bar: HTMLDivElement; left: HTMLDivElement; right: HTMLDivElement } {
  const bar = document.createElement('div');
  bar.className = 'msg-meta-bar';

  const left = document.createElement('div');
  left.className = 'msg-meta-left';

  const right = document.createElement('div');
  right.className = 'msg-meta-right';

  bar.appendChild(left);
  bar.appendChild(right);
  return { bar, left, right };
}

function extractRenderedBubbleTextFromMeta(root: HTMLElement | null): string {
  const bubble = root?.closest('.msg-bubble');
  if (!(bubble instanceof HTMLElement)) return '';
  const clone = bubble.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('.msg-meta-bar, .msg-actions').forEach((node) => node.remove());
  return (clone.innerText || clone.textContent || '').trim();
}

function summarizeMetaDom(root: HTMLElement | null): Record<string, unknown> {
  const messageRoot = root?.closest('.msg');
  const bubble = root?.closest('.msg-bubble');
  return {
    hasRoot: !!root,
    rootConnected: !!root?.isConnected,
    messageClass: messageRoot instanceof HTMLElement ? messageRoot.className : null,
    bubbleChildCount: bubble?.children.length || 0,
    messageTextNodes: bubble?.querySelectorAll('.msg-text, .msg-segment-text').length || 0,
    bubbleTextLength: bubble instanceof HTMLElement ? (bubble.innerText || bubble.textContent || '').trim().length : 0,
  };
}

export function updateAssistantMetaLeft(bubble: HTMLElement | null, message: MessageLike | null | undefined): void {
  if (!bubble) return;
  const bar = bubble.querySelector(META_BAR_SELECTOR);
  const left = bar?.querySelector(META_LEFT_SELECTOR);
  if (!(left instanceof HTMLElement)) return;
  left.textContent = formatAssistantMetaLeft(message);
  bindReplyClock(left, message?.status === 'streaming' ? () => formatAssistantMetaLeft(message) : null);
}

export function createAssistantMetaBar(options: AssistantMetaOptions): HTMLDivElement {
  const { bar, left, right } = createMetaBar();
  bar.dataset.metaRole = 'assistant';
  const message = options.message;
  left.textContent = formatAssistantMetaLeft(message);
  bindReplyClock(left, message?.status === 'streaming' ? () => formatAssistantMetaLeft(message) : null);
  right.appendChild(createMessageActionMenu({
    copyText: options.copyText,
    text: extractCopyText(options.message),
    resolveText: (wrap) => {
      const renderedText = extractRenderedBubbleTextFromMeta(wrap);
      const cachedText = extractCopyText(options.message);
      logAssistantCopyResolve(options.message, {
        domTextLength: renderedText.length,
        cachedTextLength: cachedText.length,
        domEqualsCached: renderedText === cachedText,
        domPreview: renderedText.slice(0, 240),
        domTail: renderedText.slice(-240),
        cachedPreview: cachedText.slice(0, 240),
        cachedTail: cachedText.slice(-240),
        ...summarizeMetaDom(wrap),
      });
      return renderedText;
    },
    logCopy: (payload) => {
      logAssistantCopyWrite(options.message, payload);
    },
  }));

  return bar;
}

export function createUserMetaBar(options: UserMetaOptions): HTMLDivElement {
  const { bar, left, right } = createMetaBar();
  bar.dataset.metaRole = 'user';

  const normalized = normalizeText(options.content);
  const deliveryStatus = options.message?.deliveryStatus;
  const alreadySaved = !!normalized && options.hasQuickMessage(normalized);
  if (deliveryStatus === 'unconfirmed') {
    bar.hidden = true;
    return bar;
  }
  if (deliveryStatus === 'sending') {
    left.textContent = '发送中…';
    bar.dataset.deliveryStatus = 'sending';
    return bar;
  }
  if (deliveryStatus === 'failed') {
    left.textContent = '发送失败';
    bar.dataset.deliveryStatus = 'failed';
    return bar;
  }
  left.textContent = alreadySaved ? '已加入快捷消息' : (normalized ? '未加入快捷消息' : '');

  if (normalized) {
    const quickButton = document.createElement('button');
    quickButton.type = 'button';
    quickButton.className = 'msg-meta-btn';
    quickButton.textContent = alreadySaved ? '已加入' : '加入快捷消息';
    quickButton.setAttribute('aria-label', alreadySaved ? '已加入快捷消息' : '加入快捷消息');
    quickButton.disabled = alreadySaved;
    quickButton.addEventListener('click', () => {
      if (quickButton.disabled) return;
      if (!options.saveQuickMessage(normalized)) return;
      left.textContent = '已加入快捷消息';
      quickButton.textContent = '已加入';
      quickButton.setAttribute('aria-label', '已加入快捷消息');
      quickButton.disabled = true;
    });
    right.appendChild(quickButton);
  }

  right.appendChild(createMessageActionMenu({
    copyText: options.copyText,
    text: extractCopyText(options.message, options.content),
    onRebuildSession: () => {
      const anchor = buildMessageAnchor(options.message);
      logAssistantRebuildMenuClick(anchor, normalized);
      rebuildCurrentSession(anchor);
    },
    onTruncateSessionForEdit: hasMessageAnchor(buildMessageAnchor(options.message)) ? () => {
      const anchor = buildMessageAnchor(options.message);
      truncateSessionForEdit(anchor);
    } : null,
  }));

  return bar;
}
