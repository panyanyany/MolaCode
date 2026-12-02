import assert from 'node:assert/strict';
import test from 'node:test';
import { createAttachmentsController } from '../../src/ui/attachments';

function createHarness() {
  const errors: string[] = [];
  const composeState = {
    pendingAttachments: [] as any[],
    uploadingAttachments: [] as any[],
  };
  let seq = 0;
  const controller = createAttachmentsController({
    attachmentTray: null,
    attachButton: null,
    imageUploadInput: null,
    composeState,
    getAuthToken: () => 'test-token',
    getSocketState: () => ({ readyState: 1 }),
    connect() {},
    send() {},
    appendError: (msg) => errors.push(msg),
    formatFileSize: (size) => `${size} B`,
    escapeHtml: (value) => String(value ?? ''),
    nextLocalId: (prefix = 'id') => `${prefix}-${++seq}`,
  });
  return { controller, composeState, errors };
}

test('前端上传控制器接受任意非图片文件，拦截空文件、超 50MB 与超 8 个附件', async () => {
  const origFetch = globalThis.fetch;
  const origWs = globalThis.WebSocket;
  (globalThis as any).WebSocket = { OPEN: 1 };
  const uploaded: Array<{ name: string; contentType: string }> = [];
  globalThis.fetch = (async (_url: any, init: any) => {
    uploaded.push({
      name: decodeURIComponent(init.headers['X-Filename']),
      contentType: init.headers['Content-Type'],
    });
    return new Response(JSON.stringify({
      ok: true,
      attachment: {
        id: `att-${uploaded.length}`,
        kind: 'file',
        filename: decodeURIComponent(init.headers['X-Filename']),
        mime: init.headers['Content-Type'],
        size: 12,
        storageState: 'available',
      },
    }), { status: 200 });
  }) as typeof fetch;

  try {
    const { controller, composeState, errors } = createHarness();

    // 1. 正常上传非图片文件（如 .pdf / .log）
    const pdf = new File(['%PDF-1.7 test'], 'report.pdf', { type: 'application/pdf' });
    await controller.handleSelectedImageFiles([pdf]);
    assert.equal(errors.length, 0);
    assert.equal(composeState.pendingAttachments.length, 1);
    assert.equal(composeState.pendingAttachments[0].kind, 'file');
    assert.equal(uploaded[0].name, 'report.pdf');

    // 2. 空文件明确报错
    const empty = new File([], 'empty.txt', { type: 'text/plain' });
    await controller.handleSelectedImageFiles([empty]);
    assert.match(errors.at(-1) || '', /内容为空/);

    // 3. 超过 50MB 明确报错且不发请求
    const big = { name: 'huge.zip', type: 'application/zip', size: 51 * 1024 * 1024 } as File;
    await controller.handleSelectedImageFiles([big]);
    assert.match(errors.at(-1) || '', /50MB/);
    assert.equal(uploaded.length, 1);

    // 4. 超过 8 个附件明确报错
    const eightMore = Array.from({ length: 8 }, (_, i) => new File(['ok'], `f${i}.txt`, { type: 'text/plain' }));
    await controller.handleSelectedImageFiles(eightMore);
    assert.match(errors.at(-1) || '', /最多附带 8 个/);

    // 5. renderAttachmentLabels 区分图片与普通文件前缀（含缺 kind 但 mime 为非图片的情况）
    const html = controller.renderAttachmentLabels([
      { kind: 'image', filename: 'a.png', storageState: 'expired' },
      { kind: 'file', filename: 'b.pdf', storageState: 'expired' },
      { filename: 'c.pdf', mime: 'application/pdf', storageState: 'expired' },
    ]);
    assert.match(html, /图片: a\.png（已过期）/);
    assert.match(html, /文件: b\.pdf（已过期）/);
    assert.match(html, /文件: c\.pdf（已过期）/);

    // 6. 伪装 .png 解码失败时回退原文件继续上传而非抛错阻断
    const origImage = (globalThis as any).Image;
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:fake-png';
    URL.revokeObjectURL = () => {};
    (globalThis as any).Image = class {
      onerror?: () => void;
      set src(_value: string) { queueMicrotask(() => this.onerror?.()); }
    };
    try {
      const fakePng = new File(['not a png'], 'fake.png', { type: 'image/png' });
      const beforeCount = uploaded.length;
      await controller.handleSelectedImageFiles([fakePng]);
      assert.equal(uploaded.length, beforeCount + 1);
      assert.equal(uploaded.at(-1)?.name, 'fake.png');
    } finally {
      (globalThis as any).Image = origImage;
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
    }
  } finally {
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWs;
  }
});
