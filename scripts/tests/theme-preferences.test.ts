import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { isMolaCodeTheme, resolveTheme, THEME_LABELS } from '../../src/ui/theme';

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

test('MolaCode 家族主题识别', () => {
  assert.equal(isMolaCodeTheme('molacode'), true);
  assert.equal(isMolaCodeTheme('molacode-light'), true);
  assert.equal(isMolaCodeTheme('default'), false);
  assert.equal(isMolaCodeTheme('localhost'), false);
});

test('用户可从设置中辨认深色与亮色主题，顶栏不再提供重复切换入口', () => {
  assert.match(THEME_LABELS.molacode, /深色/);
  assert.match(THEME_LABELS['molacode-light'], /亮色/);

  const html = readFileSync('public/index.html', 'utf8');
  const app = readFileSync('src/app.ts', 'utf8');
  const theme = readFileSync('src/ui/theme.ts', 'utf8');
  assert.doesNotMatch(html, /id="theme-toggle-btn"/);
  assert.doesNotMatch(app, /toggleMolaCodeLightDark|theme-toggle-btn/);
  assert.doesNotMatch(theme, /toggleMolaCodeLightDark|theme-toggle-btn|syncThemeToggleButton/);
});

test('顶栏品牌是可聚焦的首页按钮，静态欢迎占位不遮挡空会话视图', () => {
  const html = readFileSync('public/index.html', 'utf8');
  assert.match(html, /<button\b(?=[^>]*id="home-btn")(?=[^>]*title="返回首页")(?=[^>]*aria-label="返回首页")[^>]*class="app-topbar-brand"/);
  const messages = html.match(/<div id="messages" class="messages">([\s\S]*?)<\/div>\s*<button id="scroll-bottom-btn"/);
  assert.ok(messages, '保留消息容器');
  assert.doesNotMatch(messages[1], /class="welcome-msg"/, '初始 HTML 不携带旧欢迎占位');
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
