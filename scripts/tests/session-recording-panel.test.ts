import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionRecordingPanel } from '../../src/ui/session-recording-panel';
import { createRecordingStorage } from '../../src/diagnostics/recording-storage';
import { createSessionRecorder } from '../../src/diagnostics/session-recorder';
import { createClientActions } from '../../src/diagnostics/client-actions';

/** 最小 DOM 保留真实事件绑定和下载行为，业务组件不作替换。 */
class Element {
  id = ''; private text = ''; className = ''; disabled = false; href = ''; download = ''; hidden = false;
  style: Record<string, string> = {}; children: Element[] = []; parent: Element | null = null;
  listeners = new Map<string, (() => void)[]>(); writes = 0;
  get textContent() { return this.text; }
  set textContent(value: string) { this.text = value; this.writes++; }
  setAttribute() {};
  appendChild(child: Element) { child.parent = this; this.children.push(child); return child; }
  addEventListener(type: string, listener: () => void) { this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]); }
  click() { if (!this.disabled) for (const listener of this.listeners.get('click') ?? []) listener(); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
  find(id: string): Element | undefined { return this.id === id ? this : this.children.map(child => child.find(id)).find(Boolean); }
}
test('录制区延迟绑定运行时，真实点击导出/清空、缺口和失败可见，关闭释放订阅', async () => {
  const previous = globalThis.document, createURL = URL.createObjectURL, revokeURL = URL.revokeObjectURL;
  const body = new Element(), host = new Element(); body.appendChild(host);
  const blobs: Blob[] = [], revoked: string[] = [];
  globalThis.document = { createElement: () => new Element(), body } as unknown as Document;
  URL.createObjectURL = blob => { blobs.push(blob); return 'blob:recording'; };
  URL.revokeObjectURL = value => { revoked.push(String(value)); };
  const storage = createRecordingStorage({ name: `recording-panel-${crypto.randomUUID()}` });
  const recorder = createSessionRecorder({ storage, sourceId: 'page', getInitialState: () => ({ sessions: [] }) });
  const actions = createClientActions({ recorder, getToken: () => 'fixture', send: () => {} });
  let runtime: { recorder: typeof recorder; actions: typeof actions } | null = null;
  const panel = createSessionRecordingPanel(host as unknown as HTMLElement, { getRuntime: () => runtime });
  const status = () => host.find('session-recording-status')!.textContent;
  const wait = () => new Promise(resolve => setTimeout(resolve, 280));
  try {
    panel.setOpen(true); assert.match(status(), /未就绪/);
    await recorder.setOwnerToken('fixture'); recorder.record('action', { text: '原文', attachment: new Uint8Array([1]) });
    runtime = { recorder, actions }; panel.refresh(); await wait(); assert.match(status(), /录制中/);
    host.find('session-recording-export')!.click(); await wait();
    assert.equal(blobs.length, 1); assert.equal(JSON.parse(await blobs[0].text()).events[0].data.text, '原文');
    assert.match(host.find('session-recording-notice')!.textContent, /不完整/); assert.deepEqual(revoked, ['blob:recording']);
    const beforeWrites = host.find('session-recording-status')!.writes;
    for (let index = 0; index < 100; index++) { recorder.record('action', { index }); panel.setOpen(true); panel.refresh(); }
    assert.equal(host.find('session-recording-status')!.writes, beforeWrites);
    await wait(); assert.equal(host.find('session-recording-status')!.writes, beforeWrites + 1);
    host.find('session-recording-clear')!.click(); await wait(); assert.deepEqual(await recorder.listSegments(), []);
    host.find('session-recording-export')!.click(); await wait(); assert.match(host.find('session-recording-notice')!.textContent, /暂无录制片段/);
    recorder.record('action', { text: 'save failure' });
    const originalPut = IDBObjectStore.prototype.put;
    try {
      IDBObjectStore.prototype.put = function () { this.transaction.abort(); throw new DOMException('fixture quota', 'QuotaExceededError'); };
      host.find('session-recording-export')!.click(); await wait();
      assert.match(host.find('session-recording-notice')!.textContent, /导出失败/);
      assert.match(status(), /保存\/读取错误：storage-quota-exceeded/);
    } finally { IDBObjectStore.prototype.put = originalPut; }
    panel.setOpen(false); const before = status(); recorder.record('action', { text: 'hidden' }); await wait(); assert.equal(status(), before);
  } finally { panel.dispose(); actions.dispose(); await recorder.dispose(); await storage.close(); globalThis.document = previous; URL.createObjectURL = createURL; URL.revokeObjectURL = revokeURL; }
});
