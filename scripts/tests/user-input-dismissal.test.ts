import assert from 'node:assert/strict';
import test from 'node:test';
import { inputRequest, panelHarness } from './user-input-panel-fixture';

test('问题终态撤下卡片，active为空时不能回退显示最后一张旧问题', () => {
  const h = panelHarness();
  try {
    h.panel.receive('s', [inputRequest()]); assert.equal(h.cards().length, 1);
    for (const status of ['answered', 'resolved', 'expired'] as const) {
      h.panel.receive('s', [inputRequest({ status })]);
      assert.equal(h.root.hidden, true); assert.equal(h.cards().length, 0);
    }
  } finally { h.cleanup(); }
});

test('旧异步和明确非阻塞问题不展示，多个真实有效问题全部保留', () => {
  const h = panelHarness();
  try {
    const first = inputRequest(); const second = inputRequest({ requestId: 'request-2', itemId: 'item-2', status: 'submitting' });
    const third = inputRequest({ requestId: 'request-3', itemId: 'item-3', status: 'stopping' });
    h.panel.receive('s', [first, second, third, inputRequest({ requestId: 'legacy', replyMode: 'message', isBlocking: false }),
      inputRequest({ requestId: 'optional', isBlocking: false })]);
    assert.deepEqual(h.cards().map(card => card.dataset.requestId), [first.requestId, second.requestId, third.requestId]);
  } finally { h.cleanup(); }
});

for (const ending of ['terminal', 'omitted']) {
  test(`${ending} 旧问题不能被迟到pending复活，同批有效问题不受影响`, () => {
    const h = panelHarness(); const old = inputRequest(); const current = inputRequest({ requestId: 'new', itemId: 'new-item' });
    try {
      h.panel.receive('s', [old, current]);
      h.panel.receive('s', ending === 'terminal' ? [{ ...old, status: 'expired' }, current] : [current]);
      h.panel.receive('s', [old, current]);
      assert.deepEqual(h.cards().map(card => card.dataset.requestId), [current.requestId]);
      h.panel.activate('other'); h.panel.activate('s'); h.panel.receive('s', [old, current]);
      assert.deepEqual(h.cards().map(card => card.dataset.requestId), [current.requestId]);
    } finally { h.cleanup(); }
  });
}

test('多轮旧问题不重现，页面认证重置才清除展示去重记录', () => {
  const h = panelHarness(); const old = Array.from({ length: 5 }, (_, index) => inputRequest({
    requestId: `round-${index}`, turnId: `turn-${index}`, itemId: `item-${index}` }));
  try {
    for (const request of old) { h.panel.receive('s', [request]); h.panel.receive('s', [{ ...request, status: 'answered' }]); }
    const current = inputRequest({ requestId: 'current' }); h.panel.receive('s', [...old, current]);
    assert.deepEqual(h.cards().map(card => card.dataset.requestId), [current.requestId]);
    h.panel.reset(); h.panel.activate('s'); h.panel.connection(true); h.panel.receive('s', [old[0]]);
    assert.equal(h.cards().length, 1);
  } finally { h.cleanup(); }
});

test('断线与重新核对保留真实待答草稿，终态撤下且新问题不继承旧草稿', () => {
  const h = panelHarness(); const request = inputRequest();
  try {
    h.panel.receive('s', [request]); h.type('PRIVATE_DRAFT');
    h.panel.connection(false); assert.equal(h.free().value, 'PRIVATE_DRAFT');
    assert.equal(h.root.querySelector('.user-input-question')!.disabled, true);
    h.panel.activate('other'); h.panel.activate('s'); assert.equal(h.free().value, 'PRIVATE_DRAFT');
    h.panel.connection(true); assert.equal(h.root.querySelector('.user-input-question')!.disabled, true);
    h.panel.receive('s', [request]); assert.equal(h.free().value, 'PRIVATE_DRAFT');
    assert.equal(h.root.querySelector('.user-input-question')!.disabled, false);
    h.panel.receive('s', [{ ...request, status: 'resolved' }]); assert.equal(h.root.hidden, true);
    h.panel.receive('s', [inputRequest({ requestId: 'new', itemId: 'new-item' })]); assert.equal(h.free().value, '');
    h.type('SECOND_DRAFT'); h.panel.reset(); h.panel.activate('s'); h.panel.connection(true);
    h.panel.receive('s', [request]); assert.equal(h.free().value, '');
  } finally { h.cleanup(); }
});

