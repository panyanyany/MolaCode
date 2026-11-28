import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { WebSocketServer } from 'ws';
import { createCodexAppServerManager } from '../../srv/codex-app-server';
import { createSessionUserInput } from '../../srv/session-user-input';
import { setupWsDispatch } from '../../srv/ws-dispatch';
import { createSessionContextReset } from '../../srv/session-context-reset';
import { BLOCKING_USER_INPUT_TOOL_NAME, CLOSING_QUESTION_TOOL_NAME } from '../../srv/codex-blocking-tool';
import { formatFailedUserInputNotice, type FailedUserInputDetails } from '../../srv/codex-user-input-failure';
import { collectClosingQuestionHistory, settleBlockingQuestionHistory } from '../../srv/session-question-history';
import { ROOT_DIR } from '../dev-process';

let processCount = 0, turnCount = 0;
/** 只模拟外部进程；答案回执和中断接收均不会冒充真实完成。 */
class InputProcess extends EventEmitter {
  stdout = new EventEmitter(); stderr = new EventEmitter(); pid = 12345;
  threadId = `fixture-thread-${++processCount}`; turnId = ''; replies: any[] = []; requests: any[] = [];
  kills = 0; resolved = new Set<string>();
  stdin = { write: (raw: string) => {
    const message = JSON.parse(raw); this.requests.push(message);
    queueMicrotask(() => {
      if (message.method === 'config/read') this.line({ id: message.id, result: { config: { model: 'fixture-default-model' } } });
      else if (message.method === 'initialize') this.line({ id: message.id, result: {} });
      else if (message.method === 'thread/start') this.line({ id: message.id, result: { thread: { id: this.threadId } } });
      else if (message.method === 'turn/start') {
        this.turnId = `fixture-turn-${++turnCount}`;
        this.line({ id: message.id, result: { turn: { id: this.turnId } } });
        this.line({ method: 'turn/started', params: { threadId: this.threadId, turn: { id: this.turnId } } });
      } else if (message.method === 'turn/interrupt') this.line({ id: message.id, result: {} });
      else if (!message.method && message.result) this.replies.push(message);
    }); return true;
  } };
  line(message: unknown) { this.stdout.emit('data', `${JSON.stringify(message)}\n`); }
  kill() { this.kills++; queueMicrotask(() => this.emit('close', 0)); }
}

