// 外部 UUID 与原生 Agent 历史分开；旧宿主协调器映射不能作为开发会话续接。
export const RELAY_FINGERPRINT = JSON.stringify({mode:'local',kind:'relay-sandbox',version:2});
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function relayResume(entry: any, fallback?: unknown) {
  const id = entry?.runtimeId || fallback;
  if (!id) return null;
  if(entry?.runtimeFingerprint !== RELAY_FINGERPRINT || typeof id !== 'string' || !uuid.test(id))
    throw new Error('这是旧版宿主协调会话，请新建中转沙箱会话；旧历史仍然保留。');
  return id;
}
export function relayCursor(session:any,id:string) {
  const value=session?.relaySessionCursors?.[id]??0;
  if(!Number.isSafeInteger(value)||value<0)throw new Error('中转沙箱事件游标无效');
  return value;
}
export function saveRelayCursor(session:any,id:string,cursor:number) {
  if(!Number.isSafeInteger(cursor)||cursor<relayCursor(session,id))throw new Error('中转沙箱事件游标倒退');
  session.relaySessionCursors={...(session.relaySessionCursors||{}),[id]:cursor};
}
// 只转换实际事件；完整消息若已由 delta 展示，只投影尚未展示的后缀。
export function projectRelayEvent(entry:any,event:any) {
  const data=event.payload;
  if(event.type==='message') {
    if(data.role!=='assistant')return [];
    const id=data.messageId||entry.relayFallbackMessageId||`relay-message-${event.sessionId}-${event.cursor}`;
    if(!data.messageId&&!data.complete)entry.relayFallbackMessageId=id;
    if(data.complete&&!data.messageId)delete entry.relayFallbackMessageId;
    entry.relayMessageTexts??=new Map();
    const prior=entry.relayMessageTexts.get(id)||'';
    if(data.complete&&prior&&!data.text.startsWith(prior))throw new Error('中转沙箱完整消息与已展示增量不一致');
    const text=data.complete?(data.text.startsWith(prior)?data.text.slice(prior.length):data.text):data.text;
    if(data.complete)entry.relayMessageTexts.delete(id);else entry.relayMessageTexts.set(id,prior+text);
    return text?[{type:'item.completed',item:{id,type:'agent_message',text}}]:[];
  }
  if(event.type==='tool')return [{type:data.phase==='started'?'item.started':'item.completed',item:{id:data.callId,type:'command_execution',command:data.name,aggregated_output:data.text||'',exit_code:data.phase==='failed'?1:0}}];
  if(event.type==='state') {
    entry.relayState=data.state;
    if(data.state==='failed')entry.lastError=data.detail||'中转沙箱运行失败';
    return data.state==='busy'?[{type:'turn.started',turn_id:`relay-${event.cursor}`}]:[];
  }
  return [];
}
