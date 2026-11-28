import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionModelOptions } from '../../src/ui/session-model-options';
import type { AgySessionOptionsMessage } from '../../src/shared/agy-session-options';

test('两个工具栏选择器共用查询，重连重取并忽略其他会话的迟到结果', () => {
  let sessionId = 'a';
  const sent: unknown[] = [];
  const controller = createSessionModelOptions({
    context: () => ({ agent: 'agy', sessionId }),
    connected: () => true,
    send: command => sent.push(command),
  });
  const reply = (id: string): AgySessionOptionsMessage => ({
    type: 'agy_session_options', sessionId: id,
    options: { model: { current: id, choices: [{ value: id, label: id }] } },
  });

  controller.refresh();
  controller.refresh();
  assert.equal(sent.length, 1);
  sessionId = 'b';
  controller.refresh();
  assert.equal(controller.receive(reply('a')), false);
  assert.equal(controller.response, undefined);
  assert.equal(controller.receive(reply('b')), true);
  controller.refresh();
  assert.equal(sent.length, 2);
  controller.reconnect();
  assert.equal(sent.length, 3);
  assert.equal(controller.receive(reply('b')), true);
  controller.receive({ type: 'agy_session_options', sessionId: 'b', error: '查询失败' });
  assert.equal(controller.response?.options?.model?.current, 'b');
  controller.refresh();
  assert.equal(sent.length, 4);
});
