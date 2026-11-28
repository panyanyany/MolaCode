import assert from 'node:assert/strict';
import test from 'node:test';
import { createHttpSnapshotDiagnostics, readSnapshotJson } from '../../src/session/http-snapshot-diagnostics';

test('响应头、正文与 JSON 解析分段计时，未知的线上字节保持 null', () => {
  let clock = 0;
  const diagnostic = createHttpSnapshotDiagnostics(() => clock);
  assert.equal(diagnostic.snapshot().phase, 'waiting_headers');
  assert.equal(diagnostic.snapshot().headersWaitMs, null);
  clock = 200;
  diagnostic.headers(new Response(null, { headers: { 'Content-Encoding': 'gzip', 'Content-Length': '50', 'Server-Timing': 'snapshot;dur=123' } }));
  clock = 700;
  diagnostic.chunk(100);
  clock = 1200;
  const pending = diagnostic.snapshot();
  assert.equal(pending.phase, 'reading_body');
  assert.equal(pending.headersWaitMs, 200);
  assert.equal(pending.bodyReadMs, 1000);
  assert.equal(pending.decodedBodyBytes, 100);
  assert.equal(pending.declaredContentLengthBytes, 50);
  assert.equal(pending.contentEncoding, 'gzip');
  assert.equal(pending.serverBuildMs, 123);
  assert.equal(pending.lastBodyChunkAgoMs, 500);
  assert.equal(pending.wireBytes, null);
  diagnostic.bodyComplete();
  clock = 1210;
  diagnostic.parsed();
  diagnostic.complete();
  clock = 1400;
  assert.equal(diagnostic.snapshot().bodyReadMs, 1000);
  assert.equal(diagnostic.snapshot().jsonParseMs, 10);
  assert.equal(diagnostic.snapshot().bodyComplete, true);
});

test('正文跨 UTF-8 字节边界读取，单次计数并保持 JSON 内容及 BOM 兼容', async () => {
  const expected = { text: '中文🙂', nested: [1, null] };
  const bytes = new TextEncoder().encode('\uFEFF' + JSON.stringify(expected));
  const response = new Response(new ReadableStream({ start(controller) {
    // 每次一个字节，强制多字节字符跨块，防止慢网分块损坏正文。
    for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
    controller.close();
  } }));
  const diagnostic = createHttpSnapshotDiagnostics();
  diagnostic.headers(response);
  assert.deepEqual(await readSnapshotJson(response, new AbortController().signal, diagnostic), expected);
  assert.equal(diagnostic.snapshot().decodedBodyBytes, bytes.byteLength);
  assert.equal(diagnostic.snapshot().declaredContentLengthBytes, null);
  assert.equal(diagnostic.snapshot().serverBuildMs, null);
});
