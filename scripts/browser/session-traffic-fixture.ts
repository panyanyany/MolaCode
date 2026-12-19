import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT_DIR } from '../dev-process';
import { createClientDiagnosticsRuntime } from '../../srv/client-diagnostics-runtime';
import { createSessionSnapshotBuilder } from '../../srv/session-snapshot-builder';
import { createSessionHttpRoutes } from '../../srv/session-http-routes';
import { resolveHistoryChunkRange } from '../../srv/session-message-window';
import { projectMessageToolDetails } from '../../srv/session-tool-details';
import { setupWsDispatch } from '../../srv/ws-dispatch';

/** 真正生产 App/HTML/样式，隔离认证、会话协议、诊断 broker 与私有样本目录。 */
async function main() {
  const directory = await mkdtemp(path.join(tmpdir(), 'session-traffic-browser-'));
  const valid = (token: string) => ['fixture-page-token', 'fixture-agent-token'].includes(token);
  const initialSessions = () => new Map(['traffic-session', 'traffic-other'].map(id => [id, { id, agent: 'codex', title: id,
    cwd: '/tmp/traffic-fixture', mode: 'yolo', messages: [{ role: 'assistant', messageId: `${id}-welcome`, content: `${id} 初始正文`, status: 'completed' }], isRunning: false }]));
  let sessions = initialSessions();
  let slowNetworkFixture = false, largeToolFixture = false, toolDelayMs = 0, snapshotDelayMs = 0;
  let windowFixture = false, pausedWindow = false, historyPositionFixture = false, historyPositionDelayMs = 0, historyPositionReadCount = 0;
  let historyPositionSessionId = 'traffic-other';
  // 长流回归默认暂停终态，等浏览器确认末段仍处于运行态后再放行。
  const releasedLongScrollRuns = new Set<number>();
  const toolRequests: string[] = [];
  const historyRequests: Record<string, any>[] = [];
  const toolBuilder = createSessionSnapshotBuilder({ normalizeSession: value => value, getAgent: () => 'codex',
    activeProcesses: new Map(), refreshAttachments: value => value, resolveDisplayModel: () => '' });
  const toolRoutes = createSessionHttpRoutes({ ...toolBuilder, initialHistoryCount: 12, hasActiveToken: valid,
    loadSession: id => sessions.get(id) || null, buildSessionSnapshot: toolBuilder.buildSessionInfoPayload,
    // 导出独立读取剩余历史，使用和快照一致的版本及工具投影。
    loadExportHistory(id, before) {
      const session = sessions.get(id);
      if (!session || before > session.messages.length) return null;
      const start = Math.max(0, before - 32);
      return { sessionId: id, updated: (session as any).updated, eventSequence: 0, start, end: before,
        messages: session.messages.slice(start, before).map(msg => projectMessageToolDetails(msg, id)) };
    },
    buildSessionPreview: () => null, writeHeadWithSecurity: (res, status, headers) => res.writeHead(status, headers) });
  const networkRequests: { snapshots: string[]; previews: string[] } = { snapshots: [], previews: [] };
  const send = (socket: any, message: unknown) => { if (socket.readyState === 1) socket.send(JSON.stringify(message)); };
  let scenarioDirectory = path.join(directory, crypto.randomUUID()), activeScenario: string | null = null, transitioning = false;
  const createRuntime = () => createClientDiagnosticsRuntime({ directory: path.join(scenarioDirectory, 'artifacts'), hasActiveToken: valid,
    writeHeadWithSecurity: (res, code, headers) => res.writeHead(code, { ...headers, 'X-Content-Type-Options': 'nosniff' }) });
  let runtime = createRuntime(), dispatch = setupWsDispatch({ ...runtime });
  const snapshot = (id: string, requestId?: string) => {
    const session = sessions.get(id)!;
      const window = historyPositionFixture && id === historyPositionSessionId ? { messages: session.messages.slice(-(session.messages.length === 36 ? 12 : 2)), totalCount: session.messages.length }
      : largeToolFixture && id === 'traffic-other' ? toolBuilder.buildSessionMessagesForClient(session, 12)
      : windowFixture && id === 'traffic-other' ? { messages: session.messages.slice(-12), totalCount: session.messages.length } : null;
    return { ...session, ...(window ? { messages: window.messages } : {}), sessionId: id, loadRequestId: requestId, authoritative: true,
      complete: !window || window.totalCount === window.messages.length,
      historyPending: !!window && window.totalCount > window.messages.length, historyBuffered: window?.messages.length ?? session.messages.length,
      historyTotal: session.messages.length, updated: (session as any).updated || 'fixture-v1',
      eventSequence: historyPositionFixture && id === historyPositionSessionId ? (session as any).eventSequence || 0 : 0,
      ...(historyPositionFixture && id === historyPositionSessionId ? { notificationVersion: (session as any).notificationVersion || 0 } : {}) };
  };
  await build({ entryPoints: [path.join(ROOT_DIR, 'scripts/browser/session-traffic-entry.ts')], bundle: true,
    globalName: 'SessionTrafficSmoke', outfile: path.join(directory, 'app.js') });
  // 与生产 HTML 同版本的成熟 Markdown 依赖缓存到临时目录，浏览器无需外连 CDN。
  for (const [name, url] of [['marked', 'https://cdnjs.cloudflare.com/ajax/libs/marked/12.0.1/marked.min.js'],
    ['highlight', 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js']]) {
    const response = await fetch(url); if (!response.ok) throw new Error('fixture vendor unavailable');
    await writeFile(path.join(directory, `${name}.js`), await response.text());
  }
  const index = (await readFile(path.join(ROOT_DIR, 'public/index.html'), 'utf8')).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<link[^>]+href="https:[^>]+>/g, '').replace('</body>', `<script>localStorage.setItem('webcoding-token','fixture-page-token');localStorage.setItem('webcoding-agent','codex');localStorage.setItem('webcoding-session-codex','traffic-session');</script><script src="/marked.js"></script><script src="/highlight.js"></script><script src="/app.js"></script></body>`);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    try {
      // 场景租约只用于本机夹具；自动重建会话/诊断私有存储，拒绝并发场景互相清理。
      if (url.pathname === '/fixture/scenario' && req.method === 'POST') {
        const finish = url.searchParams.get('finish');
        if (transitioning || (finish ? finish !== activeScenario : !!activeScenario)) { res.writeHead(409).end(); return; }
        transitioning = true;
        try {
          await Promise.all([...wss.clients].map(socket => new Promise<void>(resolve => {
            socket.once('close', () => resolve()); socket.terminate();
          })));
          runtime.dispose(); await rm(scenarioDirectory, { recursive: true, force: true });
          networkRequests.snapshots.length = 0; networkRequests.previews.length = 0; slowNetworkFixture = false; largeToolFixture = false; toolDelayMs = 0; snapshotDelayMs = 0; toolRequests.length = 0; historyRequests.length = 0;
          windowFixture = false; pausedWindow = false; historyPositionFixture = false; historyPositionSessionId = 'traffic-other'; historyPositionDelayMs = 0; historyPositionReadCount = 0;
          releasedLongScrollRuns.clear();
          if (finish) {
            sessions.clear(); activeScenario = null; res.writeHead(204).end();
          } else {
            sessions = initialSessions(); scenarioDirectory = path.join(directory, crypto.randomUUID());
            runtime = createRuntime(); dispatch = setupWsDispatch({ ...runtime }); activeScenario = crypto.randomUUID();
            res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ scenarioId: activeScenario }));
          }
        } finally { transitioning = false; }
        return;
      }
      if (runtime.handleHttpRequest(req, res, url)) return;
      // 通过真实 WebSocket 投递采集通知，允许验收页面错过通知后重新认证的恢复路径。
      if (url.pathname === '/fixture/model-usage' && req.method === 'POST') {
        const target = url.searchParams.get('target');
        if (!['codex', 'agy', 'usage', 'disconnect'].includes(target ?? '')) { res.writeHead(400).end(); return; }
        for (const socket of wss.clients) {
          if (!(socket as any).isAuthenticated) continue;
          if (target === 'disconnect') socket.close(1001, 'fixture reconnect');
          else send(socket, target === 'usage' ? { type: 'model_usage_updated', resource: 'usage' }
            : { type: 'model_usage_updated', resource: 'quota', agent: target });
        }
        res.writeHead(204).end(); return;
      }
      // 最新窗口验收只操作场景租约内的临时消息；暂停响应可确定性重演 HTTP/WS 同时失联。
      if (url.pathname === '/fixture/window-mode' && req.method === 'POST') {
        const session = sessions.get('traffic-other')! as any;
        if (!windowFixture) {
          session.messages = Array.from({ length: 31 }, (_, index) => ({ role: 'assistant',
            messageId: `window-${index}`, content: `最新窗口验收正文 ${index}`, status: 'completed' }));
          session.updated = 'window-v1'; windowFixture = true;
        }
        pausedWindow = url.searchParams.get('mode') === 'paused';
        if (url.searchParams.has('update')) {
          session.updated = 'window-v2'; session.messages.at(-1).content = '断线期间的最新窗口正文';
        }
        for (const socket of wss.clients) send(socket, { type: 'session_list',
          sessions: [...sessions.values()].map(({ messages, ...meta }) => meta) });
        res.writeHead(204).end(); return;
      }
      // 两条首屏与其余合成历史分开返回，复现分页锚点及缓存确认边界。
      if (url.pathname === '/fixture/history-position' && req.method === 'POST') {
        const mode = url.searchParams.get('mode') || 'underfilled';
        const targetId = url.searchParams.get('target') || 'traffic-other';
        if (targetId !== 'traffic-other' && targetId !== 'traffic-session') { res.writeHead(400).end(); return; }
        const count = mode === 'overfull' ? 36 : 118;
        const session = sessions.get(targetId)! as any;
        session.messages = Array.from({ length: count }, (_, index) => ({
          role: index % 2 ? 'assistant' : 'user',
          clientMessageId: `history-position-${mode}-${index}`,
          ...(index % 2 ? { messageId: `history-position-${mode}-${index}` } : {}),
          content: `合成历史消息 ${index}：用于稳定阅读锚点。${mode === 'overfull' ? '\n\n' + '此处是不同真实行高的合成内容，用于测量保锚位置。'.repeat(15) : ''}`,
          ...(index % 2 ? { status: 'completed' } : {}),
        }));
        session.updated = `history-position-${mode}-v1`;
        session.eventSequence = count;
        session.notificationVersion = 7;
        session.readVersion = mode === 'underfilled' ? 2 : count;
        session.hasUnread = mode === 'underfilled';
        historyPositionSessionId = targetId;
        historyPositionFixture = true;
        historyPositionDelayMs = Number(url.searchParams.get('delay') || 0);
        historyRequests.length = 0; historyPositionReadCount = 0;
        for (const socket of wss.clients) send(socket, { type: 'session_list',
          sessions: [...sessions.values()].map(({ messages, ...meta }) => meta) });
        res.writeHead(204).end(); return;
      }
      if (url.pathname === '/fixture/history-position-state') {
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ requests: historyRequests, sessionReads: historyPositionReadCount })); return;
      }
      // 虚拟滚动终态回归使用真实历史快照；页面仍通过真实输入框发送新消息。
      if (url.pathname === '/fixture/long-scroll-session' && req.method === 'POST') {
        const session = sessions.get('traffic-session')!;
        session.messages = Array.from({ length: 120 }, (_, index) => ({
          role: index % 2 === 0 ? 'user' : 'assistant',
          ...(index % 2 === 0 ? { clientMessageId: `scroll-history-${index}` } : { messageId: `scroll-history-${index}` }),
          content: `长滚动历史 ${index}：用于真实虚拟列表场景，保持稳定的消息身份。`,
          ...(index % 2 === 1 ? { status: 'completed' } : {}),
        } as any));
        session.isRunning = false;
        (session as any).updated = 'long-scroll-v1';
        (session as any).scrollRunCount = 0;
        res.writeHead(204).end(); return;
      }
      if (url.pathname === '/fixture/long-scroll-terminal' && req.method === 'POST') {
        const run = Number(url.searchParams.get('run'));
        if (!Number.isInteger(run) || run < 1 || run > 2) { res.writeHead(400).end(); return; }
        releasedLongScrollRuns.add(run);
        res.writeHead(204).end(); return;
      }
      // 隔离网络验收只操纵临时站点，不向生产配置增加测试开关。
      if (url.pathname === '/fixture/network-mode' && req.method === 'POST') {
        slowNetworkFixture = url.searchParams.get('mode') === 'slow';
        networkRequests.snapshots.length = 0; networkRequests.previews.length = 0;
        res.writeHead(204).end(); return;
      }
      if (url.pathname === '/fixture/tool-mode' && req.method === 'POST') {
        largeToolFixture = true; toolDelayMs = Number(url.searchParams.get('delay') || 0);
        snapshotDelayMs = Number(url.searchParams.get('snapshotDelay') || 0);
        const session = sessions.get('traffic-other')!;
        if (url.searchParams.has('mutate')) {
          (session.messages.at(-1) as any).toolCalls[Number(url.searchParams.get('index') || 0)].result = 'synthetic changed detail';
        } else {
          const count = Number(url.searchParams.get('count') || 6741);
          if (!Number.isInteger(count) || count < 128 || count > 6741) { res.writeHead(400).end(); return; }
          const tools = Array.from({ length: count }, (_, index) => ({ type: 'tool_call', id: `synthetic-tool-${index}`,
            name: 'McpToolCall', done: true, input: { query: 'synthetic-input-'.repeat(30) }, result: `synthetic detail ${index}:` + 'synthetic-output-'.repeat(125) }));
          session.messages = [...Array.from({ length: 13 }, (_, index) => ({ role: 'user', content: `合成问题 ${index}`,
            clientMessageId: `synthetic-user-${index}` })), { role: 'assistant', messageId: 'synthetic-assistant', status: 'completed',
            content: '完整合成回答', toolCalls: tools, segments: [{ type: 'text', text: '完整合成回答' }, ...tools] }] as any;
          // 合成旧数据双分组：稳定消息身份存在，但旧工具没有 ID。
          if (url.searchParams.has('legacy')) {
            tools.forEach((tool, index) => { delete (tool as { id?: string }).id; tool.name = `SyntheticLegacyTool ${index}`; });
            (session.messages.at(-1) as any).segments = [{ type: 'text', text: '完整合成回答' },
              ...tools.slice(0, 128), { type: 'text', text: '合成分组边界' }, ...tools.slice(128)];
          }
          // 旧大轨迹后追加近期短消息，覆盖真实首屏预算与历史补回链路。
          if (url.searchParams.has('latest')) session.messages.push(...Array.from({ length: 6 }, (_, index) => ({
            role: index % 2 ? 'assistant' : 'user', clientMessageId: `synthetic-latest-${index}`,
            messageId: `synthetic-latest-answer-${index}`, content: `近期完整合成消息 ${index}`,
          })) as any);
        }
        res.writeHead(204).end(); return;
      }
      if (largeToolFixture && url.pathname === '/fixture/tool-state') {
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ requests: toolRequests,
          historyRequests,
          rawBytes: Buffer.byteLength(JSON.stringify(sessions.get('traffic-other')!.messages)) })); return;
      }
      if (largeToolFixture && url.pathname.startsWith('/api/sessions/traffic-other/')) {
        if (url.pathname.endsWith('/snapshot') && snapshotDelayMs) await new Promise(resolve => setTimeout(resolve, snapshotDelayMs));
        if (url.pathname.endsWith('/tool-details')) {
          toolRequests.push(url.searchParams.get('toolId') || '');
          if (toolDelayMs) await new Promise(resolve => setTimeout(resolve, toolDelayMs));
        }
        if (toolRoutes.handleSessionHttpRequest(req, res, url)) return;
      }
      if (url.pathname === '/fixture/network-state') {
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(networkRequests)); return;
      }
      if (url.pathname === '/fixture/disconnect' && req.method === 'POST') {
        const socket = [...wss.clients].find((client: any) => client.wsId === url.searchParams.get('target'));
        sessions.get('traffic-other')!.messages.push({ role: 'assistant', messageId: 'fixture-reconnect-1', content: '重连同步正文', status: 'completed' });
        socket?.close(1012, 'isolated-reconnect'); res.writeHead(socket ? 204 : 404).end(); return;
      }
      if (url.pathname === '/api/files/list') {
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, listing: {
          path: '/tmp/traffic-fixture', directory: { name: 'fixture', path: '/tmp/traffic-fixture', identityPath: '/tmp/traffic-fixture', kind: 'directory', isDirectory: true, size: 0 }, entries: [], truncated: false } })); return;
      }
      if (url.pathname === '/fixture/cli') {
        const target = url.searchParams.get('target') ?? '', artifact = url.searchParams.get('artifact') ?? '';
        if (!/^[a-zA-Z0-9_-]+$/.test(target) || !/^[a-f0-9]{32}$/.test(artifact)) { res.writeHead(400).end(); return; }
        const env = { ...process.env, WEBCODING_DIAGNOSTICS_TOKEN: 'fixture-agent-token', WEBCODING_DIAGNOSTICS_URL: 'http://127.0.0.1:8127' };
        const cli = async (args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
          ['--import', 'tsx', path.join(ROOT_DIR, 'scripts/session-diagnostics.ts'), ...args], { env, cwd: ROOT_DIR })).stdout);
        const status = await cli(['call', 'recording.getStatus', '--target', target]);
        const downloaded = await cli(['get', artifact, '--output', path.join(scenarioDirectory, `download-${Date.now()}.json`)]);
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ status, downloaded })); return;
      }
      if (url.pathname.startsWith('/api/sessions/')) {
        if (!valid(String(req.headers.authorization).replace(/^Bearer /, ''))) { res.writeHead(401).end(); return; }
        res.setHeader('Content-Type', 'application/json');
        if (url.pathname === '/api/sessions/previews') {
          networkRequests.previews.push(url.searchParams.get('ids') ?? '');
          res.end(JSON.stringify({ ok: true, previews: [], missing: (url.searchParams.get('ids') ?? '').split(','), failures: [] })); return;
        }
        const id = url.pathname.split('/')[3];
        if (!sessions.has(id)) { res.writeHead(404).end(); return; }
        networkRequests.snapshots.push(id);
        const body = JSON.stringify({ ok: true, snapshot: snapshot(id, url.searchParams.get('loadRequestId') ?? undefined) });
        if (windowFixture && pausedWindow && id === 'traffic-other') {
          const timer = setTimeout(() => res.end(body), 15000);
          res.once('close', () => clearTimeout(timer)); return;
        }
        if (slowNetworkFixture && id === 'traffic-session') {
          const quarter = Math.ceil(body.length / 4);
          res.write(body.slice(0, quarter));
          const timers = [1, 2, 3].map(index => setTimeout(() => {
            const part = body.slice(index * quarter, (index + 1) * quarter);
            if (index === 3) res.end(part); else res.write(part);
          }, index * 2000));
          res.once('close', () => timers.forEach(timer => clearTimeout(timer)));
        } else res.end(body);
        return;
      }
      if (url.pathname === '/') { res.setHeader('Content-Type', 'text/html'); res.end(index); return; }
      // 测试站点没有 favicon 文件，显式空响应避免清洁浏览器自动请求变成 500。
      if (url.pathname === '/favicon.ico') { res.writeHead(204).end(); return; }
      // 隔离站点不安装生产离线缓存，避免 ServiceWorker 绕过回放网络边界。
      if (url.pathname === '/sw.js') { res.setHeader('Content-Type', 'text/javascript'); res.end('// isolated fixture'); return; }
      const generated = /^\/(app|marked|highlight)\.js$/.test(url.pathname);
      const asset = /^\/((?:style|msg-meta-bar|tw)\.css|styles\/[\w-]+\.css|assets\/icons\/[\w-]+\.svg|favicon\.ico|qrcode\.min\.js)$/.test(url.pathname);
      if (!generated && !asset) { res.writeHead(404).end(); return; }
      res.setHeader('Content-Type', url.pathname.endsWith('.css') ? 'text/css' : url.pathname.endsWith('.svg') ? 'image/svg+xml' : 'text/javascript');
      res.end(await readFile(path.join(generated ? directory : path.join(ROOT_DIR, 'public'), url.pathname)));
    } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  const wss = new WebSocketServer({ server, path: '/ws' }); let sequence = 0;
  wss.on('connection', (socket: any) => {
    const socketDispatch = dispatch;
    socket.wsId = `fixture-page-${++sequence}`; socket.isAuthenticated = false;
    socket.on('message', (raw: Buffer) => {
      const message = JSON.parse(String(raw)); const type = message.type;
      if (type === 'ping') { send(socket, { type: 'pong', ts: message.ts }); return; }
      if (type === 'auth') {
        runtime.handleDiagnosticDisconnect(socket); socket.authToken = message.token; socket.isAuthenticated = valid(message.token);
        send(socket, { type: 'auth_result', success: socket.isAuthenticated, token: message.token });
        setTimeout(() => send(socket, { type: 'session_list', sessions: [...sessions.values()].map(({ messages, ...meta }) => meta) }), 20); return;
      }
      if (!socket.isAuthenticated) return;
      if (historyPositionFixture && type === 'session_read' && message.sessionId === historyPositionSessionId) {
        historyPositionReadCount++;
        const session = sessions.get(historyPositionSessionId) as any;
        if (Number.isSafeInteger(message.notificationVersion) && message.notificationVersion <= (session.notificationVersion || 0)) {
          session.readVersion = Math.max(session.readVersion || 0, message.notificationVersion);
          session.hasUnread = session.readVersion < (session.notificationVersion || 0);
          const readState = { type: 'session_read_state', sessionId: historyPositionSessionId,
            notificationVersion: session.notificationVersion || 0, readVersion: session.readVersion, hasUnread: session.hasUnread };
          for (const client of wss.clients) if ((client as any).isAuthenticated) send(client, readState);
        }
      }
      if (windowFixture && pausedWindow && message.sessionId === 'traffic-other' && ['focus_session', 'load_session'].includes(type)) return;
      if (String(type).startsWith('diagnostic_')) { dispatch(socket, message); return; }
      if (type === 'focus_session') {
        const session = sessions.get(message.sessionId) as any;
        send(socket, { type: 'session_focused', sessionId: message.sessionId,
          loadRequestId: message.loadRequestId, updated: session?.updated || 'fixture-v1',
          eventSequence: historyPositionFixture && message.sessionId === historyPositionSessionId ? session?.eventSequence || 0 : 0,
          ...(historyPositionFixture && message.sessionId === historyPositionSessionId
            ? { notificationVersion: session?.notificationVersion || 0, isRunning: !!session?.isRunning } : {}) });
      }
      else if (type === 'request_session_history'
        && (largeToolFixture || (historyPositionFixture && message.sessionId === historyPositionSessionId))) {
        historyRequests.push(message);
        const session = sessions.get(message.sessionId)!;
        const { start, end } = resolveHistoryChunkRange({ messages: session.messages, loadedCount: message.loadedCount,
          loadedAnchor: message.loadedAnchor, chunkSize: 24 });
        const reply = { type: 'session_history_chunk', sessionId: session.id, requestSeq: message.requestSeq,
          messages: session.messages.slice(start, end).map(item => projectMessageToolDetails(item, session.id)),
          remaining: Math.ceil(start / 24), historyRemaining: start, historyBuffered: session.messages.length - start,
          historyTotal: session.messages.length, loadSource: message.loadSource, loadKind: message.loadKind, loadScope: 'in_session' };
        if (historyPositionFixture && message.sessionId === historyPositionSessionId) setTimeout(() => send(socket, reply), historyPositionDelayMs);
        else send(socket, reply);
      }
      else if (type === 'load_session' || type === 'preload_session') send(socket, { type: 'session_info', ...snapshot(message.sessionId, message.loadRequestId), preloadOnly: type === 'preload_session' });
      else if (type === 'list_sessions') send(socket, { type: 'session_list', sessions: [...sessions.values()].map(({ messages, ...meta }) => meta) });
      else if (type === 'get_projects') send(socket, { type: 'projects_config', projects: [] });
      else if (type === 'get_quick_messages') send(socket, { type: 'quick_messages_config', config: [] });
      else if (type === 'get_debug_settings') send(socket, { type: 'debug_settings', settings: {} });
      else if (type === 'get_codex_config' || type === 'get_opencode_config') send(socket, { type: type.slice(4), config: { providers: [], models: [] } });
      else if (type === 'message') {
        const session = sessions.get(message.sessionId)!; session.isRunning = true;
        session.messages.push({ role: 'user', content: message.text, clientMessageId: message.clientMessageId } as any);
        if (String(message.text).startsWith('browser-long-virtual-scroll')) {
          const runIndex = (session as any).scrollRunCount = ((session as any).scrollRunCount || 0) + 1;
          const replyId = `fixture-long-scroll-reply-${message.clientMessageId}`;
          const streamedReply: any = { role: 'assistant', messageId: replyId, content: '', status: 'streaming', toolCalls: [], segments: [] };
          session.messages.push(streamedReply);
          const assistantItemId = `fixture-long-scroll-item-${runIndex}`;
          send(socket, { type: 'assistant_started', sessionId: session.id, messageId: replyId, assistantItemId, timestamp: new Date().toISOString() });
          // 多段文本与真实工具事件交错，给浏览器留出用户上翻和测量行高的时间。
          void (async () => {
            for (let index = 0; index < 36; index++) {
              if (index % 3 === 0) {
                // 生产工具启动会把此前已输出的结论文本标为 process，终态投影也保留该 phase。
                for (const segment of streamedReply.segments) {
                  if (segment.type === 'text') segment.phase = 'process';
                }
                const toolUseId = `scroll-tool-${index}`;
                const toolCall: any = { type: 'tool_call', id: toolUseId, name: 'Read', input: { index }, done: false };
                streamedReply.toolCalls.push(toolCall);
                send(socket, { type: 'tool_start', sessionId: session.id, toolUseId, name: 'Read', input: { index } });
                await new Promise(resolve => setTimeout(resolve, 35));
                const result = `工具 ${index} 的较长结果。${'检查到的历史上下文与文件内容。'.repeat(24)}`;
                toolCall.result = result; toolCall.done = true;
                streamedReply.segments.push({ ...toolCall });
                send(socket, { type: 'tool_end', sessionId: session.id, toolUseId, result });
              }
              const text = `第 ${runIndex} 回合流式正文第 ${index + 1} 段：${'逐步生成的诊断内容用于观察滚动位置。'.repeat(3)}\n`;
              streamedReply.content += text;
              // 与生产运行时一致：相邻同 phase 文本在终态快照中合并成一个 segment。
              const lastSegment = streamedReply.segments.at(-1);
              if (lastSegment?.type === 'text' && lastSegment.phase === 'final') lastSegment.text += text;
              else streamedReply.segments.push({ type: 'text', text, phase: 'final' });
              send(socket, { type: 'text_delta', sessionId: session.id,
                messageId: replyId, assistantItemId, text, phase: 'final' });
              await new Promise(resolve => setTimeout(resolve, 80));
            }
            // 明确等待浏览器采集运行态末段与阅读锚点，避免固定延迟造成终态先于采样。
            const terminalGateDeadline = Date.now() + 30_000;
            while (!releasedLongScrollRuns.has(runIndex) && socket.readyState === 1 && Date.now() < terminalGateDeadline) {
              await new Promise(resolve => setTimeout(resolve, 10));
            }
            if (socket.readyState !== 1 || Date.now() >= terminalGateDeadline) return;
            session.isRunning = false;
            streamedReply.status = 'completed';
            // 终态用完整权威会话事件收敛正文、工具 segments 与消息身份，再发 done 结束流式生命周期。
            send(socket, { type: 'session_event', event: { eventId: `long-scroll-terminal-${runIndex}`, sessionId: session.id,
              sessionSeq: runIndex, type: 'assistant_completed', timestamp: new Date().toISOString(), payload: { turnTerminal: true,
                snapshot: { ...session, sessionId: session.id, agent: 'codex', authoritative: true, complete: true,
                  historyPending: false, historyBuffered: session.messages.length, historyTotal: session.messages.length,
                  updated: `long-scroll-v${runIndex}`, eventSequence: runIndex, messages: session.messages } } } });
            send(socket, { type: 'done', sessionId: session.id });
          })();
          return;
        }
        session.messages.push({ role: 'assistant', messageId: 'fixture-assistant-1', content: '回复前缀。', status: 'streaming', toolCalls: [{ id: 'fixture-tool', name: 'Read', input: {}, result: '工具结果', done: true }] } as any);
        send(socket, { type: 'text_delta', sessionId: session.id, text: '回复前缀。', phase: 'final' });
        send(socket, { type: 'tool_start', sessionId: session.id, toolUseId: 'fixture-tool', name: 'Read', input: {} });
        send(socket, { type: 'tool_end', sessionId: session.id, toolUseId: 'fixture-tool', result: '工具结果' });
      } else if (type === 'steer') {
        const session = sessions.get(message.sessionId)!;
        session.messages.splice(session.messages.length - 1, 0, { role: 'user', content: message.text, clientMessageId: message.clientMessageId } as any);
        session.messages.at(-1)!.content += '追加后正文。';
        send(socket, { type: 'steer_result', sessionId: session.id, clientMessageId: message.clientMessageId, success: true });
        send(socket, { type: 'text_delta', sessionId: session.id, text: '追加后正文。', phase: 'final' });
      } else if (type === 'abort') {
        const session = sessions.get(message.sessionId)!; session.isRunning = false; session.messages.at(-1)!.status = 'completed';
        send(socket, { type: 'done', sessionId: session.id });
      }
    });
    socket.on('close', () => socketDispatch.dispose(socket));
  });
  server.listen(8127, '127.0.0.1', () => console.log('Session traffic fixture: http://127.0.0.1:8127'));
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
    runtime.dispose(); for (const socket of wss.clients) socket.terminate(); server.closeAllConnections();
    server.close(() => { void rm(directory, { recursive: true, force: true }).then(() => process.exit()); });
  });
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
