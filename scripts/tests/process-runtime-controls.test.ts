import assert from 'node:assert/strict';
import test from 'node:test';

import { createSessionContextReset } from '../../srv/session-context-reset';
import { createRuntimeControls } from '../../srv/process-runtime-controls';

function createHarness(options: { active?: boolean } = {}) {
  const viewer: any = {};
  const entry: any = { sessionId: 'session-1', codexAppServer: true, codexTurnCount: 1, codexTurnState: { snapshot: {} } };
  const activeProcesses = new Map(options.active === false ? [] : [['session-1', entry]]);
  const session: any = { id: 'session-1', permissionMode: 'yolo', messages: [] };
  const sent: any[] = [];
  const logs: any[] = [];
  const deps = {
    activeProcesses,
    codexAppServer: {
    steer: async () => ({ fallback: false, turnId: 'turn-1' }),
      interrupt: async () => {},
    },
    wsSessionMap: new Map([[viewer, 'session-1']]),
    wsSend: (target: any, message: any) => { target.sent?.push(message); },
    plog: (level: string, event: string, payload: any) => logs.push({ level, event, payload }),
    loadSession: () => session,
    resolveMessageAttachments: (attachments: any[]) => attachments.filter(item => item?.storageState !== 'expired'),
    saveSession: (target: any) => { Object.assign(session, target, { saved: true }); },
    getSessionAgent: () => 'codex',
    isProcessRunning: () => false,
    addViewer: () => {},
    logCodexSteeringDebug: () => {},
    logCodexSteeringDebugForSocket: () => {},
    clearRuntimeSessionId: (s: any) => { s.codexThreadId = null; },
    stopRuntime: async () => {},
    sendSessionList: () => {},
    broadcastSessionSnapshot: () => {},
    broadcastSessionListForSession: () => {},
    handleMessage: () => {},
  };
  Object.assign(deps, { contextReset: createSessionContextReset(deps) });
  return { deps, controls: createRuntimeControls(deps as any), viewer, session, sent, logs, activeProcesses, entry };
}

test('abort without active process returns done', () => {
  const { controls, viewer } = createHarness();
  viewer.sent = [];

  controls.handleAbort(viewer, { sessionId: 'session-1' });

  assert.equal(viewer.sent.at(-1).type, 'done');
});

test('retry requires a valid action id', () => {
  const { controls, viewer } = createHarness({ active: false });
  viewer.sent = [];

  controls.handleRetryFailedSession(viewer, { sessionId: 'session-1', retryActionId: 'missing' });

  assert.match(viewer.sent.at(-1).message, /重试入口已失效/);
});

test('steer rejects empty input and records diagnostics', () => {
  const { controls, logs, viewer } = createHarness();
  viewer.sent = [];

  controls.handleSteer(viewer, { sessionId: 'session-1', text: '' });

  assert.equal(viewer.sent.at(-1).accepted, false);
  assert.equal(viewer.sent.at(-1).type, 'steer_result');
});

test('steer persists a new user message only after adapter accepts', async () => {
  const { controls, session, viewer } = createHarness();
  viewer.sent = [];
  await controls.handleSteer(viewer, {
    sessionId: 'session-1',
    text: '继续执行',
    clientMessageId: 'steer-1',
  });

  assert.equal(session.saved, true);
  assert.equal(session.messages.at(-1).content, '继续执行');
  assert.equal(viewer.sent.at(-1).type, 'steer_result');
  assert.equal(viewer.sent.at(-1).accepted, true);
  assert.equal(viewer.sent.at(-1).disposition, 'steered');
});

