import assert from 'node:assert/strict';
import test from 'node:test';
import type { SkillBinding, SkillItem } from '../../src/shared/skill-menu';
import { createSkillDraft } from '../../src/ui/skill-draft';
import { emitWsEvent, onWsEvent } from '../../src/ws/events';

/** 此文件在独立测试进程中为真实消息入口提供浏览器环境。 */
Object.assign(globalThis, {
  localStorage: { getItem: () => '0', setItem() {}, removeItem() {} },
  location: { protocol: 'http:', host: 'localhost' },
  document: { readyState: 'loading', addEventListener() {}, dispatchEvent() {},
    querySelectorAll: () => [], querySelector: () => null, getElementById: () => null },
  window: { addEventListener() {} },
});

const review: SkillItem = { name: 'review', id: 'a', reference: '$review', scope: 'system', source: '个人', description: '' };
const local: SkillItem = { ...review, id: 'b', scope: 'project', source: '仓库' };

/** 模拟浏览器输入框与站点 WS，真实事件总线投递可乱序的目录回执。 */
class Input extends EventTarget {
  value = '';
  selectionStart = 0;
  selectionEnd = 0;
  focused = false;
  focus() { this.focused = true; }
  setSelectionRange(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end; }
  setRangeText(text: string, start: number, end: number) {
    this.value = this.value.slice(0, start) + text + this.value.slice(end);
    this.setSelectionRange(start + text.length, start + text.length);
  }
}

function fixture() {
  const input = new Input();
  const context = { sessionId: '1', agent: 'codex' };
  const sent: any[] = [], errors: string[] = [], queries: string[] = [];
  const draft = createSkillDraft({
    input: input as unknown as HTMLTextAreaElement, context: () => context, connected: () => true,
    send: packet => sent.push(packet), notify: message => errors.push(message), choose: query => queries.push(query),
  });
  const reply = (fields = {}) => emitWsEvent('session_skills', { ...sent.at(-1), items: [review, local], ...fields });
  const ready: (SkillBinding[] | undefined)[] = [];
  const prepare = () => draft.prepareSend(bindings => ready.push(bindings));
  return { input, draft, context, sent, errors, queries, reply, prepare, ready };
}

test('按请求和会话取目录，切换会话后丢弃旧查询，未进入会话时说明原因', async () => {
  const { draft, context, reply, sent } = fixture();
  const first = draft.load();
  assert.equal(sent[0].type, 'get_session_skills');
  context.sessionId = '2';
  draft.reset();
  await assert.rejects(first);
  const next = draft.load();
  reply({ sessionId: '1', error: '错误会话' });
  reply({ requestId: sent[0].requestId, error: '旧查询' });
  reply({ agent: 'claude', error: '错误 Agent' });
  reply();
  assert.deepEqual((await next).items, [review, local]);
  context.sessionId = '';
  assert.match((await draft.load()).unsupported!, /进入会话/);
});

test('光标插入保留草稿，已有附件仍在，手动确认后用最终文本的位置和指定来源', async () => {
  const { input, draft, ready, prepare, reply } = fixture();
  const { composeState } = await import('../../src/state');
  composeState.pendingAttachments = [{ name: '图片' } as any];
  input.value = '  前后';
  input.setSelectionRange(3, 3);
  draft.select(local);
  assert.equal(input.value, '  前 $review 后');
  assert.equal(input.selectionStart, 12);
  assert.equal(input.focused, true);
  assert.deepEqual(ready, []);
  const pending = prepare();
  reply();
  await pending;
  assert.deepEqual({ attachments: composeState.pendingAttachments, bindings: ready[0] }, { attachments: [{ name: '图片' }], bindings: [{ id: 'b', start: 2, end: 9 }] });
});

test('行内补全紧贴逗号等原有标点，最终绑定只覆盖技能引用', async () => {
  const { input, draft, prepare, reply, ready } = fixture();
  input.value = '$rev, 然后继续';
  input.setSelectionRange(4, 4);
  draft.select(review, { start: 0, end: 4 });
  assert.equal(input.value, '$review, 然后继续');
  const pending = prepare();
  reply();
  await pending;
  assert.deepEqual(ready, [[{ id: 'a', start: 0, end: 7 }]]);
});

test('普通菜单插入仍沿用原有标点间距规则', () => {
  const { input, draft } = fixture();
  input.value = ', 后续';
  input.setSelectionRange(0, 0);
  draft.select(review);
  assert.equal(input.value, '$review , 后续');
});

