import assert from 'node:assert/strict';
import test from 'node:test';
import { getSessionIdFromUrl, syncSessionToUrl } from '../../src/session/session-url';

// 模拟浏览器 location 和 history 环境，供 session-url 模块单元测试使用。
function setupFakeBrowser(url: string) {
  const fakeLocation = new URL(url);
  const replaceCalls: string[] = [];
  const fakeHistory = {
    replaceState: (_state: unknown, _title: string, href: string) => {
      replaceCalls.push(href);
      fakeLocation.href = href;
    },
  };
  return {
    fakeLocation,
    fakeHistory,
    replaceCalls,
    cleanup() {
      delete (globalThis as any).window;
    },
  };
}

test('getSessionIdFromUrl 从 query 参数读取会话 ID', () => {
  const browser = setupFakeBrowser('https://example.com/?session=abc-123');
  (globalThis as any).window = { location: browser.fakeLocation };
  assert.equal(getSessionIdFromUrl(), 'abc-123');
  browser.cleanup();
});

test('getSessionIdFromUrl 无参数时返回 null', () => {
  const browser = setupFakeBrowser('https://example.com/');
  (globalThis as any).window = { location: browser.fakeLocation };
  assert.equal(getSessionIdFromUrl(), null);
  browser.cleanup();
});

test('syncSessionToUrl 写入会话 ID 到 URL', () => {
  const browser = setupFakeBrowser('https://example.com/');
  (globalThis as any).window = {
    location: browser.fakeLocation,
    history: browser.fakeHistory,
  };
  syncSessionToUrl('abc-123');
  assert.equal(browser.fakeLocation.searchParams.get('session'), 'abc-123');
  assert.equal(browser.replaceCalls.length, 1);
  browser.cleanup();
});

test('syncSessionToUrl null 时移除 session 参数', () => {
  const browser = setupFakeBrowser('https://example.com/?session=old-id');
  (globalThis as any).window = {
    location: browser.fakeLocation,
    history: browser.fakeHistory,
  };
  syncSessionToUrl(null);
  assert.equal(browser.fakeLocation.searchParams.get('session'), null);
  browser.cleanup();
});

test('syncSessionToUrl 替换已有 session 参数', () => {
  const browser = setupFakeBrowser('https://example.com/?session=old-id');
  (globalThis as any).window = {
    location: browser.fakeLocation,
    history: browser.fakeHistory,
  };
  syncSessionToUrl('new-id');
  assert.equal(browser.fakeLocation.searchParams.get('session'), 'new-id');
  assert.equal(browser.replaceCalls.length, 1);
  browser.cleanup();
});
