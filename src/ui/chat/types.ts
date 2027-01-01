import type { QuestionHistorySegment } from '../../shared/question-history';
import type { ToolDetailRef } from '../../shared/tool-details';

export type MessageRole = 'user' | 'assistant' | 'system' | string;

export interface ChatHandlerConfig {
  buildWelcomeMarkup: (agent: string) => string;
  nextLocalId: (prefix?: string) => string;
  renderAttachmentLabels: (attachments: unknown[], options?: unknown) => string;
  autoResize: () => void;
  recoverToolDetails: (action: 'refresh' | 'authenticate') => void;
  saveQuickMessage: (text: string) => boolean;
  hasQuickMessage: (text: string) => boolean;
  rebuildCurrentSession: (anchor?: { clientMessageId?: string; timestamp?: string }) => void;
  truncateSessionForEdit: (anchor: { clientMessageId?: string; timestamp?: string }) => void;
}

export interface ChatMessage {
  role?: MessageRole;
  content?: string;
  format?: 'user-input-failure';
  attachments?: unknown[];
  clientMessageId?: string;
  /** 仅前端内存态使用的两阶段投递状态；未确认送达前不进入服务端历史。 */
  deliveryStatus?: 'sending' | 'unconfirmed' | 'failed';
  deliveryError?: string | null;
  timestamp?: string;
  segments?: AssistantSegment[];
  toolCalls?: ToolCallSegment[];
  /** 只延迟可按身份取回的工具详情，文字和工具顺序仍完整。 */
  toolDetailsDeferred?: boolean;
  retryAction?: {
    id?: string;
    type?: string;
    label?: string;
    used?: boolean;
  };
  firstResponseAt?: unknown;
  lastAppendedAt?: unknown;
  completedAt?: unknown;
  runtimeId?: string | null;
  streamSeq?: number;
  [key: string]: unknown;
}

export interface RenderMessagesOptions {
  preserveViewport?: boolean;
  immediate?: boolean;
  progressive?: boolean;
  historyPending?: boolean;
  source?: string;
  loadContextReason?: string | null;
  /** 调用方预计算好的整表指纹（避免 manager 与 renderer 重复遍历大工具日志）。 */
  snapshotKey?: string;
  /** 调用方预计算好的逐条指纹（透传给虚拟列表复用）。 */
  itemFingerprints?: readonly string[];
  [key: string]: unknown;
}

export interface PrependHistoryOptions {
  preserveScroll?: boolean;
  skipScrollbar?: boolean;
  [key: string]: unknown;
}

export interface AppendErrorOptions {
  type?: string;
  dismissible?: boolean;
  style?: string;
  icon?: string;
}

export interface TextSegment {
  type: 'text';
  text: string;
  format?: 'user-input-failure';
  phase?: 'process' | 'final';
}

/** 网站失败说明以独立分段投递，其他文字增量沿用普通 Markdown。 */
export interface ChatTextDelta {
  sessionId?: string;
  messageId?: string;
  runtimeId?: string | null;
  streamSeq?: number;
  text: string;
  phase?: 'process' | 'final';
  separateTextSegment?: true;
}

export interface ToolCallSegment {
  type?: 'tool_call';
  id?: string;
  name?: string;
  detailRef?: ToolDetailRef;
  input?: unknown;
  result?: unknown;
  kind?: string | null;
  meta?: Record<string, unknown> | null;
  done?: boolean;
  [key: string]: unknown;
}

export interface ToolGroupSegment {
  type: 'tool_group';
  items: ToolCallSegment[];
}

export interface RuntimeActivitySegment {
  type: 'runtime_activity';
  activityId: string;
  agent: string;
  kind: string;
  title: string;
  detail?: string;
  status: string;
  sourceEventType?: string;
  timestamp?: string;
  parentActivityId?: string | null;
  meta?: Record<string, unknown> | null;
}

export type AssistantSegment = TextSegment | ToolCallSegment | ToolGroupSegment | RuntimeActivitySegment | QuestionHistorySegment;

export type DisplaySegment = TextSegment | (ToolCallSegment & { type: 'tool_call' }) | ToolGroupSegment | RuntimeActivitySegment | QuestionHistorySegment;
