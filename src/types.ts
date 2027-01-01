import type { QuestionHistorySegment } from './shared/question-history';
import type { AgySessionOptions } from './shared/agy-session-options';
import type { TurnModel } from './shared/turn-model';
import type { SessionCacheEntry, CachedSessionSnapshot } from './session/session-cache-types';
import type { QueuePausedReason, QueuedFollowUpSummary, SteerDisposition } from './shared/followup-queue';

// === WebSocket Message Types ===

export interface WsAuthMessage {
  type: 'auth';
  token?: string;
  password?: string;
}

export interface WsAuthResultMessage {
  type: 'auth_result';
  success: boolean;
  token?: string;
  error?: string;
  mustChangePassword?: boolean;
}

export interface WsSessionListMessage {
  type: 'session_list';
  sessions: SessionMeta[];
}

export interface WsSessionDebugMessage {
  type: 'session_debug';
  group: 'connection-efficiency' | 'codex-steering';
  event: string;
  payload?: Record<string, unknown>;
}

export interface WsDebugSettingsMessage {
  type: 'debug_settings_config';
  settings: Record<string, boolean>;
}

export interface WsSteerResultMessage {
  type: 'steer_result';
  retryClientMessageId?: string;
  accepted: boolean;
  disposition?: SteerDisposition;
  queuedItem?: QueuedFollowUpSummary;
  sessionId?: string;
  clientMessageId?: string;
  text?: string;
  message?: string;
  fallback?: boolean;
  turnId?: string | null;
  errorKind?: string | null;
}

export interface WsSessionQueueUpdatedMessage {
  type: 'session_queue_updated';
  sessionId: string;
  items: QueuedFollowUpSummary[];
  pausedReason: QueuePausedReason;
}

export interface WsSessionInfoMessage {
  turnModel?: TurnModel;
  type: 'session_info';
  sessionId: string;
  /** 服务端原样回传 load_session 的请求 ID；preload 和服务端主动快照没有该字段。 */
  loadRequestId?: string | null;
  title?: string;
  agent: string;
  mode?: string;
  settingsRevision?: number;
  permissionModeRevision?: number;
  model?: string;
  reasoningEffort?: string | null;
  codexProviderOverride?: string | null;
  claudeProviderOverride?: string | null;
  agyOptions?: AgySessionOptions;
  cwd?: string;
  isRunning?: boolean;
  hasUnread?: boolean;
  notificationVersion?: number;
  readVersion?: number;
  messages: ChatMessage[];
  historyTotal?: number;
  historyBuffered?: number;
  historyPending?: boolean;
  historyRemaining?: number;
  /** 服务端已返回当前会话的完整权威窗口，客户端不得用旧缓存补回消息。 */
  authoritative?: boolean;
  /** 本次操作删除了历史消息，客户端必须替换消息列表而不是合并缓存。 */
  replaceMessages?: boolean;
  activeRuntime?: RuntimeInfo;
  runtimeCount?: number;
  eventSequence?: number;
  queuedMessages?: QueuedFollowUpSummary[];
  queuePausedReason?: QueuePausedReason;
}

/** 服务端权威的可重放会话事实；客户端后续只按连续序号应用。 */
export interface SessionEvent {
  eventId: string;
  sessionId: string;
  sessionSeq: number;
  type: string;
  timestamp: string;
  payload: Record<string, unknown>;
  commandId?: string;
}

export interface WsSessionEventMessage {
  type: 'session_event';
  event: SessionEvent;
}

export interface WsSessionEventCorrectionMessage {
  type: 'session_event_correction';
  sessionId: string;
  message?: string;
}

export interface WsTextDeltaMessage {
  type: 'text_delta';
  delta: string;
  sessionId?: string;
}

export interface WsToolStartMessage {
  type: 'tool_start';
  toolCallId: string;
  toolName: string;
  input?: unknown;
  sessionId?: string;
}

export interface WsToolEndMessage {
  type: 'tool_end';
  toolCallId: string;
  output?: string;
  isError?: boolean;
  sessionId?: string;
}

export interface WsRuntimeActivityMessage {
  type: 'runtime_activity';
  sessionId?: string;
  agent: string;
  activityId: string;
  parentActivityId?: string | null;
  kind: string;
  title: string;
  detail?: string;
  status: string;
  sourceEventType?: string;
  timestamp?: string;
  meta?: Record<string, unknown> | null;
}

export interface WsDoneMessage {
  type: 'done';
  sessionId?: string;
  totalCost?: number;
  totalUsage?: TokenUsage;
}

export interface WsErrorMessage {
  type: 'error';
  message: string;
  sessionId?: string;
}

export interface WsGitResultMessage {
  type: 'git_result';
  command: string;
  output?: string;
  error?: string;
}

export interface WsProjectsConfigMessage {
  type: 'projects_config';
  projects: Project[];
}

export interface WsSessionFlaggedMessage {
  type: 'session_flagged';
  sessionId: string;
  flagged: boolean;
}

export type ServerMessage =
  | WsAuthResultMessage
  | WsSteerResultMessage
  | WsSessionListMessage
  | WsSessionDebugMessage
  | WsDebugSettingsMessage
  | WsSessionInfoMessage
  | WsTextDeltaMessage
  | WsToolStartMessage
  | WsToolEndMessage
  | WsRuntimeActivityMessage
  | WsDoneMessage
  | WsErrorMessage
  | WsGitResultMessage
  | WsProjectsConfigMessage
  | WsSessionFlaggedMessage
  | { type: string; [key: string]: unknown };