async function main() {
  // 生产正文渲染使用相同版本的解析器；失败直接终止，不用简化替身掩盖展示问题。
  const vendors = new Map([['/marked.js', 'https://cdnjs.cloudflare.com/ajax/libs/marked/12.0.1/marked.min.js'],
    ['/highlight.js', 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js']]
    .map(([name, url]) => [name, execFileSync('curl', ['--fail', '--silent', '--show-error', '--location', '--max-time', '25', url])]));
  const directory = await mkdtemp(path.join(tmpdir(), 'user-input-browser-'));
  await build({ entryPoints: [path.join(ROOT_DIR, 'scripts/browser/user-input-entry.ts')], bundle: true, outfile: path.join(directory, 'entry.js') });
  const index = (await readFile(path.join(ROOT_DIR, 'public/index.html'), 'utf8')).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  const stored = new Map<string, any>([['fixture-session', { id: 'fixture-session', cwd: directory, messages: [] }],
    ['other-session', { id: 'other-session', messages: [] }]]);
  const bindings = new Map<any, string>(); const sockets = new Set<any>(); const processes: InputProcess[] = [];
  const runtime: unknown[] = [], logs: unknown[] = []; let proc: InputProcess, nativeId = 0, completed = 0, failures = 0;
  const assistantText = new Map<string, string>();
  let previous: any[] = [];
  const manager = createCodexAppServerManager({ spawnProcess: () => { proc = new InputProcess(); processes.push(proc); return proc; },
    onRuntimeEvent: (_state: any, event: { type: string; turn_id: string; item?: { type: string; text?: string } }) => {
      runtime.push(event);
      if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item.text) {
        assistantText.set(event.turn_id, (assistantText.get(event.turn_id) || '') + event.item.text);
      }
    },
    onTurnCompleted: (state: any, event: any) => {
      completed++;
      if (!state.entry?.fixtureInline) return;
      const entry = state.entry;
      settleBlockingQuestionHistory(entry, event.status === 'interrupted');
      stored.get(state.sessionId).messages.push({ role: 'assistant', content: '', messageId: entry.assistantMessageId, segments: entry.segments.concat(collectClosingQuestionHistory(entry)) });
    }, onProcessError: (state: any, _error: unknown, failure?: FailedUserInputDetails) => {
      failures++;
      // 浏览器覆盖持久化后的生产正文渲染；完整 runner→runtime→保存链路由集成测试验证。
      if (failure) {
        const prefix = assistantText.get(state.proc.turnId) || '';
        const notice = formatFailedUserInputNotice(failure, true);
        const segments = [prefix ? { type: 'text', text: prefix } : null,
          { type: 'text', text: notice, format: 'user-input-failure' }].filter(Boolean);
        stored.get(state.sessionId).messages.push({ role: 'assistant', content: prefix + notice, segments });
      }
    },
    plog: (...args: unknown[]) => logs.push(args),
  });
  const service = createSessionUserInput({ manager, getRuntimeEntry: id => manager.getState(id)?.entry || undefined, onInternalError: (_id, _stage, error) => { throw error; },
    loadSession: id => stored.has(id) ? structuredClone(stored.get(id)) : null,
    saveSession: session => { stored.set(session.id, structuredClone(session)); },
    viewers: id => Array.from(sockets).filter(ws => bindings.get(ws) === id), wsSessionMap: bindings,
    wsSend: (ws, message) => ws.send(JSON.stringify(message)),
  });
  manager.setHandlers({ onUserInputChanged: (state: any, requests: any) => service.changed(state.sessionId, requests, state.entry) });
  const contextReset = createSessionContextReset({ activeProcesses: new Map(),
    loadSession: id => stored.has(id) ? structuredClone(stored.get(id)) : null,
    saveSession: session => { stored.set(session.id, structuredClone(session)); },
    stopRuntime: session => manager.closeAndWait(session.id), clearRuntimeSessionId: () => {},
    onCommitted: session => service.reset(session.id),
  });
  const dispatch = setupWsDispatch({ isSessionClearing: id => contextReset.isResetting(id),
    handleGetUserInput: service.handleGetUserInput, handleAnswerUserInput: service.handleAnswerUserInput,
    handleStopUserInput: service.handleStopUserInput });
  /** 每轮通过真实 manager 启动；同批多问题才复用同一 turn。 */
  async function start() { await manager.startTurn(stored.get('fixture-session'), {}, '问答测试', `fixture-message-${turnCount + 1}`); }
  function ask(kind: string) {
    const id = `native-${++nativeId}`, secret = kind === 'fixture_secret';
    const question = kind === 'fixture_async_four' || kind === 'fixture_four'
      ? '问题 4：首次打开对比页时，默认显示哪个版本？推荐先显示本次新增结果。'
      : secret ? '输入密钥' : '选择设计风格\n**下一行**\n\n1. 第一项\n2. 第二项\n\n- [ ] 检查项\n\n<script>不可执行</script>\n\n[链接](javascript:alert%281%29) ![说明](https://example.test/pixel.png)';
    const questions = [{ id: 'style', header: kind === 'fixture_four' ? '问题 1' : '风格', question, isSecret: secret,
      options: secret ? null : [{ label: '浅色工作台', description: '细分隔线、紧凑列表' }, { label: '深色控制台', description: '暗色背景、清晰状态' }] }];
    proc.line({ method: 'item/started', params: { threadId: proc.threadId, turnId: proc.turnId,
      item: { id, type: 'dynamicToolCall', tool: BLOCKING_USER_INPUT_TOOL_NAME, arguments: { questions } } } });
    proc.line({ id, method: 'item/tool/call', params: { threadId: proc.threadId, turnId: proc.turnId,
      callId: id, tool: BLOCKING_USER_INPUT_TOOL_NAME, arguments: { questions } } });
  }
  const server = createServer((request, response) => {
    void (async () => {
      const url = (request.url || '/').split('?')[0];
      if (url === '/') { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end(index.replace('</body>', '<script src="/marked.js"></script><script src="/highlight.js"></script><script src="/entry.js"></script></body>')); return; }
      if (vendors.has(url)) { response.setHeader('Content-Type', 'text/javascript'); response.end(vendors.get(url)); return; }
      if (url === '/evidence') {
        response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ turnId: proc?.turnId, completed, failures,
          interrupts: processes.flatMap(process => process.requests.filter(message => message.method === 'turn/interrupt')),
          kills: processes.reduce((sum, process) => sum + process.kills, 0),
          native: { replies: processes.flatMap(process => process.replies), requests: processes.flatMap(process => process.requests) },
          website: { stored: Array.from(stored.values()), runtime, logs } })); return;
      }
      const asset = /^\/((?:style|msg-meta-bar|tw)\.css|styles\/[\w-]+\.css)$/.test(url);
      if (url !== '/entry.js' && !asset) { response.writeHead(404).end(); return; }
      response.setHeader('Content-Type', url.endsWith('.css') ? 'text/css' : 'text/javascript');
      response.end(await readFile(url === '/entry.js' ? path.join(directory, 'entry.js') : path.join(ROOT_DIR, 'public', url)));
    })().catch(error => { console.error(error); response.writeHead(500).end(); });
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', ws => {
    sockets.add(ws); ws.on('close', () => { sockets.delete(ws); bindings.delete(ws); });
    ws.on('message', raw => { void (async () => {
      const message = JSON.parse(String(raw));
      if (message.type === 'fixture_focus') {
        bindings.set(ws, message.sessionId); ws.send(JSON.stringify({ type: 'session_focused', sessionId: message.sessionId }));
      } else if (['fixture_start', 'fixture_secret', 'fixture_four'].includes(message.type)) { await start(); ask(message.type); }
      else if (['fixture_inline_start', 'fixture_inline_closing', 'fixture_inline_recover'].includes(message.type)) {
        const entry = { sessionId: 'fixture-session', assistantMessageId: `fixture-assistant-${turnCount + 1}`,
          fixtureInline: true, segments: [] };
        await manager.startRequest(stored.get(entry.sessionId), {}, { text: '问答测试', clientMessageId: entry.assistantMessageId, attachments: [] },
          (state: any) => { state.entry = entry; });
        for (const viewer of sockets) if (bindings.get(viewer) === entry.sessionId) {
          viewer.send(JSON.stringify({ type: 'fixture_inline_bubble', sessionId: entry.sessionId,
            messageId: message.type === 'fixture_inline_recover' ? undefined : entry.assistantMessageId }));
        }
        if (message.type === 'fixture_inline_closing') {
          const id = `closing-${++nativeId}`;
          proc.line({ id, method: 'item/tool/call', params: { threadId: proc.threadId, turnId: proc.turnId,
            callId: id, tool: CLOSING_QUESTION_TOOL_NAME, arguments: { questions: [
              { id: 'next', header: '下一轮', question: '下一轮先优化速度还是界面？',
                options: [{ label: '速度', description: '' }, { label: '界面', description: '' }] },
            ] } } });
          proc.line({ method: 'turn/completed', params: { threadId: proc.threadId, turn: { id: proc.turnId, status: 'completed' } } });
        } else {
          ask(message.type);
          if (message.type === 'fixture_inline_recover') {
            // 先投递待答状态，再投递权威运行快照，复现助手身份帧早于占位重建的现场。
            const detail = { sessionId: entry.sessionId, orderedEvent: true, snapshot: { sessionId: entry.sessionId, isRunning: true, messages: [{
              role: 'assistant', status: 'streaming', messageId: entry.assistantMessageId, segments: entry.segments,
            }] } };
            for (const viewer of sockets) if (bindings.get(viewer) === entry.sessionId) {
              viewer.send(JSON.stringify({ type: 'fixture_inline_snapshot', detail }));
            }
          }
        }
      } else if (message.type === 'fixture_inline_stop_confirmed') {
        proc.line({ method: 'turn/completed', params: { threadId: proc.threadId, turn: { id: proc.turnId, status: 'interrupted' } } });
      }
      else if (message.type === 'fixture_more') ask(message.type);
      else if (message.type === 'fixture_resolve') {
        for (const reply of proc.replies) if (!proc.resolved.has(reply.id)) {
          proc.resolved.add(reply.id);
          proc.line({ method: 'item/completed', params: { threadId: proc.threadId, turnId: proc.turnId,
            item: { id: reply.id, type: 'dynamicToolCall', tool: BLOCKING_USER_INPUT_TOOL_NAME,
              status: 'completed', contentItems: reply.result.contentItems, success: true } } });
          proc.line({ method: 'serverRequest/resolved', params: { threadId: proc.threadId, requestId: reply.id } });
        }
      } else if (message.type === 'fixture_optional') {
        await start();
        proc.line({ id: `optional-${++nativeId}`, method: 'item/tool/requestUserInput', params: {
          threadId: proc.threadId, turnId: proc.turnId, itemId: `optional-${nativeId}`, isBlocking: false,
          questions: [{ id: 'optional', header: '可选', question: '非阻塞请求' }] } });
      } else if (message.type === 'fixture_invalid_questions') {
        await start();
        // 同一回合先有正文，再由真实动态问答校验拒绝异常问题。
        const callId = `invalid-${++nativeId}`;
        proc.line({ method: 'item/completed', params: { threadId: proc.threadId, turnId: proc.turnId,
          item: { id: `${callId}-prefix`, type: 'agentMessage', text: '这是气泡中已经生成的正文。\n\n```txt\n尚未闭合的代码块' } } });
        proc.line({ id: callId, method: 'item/tool/call', params: { threadId: proc.threadId, turnId: proc.turnId,
          callId, tool: BLOCKING_USER_INPUT_TOOL_NAME, arguments: { questions: [
            { id: 'long', header: '超长提问', question: `原文开头\n${'【段落】*_/tmp/proposal.md?'.repeat(5000)}\n原文结尾`,
              options: [{ label: '保留选项', description: '保留选项说明' }] },
            { id: 'missing', header: '缺失提问' },
            { id: 'wrong-type', header: '类型错误的提问', question: 42 },
            { id: 'valid', header: '有效提问', question: '同批可读取的问题也保留。\n    <原文> *星号* https://example.test/path /tmp/proposal.md' },
          ] } } });
      } else if (message.type === 'fixture_async' || message.type === 'fixture_async_four' || message.type === 'fixture_async_null') {
        await start();
        proc.line({ method: 'item/completed', params: { threadId: proc.threadId, turnId: proc.turnId,
          item: { id: `async-${++nativeId}`, type: 'agentMessage', delivery: 'async', text: '选择界面风格？',
            questions: [{ title: message.type === 'fixture_async_null' ? '报错服务器 pnpm 版本？' : '选择界面风格？',
              options: message.type === 'fixture_async_null' ? null : ['浅色工作台', '深色控制台'] }] } } });
      } else if (message.type === 'fixture_finish') {
        previous = manager.getUserInputRequests('fixture-session');
        proc.line({ method: 'turn/completed', params: { threadId: proc.threadId, turn: { id: proc.turnId, status: 'completed' } } });
      } else if (message.type === 'fixture_late') {
        ws.send(JSON.stringify({ type: 'user_input_state', sessionId: 'fixture-session', requests: previous }));
      } else if (message.type === 'fixture_reset') {
        await contextReset.run('fixture-session', { prepare: () => null, apply: session => { session.messages = []; } });
      } else if (message.type === 'fixture_restart') await manager.closeAndWait('fixture-session');
      else dispatch(ws, message);
    })().catch(error => { console.error(error); ws.send(JSON.stringify({ type: 'fixture_error', message: String(error) })); }); });
  });
  server.listen(8136, '127.0.0.1', () => console.log('User input fixture: http://127.0.0.1:8136'));
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
    manager.closeAll(); wss.close(); for (const ws of sockets) ws.terminate(); server.closeAllConnections();
    server.close(() => { void rm(directory, { recursive: true, force: true }).then(() => process.exit()); });
  });
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
