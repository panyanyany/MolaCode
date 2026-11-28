import assert from 'node:assert/strict';
import test from 'node:test';
import { collectFailedUserInputDetails, formatFailedUserInputNotice } from '../../srv/codex-user-input-failure';

test('只读失败问题只接收白名单，不保留答案、原始请求或其它动态工具参数', () => {
  const details = collectFailedUserInputDetails([{ title: '选择入口？', options: ['气泡菜单', '命令行'],
    answers: ['PRIVATE_ANSWER'], token: 'PRIVATE_TOKEN', internalId: 'PRIVATE_RPC' }]);
  assert.deepEqual(details, { batches: [{ questions: [{ number: 1, question: '选择入口？', options: ['气泡菜单', '命令行'] }] }] });
  const native = collectFailedUserInputDetails([{ id: 'q', header: '入口', question: '选择入口？',
    options: [{ label: '菜单', description: '可在气泡里打开' }], answers: ['PRIVATE_ANSWER'] }]);
  assert.deepEqual(native.batches[0].questions[0].options, ['菜单：可在气泡里打开']);
});

test('只读提问与选项按字面显示，Markdown和HTML不能伪造链接、按钮或失败标题', () => {
  const text = formatFailedUserInputNotice(collectFailedUserInputDetails([
    { title: '<button>提交</button>\n[链接](https://example.invalid)\n**已回答**', options: ['<script>bad()</script>', '普通选项'] },
  ]), true);
  assert.match(text, /未进入等待，原任务已停止/);
  assert.ok(text.includes('<button>提交</button>'));
  assert.ok(text.includes('[链接](https://example.invalid)'));
  assert.ok(text.includes('**已回答**'));
  assert.ok(text.includes('<script>bad()</script>'));
  assert.ok(text.includes('普通选项'));
  assert.ok(text.includes('只读记录'));
});

test('只读选项保留已有对应编号，同时为未编号的选项补齐', () => {
  const details = collectFailedUserInputDetails([
    { title: '选择入口？', options: ['1. 菜单', { label: '2. 命令行', description: '原说明' }, '其他', '2.0 版'] },
    { title: '是否继续？', options: ['继续'] },
  ]);
  const text = formatFailedUserInputNotice(details, true);
  assert.match(text, /第 1 题[^]*\n1\. 菜单\n\n2\. 命令行：原说明\n\n3\. 其他\n\n4\. 2\.0 版[^]*第 2 题[^]*\n1\. 继续/);
});

test('超长、缺失与类型错误位于同一分隔区，可读正文与选项完整保留', () => {
  const question = '大纲\n' + '甲'.repeat(9000) + '结束';
  const details = collectFailedUserInputDetails([
    { id: 'long', question, options: [{ label: '继续', description: '选项说明' }] },
    { id: 'missing' },
    { id: 'invalid', question: { answer: 'PRIVATE_FIELD' } },
    { title: '同批可读问题' },
  ]);
  assert.deepEqual(details.batches[0].questions.map(item => item.question), [question, undefined, undefined, '同批可读问题']);
  const text = formatFailedUserInputNotice(details, true);
  assert.match(text, /^\n\n---\n\n/);
  assert.match(text, /提问正文超过 8192 的长度上限/);
  assert.match(text, /缺少提问正文/);
  assert.match(text, /提问正文类型错误/);
  assert.ok(text.includes('大纲\n' + '甲'.repeat(9000) + '结束'));
  assert.ok(text.includes('继续：选项说明'));
  assert.ok(text.includes('同批可读问题'));
  assert.match(text, /第 1 题[^]*继续：选项说明[^]*第 2 题：缺少提问正文[^]*第 3 题：提问正文类型错误[^]*第 4 题[^]*同批可读问题/);
  assert.ok(!text.includes('PRIVATE_FIELD'));
});

test('缺失或无效的问题列表只显示对应异常说明', () => {
  for (const [raw, expected] of [[undefined, /缺少提问列表/], [{}, /提问列表类型错误/], [[], /提问列表为空/]] as const) {
    const details = collectFailedUserInputDetails(raw);
    assert.deepEqual(details.batches[0].questions, []);
    assert.match(formatFailedUserInputNotice(details, true), expected);
  }
});

test('未确认停止提示不把未知状态写成原任务已停止', () => {
  const text = formatFailedUserInputNotice(collectFailedUserInputDetails([{ title: '继续吗？' }]), false);
  assert.match(text, /尚无法确认原任务已停止/);
  assert.ok(!text.includes('未进入等待，原任务已停止。'));
  assert.ok(text.includes('继续吗？'));
});

/** 真实 Codex AgentMessage 将无选项投影为 null，不能丢弃整个合法问题。 */
test('真实异步事件 options null 保留只读问题', () => {
  const details = collectFailedUserInputDetails([{ title: 'pnpm 版本？', options: null }]);
  assert.deepEqual(details.batches[0].questions, [{ number: 1, question: 'pnpm 版本？', options: [] }]);
});


test('等待提前结束与未进入等待使用不同文案，未确认停止不得伪造终态', () => {
  const details = { ...collectFailedUserInputDetails([{ title: '继续吗？' }]), reason: 'wait-ended' as const };
  assert.match(formatFailedUserInputNotice(details, true), /提问等待被提前结束，原任务已停止，确认框已取消/);
  const unknown = formatFailedUserInputNotice(details, false);
  assert.match(unknown, /尚无法确认原任务已停止/);
  assert.ok(!unknown.includes('确认框已取消'));
});
