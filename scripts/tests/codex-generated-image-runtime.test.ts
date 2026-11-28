import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentRuntime } from '../../lib/agent-runtime.js';

test('原生生图完成先保存图片，再向流式事件和持久分段发送短引用', () => {
  const sent: any[] = [];
  const saved: any[] = [];
  const image = 'a'.repeat(100_000);
  const runtime = createAgentRuntime({
    wsSend: (_ws, message) => sent.push(message),
    saveGeneratedImage: (...args) => { saved.push(args); return '/api/generated-images/session/image-1'; },
  });
  const entry: any = { agent: 'codex', ws: {}, segments: [], toolCalls: [] };
  runtime.processCodexEvent(entry, { type: 'item.started', item: {
    type: 'imageGeneration', id: 'image-1', status: 'in_progress', result: '',
  } }, 'session');
  runtime.processCodexEvent(entry, { type: 'item.completed', item: {
    type: 'imageGeneration', id: 'image-1', status: 'completed', result: image,
  } }, 'session');
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].slice(0, 2), ['session', 'image-1']);
  assert.equal(saved[0][2], image);
  const expected = { imageUrl: '/api/generated-images/session/image-1' };
  assert.deepEqual(JSON.parse(entry.toolCalls[0].result), expected);
  assert.deepEqual(JSON.parse(entry.segments[0].result), expected);
  assert.deepEqual(JSON.parse(sent.at(-1).result), expected);
  assert.equal(JSON.stringify({ entry, sent }).includes(image), false);
});

test('生图保存失败保留堆栈并传递明确错误，不展示成功或丢弃异常', () => {
  const logs: any[] = [];
  const error = new Error('disk full');
  const runtime = createAgentRuntime({
    wsSend() {}, plog: (...args) => logs.push(args),
    saveGeneratedImage() { throw error; },
  });
  const entry: any = { agent: 'codex', ws: {}, segments: [], toolCalls: [] };
  runtime.processCodexEvent(entry, { type: 'item.completed', item: {
    type: 'imageGeneration', id: 'image-1', status: 'completed', result: 'image-bytes',
  } }, 'session');
  assert.match(JSON.parse(entry.toolCalls[0].result).imageError, /保存/);
  assert.equal(entry.toolCalls[0].meta.status, 'failed');
  assert.equal(logs[0][0], 'ERROR');
  assert.equal(logs[0][2].stack, error.stack);
});

test('失败或空图片不保存正文，失败信息不触发旧图加载', () => {
  const runtime = createAgentRuntime({ wsSend() {}, saveGeneratedImage() { assert.fail('失败生图不应保存'); } });
  for (const item of [
    { type: 'imageGeneration', id: 'failed', status: 'failed', result: '', failure: { message: 'generation failed' } },
    { type: 'image_generation', id: 'empty', status: 'completed', result: '' },
  ]) {
    const entry: any = { agent: 'codex', ws: {}, segments: [], toolCalls: [] };
    runtime.processCodexEvent(entry, { type: 'item.completed', item }, 'session');
    assert.equal(entry.toolCalls[0].meta.status, 'failed');
    assert.ok(JSON.parse(entry.toolCalls[0].result).imageError);
  }
});