test('行内补全分隔点号或冒号后的名称，保留最终绑定', async () => {
  for (const suffix of [':variant', '.variant']) {
    const { input, draft, prepare, reply, ready } = fixture();
    input.value = '$rev' + suffix;
    input.setSelectionRange(4, 4);
    draft.select(review, { start: 0, end: 4 });
    assert.equal(input.value, '$review ' + suffix);
    const pending = prepare();
    reply();
    await pending;
    assert.deepEqual(ready, [[{ id: 'a', start: 0, end: 7 }]]);
  }
});

test('连续选取后编辑正文，保留未改动的来源，只解析改过的引用；删除后普通消息同步放行', async () => {
  const { input, draft, ready, prepare, reply, sent } = fixture();
  draft.select(local);
  draft.select(review);
  input.setRangeText('请 ', 0, 0);
  input.dispatchEvent(new Event('input'));
  input.setRangeText('er', 9, 9);
  input.dispatchEvent(new Event('input'));
  const pending = prepare();
  reply({ items: [review, local, { ...review, id: 'c', reference: '$reviewer' }] });
  await pending;
  assert.deepEqual(ready[0], [{ id: 'c', start: 2, end: 11 }, { id: 'a', start: 12, end: 19 }]);
  input.setRangeText('/clear', 0, input.value.length);
  input.dispatchEvent(new Event('input'));
  void prepare();
  assert.deepEqual(ready.slice(1), [undefined]);
  assert.equal(sent.length, 1);
});

test('手打同名保留原文并提示来源，点选原位修正；失效时禁止回退另一来源', async () => {
  const { input, draft, ready, prepare, reply, queries, errors } = fixture();
  input.value = '  看 $review 吧';
  const ambiguous = prepare();
  reply();
  await ambiguous;
  assert.deepEqual(queries, ['review']);
  assert.match(errors[0], /同名/);
  draft.select(local);
  assert.equal(input.value, '  看 $review 吧');
  // 模拟选定来源后用户刷新目录，原项目技能已被删除。
  const refresh = draft.load(true);
  reply({ items: [review] });
  await refresh;
  const stale = prepare();
  await stale;
  assert.match(errors[1], /失效/);
  assert.deepEqual(ready, []);
  assert.equal(input.value, '  看 $review 吧');
  draft.select(review);
  const retry = prepare();
  reply();
  await retry;
  assert.deepEqual(ready, [[{ id: 'a', start: 2, end: 9 }]]);
});

test('校验时继续编辑、重新提交或切换身份，迟到结果不能发送或重开菜单', async () => {
  const { input, draft, ready, prepare, reply, queries, errors, sent } = fixture();
  input.value = '$review';
  const old = prepare();
  input.value = '$review 说明';
  reply();
  await old;
  assert.deepEqual(queries, []);
  const earlier = prepare();
  const latest = prepare();
  reply({ ...sent[1], items: [review] });
  reply({ items: [local] });
  await Promise.all([earlier, latest]);
  assert.deepEqual(ready, [[{ id: 'b', start: 0, end: 7 }]]);
  const other = prepare();
  draft.reset();
  await other;
  assert.deepEqual(errors, []);
  assert.equal(input.value, '$review 说明');
});

test('追加携带选定来源，服务端拒绝时按原会话恢复文本，不覆盖新草稿', async () => {
  const { setupMessageHandlers, handleServerMessage } = await import('../../src/ws/handlers');
  const { sessionState, composeState } = await import('../../src/state');
  const { sendRuntimeSteeringMessage, markPendingSteersUnconfirmedOnDisconnect } = await import('../../src/ui/codex-steering');
  const { input, draft, sent, errors } = fixture();
  sessionState.currentSessionId = '1';
  setupMessageHandlers({ sessionState, composeState, msgInput: input, autoResize() {},
    restoreComposerDraft(text: string, _attachments: unknown[], bindings: unknown) {
      assert.deepEqual(bindings, [{ id: 'b', start: 0, end: 7 }]);
      input.value = text;
      return true;
    },
    appendError: (error: string) => errors.push(error) } as any);
  draft.select(local);
  const check = draft.prepareSend(skillBindings => sendRuntimeSteeringMessage('1', input.value.trim(), {
    skillBindings, nextLocalId: () => 'steer-id', appendUserMessage() {}, send: message => sent.push(message),
  }));
  handleServerMessage({ ...sent[0], type: 'session_skills', items: [local, review] });
  await check;
  assert.deepEqual(sent[1].skillBindings, [{ id: 'b', start: 0, end: 7 }]);
  input.value = '';
  markPendingSteersUnconfirmedOnDisconnect('1', () => true);
  const refusal = { ...sent[1], type: 'steer_result', accepted: false, message: '技能失效' };
  const restored: string[] = [];
  const off = onWsEvent('steer_result', (msg: any) => {
    if (msg.restored) restored.push(msg.clientMessageId);
  });
  handleServerMessage({ ...refusal, sessionId: '2' });
  assert.equal(input.value, '');
  handleServerMessage(refusal);
  assert.equal(input.value, '$review');
  input.value = '新草稿';
  handleServerMessage(refusal);
  assert.equal(input.value, '新草稿');
  off();
  assert.deepEqual(restored, ['steer-id']);
});