test('旧和未知问题的迟到回执不清除新问题错误，也不插入无关错误', () => {
  const h = panelHarness(); const old = inputRequest(); const current = inputRequest({ requestId: 'new' });
  try {
    h.panel.receive('s', [old]); h.type('旧答案'); h.submit();
    h.panel.receive('s', [{ ...old, status: 'answered' }, current]); h.type('新答案'); h.submit();
    h.panel.result('s', current.requestId, false, '新问题提交失败');
    h.panel.result('s', old.requestId, true);
    assert.equal(h.root.querySelector('.user-input-error')!.textContent, '新问题提交失败');
    h.panel.result('s', 'unknown', false, '旧故障不能覆盖新问题');
    assert.equal(h.root.querySelector('.user-input-error')!.textContent, '新问题提交失败');
    h.panel.result('other', current.requestId, false, '其他会话错误');
    assert.equal(h.root.querySelector('.user-input-error')!.textContent, '新问题提交失败');
  } finally { h.cleanup(); }
});

test('旧问题回执不解除新问题的发送中状态', () => {
  const h = panelHarness(); const old = inputRequest(); const current = inputRequest({ requestId: 'new' });
  try {
    h.panel.receive('s', [old]); h.panel.receive('s', [current]); h.type('新答案'); h.submit();
    h.panel.result('s', old.requestId, false, '旧错误');
    assert.equal(h.root.querySelector('.user-input-submit')!.disabled, true);
    assert.equal(h.root.querySelector('.user-input-submit')!.textContent, '正在提交…');
    assert.equal(h.root.querySelector('.user-input-error'), undefined);
  } finally { h.cleanup(); }
});

test('页面缓存淘汰不能把未确认问题及草稿当成失效，返回后权威遗漏才清除', () => {
  const h = panelHarness(); const request = inputRequest();
  try {
    h.panel.receive('s', [request]); h.type('未确认草稿'); h.panel.activate('current-other');
    for (let index = 0; index < 34; index++) h.panel.receive(`session-${index}`, [inputRequest({
      sessionId: `session-${index}`, requestId: `request-${index + 10}` })]);
    h.panel.activate('s'); assert.equal(h.free().value, '未确认草稿');
    h.panel.receive('s', []); h.panel.receive('s', [request]); assert.equal(h.root.hidden, true);
  } finally { h.cleanup(); }
});

/** 诊断能区分到达、实际面板渲染及撤下，不能记录题目或用户草稿。 */
test('问答诊断串起received/render/retired且排除秘密问题与答案', () => {
  const h = panelHarness();
  try {
    const request = inputRequest({ questions: [{ id: 'secret', header: '秘密', question: 'PRIVATE_QUESTION', isSecret: true }] });
    h.panel.receive('s', [request]); h.type('PRIVATE_ANSWER');
    h.panel.receive('s', [{ ...request, status: 'expired' }]);
    assert.ok(h.diagnostics.some(log => log.event === 'user-input:received'));
    assert.ok(h.diagnostics.some(log => log.event === 'user-input:render' && log.details.hidden === false));
    assert.ok(h.diagnostics.some(log => log.event === 'user-input:retired' && log.details.reason === 'expired'));
    assert.ok(!JSON.stringify(h.diagnostics).includes('PRIVATE_'));
  } finally { h.cleanup(); }
});


test('Markdown 渲染器不可用时保留问题原文和换行', () => {
  const h = panelHarness();
  const question = '确认 **方案**？\n第二行 <b>原文</b>';
  try {
    h.panel.receive('s', [inputRequest({ questions: [{ id: 'q', header: '选择', question }] })]);
    const body = h.root.querySelectorAll('div').find(node => node.className.includes('user-input-question-copy'));
    assert.equal(body?.textContent, question);
    assert.match(body.className, /user-input-question-copy-plain/);
  } finally { h.cleanup(); }
});

test('卡片 Markdown 意外抛错时保留原文并记录脱敏诊断', () => {
  const h = panelHarness();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'marked');
  Object.defineProperty(globalThis, 'marked', { configurable: true, value: {
    Renderer: class {},
    Marked: class {
      parse() { throw new TypeError('PRIVATE_MARKDOWN_SOURCE'); }
    },
  } });
  try {
    h.panel.receive('s', [inputRequest()]);
    const body = h.root.querySelectorAll('div').find(node => node.className.includes('user-input-question-copy'));
    assert.equal(body?.textContent, '选择方案？');
    const failure = h.diagnostics.find(log => log.event === 'user-input:markdown-failed');
    assert.equal(failure?.details.name, 'TypeError');
    assert.ok(Array.isArray(failure?.details.frames));
    assert.ok(!JSON.stringify(failure).includes('PRIVATE_MARKDOWN_SOURCE'));
  } finally {
    if (previous) Object.defineProperty(globalThis, 'marked', previous);
    else Reflect.deleteProperty(globalThis, 'marked');
    h.cleanup();
  }
});
