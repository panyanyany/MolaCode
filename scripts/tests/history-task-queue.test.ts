import assert from 'node:assert/strict';
import test from 'node:test';

import {
  acceptsHistoryResponse,
  clearHistoryTasks,
  failHistoryTask,
  finishHistoryChunk,
  getHistoryTask,
  hasHistoryProgressBeyond,
  seedHistoryTask,
  startHistoryTask,
} from '../../src/session/history-task-queue';

test.afterEach(() => {
  clearHistoryTasks();
});

test('同一会话重复请求会复用正在执行的历史任务', () => {
  seedHistoryTask('A', { pending: true, total: 70, buffered: 3 });

  const first = startHistoryTask('A', { pending: true, total: 70, buffered: 3 });
  const duplicate = startHistoryTask('A', { pending: true, total: 70, buffered: 3 });

  assert.equal(first.started, true);
  assert.equal(duplicate.started, false);
  assert.equal(duplicate.requestSeq, first.requestSeq);
  assert.equal(getHistoryTask('A')?.loading, true);
});

test('超时后任务不再占用加载状态，且旧响应不会再完成新任务', () => {
  const first = startHistoryTask('A', { pending: true, total: 70, buffered: 3 });
  const failed = failHistoryTask('A', first.requestSeq);
  const second = startHistoryTask('A', { pending: true, total: 70, buffered: 3 });

  assert.equal(failed?.loading, false);
  assert.equal(second.started, true);
  assert.notEqual(second.requestSeq, first.requestSeq);
  assert.equal(acceptsHistoryResponse('A', first.requestSeq), false);
});

test('迟到的历史响应不能命中新的任务序号', () => {
  const first = startHistoryTask('A', { pending: true, total: 70, buffered: 3 });
  failHistoryTask('A', first.requestSeq);
  const second = startHistoryTask('A', { pending: true, total: 70, buffered: 3 });

  assert.equal(acceptsHistoryResponse('A', first.requestSeq), false);
  assert.equal(acceptsHistoryResponse('A', second.requestSeq), true);
});

test('切换到其他会话后，原会话的历史响应仍能完成自己的任务', () => {
  const started = startHistoryTask('A', { pending: true, total: 70, buffered: 3 });
  assert.equal(acceptsHistoryResponse('A', started.requestSeq), true);

  const finished = finishHistoryChunk('A', {
    requestSeq: started.requestSeq,
    pending: true,
    total: 70,
    buffered: 27,
  });

  assert.equal(finished?.loading, false);
  assert.equal(finished?.buffered, 27);
  assert.equal(finished?.pending, true);
  assert.equal(acceptsHistoryResponse('A', started.requestSeq), false);
});

test('历史任务完成后才允许启动下一页，且不会回退已缓存数量', () => {
  const first = startHistoryTask('A', { pending: true, total: 70, buffered: 3 });
  finishHistoryChunk('A', {
    requestSeq: first.requestSeq,
    pending: true,
    total: 70,
    buffered: 27,
  });

  const second = startHistoryTask('A', { pending: true, total: 70, buffered: 3 });
  assert.equal(second.started, true);
  assert.notEqual(second.requestSeq, first.requestSeq);
  assert.equal(second.state.buffered, 27);
});

test('已有缓存进度时，新的小窗口快照不会被当成首个历史窗口', () => {
  seedHistoryTask('A', { pending: true, total: 70, buffered: 27 });
  assert.equal(hasHistoryProgressBeyond('A', 3), true);
  assert.equal(hasHistoryProgressBeyond('A', 27), false);
});
