import assert from 'node:assert/strict';
import test from 'node:test';
import { createUserInputPanel } from '../../src/ui/user-input-panel';
import { inputRequest, panelHarness } from './user-input-panel-fixture';

const event = () => ({ preventDefault() {} });
const actions = (sent: Record<string, unknown>[]) => sent.filter(message => message.type !== 'get_user_input');

test('不预选；全部问题显式非空才可提交，选项不自动发送，重复Enter只发送一次', () => {
  const h = panelHarness();
  try {
    h.panel.receive('s', [inputRequest({ questions: [
      { id: 'q', header: '选择', question: '颜色？', options: [{ label: '红色', description: '' }] },
      { id: 'detail', header: '补充', question: '用途？' },
    ] })]);
    const radio = h.root.querySelectorAll('input[type="radio"]')[0]; assert.equal(radio.checked, false);
    h.submit(); assert.equal(actions(h.sent).length, 0);
    radio.listeners.get('change')!({}); assert.equal(actions(h.sent).length, 0);
    const input = h.root.querySelectorAll('.user-input-free')[1]; input.value = '  '; input.listeners.get('input')!({});
    h.submit(); assert.equal(actions(h.sent).length, 0);
    input.value = '工作台'; input.listeners.get('input')!({});
    const submit = h.root.querySelector('.user-input-form')!.listeners.get('submit')!;
    submit(event()); submit(event());
    assert.deepEqual(actions(h.sent), [{ type: 'answer_user_input', sessionId: 's', requestId: 'request-1',
      answers: { q: { answers: ['红色'] }, detail: { answers: ['工作台'] } } }]);
    assert.equal(h.root.querySelector('.user-input-submit')!.disabled, true);
  } finally { h.cleanup(); }
});

test('关闭并停止发送完整原身份，不回答不本地隐藏；accepted等待真实终态', () => {
  const h = panelHarness(); const request = inputRequest();
  try {
    h.panel.receive('s', [request]);
    const close = h.root.querySelector('.user-input-close')!;
    assert.equal(close.textContent, '关闭并停止');
    close.listeners.get('click')!({}); close.listeners.get('click')!({});
    assert.deepEqual(actions(h.sent), [{ type: 'stop_user_input', sessionId: 's', requestId: request.requestId,
      threadId: request.threadId, turnId: request.turnId }]);
    assert.equal(h.root.hidden, false); assert.equal(h.root.querySelector('.user-input-close')!.disabled, true);
    h.panel.result('s', request.requestId, true);
    assert.equal(h.cards().length, 1); assert.match(h.root.querySelector('.user-input-heading')!.children[0].textContent, /等待任务结束确认/);
    assert.equal(h.root.querySelector('.user-input-restore'), undefined);
    h.panel.receive('s', [{ ...request, status: 'expired' }]); assert.equal(h.root.hidden, true);
  } finally { h.cleanup(); }
});

test('选择秘密答案时没有普通消息复制入口，作答与停止互斥', () => {
  const h = panelHarness();
  try {
    h.panel.receive('s', [inputRequest({ questions: [{ id: 'q', header: '凭据', question: '输入', isSecret: true }] })]);
    assert.equal(h.free().type, 'password'); assert.equal(h.root.querySelector('.user-input-draft'), undefined);
    const close = h.root.querySelector('.user-input-close')!.listeners.get('click')!;
    h.type('PRIVATE_FORM_ANSWER'); h.submit(); close({});
    assert.equal(actions(h.sent).length, 1); assert.equal(actions(h.sent)[0].type, 'answer_user_input');
  } finally { h.cleanup(); }
});

for (const operation of ['answer', 'stop']) {
  test(`${operation} 的旧pending和断线不解锁，重连权威pending才可重试`, () => {
    const h = panelHarness(); const request = inputRequest();
    try {
      h.panel.receive('s', [request]); h.type('保留草稿');
      const run = () => operation === 'answer' ? h.submit() : h.root.querySelector('.user-input-close')!.listeners.get('click')!({});
      run(); h.panel.receive('s', [request]); run(); assert.equal(actions(h.sent).length, 1);
      h.panel.connection(false); assert.equal(h.free().value, '保留草稿'); run();
      h.panel.receive('s', [request]); assert.equal(actions(h.sent).length, 1);
      h.panel.connection(true); run(); assert.equal(actions(h.sent).length, 1);
      h.panel.receive('s', [request]); run(); assert.equal(actions(h.sent).length, 2);
    } finally { h.cleanup(); }
  });
}

for (const operation of ['answer', 'stop']) {
  test(`${operation} 发送失败保留草稿和问题，可显式重试`, () => {
    const h = panelHarness(); const sent: Record<string, unknown>[] = []; let writable = false;
    const panel = createUserInputPanel({ root: h.root as unknown as HTMLElement,
      send: message => { if (message.type !== 'get_user_input' && !writable) return false; sent.push(message); return true; } });
    try {
      panel.activate('s'); panel.connection(true); panel.receive('s', [inputRequest()]); h.type('保留内容');
      const run = () => operation === 'answer' ? h.submit() : h.root.querySelector('.user-input-close')!.listeners.get('click')!({});
      run(); assert.equal(h.free().value, '保留内容'); assert.equal(h.cards().length, 1);
      assert.match(h.root.querySelector('.user-input-error')!.textContent, /尚未发送/);
      writable = true; run(); assert.equal(actions(sent).length, 1);
    } finally { h.cleanup(); }
  });
}

for (const status of ['pending', 'stopping'] as const) {
  test(`停止失败回执等待权威核对，${status} 决定是否允许重试`, () => {
    const h = panelHarness(); const request = inputRequest();
    try {
      h.panel.receive('s', [request]); h.root.querySelector('.user-input-close')!.listeners.get('click')!({});
      h.panel.result('s', request.requestId, false, '停止结果需核对');
      assert.equal(h.root.querySelector('.user-input-close')!.disabled, true);
      h.panel.receive('s', [{ ...request, status }]);
      assert.equal(h.root.querySelector('.user-input-close')!.disabled, status !== 'pending');
      if (status === 'stopping') {
        h.panel.receive('s', [request]); assert.equal(h.root.querySelector('.user-input-close')!.disabled, true);
      }
    } finally { h.cleanup(); }
  });
}