// 有效重试也必须等退出，退出失败不能消耗一次性按钮或追加历史。
test('失败重试使用统一重置服务，关闭失败保留重试动作，成功后交接发送', async () => {
  const f = createHarness({ active: false });
  f.viewer.sent = [];
  f.session.agent = 'codex';
  f.session.codexThreadId = 'old-thread';
  f.session.messages = [{ role: 'user', content: '原始请求' }, { role: 'system', content: '失败', retryAction: { id: 'retry', type: 'codex_compact_retry' } }];
  f.session.messages[0].messageId = 'source-message';
  f.deps.stopRuntime = async () => { throw new Error('close timeout'); };
  await f.controls.handleRetryFailedSession(f.viewer, { sessionId: f.session.id, retryActionId: 'retry' });
  assert.match(f.viewer.sent.at(-1).message, /close timeout/);
  assert.equal(f.session.messages[1].retryAction.used, undefined);
  assert.equal(f.session.messages.length, 2);
  assert.equal(f.session.codexThreadId, 'old-thread');
  let sent = false;
  f.deps.stopRuntime = async () => {};
  f.deps.handleMessage = (viewer: any, message: any, options: any) => {
    assert.equal(message.text, '原始请求');
    assert.deepEqual(message.attachments, []);
    assert.equal(options.hideInHistory, true);
    assert.equal(options.forceThreadCarryover, true);
    assert.equal(options.replaySourceMessageId, 'source-message');
    sent = true;
  };
  // 控制器的发送依赖在装配时绑定，重新装配以检查实际交接。
  await createRuntimeControls(f.deps as any).handleRetryFailedSession(f.viewer, { sessionId: f.session.id, retryActionId: 'retry' });
  assert.equal(sent, true);
  assert.equal(f.session.codexThreadId, null);
  assert.equal(f.session.messages[1].retryAction.used, true);
  assert.equal(f.session.pendingThreadCarryover.reason, 'manual_retry');
});

test('手动失败重试按稳定身份选原请求，忽略失败后追加的用户消息', async () => {
  const h = createHarness({ active: false });
  h.viewer.sent = [];
  h.session.agent = 'codex';
  h.session.messages = [
    { role: 'user', messageId: 'request-a', content: '请求 A' },
    { role: 'system', content: '失败', retryAction: { id: 'retry-a', type: 'codex_compact_retry', sourceMessageId: 'request-a' } },
    { role: 'user', messageId: 'request-b', content: '后来的追加 B' },
  ];
  let replayed: any;
  h.deps.handleMessage = (_viewer: any, message: any, options: any) => { replayed = { message, options }; };
  await createRuntimeControls(h.deps as any).handleRetryFailedSession(h.viewer, { sessionId: h.session.id, retryActionId: 'retry-a' });
  assert.equal(replayed.message.text, '请求 A');
  assert.equal(replayed.options.replaySourceMessageId, 'request-a');
});

test('显式失效的重试来源身份拒绝执行，不回退到末条用户消息', async () => {
  const h = createHarness({ active: false });
  h.viewer.sent = [];
  h.session.agent = 'codex';
  h.session.messages = [
    { role: 'user', messageId: 'request-b', content: '不能误发的输入' },
    { role: 'system', content: '失败', retryAction: { id: 'retry-a', type: 'codex_compact_retry', sourceMessageId: 'missing-source' } },
  ];
  let called = false;
  h.deps.handleMessage = () => { called = true; };
  await createRuntimeControls(h.deps as any).handleRetryFailedSession(h.viewer, { sessionId: h.session.id, retryActionId: 'retry-a' });
  assert.equal(called, false);
  assert.match(h.viewer.sent.at(-1).message, /原始输入已失效/);
});

test('手动失败重试从原始前缀保留已停止问题', async () => {
  const h = createHarness({ active: false });
  h.viewer.sent = [];
  h.session.agent = 'codex';
  h.session.messages = [
    { role: 'assistant', segments: [{
      type: 'question_history', questionBatchId: 'batch-1', mode: 'blocking', status: 'stopped',
      questions: [{ id: 'q1', header: '存储方式', question: '覆盖还是另存？', options: [{ label: '覆盖', description: '' }] }],
    }] },
    { role: 'user', messageId: 'answer-1', content: '覆盖' },
    { role: 'system', content: '失败', retryAction: { id: 'retry-1', type: 'codex_compact_retry', sourceMessageId: 'answer-1' } },
  ];
  let carryover: any;
  h.deps.handleMessage = (_viewer: any, _message: any, options: any) => { carryover = options.carryoverPayload; };
  await createRuntimeControls(h.deps as any).handleRetryFailedSession(h.viewer, { sessionId: h.session.id, retryActionId: 'retry-1' });
  assert.match(carryover.prompt, /覆盖还是另存/);
  assert.match(carryover.prompt, /覆盖/);
});

