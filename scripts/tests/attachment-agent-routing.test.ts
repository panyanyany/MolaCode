import assert from 'node:assert/strict';
import test from 'node:test';
import { appendAttachmentPromptContext, partitionAttachmentsByKind } from '../../srv/attachment-prompt';
import { setupGenericAgentRuntime } from '../../srv/genericagent-runtime';
import { setupHermesRuntime } from '../../srv/hermes-runtime';
import { setupRelayRuntime } from '../../srv/relay-runtime';
import { projectSessionPreviewPayload } from '../../srv/session-preview-payload';
import { formatCurrentInputForCarryover } from '../../srv/codex-carryover';

test('partitionAttachmentsByKind 正确分流真实图片、非图片文件与历史无 kind 记录', () => {
  const result = partitionAttachmentsByKind([
    { id: '1', kind: 'image', mime: 'image/png', path: '/tmp/a.png' },
    { id: '2', kind: 'file', mime: 'application/pdf', path: '/tmp/b.pdf' },
    { id: '3', kind: 'file', mime: 'image/png', path: '/tmp/fake.png' }, // 伪装图片按 kind:'file' 分流
    { id: '4', mime: 'image/jpeg', path: '/tmp/legacy.jpg' }, // 历史记录缺 kind 但 mime 为图片
  ]);
  assert.deepEqual(result.images.map((x) => x.id), ['1', '4']);
  assert.deepEqual(result.files.map((x) => x.id), ['2', '3']);
});

test('appendAttachmentPromptContext 注入本地绝对路径与文件元信息，空列表保持原文不变', () => {
  assert.equal(appendAttachmentPromptContext('只看这段话', []), '只看这段话');
  const out = appendAttachmentPromptContext('请分析日志', [
    { id: 'a', kind: 'file', filename: 'error.log', mime: 'text/plain', size: 2048, path: '/abs/sessions/_attachments/a.log' },
  ]);
  assert.match(out, /^请分析日志\n\n\[用户上传的附件文件/);
  assert.match(out, /error\.log \(2\.0 KB, text\/plain\): \/abs\/sessions\/_attachments\/a\.log/);

  // 无文本仅发文件时也不留多余空行
  const onlyFile = appendAttachmentPromptContext('', [
    { id: 'b', kind: 'file', filename: 'spec.pdf', mime: 'application/pdf', size: 1024 * 1024 * 2, path: '/abs/b.pdf' },
  ]);
  assert.match(onlyFile, /^\[用户上传的附件文件/);
  assert.match(onlyFile, /spec\.pdf \(2\.0 MB, application\/pdf\): \/abs\/b\.pdf/);
});

test('genericagent 与 hermes 接收附件路径注入，relay 仍显式拒绝网页附件', () => {
  const attachments = [
    { id: 'f1', kind: 'file', filename: 'data.csv', mime: 'text/csv', size: 512, path: '/abs/f1.csv' },
  ];
  const ga = setupGenericAgentRuntime({ processEnv: {} });
  const gaSpec = ga.buildGenericAgentSpawnSpec({ cwd: '/tmp/proj' }, { inputText: '统计一下', attachments });
  const gaPayload = JSON.parse(gaSpec.inputText);
  assert.match(gaPayload.prompt, /统计一下/);
  assert.match(gaPayload.prompt, /\/abs\/f1\.csv/);

  const hermes = setupHermesRuntime({ processEnv: {} });
  const hermesSpec = hermes.buildHermesSpawnSpec({ cwd: '/tmp/proj' }, { inputText: '看看这份表', attachments });
  const hermesPayload = JSON.parse(hermesSpec.inputText);
  assert.match(hermesPayload.prompt, /看看这份表/);
  assert.match(hermesPayload.prompt, /\/abs\/f1\.csv/);

  const relay = setupRelayRuntime({ processEnv: {} }, {});
  assert.throws(
    () => relay.buildRelaySpawnSpec({ cwd: '/tmp/proj' }, { inputText: 'hello', attachments }),
    /中转沙箱暂不接受网页附件/,
  );
});

test('批量预览投影保留附件 kind 字段，carryover 摘要支持 8 个附件并统一称呼', () => {
  const preview = projectSessionPreviewPayload({
    id: 's1',
    messages: [{
      role: 'user',
      content: '看看',
      attachments: [
        { id: 'svg-1', kind: 'file', filename: 'icon.svg', mime: 'image/svg+xml', size: 120, storageState: 'available' },
      ],
    }],
  }, { messageLimit: 3 });
  assert.equal((preview.messages?.[0] as any)?.attachments?.[0]?.kind, 'file');

  const eight = Array.from({ length: 8 }, (_, i) => ({ id: `a${i}`, kind: 'file', filename: `doc-${i}.pdf` }));
  const summary = formatCurrentInputForCarryover('继续', eight);
  assert.match(summary, /本次还附带附件:/);
  assert.match(summary, /doc-7\.pdf/);
});