test('普通技能拒绝携带原始消息身份，不得结束已经切换的会话回复', async () => {
  const { setupMessageHandlers, handleServerMessage } = await import('../../src/ws/handlers');
  const { sessionState, composeState } = await import('../../src/state');
  const failures: unknown[] = [];
  sessionState.currentSessionId = '2';
  composeState.isGenerating = true;
  setupMessageHandlers({ sessionState, composeState, finishGenerating: () => assert.fail('迟到拒绝影响新会话') } as any);
  const off = onWsEvent('error', packet => failures.push(packet));
  const rejected = { type: 'error', code: 'skill_rejected', clientMessageId: 'a', sessionId: '1', message: '技能失效' };
  handleServerMessage(rejected);
  off();
  assert.deepEqual(failures, [rejected]);
});

test('未支持显式技能通道的 Agent 手打斜杠文本直接普通发送', async () => {
  const { input, context, sent, ready, prepare, reply } = fixture();
  context.agent = 'relay';
  input.value = '/foo 参数';
  const attempt = prepare();
  reply({ error: '此通道不支持' });
  await attempt;
  assert.deepEqual(ready, [undefined]);
  assert.deepEqual(sent, []);
});

test('服务端拒绝后恢复的原文仍指向原来的来源，即使目录只剩另一个同名项', async () => {
  const { draft, input, ready, errors, prepare, reply } = fixture();
  input.value = '  $review ';
  draft.reset([{ id: 'b', start: 0, end: 7 }]);
  const retry = prepare();
  reply({ items: [review] });
  await retry;
  assert.deepEqual(ready, []);
  assert.match(errors[0], /失效/);
});

test('切换会话后原项目技能不能默认为新项目唯一同名项，重新选择后才可发', async () => {
  const { draft, input, context, prepare, reply, errors, ready } = fixture();
  draft.select(local);
  context.sessionId = '2';
  draft.reset();
  const other = { ...local, id: 'c' };
  const pending = prepare();
  reply({ items: [other] });
  await pending;
  assert.deepEqual(ready, []);
  assert.equal(input.value, '$review ');
  assert.match(errors[0], /失效/);
  draft.select(other);
  const retry = prepare();
  reply({ items: [other] });
  await retry;
  assert.deepEqual(ready, [[{ id: 'c', start: 0, end: 7 }]]);
});

test('切到不支持技能的 Agent 后，不把菜单选中的引用静默改成普通消息', async () => {
  const { draft, input, context, prepare, reply, errors, ready } = fixture();
  draft.select(local);
  context.agent = 'relay';
  draft.reset();
  const pending = prepare();
  reply({ items: [], unsupported: '不支持技能' });
  await pending;
  assert.deepEqual(ready, []);
  assert.equal(input.value, '$review ');
  assert.match(errors[0], /失效|不支持/);
});

test('行首再次插入同名技能时，原来源跟随原引用后移', async () => {
  const { draft, input, prepare, reply, ready } = fixture();
  draft.select(review);
  input.setSelectionRange(0, 0);
  draft.select(local);
  assert.equal(input.value, '$review $review ');
  const pending = prepare();
  reply();
  await pending;
  assert.deepEqual(ready, [[{ id: 'b', start: 0, end: 7 }, { id: 'a', start: 8, end: 15 }]]);
});

test('点选、发送和重新打开都复用完整目录，新增手打引用仍校验', async () => {
  const { input, draft, sent, ready, prepare, reply, queries } = fixture();
  const opening = draft.load();
  reply();
  draft.select((await opening).items[1]);
  await prepare();
  assert.equal(sent.length, 1);
  assert.deepEqual(ready, [[{ id: 'b', start: 0, end: 7 }]]);
  await draft.load();
  assert.equal(sent.length, 1);
  input.setRangeText('$review', 8, 8);
  const mixed = prepare();
  assert.equal(sent.length, 2);
  reply();
  await mixed;
  assert.deepEqual(queries, ['review']);
  assert.equal(ready.length, 1);
});

