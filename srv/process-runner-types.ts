import type { TurnModel } from '../src/shared/turn-model';

// Process Runner 共享领域类型：只定义跨 adapter 使用的最小形状，避免整体 any 逃逸。

export type ViewerLike = {
  readyState?: number;
  send?: (raw: string) => void;
  sessionEventAcks: Map<string, number>;
  [key: string]: any;
};

export type SessionLike = {
  id: string;
  agent?: string;
  title?: string;
  model?: string | null;
  permissionMode?: string;
  cwd?: string | null;
  projectId?: string | null;
  updated?: string;
  messages?: any[];
  totalCost?: number;
  totalUsage?: Record<string, any> | null;
  [key: string]: any;
};

export type LiveSteerOutcome =
  | { outcome: 'steered'; turnId?: string | null; fallback?: boolean }
  | { outcome: 'unavailable'; reason: string };

export interface SessionSteerAdapter {
  /** 尝试将消息实时注入当前活动回合；返回 unavailable 时由上层平滑转入待发队列。 */
  tryLiveSteer(input: {
    text: string;
    clientMessageId: string;
    skills?: import('./skill-menu-handler').PreparedSkills['skills'];
  }): Promise<LiveSteerOutcome>;
}

export type RuntimeEntryLike = Partial<TurnModel> & {
  sessionId: string;
  runtimeId?: string | null;
  /** 单调递增的流式游标，每产生一次运行态内容更新或增量广播递增 1，用于前后端幂等对账。 */
  streamSeq?: number;
  bumpStreamSeq?: () => number;
  agent?: string;
  ws?: ViewerLike;
  viewers?: Set<ViewerLike>;
  outputPath?: string;
  errorPath?: string;
  codexCheckpointId?: string | null;
  codexAppServer?: boolean;
  /** 统一运行中追加适配器，屏蔽 Codex / OpenCode / Antigravity 生命周期差异。 */
  steerAdapter?: SessionSteerAdapter;
  /** 原生服务控制能力：停止必须等待真实退出，追加返回对应消息的投递确认。 */
  agyStopReason?: string;
  agyNativeClose?: 'closed' | 'failed';
  stopAgy?: () => Promise<void>;
  stopOpenCode?: () => Promise<void>;
  /** 兼容 OpenCode 服务直测入口，运行控制面统一走 steerAdapter。 */
  steerOpenCode?: (text: string, clientMessageId: string) => Promise<import('./opencode-service').OpenCodeDelivery>;
  finalized?: boolean;
  /** 与当前运行条目绑定的用户停止意图，失败回滚通过 token 防止覆盖后续请求。 */
  userAbortRequested?: boolean;
  userAbortRequestToken?: object;
  [key: string]: any;
};

export type PlogFn = (level: string, event: string, payload?: Record<string, any>) => void;

export type WsSendFn = (viewer: ViewerLike, message: Record<string, any>) => void;
