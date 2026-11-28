import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgyPermissions } from '../../srv/agy-permissions';

const request = { sessionId: 'native-1', toolCall: { title: 'Read example', rawInput: { CommandLine: 'cat example' } }, options: [
  { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'always', kind: 'allow_always', name: 'Allow always' },
  { optionId: 'deny', kind: 'reject_once', name: 'Reject once' },
] };

test('默认审批仅能由当前会话按原选项回答一次', async () => {
  const updates: string[] = [];
  const service = createAgyPermissions(id => updates.push(id));
  const turn = service.start('web-1');
  assert.deepEqual(await turn.request('native-2', request), { outcome: { outcome: 'cancelled' } });
  const result = turn.request('native-1', request);
  const [view] = service.snapshot('web-1');
  assert.equal(view.title, 'Read example');
  assert.equal(view.detail, 'cat example');
  assert.deepEqual(view.options.map(option => option.optionId), ['once', 'deny']);
  assert.equal(service.answer('web-2', view.requestId, 'once'), false);
  assert.equal(service.answer('web-1', view.requestId, 'always'), false);
  assert.equal(service.answer('web-1', view.requestId, 'once'), true);
  assert.equal(service.answer('web-1', view.requestId, 'deny'), false);
  assert.deepEqual(await result, { outcome: { outcome: 'selected', optionId: 'once' } });
  assert.deepEqual(service.snapshot('web-1'), []);
  assert.deepEqual(updates, ['web-1', 'web-1']);
});

test('停止撤下旧审批，旧进程与另一会话的审批互相隔离', async () => {
  const service = createAgyPermissions(() => {});
  const turn = service.start('web-1');
  const independent = service.start('web-2');
  const old = turn.request('native-1', request);
  const [stale] = service.snapshot('web-1');
  const other = independent.request('native-1', request);
  turn.cancel();
  assert.deepEqual(await old, { outcome: { outcome: 'cancelled' } });
  const next = service.start('web-1').request('native-1', request);
  assert.equal(service.answer('web-1', stale.requestId, 'once'), false);
  assert.equal(service.snapshot('web-2').length, 1);
  independent.cancel();
  assert.deepEqual(await other, { outcome: { outcome: 'cancelled' } });
  const [current] = service.snapshot('web-1');
  assert.equal(service.answer('web-1', current.requestId, 'deny'), true);
  assert.deepEqual(await next, { outcome: { outcome: 'selected', optionId: 'deny' } });
});
