import assert from 'node:assert/strict';
import test from 'node:test';

test('前端两阶段投递状态机：sending -> steered / queued / rejected / disconnect-unconfirmed', async () => {
  const descriptors = new Map(['document', 'window', 'location', 'localStorage', 'CustomEvent'].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)],
  ));
  try {
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'http:', host: 'localhost' } });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { readyState: 'loading', addEventListener() {}, dispatchEvent() {}, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null },
    });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener() {} } });
    Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: class { constructor(public type: string) {} } });

    const { sessionState, composeState } = await import('../../src/state');
    const {
      clearAllPendingSteers,
      getPendingSteerRecord,
      markPendingSteersUnconfirmedOnDisconnect,
      queryUnconfirmedSteers,
      reconcilePendingSteersWithSnapshot,
      sendRuntimeSteeringMessage,
      settleSteeringResult,
    } = await import('../../src/ui/codex-steering');
    const { clearAllQueueStates, getSessionQueueState } = await import('../../src/ui/followup-queue-bar');

    clearAllPendingSteers();
    clearAllQueueStates();
    sessionState.currentSessionId = 's-two-phase';
    sessionState.currentAgent = 'agy';
    sessionState.currentSessionRunning = true;
    composeState.isGenerating = true;
    sessionState.sessionCache.set('s-two-phase', {
      snapshot: { sessionId: 's-two-phase', agent: 'agy', isRunning: true, messages: [] },
      weight: 10,
      lastUsed: Date.now(),
    } as any);

    const sent: any[] = [];
    const removed: string[] = [];
    const updated: Array<{ id: string; status?: string }> = [];
    const errors: string[] = [];
    const toasts: string[] = [];
    let restoredDraft = '';
    let seq = 0;

    const sendOpts = {
      nextLocalId: () => `steer-${++seq}`,
      appendUserMessage() {},
      send: (packet: any) => sent.push(packet),
    };
    const cacheMessages = () => (sessionState.sessionCache.get('s-two-phase') as any).snapshot.messages as any[];

    // 1. sending -> steered
    const id1 = sendRuntimeSteeringMessage('s-two-phase', '实时追加', sendOpts);
    assert.equal(cacheMessages().at(-1).deliveryStatus, 'sending');
    const r1 = settleSteeringResult({ sessionId: 's-two-phase', clientMessageId: id1, accepted: true, disposition: 'steered' }, {
      isCurrentSession: true,
      canRestoreToInput: () => true,
      restoreDraft: (text) => { restoredDraft = text; },
      appendError: (m) => errors.push(m),
      removeUserBubble: (id) => { removed.push(id); return true; },
      updateUserBubble: (id, updater) => { updated.push({ id, status: updater({ role: 'user', clientMessageId: id }).deliveryStatus }); return true; },
    });
    assert.equal(r1.disposition, 'steered');
    assert.equal(cacheMessages().at(-1).deliveryStatus, undefined);
    assert.equal(getPendingSteerRecord(id1), undefined);

    // 2. sending -> queued（撤掉聊天气泡并同步队列条）
    const id2 = sendRuntimeSteeringMessage('s-two-phase', '降级排队', sendOpts);
    const r2 = settleSteeringResult({
      sessionId: 's-two-phase',
      clientMessageId: id2,
      accepted: true,
      disposition: 'queued',
      queuedItem: { clientMessageId: id2, text: '降级排队', attachmentCount: 0, createdAt: '2026-12-25T10:00:00.000Z' },
    }, {
      isCurrentSession: true,
      canRestoreToInput: () => true,
      restoreDraft: () => {},
      appendError: (m) => errors.push(m),
      showToast: (t) => toasts.push(t),
      removeUserBubble: (id) => { removed.push(id); return true; },
      updateUserBubble: () => true,
    });
    assert.equal(r2.disposition, 'queued');
    assert.equal(cacheMessages().some((m) => m.clientMessageId === id2), false);
    assert.deepEqual(removed.at(-1), id2);
    assert.equal(getSessionQueueState('s-two-phase').items[0].clientMessageId, id2);
    assert.equal(toasts.length, 1);

    // 3. sending -> rejected 且输入框为空：移除气泡并回填草稿
    const id3 = sendRuntimeSteeringMessage('s-two-phase', '将被拒绝1', sendOpts);
    const r3 = settleSteeringResult({ sessionId: 's-two-phase', clientMessageId: id3, accepted: false, disposition: 'rejected', text: '将被拒绝1', message: '拒绝原因1' }, {
      isCurrentSession: true,
      canRestoreToInput: () => true,
      restoreDraft: (text) => { restoredDraft = text; },
      appendError: (m) => errors.push(m),
      removeUserBubble: (id) => { removed.push(id); return true; },
      updateUserBubble: () => true,
    });
    assert.equal(r3.restored, true);
    assert.equal(restoredDraft, '将被拒绝1');
    assert.equal(cacheMessages().some((m) => m.clientMessageId === id3), false);

    // 4. sending -> rejected 且输入框已有新草稿：转为本地 failed 气泡，不覆盖草稿
    restoredDraft = '新草稿';
    const id4 = sendRuntimeSteeringMessage('s-two-phase', '将被拒绝2', sendOpts);
    const r4 = settleSteeringResult({ sessionId: 's-two-phase', clientMessageId: id4, accepted: false, disposition: 'rejected', text: '将被拒绝2', message: '拒绝原因2' }, {
      isCurrentSession: true,
      canRestoreToInput: () => false,
      restoreDraft: (text) => { restoredDraft = text; },
      appendError: (m) => errors.push(m),
      removeUserBubble: (id) => { removed.push(id); return true; },
      updateUserBubble: (id, updater) => { updated.push({ id, status: updater({ role: 'user', clientMessageId: id }).deliveryStatus }); return true; },
    });
    assert.equal(r4.restored, false);
    assert.equal(restoredDraft, '新草稿');
    assert.equal(cacheMessages().find((m) => m.clientMessageId === id4)?.deliveryStatus, 'failed');

    // 重试未写入 socket 时，保留原失败记录且不插入第二条。
    const offline = { ...sendOpts, nextLocalId: () => id4, send: () => false };
    assert.equal(sendRuntimeSteeringMessage('s-two-phase', '将被拒绝2', offline), '');
    assert.equal(getPendingSteerRecord(id4)?.status, 'failed');
    assert.equal(cacheMessages().filter(m => m.clientMessageId === id4).length, 1);

    // 撞号拒绝后旧 ID 的历史不得确认新草稿。
    settleSteeringResult({ sessionId: 's-two-phase', clientMessageId: id4, disposition: 'rejected',
      errorKind: 'identity_conflict', retryClientMessageId: 'unique-retry' }, {
      isCurrentSession: false, canRestoreToInput: () => false, restoreDraft() {}, appendError() {},
    });
    reconcilePendingSteersWithSnapshot('s-two-phase', { messages: [{ role: 'user', clientMessageId: id4 }] });
    assert.equal(getPendingSteerRecord('unique-retry')?.text, '将被拒绝2');
    assert.equal(cacheMessages().find(m => m.clientMessageId === 'unique-retry')?.deliveryStatus, 'failed');

    // 5. 断线时把仍处于 sending 的本地气泡标为待确认，快照确认后清理追踪
    const id5 = sendRuntimeSteeringMessage('s-two-phase', '断线消息', sendOpts);
    markPendingSteersUnconfirmedOnDisconnect('s-two-phase', (id, updater) => {
      updated.push({ id, status: updater({ role: 'user', clientMessageId: id }).deliveryStatus });
      return true;
    });
    assert.equal(cacheMessages().find((m) => m.clientMessageId === id5)?.deliveryStatus, 'unconfirmed');
    const queries: unknown[] = [];
    queryUnconfirmedSteers(packet => queries.push(packet));
    assert.deepEqual(queries, [{ type: 'steer_status', sessionId: 's-two-phase', clientMessageId: id5 }]);
    reconcilePendingSteersWithSnapshot('s-two-phase', { messages: [] });
    assert.equal(getPendingSteerRecord(id5)?.status, 'unconfirmed');
    reconcilePendingSteersWithSnapshot('s-two-phase', { messages: [{ role: 'user', clientMessageId: id5 }] });
    assert.equal(getPendingSteerRecord(id5), undefined);
    assert.equal(cacheMessages().find((m) => m.clientMessageId === id5)?.deliveryStatus, undefined);

    // 6. queue 模式或带附件直接走队列，不插入临时聊天气泡
    const id6 = sendRuntimeSteeringMessage('s-two-phase', '带附件排队', {
      ...sendOpts,
      mode: 'queue',
      attachments: [{ id: 'att-1', kind: 'image', filename: 'a.png' }],
    });
    assert.equal(sent.at(-1).mode, 'queue');
    assert.equal(sent.at(-1).attachments.length, 1);
    assert.equal(cacheMessages().some((m) => m.clientMessageId === id6), false);

    // 7. 快照对账忽略带 deliveryStatus 的本地气泡，并在命中 queuedMessages 时同步撤除乐观气泡
    const id7 = sendRuntimeSteeringMessage('s-two-phase', '缓存中的发送中气泡', sendOpts);
    reconcilePendingSteersWithSnapshot('s-two-phase', {
      messages: [{ role: 'user', clientMessageId: id7, deliveryStatus: 'sending' }],
      queuedMessages: [],
    });
    assert.ok(getPendingSteerRecord(id7), '带 deliveryStatus 的本地气泡不得误清在途追踪');
    reconcilePendingSteersWithSnapshot('s-two-phase', {
      messages: [],
      queuedMessages: [{ clientMessageId: id7, text: '缓存中的发送中气泡', attachmentCount: 0, createdAt: '2026-12-25T10:00:00.000Z' }],
    }, { removeUserBubble: (id) => { removed.push(id); return true; } });
    assert.equal(getPendingSteerRecord(id7), undefined);
    assert.equal(cacheMessages().some((m) => m.clientMessageId === id7), false);
    assert.equal(removed.at(-1), id7);

    // 8. 单条消息指纹必须区分 deliveryStatus / deliveryError
    const { createSingleMessageFingerprint } = await import('../../src/ui/chat/render-performance-policy');
    const fpSending = createSingleMessageFingerprint({ role: 'user', content: 'hi', clientMessageId: 'x', deliveryStatus: 'sending' });
    const fpFailed = createSingleMessageFingerprint({ role: 'user', content: 'hi', clientMessageId: 'x', deliveryStatus: 'failed', deliveryError: 'err' });
    const fpConfirmed = createSingleMessageFingerprint({ role: 'user', content: 'hi', clientMessageId: 'x' });
    assert.notEqual(fpSending, fpConfirmed);
    assert.notEqual(fpSending, fpFailed);

    // 9. reconcileVirtualRows 对已挂载 live 行更换引用时必须原地替换 DOM（sending -> failed / steered）
    const { reconcileVirtualRows } = await import('../../src/ui/chat/virtual-message-dom');
    const makeEl = (label: string) => {
      const el: any = {
        label,
        isConnected: true,
        className: '',
        dataset: {} as Record<string, string>,
        style: {} as Record<string, string>,
        parent: null as any,
        children: [] as any[],
        appendChild(child: any) { child.parent = this; this.children.push(child); },
        insertBefore(child: any, ref: any) {
          child.parent = this;
          const idx = this.children.indexOf(ref);
          if (idx >= 0) this.children.splice(idx, 0, child);
          else this.children.push(child);
        },
        replaceWith(next: any) {
          if (!this.parent) return;
          const idx = this.parent.children.indexOf(this);
          if (idx >= 0) { next.parent = this.parent; this.parent.children[idx] = next; }
          this.isConnected = false;
        },
        remove() {
          if (this.parent) this.parent.children = this.parent.children.filter((c: any) => c !== this);
          this.isConnected = false;
        },
      };
      return el;
    };
    const listEl = makeEl('list');
    const wrapper = makeEl('wrapper');
    const sendingEl = makeEl('sending-bubble');
    const failedEl = makeEl('failed-bubble');
    wrapper.appendChild(sendingEl);
    listEl.appendChild(wrapper);
    const mountedRows = new Map([['live:1', { key: 'live:1', wrapper, messageEl: sendingEl, index: 0, fingerprint: fpSending, live: true }]]);
    reconcileVirtualRows({
      listEl,
      virtualizer: { getTotalSize: () => 100, measureElement() {} } as any,
      virtualItems: [{ key: 'live:1', index: 0, start: 0 }] as any,
      mountedRows,
      messages: [{ role: 'user', clientMessageId: 'x', content: 'hi', deliveryStatus: 'failed' }],
      itemFingerprints: [fpFailed],
      buildMessageElement: () => failedEl,
      getLiveElement: () => failedEl,
    });
    assert.equal(mountedRows.get('live:1')?.messageEl, failedEl);
    assert.equal(wrapper.children[0], failedEl);

    // 10. restoreDraft 返回 false 时不得误报 restored=true；断线保留非乐观队列计数
    const id8 = sendRuntimeSteeringMessage('s-two-phase', '', {
      ...sendOpts,
      mode: 'queue',
      attachments: [{ id: 'att-only', kind: 'file', filename: 'a.txt' }],
    });
    const r8 = settleSteeringResult({ sessionId: 's-two-phase', clientMessageId: id8, accepted: false, disposition: 'rejected', text: '', message: '队列已满' }, {
      isCurrentSession: true,
      canRestoreToInput: () => true,
      restoreDraft: () => false,
      appendError: (m) => errors.push(m),
    });
    assert.equal(r8.restored, false);
    assert.match(errors.at(-1) || '', /1 个附件/);
    const id9 = sendRuntimeSteeringMessage('s-two-phase', '断线队列消息', { ...sendOpts, mode: 'queue' });
    const unconfirmed = markPendingSteersUnconfirmedOnDisconnect('s-two-phase', () => true);
    // id6（前面未收到回执的带附件排队）与 id9 均为未确认的非乐观队列消息，共 2 条。
    assert.equal(unconfirmed, 2);
    assert.ok(getPendingSteerRecord(id6));
    assert.ok(getPendingSteerRecord(id9));
  } finally {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
