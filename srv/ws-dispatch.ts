// @ts-nocheck

import { detachSessionView } from './session-view';
import { createPrioritizedWsDispatcher } from './ws-message-scheduler';
import { rememberSessionEventAck } from './session-event-transport';
import { traceTerminalEventAck } from './session-terminal-delivery';

export function setupWsDispatch(handlers) {
  const sessionMutations = new Set(['answer_agy_permission', 'answer_user_input', 'stop_user_input', 'abort', 'message', 'steer',
    'cancel_queued_message', 'resume_queued_messages', 'clear_queued_messages',
    'retry_failed_session', 'delete_session', 'rename_session', 'set_session_flagged',
    'truncate_session_for_edit', 'set_mode', 'set_session_model', 'set_session_reasoning_effort', 'set_session_provider', 'set_agy_session_option']);
  function dispatchMessage(ws, msg) {
    // 专用诊断信封独立于会话命令与权威事件同步，不进入业务分支。
    if (handlers.handleDiagnosticMessage?.(ws, msg)) return;
    const boundSessionId = String(msg?.sessionId || handlers.wsSessionMap?.get(ws) || '').trim();
    if (sessionMutations.has(msg?.type) && boundSessionId && handlers.isSessionClearing?.(boundSessionId)) {
      const message = '会话正在重置或清理，请稍后再操作。';
      const { clientMessageId } = msg;
      // 清理窗口对所有 steer 统一返回带 disposition 的拒绝回执，避免无技能请求长期卡在 sending。
      if (msg.type === 'steer') {
        return handlers.wsSend(ws, {
          type: 'steer_result',
          accepted: false,
          disposition: 'rejected',
          sessionId: boundSessionId,
          clientMessageId,
          text: typeof msg.text === 'string' ? msg.text : '',
          message,
        });
      }
      // 技能草稿已在浏览器乐观清空，即使未进入发送处理器也必须按原消息身份拒绝。
      if (Array.isArray(msg.skillBindings) && msg.skillBindings.length && msg.type === 'message') {
        return handlers.wsSend(ws, { type: 'error', code: 'skill_rejected', sessionId: boundSessionId, clientMessageId, message });
      }
      handlers.wsSend(ws, { type: 'system_message', sessionId: boundSessionId, message });
      return;
    }
    if (msg?.type === 'delete_project' && handlers.isProjectClearing?.(msg.projectId || msg.id)) {
      handlers.wsSend(ws, { type: 'error', message: '项目内有会话正在清理，请稍后再删除项目。' });
      return;
    }
    if (typeof handlers.plog === 'function' && (msg?.type === 'preload_session' || msg?.type === 'load_session' || msg?.type === 'list_sessions')) {
      handlers.plog('INFO', 'ws_dispatch_session_message', {
        messageType: msg?.type || null,
        sessionId: msg?.sessionId || null,
        hasPreloadHandler: typeof handlers.handlePreloadSession === 'function',
        hasLoadHandler: typeof handlers.handleLoadSession === 'function',
      });
    }
    switch (msg.type) {
      case 'get_agy_permissions':
        handlers.handleGetAgyPermissions(ws, msg);
        break;
      case 'answer_agy_permission':
        handlers.handleAnswerAgyPermission(ws, msg);
        break;
      case 'get_user_input':
        handlers.handleGetUserInput(ws, msg);
        break;
      case 'stop_user_input':
        // 服务同步占用原问题身份，异步 RPC 回执及错误由服务统一反馈。
        void handlers.handleStopUserInput(ws, msg);
        break;
      case 'answer_user_input':
        handlers.handleAnswerUserInput(ws, msg);
        break;
      case 'relay_session_action':
        void handlers.handleRelaySessionAction(ws,msg);
        break;
      case 'list_sessions':
        handlers.sendSessionList(ws);
        break;
      case 'get_projects':
        handlers.wsSend(ws, { type: 'projects_config', projects: handlers.loadProjectsConfig().projects });
        break;
      case 'get_session_skills':
        void handlers.skillMenu.handle(ws, msg);
        break;
      case 'get_quick_messages':
        handlers.handleGetQuickMessages(ws, msg);
        break;
      case 'get_debug_settings':
        // 调试设置属于可选扩展能力，装配缺失时不能终止整个 WebSocket 消息回调。
        if (typeof handlers.handleGetDebugSettings === 'function') {
          handlers.handleGetDebugSettings(ws, msg);
        } else {
          handlers.wsSend?.(ws, { type: 'error', message: 'get_debug_settings handler unavailable' });
        }
        break;
      case 'get_notify_config':
        handlers.wsSend(ws, { type: 'notify_config', config: handlers.getNotifyConfigMasked() });
        break;
      case 'get_codex_config':
        handlers.wsSend(ws, { type: 'codex_config', config: handlers.getCodexProvidersPayload() });
        break;
      case 'get_opencode_config': {
        // 目录读取是本地小文件操作（通常 <1ms），只在异常缓慢时记日志；不引入 Redis 级别的缓存。
        const readStartedAt = Date.now();
        const directory = handlers.getOpencodeProviderDirectory();
        const readDurationMs = Date.now() - readStartedAt;
        if (readDurationMs > 50) {
          handlers.plog?.('WARN', 'opencode_provider_directory_slow', { durationMs: readDurationMs });
        }
        handlers.wsSend(ws, { type: 'opencode_config', config: directory });
        break;
      }
      case 'get_model_config':
        handlers.wsSend(ws, { type: 'model_config', config: handlers.getModelConfigMasked() });
        break;
      case 'fetch_models':
        handlers.handleFetchModels(ws, msg);
        break;
      case 'get_model_list':
        handlers.handleGetModelList(ws, msg);
        break;
      case 'save_notify_config':
        handlers.handleSaveNotifyConfig(ws, msg.config);
        break;
      case 'save_quick_messages':
        handlers.handleSaveQuickMessages(ws, msg);
        break;
      case 'save_debug_settings':
        // 与读取路径保持一致，避免单个设置消息导致连接处理进程退出。
        if (typeof handlers.handleSaveDebugSettings === 'function') {
          handlers.handleSaveDebugSettings(ws, msg.settings);
        } else {
          handlers.wsSend?.(ws, { type: 'error', message: 'save_debug_settings handler unavailable' });
        }
        break;
      case 'test_notify':
        handlers.handleTestNotify(ws, msg);
        break;
      case 'save_model_config':
        handlers.handleSaveModelConfig(ws, msg.config);
        break;
      case 'save_project':
        handlers.handleSaveProject(ws, msg);
        break;
      case 'delete_project':
        handlers.handleDeleteProject(ws, msg);
        break;
      case 'rename_project':
        handlers.handleRenameProject(ws, msg);
        break;
      case 'move_project_to_front':
        handlers.handleMoveProjectToFront(ws, msg);
        break;
      case 'set_project_pinned':
        handlers.handleSetProjectPinned(ws, msg);
        break;
      case 'list_cwd_suggestions':
        handlers.handleListCwdSuggestions(ws, msg);
        break;
      case 'browse_directory':
        handlers.handleBrowseDirectory(ws, msg);
        break;
      case 'list_native_sessions':
        handlers.handleListNativeSessions(ws, msg);
        break;
      case 'import_native_session':
        handlers.handleImportNativeSession(ws, msg);
        break;
      case 'list_codex_sessions':
        handlers.handleListCodexSessions(ws, msg);
        break;
      case 'import_codex_session':
        handlers.handleImportCodexSession(ws, msg);
        break;
      case 'git_command':
        handlers.handleGitCommand(ws, msg);
        break;
      case 'get_projects_git_status':
        if (typeof handlers.handleGetProjectsGitStatus === 'function') {
          Promise.resolve(handlers.handleGetProjectsGitStatus(ws, msg)).catch((error) => {
            handlers.plog?.('WARN', 'ws_projects_git_status_unhandled', {
              error: error?.message || String(error),
              stack: error?.stack || null,
            });
          });
        }
        break;
      case 'get_tunnel_status':
        handlers.handleGetTunnelStatus(ws, msg);
        break;
      case 'tunnel_start':
        handlers.handleTunnelStart(ws, msg);
        break;
      case 'tunnel_stop':
        handlers.handleTunnelStop(ws, msg);
        break;
      case 'install_cloudflared':
        handlers.handleInstallCloudflared(ws, msg);
        break;
      case 'check_update':
        handlers.handleCheckUpdate(ws, msg);
        break;
      case 'new_session':
        handlers.handleNewSession(ws, msg);
        break;
      case 'load_session':
        handlers.handleLoadSession(ws, msg.sessionId, msg);
        break;
      case 'focus_session':
        // focus 是 HTTP 快照路径的事件路由绑定命令；它必须保持轻量，不能退化为 load_session。
        if (typeof handlers.handleFocusSession === 'function') {
          handlers.handleFocusSession(ws, msg.sessionId, msg);
        } else {
          handlers.wsSend(ws, { type: 'error', message: 'focus_session handler unavailable' });
        }
        break;
      case 'session_read':
        if (typeof handlers.handleSessionRead === 'function') {
          handlers.handleSessionRead(ws, msg.sessionId, msg.notificationVersion);
        } else {
          handlers.wsSend(ws, { type: 'error', message: 'session_read handler unavailable' });
        }
        break;
      case 'preload_session':
        if (typeof handlers.handlePreloadSession === 'function') {
          handlers.handlePreloadSession(ws, msg.sessionId, msg);
        } else if (typeof handlers.handleLoadSession === 'function') {
          handlers.handleLoadSession(ws, msg.sessionId, msg);
        } else {
          handlers.wsSend(ws, { type: 'error', message: 'preload_session handler unavailable' });
        }
        break;
      case 'request_session_history':
        handlers.handleRequestSessionHistory(ws, msg.sessionId, msg.loadedCount, msg.requestSeq, msg);
        break;
      case 'replay_session_events':
        handlers.handleReplaySessionEvents(ws, msg.sessionId, msg.afterSeq);
        break;
      case 'session_event_ack':
        // ack 除确认送达外，还作为该连接可安全消费权威事件的凭证；旧客户端不会 ack，仍走 session_info 回退。
        if (rememberSessionEventAck(ws, msg)) {
          traceTerminalEventAck(ws, String(msg.sessionId).trim(), Number(msg.lastAppliedSeq), handlers.plog);
        } else if (typeof handlers.plog === 'function') {
          // 非法 ack 不中断连接，但要保留协议异常痕迹；不记录客户端可控的完整文本。
          handlers.plog('WARN', 'session_event_ack_invalid', {
            hasSessionId: !!String(msg?.sessionId || '').trim(),
            sessionIdLength: String(msg?.sessionId || '').length,
            lastAppliedSeqType: typeof msg?.lastAppliedSeq,
            lastAppliedSeqIsInteger: Number.isInteger(Number(msg?.lastAppliedSeq)),
          });
        }
        break;
      case 'delete_session':
        handlers.handleDeleteSession(ws, msg.sessionId);
        break;
      case 'rename_session':
        handlers.handleRenameSession(ws, msg.sessionId, msg.title);
        break;
      case 'set_session_flagged':
        handlers.handleSetSessionFlagged(ws, msg.sessionId, msg.flagged);
        break;
      case 'truncate_session_for_edit':
        handlers.handleTruncateSessionForEdit(ws, msg);
        break;
      case 'set_mode':
        handlers.handleSetMode(ws, msg.sessionId, msg.mode);
        break;
      case 'get_agy_session_options':
      case 'get_session_settings':
        void handlers.handleSessionSettings(ws, msg);
        break;
      case 'set_agy_session_option':
        void handlers.handleAgySettings(ws, msg);
        break;
      case 'set_session_model':
        handlers.handleSetSessionModel(ws, msg);
        break;
      case 'set_session_reasoning_effort':
        handlers.handleSetSessionReasoningEffort(ws, msg);
        break;
      case 'set_session_provider':
        handlers.handleSetSessionProvider(ws, msg);
        break;
      case 'message':
        handlers.handleMessage(ws, msg);
        break;
      case 'steer_status':
      case 'steer':
        handlers.handleSteer(ws, msg);
        break;
      case 'cancel_queued_message':
        handlers.handleCancelQueuedMessage?.(ws, msg);
        break;
      case 'resume_queued_messages':
        handlers.handleResumeQueuedMessages?.(ws, msg);
        break;
      case 'clear_queued_messages':
        handlers.handleClearQueuedMessages?.(ws, msg);
        break;
      case 'retry_failed_session':
        handlers.handleRetryFailedSession(ws, msg);
        break;
      case 'change_password':
        handlers.handleChangePassword(ws, msg);
        break;
      case 'abort':
        handlers.handleAbort(ws, msg);
        break;
      case 'detach_view':
        detachSessionView(handlers.wsSessionMap, handlers.activeProcesses, ws, msg.sessionId);
        break;
      default:
        handlers.wsSend(ws, { type: 'error', message: `server.ts skeleton does not support: ${msg.type}` });
        break;
    }
  }

  // preload 是低优先级任务；权威 load_session 可插队并取消同会话排队 preload。
  const scheduler = createPrioritizedWsDispatcher(dispatchMessage);
  const dispatchWsMessage = (ws, msg) => scheduler.dispatch(ws, msg);
  dispatchWsMessage.dispose = (ws) => {
    handlers.handleDiagnosticDisconnect?.(ws);
    scheduler.dispose(ws);
  };
  dispatchWsMessage.getQueuedPreloadCount = (ws, sessionId) => scheduler.getQueuedPreloadCount(ws, sessionId);
  return dispatchWsMessage;
}
