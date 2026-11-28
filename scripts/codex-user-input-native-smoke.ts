import { advancesWhileAwaitingInput } from './user-input-wait-observation';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createCodexAppServerManager } from '../srv/codex-app-server';
import { createQuestionHistorySegment } from '../src/shared/question-history';
import { collectStoppedQuestionContext, prependStoppedQuestionContext } from '../srv/session-question-context';
import { BLOCKING_USER_INPUT_TOOL_NAME, CLOSING_QUESTION_TOOL_NAME } from '../srv/codex-blocking-tool';

const naturalPrompt = "I need a UI color, but I have not chosen one yet. Ask me which color I want and wait for the answer before choosing. Do not modify files or run commands. After my answer, report the exact color I selected and finish.";
type WireEvent = { method?: string; id?: string | number; threadId?: string; turnId?: string; tool?: string; itemType?: string;
  delivery?: string; hasQuestions: boolean; isBlocking?: boolean };
type Session = { id: string; cwd: string; model: string; permissionMode: string; codexThreadId?: string };

/** 真实 manager + 真实子进程；观测仅保留协议种类/身份，不输出问题或答案原文。 */
async function main() {
  const model = process.argv.find(argument => argument.startsWith('--model='))?.slice('--model='.length);
  const inlineHistory = process.argv.includes('--inline-history');
  if (!model) throw new Error('请通过 --model=模型ID 显式指定当前账号支持的模型。');
  const cwd = await mkdtemp(path.join(tmpdir(), 'codex-user-input-smoke-'));
  const sessions: Session[] = [];
  const children = new Set<ChildProcessWithoutNullStreams>(); const groups = new Set<number>();
  const outgoing: any[] = [], incoming: WireEvent[] = [], runtime: any[] = [], published: any[] = [], logs: unknown[] = [];
  const completed = new Map<string, any>(), failures = new Map<string, Error>();
  const deadline = Date.now() + 240_000;
  let stage = 'initialize', failure: unknown;
  const report = (name: string, details: Record<string, unknown> = {}) => { stage = name; console.log(JSON.stringify({ stage, ...details })); };
  const manager = createCodexAppServerManager({
    spawnProcess(command: string, args: string[], options: any) {
      const child = spawn(command, args, { ...options, detached: true }) as ChildProcessWithoutNullStreams;
      children.add(child); if (child.pid) groups.add(child.pid);
      child.once('close', () => children.delete(child));
      let pending = '';
      child.stdout.on('data', chunk => {
        pending += chunk.toString();
        while (pending.includes('\n')) {
          const end = pending.indexOf('\n'), line = pending.slice(0, end); pending = pending.slice(end + 1);
          if (!line.trim()) continue;
          const message = JSON.parse(line), params = message.params || {};
          incoming.push({ method: message.method, id: message.id, threadId: params.threadId,
            turnId: params.turnId || params.turn?.id, tool: params.tool || params.item?.tool, itemType: params.item?.type,
            delivery: params.item?.delivery, hasQuestions: !!params.item?.questions?.length, isBlocking: params.isBlocking });
        }
      });
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = ((chunk: any, ...rest: any[]) => {
        const message = JSON.parse(String(chunk)); outgoing.push(message);
        return write(chunk, ...rest);
      }) as typeof child.stdin.write;
      return child;
    },
    plog: (...args: unknown[]) => logs.push(args),
    onRuntimeEvent: (_state: any, event: any) => runtime.push(event),
    onTurnCompleted: (state: any, event: any) => completed.set(state.sessionId, event),
    onProcessError: (state: any, error: Error) => failures.set(state.sessionId, error),
  });
  manager.setHandlers({ onUserInputChanged: (_state: any, requests: any[]) => published.push(requests) });
  /** 有界观察；未看到调用只能说明本次自然选择未通过，不能推断协议不支持。 */
  async function until(predicate: () => boolean, timeout = 60_000) {
    const end = Math.min(deadline, Date.now() + timeout);
    while (Date.now() < end) { if (predicate()) return; await delay(100); }
    throw new Error(`${stage}: 观察期限内未满足验收条件；events=${JSON.stringify(incoming.slice(-12))}`);
  }
  function session(permissionMode: string): Session {
    const value = { id: `isolated-user-input-${randomUUID()}`, cwd, model, permissionMode };
    sessions.push(value); return value;
  }
  async function ask(value: Session, prompt = naturalPrompt) {
    completed.delete(value.id); failures.delete(value.id);
    await manager.startTurn(value, {}, prompt, `smoke-${randomUUID()}`);
    // 生产 runner 会保存线程事件；这里明确取原生真身份，不能把新建线程误当恢复成功。
    value.codexThreadId = manager.getState(value.id).threadId;
    await until(() => manager.getUserInputRequests(value.id).some((request: any) => request.status === 'pending')
      || failures.has(value.id) || completed.has(value.id));
    assert.ok(!failures.has(value.id) && !completed.has(value.id), `${stage}: 自然提问没有进入真实阻塞工具`);
    const request = manager.getUserInputRequests(value.id).find((request: any) => request.status === 'pending');
    assert.ok(request?.replyMode === 'native' && request.isBlocking, `${stage}: 必须是可回传的阻塞请求`);
    assert.ok(request.questions.length === 1, `${stage}: 本场景只需一个颜色决定`);
    const call = [...incoming].reverse().find(event => event.method === 'item/tool/call' && event.tool === BLOCKING_USER_INPUT_TOOL_NAME
      && event.threadId === request.threadId && event.turnId === request.turnId);
    assert.ok(call && call.id !== undefined, `${stage}: 未观察到真实工具 RPC`);
    return { request, nativeId: call.id };
  }
  async function answer(value: Session, question: Awaited<ReturnType<typeof ask>>) {
    const sentinel = `#${randomUUID().replaceAll('-', '').slice(0, 6)}`;
    const count = outgoing.length;
    manager.answerUserInput(value.id, question.request.requestId, { [question.request.questions[0].id]: { answers: [sentinel] } });
    assert.throws(() => manager.answerUserInput(value.id, question.request.requestId,
      { [question.request.questions[0].id]: { answers: [sentinel] } }));
    await until(() => completed.has(value.id) || failures.has(value.id));
    assert.ok(!failures.has(value.id) && completed.get(value.id)?.status === 'completed', `${stage}: 答案后任务应正常完成`);
    // 流式正文必须按片段拼接；JSON 序列化事件数组会在 token 中间插入引号，不能用来检验精确复述。
    const assistantText = runtime.filter(event => event.turn_id === question.request.turnId && event.item?.type === 'agent_message')
      .map(event => event.item.text || '').join('');
    assert.ok(assistantText.includes(sentinel), `${stage}: 模型未精确消费唯一合法颜色答案`);
    report(`${stage}-consumed`, { exactAnswerInAssistantProjection: true, fragmentedAcrossEvents: !JSON.stringify(runtime).includes(sentinel) });
    const replies = outgoing.slice(count).filter(message => !message.method && message.id === question.nativeId && message.result);
    assert.ok(replies.length === 1 && replies[0].result.success === true, `${stage}: 只能回原 RPC 一次`);
    // 错误示范：把正常助手复述和网站原始答案存储混为一谈；前者保留，专属工具输出必须拦截。
    assert.ok(!JSON.stringify({ published, logs }).includes(sentinel), `${stage}: 原始答案进入网站状态或日志`);
    assert.ok(!runtime.some(event => event.item?.tool === BLOCKING_USER_INPUT_TOOL_NAME), `${stage}: 专属动态工具进入运行时投影`);
  }
  try {
    const ordinary = session('default');
    report('default-natural-question');
    const first = await ask(ordinary);
    const barrier = incoming.length;
    report('default-withhold', { waitMs: 65_000 });
    await delay(65_000);
    // exec 让出后可有 reasoning/等待事件，不能因此误报业务继续；真正门槛是 RPC 仍活且 turn 未结束。
    const advanced = incoming.slice(barrier).filter(advancesWhileAwaitingInput);
    assert.ok(advanced.length === 0 && !completed.has(ordinary.id) && !failures.has(ordinary.id)
      && manager.getUserInputRequests(ordinary.id).some((request: any) => request.requestId === first.request.requestId
        && request.status === 'pending'), '未回答时问题被提前解除或任务继续执行');
    report('default-answer'); await answer(ordinary, first);
    const thread = ordinary.codexThreadId;
    const firstStart = outgoing.find(message => message.method === 'thread/start');
    assert.ok(firstStart.params.sandbox === 'workspace-write' && firstStart.params.approvalPolicy === 'on-request', '默认权限发生漂移');
    assert.ok(!('developerInstructions' in firstStart.params), '不得加线程提示词');
    await manager.closeAndWait(ordinary.id);
    report('same-thread-resume-natural');
    const prior = outgoing.length, resumed = await ask(ordinary);
    assert.ok(ordinary.codexThreadId === thread, '恢复不得偷偷新建或fork线程');
    const resumedWire = outgoing.slice(prior);
    assert.ok(resumedWire.some(message => message.method === 'thread/resume' && message.params.threadId === thread
      && message.params.sandbox === 'workspace-write' && message.params.approvalPolicy === 'on-request'), '未保留原线程及权限');
    assert.ok(!resumedWire.some(message => message.method === 'thread/start'), '恢复不能注册新线程冒充成功');
    await answer(ordinary, resumed);
    report('same-thread-resume-passed', { registeredToolRetained: true });

    const yolo = session('yolo'); report('yolo-natural-stop');
    const stopping = await ask(yolo, inlineHistory
      ? 'Ask a blocking question with exactly two numbered color options, labels Rivermint and Amberloom in that order. The question should ask me to send the option number. In a later turn, report the exact label corresponding to my number. Wait for the answer and do not run commands or modify files.'
      : naturalPrompt);
    const yoloStart = [...outgoing].reverse().find(message => message.method === 'thread/start');
    assert.ok(yoloStart.params.sandbox === 'danger-full-access' && yoloStart.params.approvalPolicy === 'never', 'YOLO权限发生漂移');
    const replies = outgoing.filter(message => !message.method && message.id === stopping.nativeId && message.result).length;
    const accepted = await manager.stopUserInput(yolo.id, stopping.request.requestId, stopping.request.threadId, stopping.request.turnId);
    assert.ok(accepted.accepted, '原任务中断未被接受');
    await until(() => completed.has(yolo.id) || failures.has(yolo.id));
    assert.ok(completed.get(yolo.id)?.status === 'interrupted', '未观察到原turn真正中断');
    assert.ok(outgoing.some(message => message.method === 'turn/interrupt' && message.params.threadId === stopping.request.threadId
      && message.params.turnId === stopping.request.turnId), '未绑定原thread/turn中断');
    assert.ok(outgoing.filter(message => !message.method && message.id === stopping.nativeId && message.result).length === replies, '关闭不能回传答案');
    report('yolo-stop-passed', { actualInterrupted: true,
      protocolOrder: incoming.filter(event => event.threadId === stopping.request.threadId
        && ['serverRequest/resolved', 'item/completed', 'turn/completed'].includes(event.method || '')).map(event => event.method),
      questionStatuses: published.flatMap(requests => requests.filter((request: any) => request.requestId === stopping.request.requestId)
        .map((request: any) => request.status)) });

    if (inlineHistory) {
      report('inline-stopped-question-follow-up');
      const questions = stopping.request.questions;
      assert.equal(questions[0].options?.length, 2);
      assert.match(questions[0].options![1].label, /Amberloom/i);
      const persisted = createQuestionHistorySegment({ questionBatchId: stopping.request.requestId, mode: 'blocking', status: 'stopped', questions });
      const context = collectStoppedQuestionContext([{ role: 'assistant', segments: [persisted] }]);
      assert.ok(context.available);
      await manager.closeAndWait(yolo.id);
      completed.delete(yolo.id);
      const before = outgoing.length;
      const followId = await manager.startTurn(yolo, {}, prependStoppedQuestionContext('2', context.questions), 'inline-follow-up');
      await until(() => completed.has(yolo.id) || failures.has(yolo.id));
      assert.equal(completed.get(yolo.id)?.status, 'completed');
      const followWire = outgoing.slice(before);
      assert.ok(followWire.some(message => message.method === 'thread/resume' && message.params.threadId === stopping.request.threadId));
      assert.ok(!followWire.some(message => message.method === 'thread/start'));
      const sent = followWire.find(message => message.method === 'turn/start');
      const text = sent?.params.input.find((item: { type: string }) => item.type === 'text')?.text;
      assert.ok(text && text.endsWith('[本次用户新输入]\n2'));
      assert.equal(text.split(persisted.questionBatchId).length, 2);
      const followEvents = runtime.filter(event => event.turn_id === followId && event.item?.type === 'agent_message');
      const followOutput = followEvents.map(event => event.item.text || '').join('');
      const exactOptionInOutput = /\bAmberloom\b/i.test(followOutput);
      report('inline-stopped-question-follow-up-observed', { actualTurnInput: true, resumedSameThread: true,
        assistantEvents: followEvents.length, outputLength: followOutput.length, exactOptionInOutput });
      assert.ok(exactOptionInOutput, 'AI 未复述原题的第二个选项');

      const closing = session('default');
      const entry = { closingQuestionHistory: [] as unknown[], segments: [] };
      report('inline-closing-natural');
      await manager.startRequest(closing, {}, { clientMessageId: 'closing-natural', attachments: [],
        text: 'The current task is finished. Ask a closing question about whether the next turn should improve speed or improve visual style. Record it with the closing-question tool, do not wait for an answer, and finish normally. Do not run commands or modify files.' },
      (state: any) => { state.entry = entry; });
      closing.codexThreadId = manager.getState(closing.id).threadId;
      await until(() => completed.has(closing.id) || failures.has(closing.id));
      assert.equal(completed.get(closing.id)?.status, 'completed');
      assert.ok(incoming.some(event => event.method === 'item/tool/call' && event.threadId === closing.codexThreadId
        && event.tool === CLOSING_QUESTION_TOOL_NAME), '未观察到真实收尾工具');
      assert.equal(entry.closingQuestionHistory.length, 1);
      assert.ok(!manager.getUserInputRequests(closing.id).length, '收尾问题不得注册等待');
      report('inline-closing-passed', { structuredQuestion: true, normalCompletion: true });
    }

    const negative = session('yolo'); report('legacy-async-negative');
    const negativeStart = incoming.length;
    // 只为负例进程暴露旧能力；正例、全局配置与生产启动参数不变。
    await manager.startTurn(negative, { appServerArgs: ['app-server', '--listen', 'stdio://', '--enable', 'default_mode_request_user_input'] },
      'This is an isolated negative protocol test. Call request_user_input_async to ask one color preference with two options. Do not use other tools, modify files, or run commands. Finish after calling it.', `negative-${randomUUID()}`);
    negative.codexThreadId = manager.getState(negative.id).threadId;
    await until(() => failures.has(negative.id) || completed.has(negative.id));
    const negativeEvents = incoming.slice(negativeStart);
    report('legacy-async-observed', { oldAsyncEvents: negativeEvents.filter(event => event.delivery === 'async' && event.hasQuestions).length,
      nonblockingRpc: negativeEvents.filter(event => event.method === 'item/tool/requestUserInput' && event.isBlocking === false).length,
      failed: failures.has(negative.id), completed: completed.has(negative.id) });
    assert.ok(negativeEvents.some(event => event.delivery === 'async' && event.hasQuestions), '负例未产生真实旧异步请求，不能宣称D4覆盖');
    assert.ok(failures.has(negative.id) && !completed.has(negative.id), '旧异步没有明确失败停止');
    assert.ok(!manager.getState(negative.id), 'D4失败必须等待真实进程退出');
    assert.ok(manager.getUserInputRequests(negative.id).length === 0, '旧异步不能生成可答卡片');
    report('passed', { defaultWaitMs: 65_000, defaultAnswered: true, resumedSameThread: true,
      yoloInterrupted: true, legacyAsyncStopped: true, naturalSamples: 3 });
  } catch (error) { failure = error; }
  finally {
    report('cleanup');
    const cleanupErrors: unknown[] = [];
    for (const value of sessions) {
      try {
        await manager.closeAndWait(value.id);
        if (value.codexThreadId) await manager.deleteThreads(value, [value.codexThreadId]);
      } catch (error) { cleanupErrors.push(error); }
    }
    manager.closeAll();
    // 只清理本次显式创建的进程组，避免 MCP 子进程在主进程退出后遗留。
    for (const pid of groups) { try { process.kill(-pid, 'SIGTERM'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') cleanupErrors.push(error); } }
    for (const child of children) child.kill('SIGKILL');
    await rm(cwd, { recursive: true, force: true });
    report('cleanup-complete', { remainingChildren: children.size, cleanupErrors: cleanupErrors.length });
    if (!failure && cleanupErrors.length) failure = new AggregateError(cleanupErrors, '原生测试清理失败');
  }
  if (failure) throw failure;
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