test('旧页面提交重启中断的重试动作时，返回失效并保留原线程', () => {
  const { controls, session, viewer } = createHarness({ active: false });
  viewer.sent = [];
  session.agent = 'codex';
  session.codexThreadId = 'old-thread';
  session.messages = [{ role: 'system', retryAction: { id: 'legacy', type: 'codex_interrupted_retry' } }];

  controls.handleRetryFailedSession(viewer, { sessionId: session.id, retryActionId: 'legacy' });

  assert.equal(viewer.sent.at(-1).message, '重试入口已失效。');
  assert.equal(session.messages.length, 1);
  assert.equal(session.codexThreadId, 'old-thread');
});

test('失败重试在提交重置前验证原始附件，纯过期附件不会消耗重试动作', async () => {
  const h = createHarness({ active: false });
  h.viewer.sent = [];
  h.session.agent = 'codex';
  h.session.codexThreadId = 'old-thread';
  h.session.messages = [
    { role: 'user', content: '', attachments: [{ id: 'expired', filename: 'data.xlsx', storageState: 'expired' }] },
    { role: 'system', retryAction: { id: 'retry', type: 'codex_compact_retry' } },
  ];
  await h.controls.handleRetryFailedSession(h.viewer, { sessionId: h.session.id, retryActionId: 'retry' });
  assert.equal(h.session.messages.length, 2);
  assert.equal(h.session.messages[1].retryAction.used, undefined);
  assert.equal(h.session.codexThreadId, 'old-thread');
  assert.match(h.viewer.sent.at(-1).message, /没有可用文本或附件/);
});

// 错误示范：只杀JSON观察CLI，开发worker仍会继续运行。
test('中转沙箱传统停止按钮调用后台停止，不杀观察进程', async () => {
  const h=createHarness();h.viewer.sent=[];const signals:string[]=[];let stopped=0;
  h.entry.agent='relay';h.entry.relaySessionId='external';h.entry.codexAppServer=false;
  h.entry.proc={exitCode:null,kill:(signal:string)=>signals.push(signal)};
  h.deps.stopRelaySession=async(_session:any,id:string)=>{assert.equal(id,'external');stopped++;};
  const controls=createRuntimeControls(h.deps as any);await controls.handleAbort(h.viewer,{sessionId:'session-1'});
  assert.equal(stopped,1);assert.deepEqual(signals,[]);assert.equal(h.viewer.sent.at(-1).type,'done');
});
test('中转停止失败只撤销原运行标记且要求精确原生会话身份', async () => {
  const h=createHarness();h.viewer.sent=[];h.entry.agent='relay';h.entry.relaySessionId='external';
  h.deps.stopRelaySession=async(_session:any,id:string)=>{assert.equal(id,'external');assert.equal(h.entry.userAbortRequested,true);throw new Error('stop rejected')};
  await createRuntimeControls(h.deps as any).handleAbort(h.viewer,{sessionId:'session-1'});
  assert.equal(h.entry.userAbortRequested,false);
  assert.equal(h.viewer.sent.at(-1).type,'error');
  delete h.entry.relaySessionId;
  let called=false;h.deps.stopRelaySession=async()=>{called=true};
  createRuntimeControls(h.deps as any).handleAbort(h.viewer,{sessionId:'session-1'});
  assert.equal(called,false);
});
test('没有网页CLI连接时仍可显式停止沙箱，停止失败如实上报',async()=>{const h=createHarness({active:false});h.viewer.sent=[];h.session.agent='relay';let called=0;h.deps.stopRelaySession=async()=>{called++;throw new Error('backend stop failed')};await createRuntimeControls(h.deps as any).handleAbort(h.viewer,{sessionId:'session-1'});assert.equal(called,1);assert.equal(h.viewer.sent.at(-1).type,'error');assert.match(h.viewer.sent.at(-1).message,/backend stop failed/)});

