import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessage } from '../../src/ui/chat/types';
import { VirtualLiveRows } from '../../src/ui/chat/virtual-live-rows';

function element(dataset: Record<string, string> = {}) {
  return { dataset } as HTMLElement;
}

test('本地发送接收正式 ID 后继承原行键，前插、重复快照不丢键，离开会话清理别名', () => {
  const live = new VirtualLiveRows();
  const user = { role: 'user', clientMessageId: 'request' };
  const assistant = { role: 'assistant', status: 'streaming' };
  const pending = element();
  const keys = [live.insert(element()), live.insert(pending)];
  pending.dataset.assistantMessageId = 'answer';
  const original = live.captureIndexes(keys);
  const prepended = live.captureIndexes(['history', ...keys]);
  assert.deepEqual(prepended, [1, 2]);
  const completed = [{ ...user, messageId: 'stored' }, { ...assistant, status: 'completed', messageId: 'answer' }];
  assert.deepEqual(live.reconcile([user, assistant], keys, completed), keys);
  assert.deepEqual(live.captureIndexes(keys), []);
  assert.deepEqual(original, [0, 1], '前插与终态对账保留之前的实时行位置快照');
  assert.deepEqual(prepended, [1, 2]);
  assert.deepEqual(live.reconcile(completed, keys, [{ role: 'user', messageId: 'old' }, ...completed]), ['mid:old', ...keys]);
  assert.equal(live.resolve('mid:answer'), keys[1]);
  live.reset();
  assert.deepEqual(live.reconcile([], [], completed), ['mid:stored', 'mid:answer']);
});

test('多子回合按 assistantItemId 与分段序号保留行，追加用户消息不抢走原助手身份', () => {
  const live = new VirtualLiveRows();
  const request = { role: 'user', clientMessageId: 'r' };
  const steer = { role: 'user', clientMessageId: 's' };
  const assistant = { role: 'assistant', status: 'streaming' };
  const prefix = live.insert(element({ assistantItemId: 'run:assistant' }));
  const tail = live.insert(element({ assistantItemId: 'run:assistant', assistantMessageId: 'temporary' }));
  const keys = ['id:user:r', prefix, live.insert(element()), tail];
  const incoming = [request, { ...steer, messageId: 'steer' }, ...[0, 1].map(i => ({
    role: 'assistant', messageId: 'stored-' + i, assistantItemId: 'run:assistant:' + i,
  }))];
  assert.deepEqual(live.reconcile([request, assistant, steer, assistant], keys, incoming),
    ['id:user:r', keys[2], prefix, tail]);
});

test('缺失助手身份的回放仅在同一用户请求内匹配，显式不同助手 ID 不复用', () => {
  const user = { role: 'user', clientMessageId: 'r' };
  const answer = { role: 'assistant', messageId: 'authoritative' };
  for (const [id, request, reuse] of [['', 'r', true], ['', 'other', false], ['different', 'r', false]] as const) {
    const live = new VirtualLiveRows();
    const local = live.insert(element({ assistantMessageId: id }));
    const old: ChatMessage[] = [user, { role: 'assistant', status: 'streaming' }];
    const result = live.reconcile(old, ['id:user:r', local], [{ ...user, clientMessageId: request }, answer]);
    assert.equal(result[1], reuse ? local : 'mid:authoritative');
  }
});
