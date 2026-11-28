import assert from 'node:assert/strict';
import test from 'node:test';

import {
  OPENCODE_IDLE_WARN_MS,
  buildOpencodeIdleMessage,
  evaluateOpencodeIdle,
  listPendingOpencodeTasks,
  maybeWarnOpencodeIdle,
} from '../../srv/opencode-idle-watch';

const now = 1_800_000_000_000;
const idleSince = now - OPENCODE_IDLE_WARN_MS - 1;

const pendingTask = {
  name: 'task',
  done: false,
  input: { subagent_type: 'explore', description: '查依赖用法' },
  meta: { title: '查依赖用法', status: 'running' },
};
const finishedTask = {
  name: 'task',
  done: true,
  input: { subagent_type: 'general', description: '实现切片' },
  meta: { title: '实现切片', status: 'completed' },
};

test('只有 opencode 且长时间零事件才判定为空闲', () => {
  assert.equal(evaluateOpencodeIdle({ agent: 'codex', lastRuntimeEventAtMs: idleSince }, now), 'none');
  assert.equal(evaluateOpencodeIdle({ agent: 'opencode', lastRuntimeEventAtMs: now - 1000 }, now), 'none');
  assert.equal(evaluateOpencodeIdle({ agent: 'opencode', lastRuntimeEventAtMs: idleSince, finalizing: true }, now), 'none');
  // 没有事件时间时退回启动时间。
  assert.equal(evaluateOpencodeIdle({ agent: 'opencode', startedAtMs: idleSince }, now), 'possible_hang');
});

test('有待完成的 task 时判为等待子代理，否则判为可能卡住', () => {
  assert.equal(
    evaluateOpencodeIdle({ agent: 'opencode', lastRuntimeEventAtMs: idleSince, toolCalls: [pendingTask] }, now),
    'waiting_subagent',
  );
  assert.equal(
    evaluateOpencodeIdle({ agent: 'opencode', lastRuntimeEventAtMs: idleSince, toolCalls: [finishedTask] }, now),
    'possible_hang',
  );
});

test('listPendingOpencodeTasks 只挑未完成的 task 并带出子代理类型', () => {
  const pending = listPendingOpencodeTasks({ toolCalls: [pendingTask, finishedTask, { name: 'bash', done: false }] });
  assert.deepEqual(pending, [{ subagentType: 'explore', title: '查依赖用法' }]);
  assert.deepEqual(listPendingOpencodeTasks(null), []);
});

test('两类提示文案分别说明等待子代理与可能卡住', () => {
  const waiting = buildOpencodeIdleMessage('waiting_subagent', {
    minutes: 15,
    pendingTasks: [
      { subagentType: 'explore', title: '查依赖用法' },
      { subagentType: 'general', title: '实现切片' },
    ],
  });
  assert.match(waiting, /等待 2 个子代理/);
  assert.match(waiting, /explore \/ general/);
  assert.match(waiting, /正常等待/);

  const hang = buildOpencodeIdleMessage('possible_hang', { minutes: 15 });
  assert.match(hang, /权限确认/);
  assert.match(hang, /停止/);
});

test('看门狗副作用入口：同类只提示一次，成因切换时再提示一次', () => {
  const logs: Array<[string, string, any]> = [];
  const sent: any[] = [];
  const entry: any = {
    agent: 'opencode',
    lastRuntimeEventAtMs: idleSince,
    pid: 1234,
    ws: { readyState: 1 },
    toolCalls: [pendingTask],
  };
  const deps = {
    plog: (level: string, event: string, payload: any) => logs.push([level, event, payload]),
    wsSend: (_ws: unknown, message: any) => sent.push(message),
  };

  assert.equal(maybeWarnOpencodeIdle(entry, 'session-1', deps, now), 'waiting_subagent');
  assert.equal(logs[0][1], 'opencode_waiting_subagent');
  assert.equal(sent.length, 1);
  assert.match(String(sent[0].message), /等待 1 个子代理/);

  // 同一成因不重复提示。
  assert.equal(maybeWarnOpencodeIdle(entry, 'session-1', deps, now), 'none');
  assert.equal(sent.length, 1);

  // 子代理返回后成因切换成「可能卡住」，必须再提示一次。
  entry.toolCalls = [finishedTask];
  assert.equal(maybeWarnOpencodeIdle(entry, 'session-1', deps, now), 'possible_hang');
  assert.equal(logs[1][1], 'opencode_idle_no_events');
  assert.equal(sent.length, 2);
});
