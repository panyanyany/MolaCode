import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { sanitizeRecordedHttpBody } from '../../src/diagnostics/http-body-sanitizer';

test('完整 JSON 跨块剔除专用凭据和附件，正文中的 JSON 字符串保留', () => {
  const content = '{"token":"用户示例原文"} 😀';
  const text = JSON.stringify({ snapshot: { messages: [{ content, attachments: [{ data: 'BASE64_SENTINEL', mimeType: 'image/png' }] }] }, token: 'TOKEN_SENTINEL' });
  const chunks = [text.slice(0, 31), text.slice(31, 75), text.slice(75)];
  const result = sanitizeRecordedHttpBody(chunks, { complete: true });
  const safe = result.chunks.join('');
  assert.equal(result.chunks.length, chunks.length);
  assert.ok(!safe.includes('TOKEN_SENTINEL') && !safe.includes('BASE64_SENTINEL'));
  assert.equal(JSON.parse(safe).snapshot.messages[0].content, content);
  assert.ok(result.incomplete.includes('binary-excluded'));
  for (const chunk of result.chunks) assert.equal(new TextDecoder().decode(new TextEncoder().encode(chunk)), chunk);
});

test('正常响应不重编码，合法部分超时前缀保持原块与无缺口', () => {
  for (const chunks of [['{ "ok": true, "content": "用户原文" }'], ['{"ok"', ':'], ['{"content":"{\\"token\\":\\"示例\\"}']]) {
    const result = sanitizeRecordedHttpBody(chunks, { complete: false });
    assert.deepEqual(result, { chunks, incomplete: [] });
  }
});

test('部分响应的转义凭据键、未闭合秘密值、未知附件元数据不能漏出', () => {
  for (const text of ['{"to\\u006ben":"TOKEN_SENTINEL', '{"password":"TOKEN_SENTINEL"', '{"x":{"data":"BASE64_SENTINEL', '{"x":{"data":"BASE64_SENTINEL","mimeType":"image/png"']) {
    const result = sanitizeRecordedHttpBody([text.slice(0, 12), text.slice(12)], { complete: false });
    assert.ok(!result.chunks.join('').includes('SENTINEL'));
    assert.ok(result.incomplete.length > 0);
  }
  assert.deepEqual(sanitizeRecordedHttpBody(['{"x":{"data":"ordinary"},"ok":'], { complete: false }).incomplete, []);
});

test('坏语法、不明确残尾、完整非 JSON 和超限不回退原文', () => {
  for (const text of ['{"ok":true TOKEN_SENTINEL', '{"token":TOKEN_SENTINEL', '<html>TOKEN_SENTINEL</html>', '{"a":01']) {
    for (const complete of [true, false]) {
      const result = sanitizeRecordedHttpBody([text], { complete });
      assert.deepEqual(result.chunks, ['']); assert.ok(result.incomplete.length);
    }
  }
  assert.deepEqual(sanitizeRecordedHttpBody(['{}'], { complete: true, maxBytes: 1 }), { chunks: [''], incomplete: ['http-body-limit'] });
});

test('partial URL 专用凭据、失效 userinfo URL 及 HeadersInit 二元组保持清理语义', () => {
  for (const text of ['{"href":"https://user:SENTINEL@host/path?token=SENTINEL","ok":',
    '{"requestUrl":"https://user:SENTINEL@', '{"headers":[["Authorization","SENTINEL"]],"ok":',
    '{"responseHeaders":[["Set-Cookie","SENTINEL', '{"headers":[["Cookie","SENTINEL"]']) {
    const result = sanitizeRecordedHttpBody([text], { complete: false });
    assert.ok(!result.chunks.join('').includes('SENTINEL')); assert.ok(result.incomplete.length);
  }
  for (const text of ['{"content":"\\q', '{"content":"\\u12ZZ', '{"a":[1,]}']) {
    assert.deepEqual(sanitizeRecordedHttpBody([text], { complete: false }).chunks, ['']);
  }
});

/** 完整 JSON 也不能因 URL 解析失败回退带凭据原文；正文字符串不二次解析。 */
test('完整 JSON 的坏 URL 在完整和部分终态均安全移除，合法路径和正文保持', () => {
  for (const complete of [true, false]) for (const key of ['url', 'href', 'requestUrl', 'URL', 'HREF', 'RequestURL']) {
    const content = '{"href":"https://user:用户原文@"}';
    const text = JSON.stringify({ nested: [{ [key]: 'https://user:TOKEN_SENTINEL@' }], content });
    const result = sanitizeRecordedHttpBody([text.slice(0, 23), text.slice(23)], { complete });
    const safe = result.chunks.join('');
    assert.ok(!safe.includes('TOKEN_SENTINEL'));
    assert.ok(result.incomplete.includes('unsafe-url'));
    assert.equal(JSON.parse(safe).content, content);
    assert.equal(result.chunks.length, 2);
  }
  for (const complete of [true, false]) {
    const chunks = ['{ "nested": [{ "href": "/sessions/a?mode=full#tail", "URL": "/api/sessions/a" }], "content": "https://user:用户原文@" }'];
    assert.deepEqual(sanitizeRecordedHttpBody(chunks, { complete }), { chunks, incomplete: [] });
    const relative = sanitizeRecordedHttpBody(['{"href":"../sessions/a"}'], { complete });
    assert.equal(JSON.parse(relative.chunks.join('')).href, 'https://recording.invalid/sessions/a');
    assert.ok(!relative.incomplete.includes('unsafe-url'));
  }
});

/** 未结束JSON中的URL数组也走共享字段语义，不能依赖完整响应才清理。 */
test('部分JSON的嵌套URL数组安全替换并使用共享缺口，普通content仍为原文', () => {
  const direct = sanitizeRecordedHttpBody(['{"url":["https://user:PARTIAL_SENTINEL@"]'], { complete: false });
  assert.ok(!direct.chunks.join('').includes('PARTIAL_SENTINEL'));
  assert.ok(direct.incomplete.includes('unsafe-url'));
  const ordinary = ['{"content":["https://user:普通原文@","{\\\"url\\\":\\\"https://user:普通JSON原文@\\\"}"]'];
  assert.deepEqual(sanitizeRecordedHttpBody(ordinary, { complete: false }), { chunks: ordinary, incomplete: [] });
  const content = 'https://user:用户正文@';
  for (const key of ['url', 'HREF', 'RequestURL']) {
    const prefix = JSON.stringify({ nested: [{ [key]: ['https://user:TOKEN_SENTINEL@', ['https://user:ARRAY_SENTINEL@']] }], content }).slice(0, -1) + ',"ok":';
    const result = sanitizeRecordedHttpBody([prefix.slice(0, 17), prefix.slice(17)], { complete: false });
    const safe = result.chunks.join('');
    assert.ok(!safe.includes('SENTINEL')); assert.ok(result.incomplete.includes('unsafe-url'));
    assert.equal(JSON.parse(safe + 'null}').content, content);
    assert.equal(result.chunks.length, 2);
  }
});