// === Domain Types ===

export interface SessionMeta {
  id: string;
  title?: string;
  agent: string;
  mode?: string;
  model?: string;
  reasoningEffort?: string | null;
  codexProviderOverride?: string | null;
  claudeProviderOverride?: string | null;
  permissionModeRevision?: number;
  cwd?: string;
  isRunning?: boolean;
  hasUnread?: boolean;
  notificationVersion?: number;
  readVersion?: number;
  flagged?: boolean;
  updatedAt?: number;
  createdAt?: number;
  updated?: string;       // ISO string from server
  importedFrom?: string;
  projectId?: string;
}

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string | MessageSegment[];
  id?: string;
  createdAt?: number;
  clientMessageId?: string;
  /** 仅前端内存态使用的两阶段投递状态；未确认送达前不进入服务端历史。 */
  deliveryStatus?: 'sending' | 'unconfirmed' | 'failed';
  deliveryError?: string | null;
  timestamp?: string;
  attachments?: unknown[];
}

export type MessageSegment =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; toolCallId: string; toolName: string; input?: unknown; output?: string; isError?: boolean; isDone?: boolean }
  | { type: 'image'; mediaType: string; data: string }
  | QuestionHistorySegment;

export interface Project {
  id: string;
  name: string;
  path: string;
  sortPriority?: number;
  pinned?: boolean;
  pinnedAt?: number;
}

export interface RuntimeInfo {
  name: string;
  [key: string]: unknown;
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
}

export interface SessionSnapshot extends WsSessionInfoMessage {
  totalCost?: number;
  totalUsage?: TokenUsage;
  // Frontend load-flow marker; finalizeLoadedSession may persist it into the cached snapshot.
  complete?: boolean;
}

// === State Types ===

export interface ConnectionState {
  ws: WebSocket | null;
  authToken: string | null;
  reconnectAttempts: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  pendingInitialSessionLoad: boolean;
}

export type SessionSyncReason =
  | 'foreground_resync'
  | 'reconnect_resync'
  | 'background_task_sync'
  | 'completion_sync'
  | 'event_correction'
  | 'active_session_refresh';

export interface SessionLoadContext {
  reason: SessionSyncReason;
  // Historical lightweight UI follow-up for session switches; new UI intents should prefer open options or active load state.
  focusComposerAfterLoad?: boolean;
}

export interface ActiveSessionLoadState {
  sessionId: string;
  /** 权威加载及其恢复共用的请求身份，避免旧错误关闭新遮罩。 */
  loadRequestId?: string;
  /** UI 等待的是消息正文、后台校验还是连接恢复；不与历史分页进度混用。 */
  phase?: 'reading_local' | 'loading_messages' | 'checking' | 'recovering_connection';
  chainRequestId?: string;
  blocking: boolean;
  context: SessionLoadContext | null;
  closeSidebarOnApply?: boolean;
  historyRequestSeq?: number;
  historyRequestStartedAt?: number;
  snapshot: CachedSessionSnapshot | null;
}

export interface SessionRenderOptions {
  immediate?: boolean;
  progressive?: boolean;
  historyPending?: boolean;
  preserveViewport?: boolean;
  source?: string;
  loadContextReason?: SessionSyncReason | null;
}

export interface SessionState {
  currentSessionId: string | null;
  sessions: SessionMeta[];
  sessionCache: Map<string, SessionCacheEntry>;
  currentAgent: string;
  currentMode: string;
  currentModel: string;
  reasoningEffort?: string | null;
  codexProviderOverride?: string | null;
  claudeProviderOverride?: string | null;
  currentCwd: string | null;
  currentSessionRunning: boolean;
  loadedHistorySessionId: string | null;
  activeSessionLoad: ActiveSessionLoadState | null;
  currentHistoryTotal: number;
  currentHistoryBuffered: number;
  currentHistoryPending: boolean;
  currentHistoryLoading: boolean;
  currentHistoryRequestSeq: number;
  currentActiveRuntime: RuntimeInfo | null;
  currentRuntimeCount: number;
}

export interface ComposeState {
  isGenerating: boolean;
  pendingText: string;
  activeToolCalls: Map<string, any>;
  pendingAttachments: AttachmentItem[];
  uploadingAttachments: AttachmentItem[];
}

export interface AttachmentItem {
  id: string;
  file?: File;
  dataUrl?: string;
  mediaType?: string;
  name?: string;
}

export interface GitState {
  cwd: string | null;
  status: GitStatus | null;
  logEntries: GitLogEntry[];
  branchEntries: GitBranchEntry[];
  panelOpen: boolean;
  activePanelView: 'status' | 'diff' | 'log' | 'commit';
  panelDiffContent: string | null;
  filesExpanded: Set<string>;
}

export interface GitStatus {
  branch?: string;
  staged?: GitFileEntry[];
  unstaged?: GitFileEntry[];
  untracked?: string[];
}

export interface GitFileEntry {
  path: string;
  status: string;
}

export interface GitLogEntry {
  hash: string;
  message: string;
  author?: string;
  date?: string;
}

export interface GitBranchEntry {
  name: string;
  current?: boolean;
  remote?: boolean;
}