test('离开原会话或恢复被拒草稿后不沿用菜单目录', async () => {
  const { context, draft, sent, ready, prepare, reply, errors } = fixture();
  const opening = draft.load();
  reply();
  draft.select((await opening).items[1]);
  context.sessionId = 'new';
  draft.reset();
  const pending = prepare();
  assert.equal(sent.length, 2);
  reply({ items: [review] });
  await pending;
  assert.equal(ready.length, 0);
  assert.match(errors[0], /失效/);
});

test('先打开的菜单迟到，点选仍使用最近打开的目录', async () => {
  const { draft, sent, ready, prepare, reply } = fixture();
  const old = draft.load();
  draft.reset();
  await assert.rejects(old);
  const fresh = draft.load();
  reply({ items: [local] });
  draft.select((await fresh).items[0]);
  reply({ ...sent[0], items: [review] });
  await prepare();
  assert.equal(sent.length, 2);
  assert.deepEqual(ready, [[{ id: 'b', start: 0, end: 7 }]]);
});

test('行首粘贴同名文本只消歧新增的一处，删除第一处后保留原项目来源', async () => {
  const { input, draft, prepare, reply, ready } = fixture();
  draft.select(local);
  input.setRangeText('$review ', 0, 0);
  input.dispatchEvent(new Event('input'));
  const first = prepare();
  reply();
  await first;
  assert.deepEqual([input.selectionStart, input.selectionEnd], [0, 7]);
  draft.select(review);
  const both = prepare();
  reply();
  await both;
  assert.deepEqual(ready[0], [{ id: 'a', start: 0, end: 7 }, { id: 'b', start: 8, end: 15 }]);
  input.setRangeText('', 0, 8);
  input.dispatchEvent(new Event('input'));
  const last = prepare();
  reply();
  await last;
  assert.deepEqual(ready[1], [{ id: 'b', start: 0, end: 7 }]);
});

test('已选技能编辑成代码、引号或示例后只发送原文，去掉标记仍保留来源', async () => {
  for (const [left, right] of [['`', '`'], ['「', '」'], ['示例：', ''], ['~~~\n', '\n~~~']]) {
    const { input, draft, prepare, reply, ready, sent } = fixture();
    draft.select(local);
    input.setRangeText(left, 0, 0);
    input.dispatchEvent(new Event('input'));
    input.setRangeText(right, left.length + 7, left.length + 7);
    input.dispatchEvent(new Event('input'));
    await prepare();
    assert.deepEqual(ready, [undefined]);
    assert.equal(sent.length, 0);
    input.setRangeText('', 0, left.length);
    input.dispatchEvent(new Event('input'));
    input.setRangeText('', 7, 7 + right.length);
    input.dispatchEvent(new Event('input'));
    const retry = prepare();
    reply();
    await retry;
    assert.deepEqual(ready[1], [{ id: 'b', start: 0, end: 7 }]);
  }
});

test('预取和点击共用在途请求，关闭、发送、跨设备更新热度均不重读目录，过期后刷新', async t => {
  const { draft, reply, sent } = fixture();
  const now = Date.UTC(2026, 11, 13);
  t.mock.timers.enable({ apis: ['Date'], now });
  const warm = draft.prefetch();
  const open = draft.load();
  assert.equal(sent.length, 1);
  reply({ scoredAt: now });
  await Promise.all([open, warm]);
  assert.equal(draft.cached()?.items.length, 2);
  draft.resetInput();
  t.mock.timers.setTime(now + 299_000);
  draft.updateUsage({ scoredAt: now + 299_000, scores: { b: { score: 3, lastUsed: now + 299_000 } } });
  await draft.prefetch();
  assert.equal((await draft.load()).items[1].score, 3);
  assert.equal(sent.length, 1);
  t.mock.timers.setTime(now + 300_001);
  const refresh = draft.load();
  assert.equal(sent.length, 2);
  assert.equal(draft.cached()?.items.length, 2);
  reply({ items: [review] });
  await refresh;
  assert.deepEqual(draft.cached()?.items, [review]);
});

