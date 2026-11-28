import { getSessionUpdatedTimestamp } from '../../src/ui/sidebar-ordering';
import type { setupSessionManager } from '../../src/session/manager';
import type { MessageHandlerDeps } from '../../src/ws/handlers';

type ManagerDeps = Parameters<typeof setupSessionManager>[0];
const noOp = () => {};
/** 非绘制路径误入时立即失败；错误示范：Proxy 为任意未知依赖返回 noOp，会把协议漂移伪装成通过。 */
const unsupported = (): never => { throw new Error('unsupported frontend replay dependency'); };

/** 仅枚举隔离环境允许忽略的绘制回调；业务行为由真实 manager/handler 提供。 */
export function createReplayManagerUi() {
  return {
    updateCwdBadge: noOp, renderWorkspaceInsights: noOp, updateAgentScopedUI: noOp,
    setSelectedAgent: noOp, ensureStreamingPlaceholderVisible: noOp, renderPendingAttachments: noOp,
    highlightActiveSession: noOp, renderSessionList: noOp, closeSidebar: noOp, scrollToBottom: noOp,
    buildWelcomeMarkup: () => '', setStatsDisplay: noOp, getSessionUpdatedTimestamp,
    incrementRenderEpoch: noOp, clearPreviewCode: noOp,
  } satisfies Omit<ManagerDeps, 'renderMessages' | 'getSelectedAgent' | 'setCurrentAgent' | 'getSavedModeForAgent' | 'getVisibleSessions'>;
}

/** UI 占位只在 DOM 类型边界转换；新增依赖必须显式归类，不能静默扩展替身能力。 */
export function createReplayHandlerUi() {
  const element = () => document.createElement('div');
  return {
    loginOverlay: element(), appEl: element(), loginError: element(), rememberPw: null, costDisplay: element(),
    renderSessionList: noOp, prependHistoryMessages: unsupported,
    renderWorkspaceInsights: noOp, renderGitPanel: noOp, updateGitPanelBadge: noOp, appendSystemMessage: noOp,
    startNextStreamingTurn: unsupported, renderComposerRunState: noOp, updateStreamingAssistantMeta: noOp,
    recordStreamingDeltaMetrics: noOp, markStreamingProcessTextSegments: noOp, renderPendingAttachments: noOp, autoResize: noOp,
    showForceChangePassword: unsupported, restoreRememberedPasswordInput: noOp, saveRememberedPassword: noOp,
    clearRememberedPassword: noOp, handlePasswordChanged: unsupported, handleForcedLogout: unsupported,
    updateAgentScopedUI: noOp, showOptionPicker: unsupported, showClaudeModelPicker: unsupported,
    getCodexModelOptions: () => [], getOpenCodeModelOptions: () => [], getModelConfigCache: () => ({}),
    getNativeSessions: () => null, getCodexSessions: () => null, getCwdSuggestions: () => null, getDirectoryListing: () => null,
    getPendingAuthPassword: () => null, setPendingAuthPassword: noOp, setModelConfigCache: noOp,
    setCodexConfigCache: noOp, setOpencodeConfigCache: noOp, setProjects: noOp, getProjects: () => [],
    getPendingProjectSaveCallback: () => null, setPendingProjectSaveCallback: noOp,
  } satisfies Pick<MessageHandlerDeps,
    'loginOverlay' | 'appEl' | 'loginError' | 'rememberPw' | 'costDisplay' |
    'renderSessionList' | 'prependHistoryMessages' | 'renderWorkspaceInsights' | 'renderGitPanel' | 'updateGitPanelBadge' | 'appendSystemMessage' |
    'startNextStreamingTurn' | 'renderComposerRunState' | 'updateStreamingAssistantMeta' |
    'recordStreamingDeltaMetrics' | 'markStreamingProcessTextSegments' | 'renderPendingAttachments' | 'autoResize' |
    'showForceChangePassword' | 'restoreRememberedPasswordInput' | 'saveRememberedPassword' | 'clearRememberedPassword' |
    'handlePasswordChanged' | 'handleForcedLogout' | 'updateAgentScopedUI' | 'showOptionPicker' | 'showClaudeModelPicker' |
    'getCodexModelOptions' | 'getOpenCodeModelOptions' | 'getModelConfigCache' | 'getNativeSessions' | 'getCodexSessions' |
    'getCwdSuggestions' | 'getDirectoryListing' | 'getPendingAuthPassword' | 'setPendingAuthPassword' |
    'setModelConfigCache' | 'setCodexConfigCache' | 'setOpencodeConfigCache' | 'setProjects' | 'getProjects' |
    'getPendingProjectSaveCallback' | 'setPendingProjectSaveCallback'>;
}
