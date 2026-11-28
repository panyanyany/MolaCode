import assert from 'node:assert/strict';
import test from 'node:test';
import { createDiagramRenderer, isClosedMermaidFence, MERMAID_ASSET_PATH } from '../../src/ui/chat/mermaid-runtime';
import { prepareMermaidAsset } from '../prepare-mermaid';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { ROOT_DIR } from '../dev-process';

// 围栏规则必须区分未完成、长围栏、不同字符及 marked 规范化后的引用/列表内容。
test('Mermaid 只接受闭合且同种标记的 fence', () => {
  for (const raw of [
    '```mermaid\ngraph TD; A-->B\n```\n',
    '~~~mermaid\ngraph TD; A-->B\n~~~~',
    '```` mermaid title\ngraph TD; A-->B\n````',
  ]) assert.equal(isClosedMermaidFence(raw), true, raw);
  for (const raw of [
    '```mermaid\ngraph TD; A-->B',
    '````mermaid\ngraph TD; A-->B\n```',
    '```mermaid\ngraph TD; A-->B\n~~~',
    '```js\nconst x = 1\n```',
  ]) assert.equal(isClosedMermaidFence(raw), false, raw);
});

// 相同源码共享进行中的 Promise；不同源码串行执行，避免全局配置/临时 DOM 竞争。
test('图表渲染合并重复请求并串行处理不同源码', async () => {
  const sources: string[] = [];
  let active = 0;
  let peak = 0;
  const render = createDiagramRenderer(async () => ({
    render: async (_id, source) => {
      active += 1;
      peak = Math.max(peak, active);
      sources.push(source);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return { svg: `<svg>${source}</svg>`, diagramType: 'flowchart' };
    },
  }));
  const first = render('A');
  assert.equal(render('A'), first);
  assert.deepEqual(await Promise.all([first, render('B')]), ['<svg>A</svg>', '<svg>B</svg>']);
  assert.equal(peak, 1);
  assert.deepEqual(sources, ['A', 'B']);
});

// 一个语法错误不能阻断后续图表；原始异常对象必须到达调用方。
test('渲染失败保留异常并允许队列继续，缓存具有容量上限', async () => {
  const failure = new Error('invalid Mermaid syntax');
  const calls: string[] = [];
  const render = createDiagramRenderer(async () => ({ render: async (_id, source) => {
    calls.push(source);
    if (source === 'bad') throw failure;
    return { svg: source, diagramType: 'flowchart' };
  } }), 2);
  await assert.rejects(render('bad'), (error) => error === failure);
  assert.equal(await render('ok'), 'ok');
  await render('next');
  await render('ok');
  await assert.rejects(render('bad'), (error) => error === failure);
  assert.deepEqual(calls, ['bad', 'ok', 'next', 'bad']);
});

test('开发与生产构建发布与前端一致的版本化本地 Mermaid 资源', async () => {
  await prepareMermaidAsset();
  const asset = await stat(path.join(ROOT_DIR, 'public', MERMAID_ASSET_PATH));
  assert.ok(asset.size > 0);
});

// 脚本 onload 内的初始化异常也必须拒绝 Promise，不能留下永远等待的图表。
test('Mermaid 初始化异常沿加载 Promise 透传', async () => {
  const { loadMermaid } = await import('../../src/ui/chat/mermaid-runtime');
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const failure = new Error('initialization failed');
  const script = { onload: () => {} };
  try {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {
      createElement: () => script,
      head: { appendChild: () => queueMicrotask(() => script.onload()) },
    } });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {
      mermaid: { initialize: () => { throw failure; } },
    } });
    await assert.rejects(loadMermaid(), (error) => error === failure);
  } finally {
    for (const [key, descriptor] of [['document', originalDocument], ['window', originalWindow]] as const) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

// 过期任务不绘制、不缓存；共享任务不能因其中一个使用者离开而被取消。
test('排队图表检查全部使用者，跳过后可重新请求', async () => {
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const render = createDiagramRenderer(async () => ({ render: async (_id, source) => {
    calls.push(source);
    if (source === 'blocker') await gate;
    return { svg: source, diagramType: 'flowchart' };
  } }));
  const first = render('blocker');
  await new Promise(resolve => setImmediate(resolve));
  let connected = true;
  const stale = render('stale', () => connected);
  const shared = render('shared', () => connected);
  assert.equal(render('shared', () => true), shared);
  connected = false;
  const fresh = render('fresh');
  release();
  assert.deepEqual(await Promise.all([first, stale, shared, fresh]), ['blocker', undefined, 'shared', 'fresh']);
  assert.deepEqual(calls, ['blocker', 'shared', 'fresh']);
  assert.equal(await render('stale'), 'stale');
  assert.deepEqual(calls, ['blocker', 'shared', 'fresh', 'stale']);
});

test('引擎加载期间使用者离开，不再调用官方 render', async () => {
  let active = true;
  let called = false;
  const render = createDiagramRenderer(async () => {
    active = false;
    return { render: async () => { called = true; return { svg: '', diagramType: 'flowchart' }; } };
  });
  assert.equal(await render('A', () => active), undefined);
  assert.equal(called, false);
});

// 检查取消和 Promise 完成之间，新气泡可能请求相同源码，不能复用跳过结果。
test('跳过任务立即退出缓存，新使用者不会拿到取消结果', async () => {
  let replacement: Promise<string | undefined> | undefined;
  let calls = 0;
  const render = createDiagramRenderer(async () => ({ render: async () => {
    calls += 1;
    return { svg: 'new diagram', diagramType: 'flowchart' };
  } }));
  const skipped = render('same', () => {
    queueMicrotask(() => { replacement = render('same'); });
    return false;
  });
  assert.equal(await skipped, undefined);
  assert.equal(await replacement, 'new diagram');
  assert.equal(calls, 1);
});