// OpenCode 与 Codex 复用同一个 steer 协议：严格先受理再落盘，拒绝绝不写入权威历史。
test('OpenCode steer 受理后才写入历史，拒绝不落盘并返回 rejected', async () => {
  const h = createHarness();
  h.viewer.sent = [];
  h.deps.getSessionAgent = () => 'opencode';
  h.entry.codexAppServer = false;
  let observed: string[] = [];
  h.entry.steerAdapter = {
    async tryLiveSteer({ text, clientMessageId }) {
      assert.equal(h.session.messages.some((m: any) => m.content === text), false);
      observed.push(clientMessageId);
      if (text === 'bad') throw new Error('native rejected');
      return { outcome: 'steered', fallback: false };
    },
  };
  const controls = createRuntimeControls(h.deps as any);
  await controls.handleSteer(h.viewer, { sessionId: h.session.id, text: 'good', clientMessageId: 'a' });
  assert.equal(h.viewer.sent.at(-1).accepted, true);
  assert.equal(h.viewer.sent.at(-1).disposition, 'steered');
  assert.equal(h.session.messages.at(-1).content, 'good');
  await controls.handleSteer(h.viewer, { sessionId: h.session.id, text: 'bad', clientMessageId: 'b' });
  assert.equal(h.viewer.sent.at(-1).accepted, false);
  assert.equal(h.viewer.sent.at(-1).disposition, 'rejected');
  assert.equal(h.viewer.sent.at(-1).errorKind, undefined);
  assert.equal(h.viewer.sent.at(-1).sessionId, h.session.id);
  assert.equal(h.session.messages.length, 1);
  assert.equal(h.session.messages.at(-1).content, 'good');
  assert.deepEqual(observed, ['a', 'b']);
});

test('排队路径同样前置检查已落盘幂等性，且重复队列身份不再次入队或触发追加', async () => {
  const h = createHarness({ active: false });
  h.viewer.sent = [];
  h.session.messages = [{ role: 'user', content: '已完成', clientMessageId: 'dup-done' }];
  let enqueueCount = 0;
  let drainCount = 0;
  h.deps.turnCoordinator = {
    getSnapshot: () => ({ items: [{ clientMessageId: 'in-queue', text: '排队中', attachmentCount: 0 }] }),
    hasItem: (_id: string, clientId: string) => clientId === 'in-queue',
    enqueue(_sessionId: string, item: any) {
      enqueueCount++;
      return { ok: true, item: { clientMessageId: item.clientMessageId, text: item.text, attachmentCount: 0, createdAt: item.createdAt }, deduplicated: false };
    },
    drainNext() { drainCount++; return true; },
  };
  const controls = createRuntimeControls(h.deps as any);
  await controls.handleSteer(h.viewer, { sessionId: h.session.id, text: '已完成', clientMessageId: 'dup-done' });
  assert.equal(h.viewer.sent.at(-1).disposition, 'steered');
  controls.handleSteer(h.viewer, { type: 'steer_status', sessionId: h.session.id, clientMessageId: 'in-queue' });
  assert.equal(h.viewer.sent.at(-1).queuedItem.text, '排队中');
  assert.equal(enqueueCount, 0);
  assert.equal(drainCount, 0);
});

test('OpenCode 初始化期间也可以停止，无 pid 时不能提前报告完成', async () => {
  const h = createHarness();
  h.viewer.sent = [];
  let stopped = false;
  h.entry.stopOpenCode = async () => { stopped = true; };
  h.controls.handleAbort(h.viewer, { sessionId: h.session.id });
  await Promise.resolve();
  assert.equal(stopped, true);
  assert.deepEqual(h.viewer.sent, []);
});

test('Antigravity 追加先受理再保存并幂等去重，不可用窗口自动排队', async () => {
  const h = createHarness();
  h.viewer.sent = [];
  h.deps.getSessionAgent = () => 'agy';
  h.entry.codexAppServer = false;
  const observed: unknown[][] = [];
  let mode: 'steered' | 'unavailable' = 'steered';
  h.entry.steerAdapter = {
    async tryLiveSteer({ text, clientMessageId }) {
      if (mode === 'unavailable') return { outcome: 'unavailable', reason: 'closing' };
      assert.equal(h.session.messages.some((m: any) => m.clientMessageId === clientMessageId), false);
      observed.push([text, clientMessageId]);
      return { outcome: 'steered', fallback: false };
    },
  };
  const queued: any[] = [];
  h.deps.turnCoordinator = {
    enqueue(_sessionId: string, item: any) {
      queued.push(item);
      return { ok: true, item: { clientMessageId: item.clientMessageId, text: item.text, attachmentCount: 0, createdAt: item.createdAt }, deduplicated: false };
    },
    drainNext() { return false; },
  };
  const controls = createRuntimeControls(h.deps as any);
  const input = { sessionId: h.session.id, text: '继续这一轮', clientMessageId: 'msg-agy' };
  await controls.handleSteer(h.viewer, input);
  await controls.handleSteer(h.viewer, input);
  assert.equal(h.session.messages.length, 1);
  assert.deepEqual(observed, [['继续这一轮', 'msg-agy']]);
  assert.equal(h.viewer.sent.at(-1).type, 'steer_result');
  assert.equal(h.viewer.sent.at(-1).accepted, true);
  assert.equal(h.viewer.sent.at(-1).disposition, 'steered');

  mode = 'unavailable';
  await controls.handleSteer(h.viewer, { sessionId: h.session.id, text: '排队下一轮', clientMessageId: 'msg-agy-2' });
  assert.equal(h.viewer.sent.at(-1).accepted, true);
  assert.equal(h.viewer.sent.at(-1).disposition, 'queued');
  assert.equal(h.session.messages.length, 1);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].text, '排队下一轮');
});

