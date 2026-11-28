import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';

import { AgyAcpClient, AgyAcpError } from '../../srv/agy-acp';

const fakeAgy = `
  const readline = require('node:readline');
  const send = (message) => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...message}) + '\\n');
  readline.createInterface({input: process.stdin}).on('line', (line) => {
    const { id, method, params, result, error } = JSON.parse(line);
    if (method === 'initialize') send({id, result: {protocolVersion: 1, cwd: process.cwd(), flags: process.argv.slice(1), params}});
    if (method === 'slow') setTimeout(() => send({id, result: params}), 40);
    if (method === 'fast') send({id, result: params});
    if (method === 'reject') send({id, error: {code: -32000, message: 'Authentication required', data: {auth: true}}});
    if (method === 'approval') send({id: 'approval', method: 'session/request_permission', params});
    if (method === 'malformed') process.stdout.write('{invalid}\\n');
    if (method === 'exit') process.exit(12);
    if (id === 'approval') {
      send({method: 'approval/result', params: {result, error}});
      const update = Buffer.from(JSON.stringify({jsonrpc: '2.0', method: 'session/update', params: '汉字'}) + '\\n');
      const split = update.indexOf(Buffer.from('汉')) + 1;
      process.stdout.write(update.subarray(0, split));
      setTimeout(() => process.stdout.write(update.subarray(split)), 15);
    }
  });
`;

test('在项目目录握手，按请求 ID 关联乱序响应，接收分块通知并回复服务器请求', async (t) => {
  const events = new EventEmitter();
  const client = new AgyAcpClient({
    cwd: process.cwd(),
    command: process.execPath,
    args: ['-e', fakeAgy, '--'],
    yolo: true,
    onNotification: (method, params) => { events.emit(method, params); },
    onRequest: (method, params) => ({ method, params }),
  });
  t.after(() => client.close());

  assert.deepEqual(await client.initialize(), {
    protocolVersion: 1, cwd: process.cwd(), flags: ['--dangerously-skip-permissions'],
    params: { protocolVersion: 1, clientCapabilities: {} },
  });
  const slow = client.request('slow', 1);
  assert.equal(await client.request('fast', 2), 2);
  assert.equal(await slow, 1);
  await assert.rejects(client.request('reject'), (error) => {
    assert.ok(error instanceof AgyAcpError);
    assert.equal(error.code, -32000);
    assert.deepEqual(error.data, { auth: true });
    return true;
  });

  const approval = once(events, 'approval/result');
  const update = once(events, 'session/update');
  client.notify('approval', { action: 'allow' });
  assert.deepEqual(await approval, [{ result: { method: 'session/request_permission', params: { action: 'allow' } } }]);
  assert.deepEqual(await update, ['汉字']);
});

test('超时有界，子进程异常退出时拒绝在途请求且只报告一次', async (t) => {
  const exits: Error[] = [];
  const client = new AgyAcpClient({
    cwd: process.cwd(),
    command: process.execPath,
    args: ['-e', fakeAgy, '--'],
    onExit: error => { exits.push(error); },
  });
  t.after(() => client.close());

  await client.initialize();
  await assert.rejects(client.request('wait', undefined, 30), /超时/);
  const pending = client.request('wait');
  const ended = assert.rejects(pending, /12/);
  client.notify('exit');
  await ended;
  await client.close();
  assert.equal(exits.length, 1);
});

test('启动失败和损坏消息能够区分', async (t) => {
  const missing = new AgyAcpClient({ cwd: process.cwd(), command: '/nonexistent/webcoding-test-agy' });
  t.after(() => missing.close());
  await assert.rejects(missing.initialize(), (error) => error instanceof AgyAcpError && error.code === 'ENOENT');

  const malformed = new AgyAcpClient({ cwd: process.cwd(), command: process.execPath, args: ['-e', fakeAgy, '--'] });
  t.after(() => malformed.close());
  await malformed.initialize();
  await assert.rejects(malformed.request('malformed'), /JSON/);
});

test('主动关闭拒绝未完成请求，并保持退出结果幂等', async () => {
  const exits: Error[] = [];
  const client = new AgyAcpClient({
    cwd: process.cwd(),
    command: process.execPath,
    args: ['-e', fakeAgy, '--'],
    onExit: error => { exits.push(error); },
  });
  await client.initialize();
  const pending = assert.rejects(client.request('wait'), /客户端已关闭/);
  const close = client.close();
  assert.equal(client.close(), close);
  await Promise.all([pending, close]);
  assert.deepEqual(exits, []);
});
