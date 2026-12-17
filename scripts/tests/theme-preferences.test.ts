import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { isMolaCodeTheme, resolveTheme, toggleMolaCodeLightDark } from '../../src/ui/theme';

test('未设置或无法识别的主题使用墨绿工作台', () => {
  for (const theme of [null, '', 'unknown', 'constructor', '__proto__']) {
    assert.equal(resolveTheme(theme), 'molacode');
  }
});

test('继续识别已经明确选择的主题（含 MolaCode 亮色）', () => {
  for (const theme of ['default', 'localhost', 'molacode', 'molacode-light']) {
    assert.equal(resolveTheme(theme), theme);
  }
});

test('MolaCode 家族主题识别与深浅切换', () => {
  assert.equal(isMolaCodeTheme('molacode'), true);
  assert.equal(isMolaCodeTheme('molacode-light'), true);
  assert.equal(isMolaCodeTheme('default'), false);
  assert.equal(isMolaCodeTheme('localhost'), false);

  assert.equal(toggleMolaCodeLightDark('molacode'), 'molacode-light');
  assert.equal(toggleMolaCodeLightDark('molacode-light'), 'molacode');
  assert.equal(toggleMolaCodeLightDark('default'), 'molacode-light');
});

test('会话更多按钮的透明底色由桌面与手机共用，悬停和键盘聚焦提供反馈', () => {
  const css = readFileSync('public/styles/12b-theme-molacode-chrome.css', 'utf8');
  const sidebar = readFileSync('public/styles/03-sidebar.css', 'utf8');
  const base = sidebar.match(/\.session-item-more-btn \{([^}]+)\}/)?.[1] ?? '';
  assert.match(base, /background: transparent;/);
  assert.match(base, /border-color: transparent;/);
  assert.match(base, /box-shadow: none;/);
  assert.match(base, /position: static;/);
  assert.match(css, /\.session-item-more-btn:is\(:hover, :focus-visible\) \{[^}]*var\(--molacode-hover-subtle\)/);
});
