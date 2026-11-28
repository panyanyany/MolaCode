import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setupRelaySessionControls } from '../../src/ui/relay-session-controls';
import { decodeRelaySessionResult } from '../../src/ws/relay-events';
// DOM 双替身验证真实挂接按钮与成熟菜单委托；不运行模型或服务器。
test('打开外部会话不发送提示词，菜单关闭不停止，操作明确发送且状态隔离', () => {
 const original=Object.getOwnPropertyDescriptor(globalThis,'document');
 const listeners=new Map<string,()=>void>();
 const button={textContent:'',title:'',type:'',className:'',setAttribute(){},addEventListener:(name:string,run:()=>void)=>listeners.set(name,run),remove(){}};
 const toolbar={appendChild(node:unknown){assert.equal(node,button);}};
 Object.defineProperty(globalThis,'document',{configurable:true,value:{createElement:()=>button,querySelector:()=>toolbar}});
 let sessionId='web-one',agent='relay',items:Array<{label:string;action:()=>void;disabled?:boolean}>=[];
 let answer:string|null='11111111-1111-4111-8111-111111111111';const sent:any[]=[],notices:string[]=[],opened:string[]=[];
 let control: ReturnType<typeof setupRelaySessionControls> | undefined;
 try{
  control=setupRelaySessionControls({getContext:()=>({sessionId,agent,cwd:'/project'}),send:msg=>sent.push(msg),showMenu:(_anchor,next)=>{items=next;},prompt:()=>answer,notify:text=>notices.push(text),openSession:id=>opened.push(id)});
  listeners.get('click')!();items.find(item=>item.label==='打开已有沙箱会话')!.action();
  assert.equal(sent.at(-1).action,'open');assert.equal(sent.at(-1).relaySessionId,answer);assert.equal('prompt' in sent.at(-1),false);
  control.handleResult({type:'relay_session_result',requestId:sent.at(-1).requestId,action:'open',success:true,sessionId:'web-one',relaySessionId:answer,result:{state:{phase:'idle'},review:{pending:true,reports:[]}}});
  assert.deepEqual(opened,['web-one']);assert.match(button.textContent,/待审/);
  listeners.get('click')!();items.find(item=>item.label==='独立审查当前证据')!.action();assert.equal(sent.at(-1).action,'review');
  const count=sent.length;control.dispose();assert.equal(sent.length,count);
  sessionId='web-other';agent='codex';assert.equal(notices.length,0);
 }finally{control?.dispose();if(original)Object.defineProperty(globalThis,'document',original);else Reflect.deleteProperty(globalThis,'document');}
});
test('协议只接收已知动作结果，不把普通聊天消息当审查通知',()=>{
 assert.equal(decodeRelaySessionResult({type:'text_delta',text:'fake'}),undefined);
 assert.equal(decodeRelaySessionResult({type:'relay_session_result',action:'unknown'}),undefined);
});
// 切换网页会话后清除显示绑定，迟到的状态不能污染当前菜单。
test('会话切换隔离状态，固定证据补审不提交开发输入', () => {
 const original=Object.getOwnPropertyDescriptor(globalThis,'document');
 let click=()=>{},changed=()=>{},sessionId='web-one';
 const button={hidden:false,textContent:'',title:'',setAttribute(){},addEventListener(_name:string,run:()=>void){click=run;},remove(){}};
 Object.defineProperty(globalThis,'document',{configurable:true,value:{createElement:()=>button,querySelector:()=>({appendChild(){}})}});
 const sent:any[]=[],notices:string[]=[];let items:any[]=[],initial='';
 const evidence='22222222-2222-4222-8222-222222222222';
 const control=setupRelaySessionControls({getContext:()=>({sessionId,agent:'relay'}),send:msg=>sent.push(msg),showMenu:(_anchor,next)=>{items=next;},prompt:(_text,value)=>{initial=value||'';return evidence;},notify:text=>notices.push(text),openSession(){},subscribeContext:listener=>{changed=listener;return()=>{};}});
 try {
  const first=sent[0];
  control.handleResult({...first,type:'relay_session_result',relaySessionId:evidence,result:{state:{phase:'idle'},review:{pending:true,reports:[{execution:{status:'incomplete'},evidence:{id:evidence}}]}}});
  click();items.find(item=>item.label==='补审固定证据').action();
  assert.equal(initial,evidence);assert.equal(sent.at(-1).action,'retry');assert.equal(sent.at(-1).evidenceId,evidence);
  sessionId='web-two';changed();assert.doesNotMatch(button.title,new RegExp(evidence));
  control.handleResult({...first,type:'relay_session_result',relaySessionId:evidence,result:{state:{phase:'busy'}}});
  assert.doesNotMatch(button.textContent,/运行中/);click();assert.equal(items.some(item=>item.label.includes(evidence)),false);
  assert.equal(sent.some(item=>'prompt' in item),false);assert.equal(notices.length,0);
 } finally {control.dispose();if(original)Object.defineProperty(globalThis,'document',original);else Reflect.deleteProperty(globalThis,'document');}
});

// 无工具栏时组件不参与业务初始化；实际工具栏存在时仍执行完整 DOM 契约。
test('缺少工具栏不创建元素、不订阅、不发送会话请求', () => {
 const original=Object.getOwnPropertyDescriptor(globalThis,'document');
 Object.defineProperty(globalThis,'document',{configurable:true,value:{querySelector:()=>null}});
 try {
  const unexpected=()=>{throw new Error('无工具栏不能触发组件副作用');};
  const controls=setupRelaySessionControls({getContext:unexpected,send:unexpected,showMenu:unexpected,prompt:unexpected,notify:unexpected,openSession:unexpected,subscribeContext:unexpected});
  assert.equal(controls,undefined);
 } finally {if(original)Object.defineProperty(globalThis,'document',original);else Reflect.deleteProperty(globalThis,'document');}
});

// 实际应用必须显式接入 UI，协议初始化保持独立，避免测试替身决定生产行为。
test('应用入口在协议装配后安装真实沙箱工具栏', () => {
 const app=readFileSync(new URL('../../src/app.ts',import.meta.url),'utf8');
 const handlers=readFileSync(new URL('../../src/ws/handlers.ts',import.meta.url),'utf8');
 assert.ok(app.indexOf('setupRelaySessionUi();')>app.indexOf('setupMessageHandlers({'));
 const protocolSetup=handlers.slice(handlers.indexOf('export function setupMessageHandlers'),handlers.indexOf('export function setupRelaySessionUi'));
 assert.doesNotMatch(protocolSetup,/setupRelaySessionControls\(/);
 assert.match(handlers,/export function setupRelaySessionUi[\s\S]*relayControls = setupRelaySessionControls\(/);
});
