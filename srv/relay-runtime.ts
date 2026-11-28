import { importRelayUserHistory, relayReadEventImported } from './relay-session-history';
import { existsSync } from 'node:fs';
import { RELAY_FINGERPRINT, relayResume, relayCursor, saveRelayCursor, projectRelayEvent } from './relay-session-link';

// 中转沙箱使用独立会话身份；宿主 Codex 的原生线程不写入网页 Codex 映射。
export function setupRelayRuntime(deps: any, codexRuntime: any) {
  const { processEnv = process.env, getRuntimeSessionState, getRuntimeSessionId,
    setRuntimeSessionState, loadSession, saveSession } = deps;
  const fingerprint = RELAY_FINGERPRINT;
  const pendingInputs = new Map<string,{messageId:string;text:string;sentAt:string;consumed?:boolean}>();
  function buildRelaySpawnSpec(session: any, options: any = {}) {
    if (session.permissionMode === 'plan') throw new Error('中转沙箱暂不支持网页 Plan 模式，请切换默认模式；交付审核仍按项目配置执行。');
    if (options.attachments?.length) throw new Error('中转沙箱暂不接受网页附件，请使用项目内文件路径。');
    // 类型请求与普通文字共用CLI校验和准入，不在网页增加模型调用入口。
    const input = options.request !== undefined ? {request: options.request}
      : typeof options.command === 'string' ? {command: options.command}
      : {prompt: String(options.inputText || '')};
    const own=session.messages?.at(-1);
    if(own?.role==='user'&&own.content===String(options.inputText||'')&&own.messageId)
      pendingInputs.set(session.id,{messageId:own.messageId,text:own.content,sentAt:new Date().toISOString()});
    const cwd = session.cwd || processEnv.HOME || process.cwd();
    const state = getRuntimeSessionState?.(session, { agent: 'relay' });
    const runtimeId = relayResume(state?.entry, getRuntimeSessionId?.(session, { agent: 'relay' }));
    const entry = processEnv.RELAY_SANDBOX_ENTRY;
    if (entry && !existsSync(entry)) throw new Error(`中转沙箱入口不存在：${entry}，请先构建 relay-sandbox。`);
    // 只传宿主 CLI 所需环境，避免将网页登录口令等带入子进程。
    const env = Object.fromEntries(Object.entries(processEnv).filter(([key]) =>
      ['PATH', 'HOME', 'USERPROFILE', 'LANG', 'TERM', 'CODEX_HOME', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'RELAY_HOST_COMMAND'].includes(key) || key.startsWith('LC_')));
    const args = [...(entry ? [entry] : []),
      ...(processEnv.RELAY_SANDBOX_HOME ? ['--home', processEnv.RELAY_SANDBOX_HOME] : []),
      'chat', '--cwd', cwd, '--json', '--input-json'];
    return { command: entry ? process.execPath : (processEnv.RELAY_SANDBOX_COMMAND || 'relay-sandbox'),
      args, env, cwd, parser: 'relay', mode: 'default', resume: !!runtimeId,
      runtimeFingerprint: fingerprint, channelKey: state?.key || null,
      channelDescriptor: state?.descriptor || null, useShell: false,
      inputText: `${JSON.stringify({...input, ...(runtimeId ? {sessionId: runtimeId, after: relayCursor(session,runtimeId)} : {})})}\n`,
      warningMessage: null, threadReset: null };
  }
  function processRelayEvent(entry: any, event: any, sessionId: string) {
    if (event.type === 'relay.session') {
      const session = loadSession?.(sessionId);
      if(event.version!==2)throw new Error('中转沙箱返回了旧版宿主会话协议，请更新CLI。');
      relayResume({runtimeId:event.sessionId,runtimeFingerprint:fingerprint});
      if (entry.relaySessionId && entry.relaySessionId !== event.sessionId)
        throw new Error('中转沙箱会话身份发生冲突');
      entry.relaySessionId=event.sessionId;
      if (session && event.sessionId) {
        setRuntimeSessionState(session, { runtimeId: event.sessionId, runtimeFingerprint: fingerprint,
          channelDescriptor: entry.runtimeChannelDescriptor || null },
        {agent: 'relay', channelKey: entry.runtimeChannelKey || null, channelDescriptor: entry.runtimeChannelDescriptor || null});
        saveSession(session);
      }
      return;
    }
    if(event.type==='relay.event') {
      const session=loadSession?.(sessionId), value=event.event;
      if(!session||!value||value.sessionId!==entry.relaySessionId||!Number.isSafeInteger(value.cursor)||value.cursor<1)throw new Error('中转沙箱事件身份或游标无效');
      if(value.cursor<=relayCursor(session,value.sessionId))return;
      const imported=importRelayUserHistory(session,value.sessionId,[value],pendingInputs.get(sessionId));
      if(imported){saveSession(session);deps.broadcastRelayHistory?.(session);}
      if(!relayReadEventImported(session,value.sessionId,value.cursor))
        for(const projected of projectRelayEvent(entry,value))codexRuntime.processCodexEvent(entry,projected,sessionId);
      saveRelayCursor(session,value.sessionId,value.cursor);saveSession(session);return;
    }
    if(event.type==='relay.gap') {entry.relayGap=event;entry.lastWarning=`中转沙箱历史事件缺失：${event.from}–${event.to}`;deps.wsSend?.(entry.ws,{type:'system_message',sessionId,message:entry.lastWarning});return;}
    if (event.type === 'relay.readonly') {
      // 错误示范：将只读结果投影成助手消息，或凭可选ID提前绑定正式会话。
      const result = typeof event.result === 'string' ? event.result : JSON.stringify(event.result, null, 2);
      deps.wsSend?.(entry.ws, {type: 'system_message', sessionId,
        message: `中转沙箱 ${event.command}：\n${result}`});
      return;
    }
    if (event.type === 'thread.started') return;
    if (event.type === 'relay.error') {
      entry.lastErrorPhase = event.phase;
      entry.lastError = event.phase ? `[${event.phase}] ${event.message}` : event.message;
      return;
    }
    if (event.type.startsWith('relay.')) return;
    // 复用成熟的消息和工具结果投影，不复制 Codex 渲染器。
    throw new Error('中转沙箱返回了不支持的旧事件协议');
  }
  return {buildRelaySpawnSpec, processRelayEvent};
}