test('强制刷新能立即加载新技能，刷新失败保留上次结果，重试和身份失效分别处理', async () => {
  const { draft, reply, sent, context } = fixture();
  const first = draft.load();
  reply({ items: [review] });
  await first;
  const refresh = draft.load(true);
  reply({ error: '目录暂不可用' });
  await assert.rejects(refresh, /暂不可用/);
  assert.deepEqual(draft.cached()?.items, [review]);
  const retry = draft.load();
  reply();
  assert.equal((await retry).items.length, 2);
  draft.reset();
  assert.equal(draft.cached(), undefined);
  context.agent = 'relay';
  await draft.prefetch();
  assert.equal(sent.length, 3);
  context.agent = 'agy';
  const agyPrefetch = draft.prefetch();
  assert.equal(sent.length, 4);
  reply({ items: [review] });
  await agyPrefetch;
  assert.deepEqual(draft.cached()?.items, [review]);
});

test('预取故障静默降级，首次点击可重试，切换工作目录不显示旧技能', async () => {
  const { draft, reply, sent, errors, context } = fixture();
  const first = draft.prefetch();
  reply({ error: '读取失败' });
  await first;
  assert.deepEqual(errors, []);
  const retry = draft.load();
  reply();
  await retry;
  assert.equal(sent.length, 2);
  assert.equal(draft.cached()?.items.length, 2);
  Object.assign(context, { cwd: '/other' });
  assert.equal(draft.cached(), undefined);
});

test('手动刷新后迅速关掉再打开，立即显示旧目录并继续等待同一个新结果', async () => {
  const { draft, sent, reply } = fixture();
  const first = draft.load();
  reply({ items: [review] });
  await first;
  const refresh = draft.load(true);
  const reopened = draft.load();
  assert.equal(sent.length, 2);
  assert.deepEqual(draft.cached()?.items, [review]);
  reply();
  assert.deepEqual(await reopened, await refresh);
});

test('强制刷新失败后收到多次热度更新，重开仍重新读取目录', async () => {
  const { draft, reply, sent } = fixture();
  const first = draft.load();
  reply({ items: [review], scoredAt: 10 });
  await first;
  const failed = draft.load(true);
  reply({ error: '离线' });
  await assert.rejects(failed, /离线/);
  for (const time of [20, 30]) draft.updateUsage({ scoredAt: time, scores: { a: { score: 1, lastUsed: time } } });
  const retry = draft.load();
  reply();
  assert.equal(sent.length, 3);
  assert.equal((await retry).items.length, 2);
});

test('手打消歧和拒绝后修复同步复用本次预检的完整目录', async () => {
  for (const stale of [true, false]) {
    const { draft, input, reply, sent, prepare, queries } = fixture();
    input.value = '$review';
    if (stale) draft.reset([{ id: 'gone', start: 0, end: 7 }]);
    const pending = prepare();
    reply();
    await pending;
    assert.deepEqual(queries, ['review']);
    assert.deepEqual(draft.cached()?.items, [review, local]);
    await draft.load();
    assert.equal(sent.length, 1);
  }
});

test('最早记录满三十天后重开会后台校正，分数推送不延长有效期', async t => {
  const { draft, reply, sent } = fixture();
  const now = Date.UTC(2026, 11, 13);
  t.mock.timers.enable({ apis: ['Date'], now });
  const first = draft.load();
  reply({ scoredAt: now, scoreTtlMs: 1000, items: [{ ...review, score: 5 }, local] });
  await first;
  t.mock.timers.setTime(now + 999);
  draft.updateUsage({ scoredAt: now + 999, scores: { b: { score: 1, lastUsed: now + 999 } } });
  await draft.load();
  assert.equal(sent.length, 1);
  t.mock.timers.setTime(now + 1000);
  const refresh = draft.load();
  assert.equal(draft.cached()?.items.length, 2);
  reply({ items: [local, review] });
  assert.equal(sent.length, 2);
  assert.equal((await refresh).items[1].score, undefined);
});

test('斜杠技能保留点号后缀，只分隔会扩展首条命令的冒号后缀', async () => {
  for (const [suffix, expected] of [['.variant', '/review.variant'], [':variant', '/review :variant']]) {
    const { context, input, draft, prepare, ready, reply } = fixture();
    context.agent = 'claude';
    input.value = '$rv' + suffix;
    input.setSelectionRange(3, 3);
    draft.select({ ...review, reference: '/review' }, { start: 0, end: 3 });
    assert.equal(input.value, expected);
    const pending = prepare();
    reply({ items: [{ ...review, reference: '/review' }] });
    await pending;
    assert.deepEqual(ready, [[{ id: 'a', start: 0, end: 7 }]]);
  }
});
