import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const toolbarHtml = readFileSync(new URL('../../public/index.html', import.meta.url), 'utf8');

function buttonBlock(id: string): string {
  const pattern = new RegExp(`<button[^>]*id="${id}"[^>]*>[\\s\\S]*?</button>`);
  const match = toolbarHtml.match(pattern);
  assert.ok(match, `toolbar button ${id} should exist`);
  return match[0];
}

test('icon-only toolbar buttons preserve accessible names without visible labels', () => {
  const iconButtons = new Map([
    ['quick-message-toggle', '快捷消息'],
    ['skill-toggle', '技能'],
    ['command-toggle', '指令'],
    ['voice-input-btn', '语音输入'],
    ['attach-btn', '上传文件'],
  ]);

  for (const [id, label] of iconButtons) {
    const html = buttonBlock(id);
    assert.match(html, new RegExp(`aria-label="${label}"`));
    assert.doesNotMatch(html, new RegExp(`<span>${label}</span>`));
  }
});

test('value-only toolbar buttons remove visible prefixes and expose contextual names', () => {
  const expectations = new Map([
    ['mode-control-label', ['YOLO', /权限模式：YOLO/]],
    ['effort-control-label', ['先进入会话', /思考强度：先进入会话/]],
    ['provider-control-label', ['先进入 Codex 会话', /Codex Provider：先进入 Codex 会话/]],
    ['model-picker-label', ['先进入会话', /会话模型：先进入会话/]],
  ]);

  for (const [id, [value, ariaPattern]] of expectations) {
    const html = buttonBlock(id.replace(/-label$/, '-btn'));
    assert.match(html, new RegExp(`<span id="${id}">${value}</span>`));
    assert.match(html, ariaPattern as RegExp);
    assert.doesNotMatch(html, />(模式|思考|Provider|模型):/);
  }
});

test('输入工具栏保持固定的动作顺序', () => {
  // 锁定用户可见顺序，避免后续插入新按钮时无意改变图片、模型、思考强度的相对位置。
  const order = [
    'quick-message-toggle',
    'skill-toggle',
    'command-toggle',
    'voice-input-btn',
    'attach-btn',
    'model-picker-btn',
    'effort-control-btn',
    'mode-control-btn',
    'provider-control-btn',
  ];
  // 错误示范：不要用裸 indexOf(id) 判断顺序；按钮缺失时会得到 -1，契约可能被弱化。
  const positions = order.map((id) => {
    const position = toolbarHtml.indexOf(buttonBlock(id));
    assert.ok(position >= 0, `toolbar button ${id} should have a DOM position`);
    return position;
  });

  assert.equal(new Set(positions).size, order.length);
  assert.deepEqual(positions, [...positions].sort((left, right) => left - right));
});
