import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

// 状态层在模块加载时读取浏览器存储；单元测试只提供最小存储双替身。
globalThis.localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
} as any;
globalThis.location ||= { protocol: 'http:', host: 'localhost' } as Location;

// renderComposerRunState 通过 getElementById 读取按钮；用最小 DOM 双替身记录 hidden 变化。
function createButton() {
  const classes = new Set<string>();
  const attributes: Record<string, string> = {};
  return {
    hidden: false,
    classList: {
      toggle: (name: string, force?: boolean) => { if (force) classes.add(name); else classes.delete(name); },
      add: (name: string) => classes.add(name),
      remove: (name: string) => classes.delete(name),
      contains: (name: string) => classes.has(name),
    },
    setAttribute: (key: string, value: string) => { attributes[key] = value; },
    getAttribute: (key: string) => attributes[key] ?? null,
    addEventListener: () => {},
    disabled: false,
  };
}

/** 安装按钮双替身并返回句柄；测试结束由各用例自行覆盖。 */
function installButtons() {
  const sendBtn = createButton();
  const abortBtn = createButton();
  const byId: Record<string, any> = { 'send-btn': sendBtn, 'abort-btn': abortBtn };
  globalThis.document ||= {} as Document;
  (globalThis.document as any).getElementById = (id: string) => byId[id] || null;
  return { sendBtn, abortBtn };
}

test('运行中：claude 保留发送（可排入待发队列）并显示停止', async () => {
  const { renderComposerRunState } = await import('../../src/ui/chat/composer-run-state');
  const { sessionState } = await import('../../src/state');
  const { sendBtn, abortBtn } = installButtons();

  sessionState.currentAgent = 'claude';
  renderComposerRunState(true);

  assert.equal(sendBtn.hidden, false);
  assert.equal(abortBtn.hidden, false);
});

test('运行中：relay 隐藏发送、显示停止', async () => {
  const { renderComposerRunState } = await import('../../src/ui/chat/composer-run-state');
  const { sessionState } = await import('../../src/state');
  const { sendBtn, abortBtn } = installButtons();

  sessionState.currentAgent = 'relay';
  renderComposerRunState(true);

  assert.equal(sendBtn.hidden, true);
  assert.equal(abortBtn.hidden, false);
});

test('运行中：codex 保留发送（可追加）并显示停止', async () => {
  const { renderComposerRunState } = await import('../../src/ui/chat/composer-run-state');
  const { sessionState } = await import('../../src/state');
  const { sendBtn, abortBtn } = installButtons();

  sessionState.currentAgent = 'codex';
  renderComposerRunState(true);

  assert.equal(sendBtn.hidden, false);
  assert.equal(abortBtn.hidden, false);
});

test('运行中：Antigravity 保留发送和停止', async () => {
  const { renderComposerRunState } = await import('../../src/ui/chat/composer-run-state');
  const { sessionState } = await import('../../src/state');
  const { sendBtn, abortBtn } = installButtons();

  sessionState.currentAgent = 'agy';
  renderComposerRunState(true);

  assert.equal(sendBtn.hidden, false);
  assert.equal(abortBtn.hidden, false);
});

test('空闲：显示发送、隐藏停止（与 agent 无关）', async () => {
  const { renderComposerRunState } = await import('../../src/ui/chat/composer-run-state');
  const { sessionState } = await import('../../src/state');
  const { sendBtn, abortBtn } = installButtons();

  sessionState.currentAgent = 'opencode';
  renderComposerRunState(true);
  renderComposerRunState(false);

  assert.equal(sendBtn.hidden, false);
  assert.equal(abortBtn.hidden, true);
});

// 回归：侧边栏读权威 isRunning，输入框读本地 isGenerating，两者分叉时会出现
// 「侧边栏显示运行中、输入框却没有停止按钮」。运行态按钮必须收敛到单一入口渲染。
test('输入区按钮显隐只有 composer-run-state 一个写入点', () => {
  const files = {
    streaming: readFileSync(new URL('../../src/ui/chat/streaming.ts', import.meta.url), 'utf8'),
    handlers: readFileSync(new URL('../../src/ws/handlers.ts', import.meta.url), 'utf8'),
    manager: readFileSync(new URL('../../src/session/manager.ts', import.meta.url), 'utf8'),
  };
  // 错误示范：任何模块再自行 `sendBtn.hidden = ...` / `abortBtn.hidden = ...`，
  // 就会重新引入「两个运行态真源」，停止按钮再次与侧边栏不同步。
  for (const [name, source] of Object.entries(files)) {
    assert.doesNotMatch(source, /(sendBtn|abortBtn)\.hidden\s*=/, `${name} 不应直接赋值按钮 hidden`);
  }
  // 运行态入口必须调用唯一渲染函数，保证权威运行态变化会同步到输入区。
  assert.match(files.manager, /renderComposerRunState\(running\)/);
});


// OpenCode 与 Codex 使用同一套运行中发送/停止按钮契约。
test('运行中：opencode 保留发送并显示停止', async () => {
  const { renderComposerRunState } = await import('../../src/ui/chat/composer-run-state');
  const { sessionState } = await import('../../src/state');
  const { sendBtn, abortBtn } = installButtons();
  sessionState.currentAgent = 'opencode';
  renderComposerRunState(true);
  assert.equal(sendBtn.hidden, false);
  assert.equal(abortBtn.hidden, false);
});