test('失败重试等待期间切走时继续目标任务，但不迁移发起页订阅', async () => {
  const { deps, viewer, session } = createHarness({ active: false });
  session.messages = [{ role: 'user', content: '原始输入' }, { role: 'system', retryAction: { id: 'retry', type: 'codex_compact_retry' } }];
  deps.stopRuntime = async () => { deps.wsSessionMap.set(viewer, 'new-session'); };
  let resumed = false;
  const controls = createRuntimeControls({ ...deps, handleMessage: (requester, message, options) => {
    assert.notEqual(requester, viewer);
    assert.equal(message.sessionId, session.id);
    assert.equal(options?.subscribeToSession, false);
    resumed = true;
  } });
  await controls.handleRetryFailedSession(viewer, { sessionId: session.id, retryActionId: 'retry' });
  assert.equal(resumed, true);
  assert.equal(deps.wsSessionMap.get(viewer), 'new-session');
});

test('重试附件解析异常仅在服务端保留原因，原线程和重试入口不变', async () => {
  const h = createHarness({ active: false });
  h.viewer.sent = [];
  h.session.codexThreadId = 'original';
  h.session.messages = [
    { role: 'user', messageId: 'source', content: '请读取附件', attachments: [{ id: 'file' }] },
    { role: 'system', retryAction: { id: 'retry', type: 'codex_compact_retry', sourceMessageId: 'source' } },
  ];
  h.deps.resolveMessageAttachments = () => { throw new Error('EIO /private/storage'); };
  await createRuntimeControls(h.deps as any).handleRetryFailedSession(h.viewer, { sessionId: h.session.id, retryActionId: 'retry' });
  assert.equal(h.viewer.sent.at(-1).message, '历史附件检查失败，未执行重试。');
  assert.equal(h.logs.at(-1).payload.cause.message, 'EIO /private/storage');
  assert.equal(h.session.codexThreadId, 'original');
  assert.equal(h.session.messages[1].retryAction.used, undefined);
  assert.equal(h.session.saved, undefined);
});

test('并发追加及重连查询共用一次受理，历史查询不重复投递', async () => {
  const { deps, controls, viewer, session } = createHarness();
  viewer.sent = [];
  const other = { sent: [] as any[] };
  const input = { sessionId: session.id, text: '继续', clientMessageId: 'same' };
  let calls = 0;
  deps.codexAppServer.steer = async () => {
    calls++;
    return { fallback: false, turnId: 'turn-1' };
  };
  const pending = controls.handleSteer(viewer, input);
  const conflict = { sent: [] as any[] };
  controls.handleSteer(conflict, { ...input, text: '不同内容' });
  assert.equal(conflict.sent[0].disposition, 'rejected');
  assert.equal(conflict.sent[0].errorKind, 'identity_conflict');
  assert.ok(conflict.sent[0].retryClientMessageId);
  controls.handleSteer(other, input);
  controls.handleSteer(other, { ...input, type: 'steer_status' });
  await pending;
  assert.equal(other.sent.length, 1);
  assert.equal(other.sent[0].disposition, 'steered');
  controls.handleSteer(other, { ...input, type: 'steer_status' });
  controls.handleSteer(other, { ...input, type: 'steer_status', clientMessageId: 'unknown' });
  assert.equal(other.sent.length, 2);
  assert.equal(calls, 1);
  assert.equal(session.messages.length, 1);
});
