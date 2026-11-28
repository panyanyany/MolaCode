// 真实状态、消息处理器及 DOM 气泡回归入口，不复制生产发送实现。

import {sessionState,composeState} from '../../src/state';
import {updateCachedSession} from '../../src/session/cache';
import {setupMessageHandlers,handleServerMessage} from '../../src/ws/handlers';
import {createMsgElement,appendUserMessage} from '../../src/ui/chat/message-element';
import {startGenerating,flushRender,renderStreamingSegments,updateStreamingAssistantMeta} from '../../src/ui/chat/streaming';
import { sendCodexSteeringMessage } from '../../src/ui/codex-steering';
let sequence = 0;
document.getElementById('app')!.hidden = false;
const prefix='追加前已显示的完整回复。'.repeat(80);
Object.assign(sessionState,{currentSessionId:'smoke-steer',currentAgent:'codex',currentSessionRunning:true});
const assistant={role:'assistant',status:'streaming',messageId:'live',content:prefix,segments:[{type:'text',text:prefix,phase:'final'}]};
const messages=document.getElementById('messages');
// 模拟长会话的历史节点，同时使用真实气泡工厂创建活动回复。
for(let i=0;i<181;i++){const node=document.createElement('div');node.className='msg';node.textContent='历史消息'+i;messages.append(node);}
messages.append(createMsgElement('user','开始'));
messages.append(createMsgElement('assistant',prefix,[],assistant));
sessionState.sessionCache.set('smoke-steer',{snapshot:{sessionId:'smoke-steer',agent:'codex',isRunning:true,messages:[{role:'user',content:'开始'},assistant]},weight:100,lastUsed:Date.now()});
startGenerating('regression');
setupMessageHandlers({sessionState,composeState,updateStreamingAssistantMeta,flushRender,renderStreamingSegments,recordStreamingDeltaMetrics(){},scheduleRender(){}});
(window as any).runSteeringSmoke=()=>{
 for(let i=0;i<3;i++){sendCodexSteeringMessage('smoke-steer', '追加要求'+i, {nextLocalId:()=>`smoke-${++sequence}`,appendUserMessage,send(){}});}
 handleServerMessage({type:'text_delta',sessionId:'smoke-steer',text:'后续内容',phase:'final'});
 handleServerMessage({type:'text_delta',sessionId:'smoke-steer',text:'处理中',phase:'process'});
 handleServerMessage({type:'runtime_activity',sessionId:'smoke-steer',activityId:'work',title:'运行中',status:'running'});
 const bubble=document.querySelector('#streaming-msg .msg-bubble');
 if(!bubble.textContent.includes(prefix)) throw Error('DOM prefix removed');
 const nodes=[...messages.children];
 if(nodes.at(-1).id!=='streaming-msg') throw Error('steer order differs');
 return {prefixPreserved:true,characters:prefix.length,renderedCount:nodes.length,assistantCount:document.querySelectorAll('.msg.assistant').length};
};
