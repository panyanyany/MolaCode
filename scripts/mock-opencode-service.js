// 原生 serve 的隔离回归替身：维持 HTTP/SSE 契约，不调用真实模型。
const http = require('node:http');
const crypto = require('node:crypto');
const sessions = new Map();
const streams = new Set();
const emit = (type, properties) => {
  for (const stream of streams) stream.write(`data: ${JSON.stringify({ type, properties })}\n\n`);
};
const ensureSession = (id) => {
  if (!sessions.has(id)) sessions.set(id, { messages: [], busy: false, pending: 0 });
  return sessions.get(id);
};
const server = http.createServer(async (req, res) => {
  const expected = `Basic ${Buffer.from(`opencode:${process.env.OPENCODE_SERVER_PASSWORD}`).toString('base64')}`;
  if (req.headers.authorization !== expected) { res.writeHead(401); res.end(); return; }
  const url = new URL(req.url, 'http://localhost');
  const raw = [];
  for await (const chunk of req) raw.push(chunk);
  const body = raw.length ? JSON.parse(Buffer.concat(raw).toString()) : {};
  if (url.pathname === '/event') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(': connected\n\n'); streams.add(res); req.on('close', () => streams.delete(res)); return;
  }
  if (url.pathname === '/session' && req.method === 'POST') {
    const id = `ses_${crypto.randomBytes(8).toString('hex')}`; ensureSession(id); res.end(JSON.stringify({ id })); return;
  }
  const match = url.pathname.match(/^\/session\/([^/]+)(?:\/(.*))?$/);
  if (!match) { res.end('{}'); return; }
  const [, id, action] = match;
  const state = ensureSession(id);
  if (!action) { res.end(JSON.stringify({ id })); return; }
  if (action === 'message') {
    const limit = Number(url.searchParams.get('limit') || 0);
    res.end(JSON.stringify(limit ? state.messages.slice(-limit) : state.messages)); return;
  }
  if (action === 'abort') { res.end('true'); return; }
  if (action !== 'prompt_async') { res.writeHead(404); res.end(); return; }
  res.writeHead(204); res.end();
  const user = { id: body.messageID, sessionID: id, role: 'user' };
  state.messages.push({ info: user, parts: body.parts });
  state.pending++;
  emit('message.updated', { info: user });
  emit('session.status', { sessionID: id, status: { type: 'busy' } });
  setTimeout(() => {
    const info = { id: `msg_${crypto.randomBytes(8).toString('hex')}`, sessionID: id, role: 'assistant', parentID: user.id, time: { completed: Date.now() } };
    const prompt = (body.parts || []).filter(part => part.type === 'text').map(part => part.text).join('\n');
    const model = body.model ? `${body.model.providerID}/${body.model.modelID}` : '';
    const part = { id: `prt_${crypto.randomBytes(8).toString('hex')}`, sessionID: id, messageID: info.id, type: 'text', text: `mock opencode response${model ? ` via ${model}` : ''}${prompt ? ` for ${prompt}` : ''}`, time: { end: Date.now() } };
    state.messages.push({ info, parts: [part] });
    emit('message.updated', { info });
    emit('message.part.updated', { part });
    emit('message.part.updated', { part: { id: `prt_${crypto.randomBytes(8).toString('hex')}`, sessionID: id, messageID: info.id, type: 'step-finish', tokens: { input: 12, cache: { read: 0 }, output: 6 }, cost: 0 } });
    state.pending--;
    if (!state.pending) emit('session.status', { sessionID: id, status: { type: 'idle' } });
  }, promptDelay(body));
});

// 追加回归保留足够的运行窗口，避免依赖浏览器/WS 的毫秒级调度。
function promptDelay(body) {
  return (body.parts || []).some(part => part.text?.includes('[steer-probe]')) ? 350 : 30;
}
server.listen(0, '127.0.0.1', () => console.log(`opencode server listening on http://127.0.0.1:${server.address().port}`));
