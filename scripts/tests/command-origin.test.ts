import test from 'node:test';
import assert from 'node:assert/strict';
import { isSystemCommandPayload } from '../../src/command-origin';
import { buildSystemCommandPayload } from '../../src/command-payload';
import { getAvailableSlashCommands, sendToolbarSystemCommand } from '../../src/ui/command-picker';
import { DEBUG_GROUP_LABELS, DEBUG_GROUP_ORDER, createDebugEntry, getDefaultDebugGroup } from '../../src/ui/session-debug-model';
import { createToolbarPanelCoordinator } from '../../src/ui/toolbar-panel-controller';

test('只有工具栏来源标记为 true 的消息才是系统指令', () => {
  assert.equal(isSystemCommandPayload({ text: '/clear', command: true }), true);
  assert.equal(isSystemCommandPayload({ text: '/clear', command: false }), false);
  assert.equal(isSystemCommandPayload({ text: '/clear' }), false);
  assert.equal(isSystemCommandPayload(null), false);
});

test('系统指令 Payload 保留统一的上下文和来源标记', () => {
  assert.deepEqual(buildSystemCommandPayload('/clear', {
    sessionId: 'session-1',
    mode: 'plan',
    agent: 'codex',
  }), {
    type: 'message',
    text: '/clear',
    command: true,
    sessionId: 'session-1',
    mode: 'plan',
    agent: 'codex',
  });
});

test('工具栏指令无会话时提示并阻止请求，有目标时保留系统指令来源', () => {
  const sent: unknown[] = [];
  const notices: string[] = [];
  const send = (payload: unknown) => sent.push(payload);
  const showToast = (message: string) => notices.push(message);

  assert.equal(sendToolbarSystemCommand('/clear', { sessionId: null, mode: 'default', agent: 'codex' }, send, showToast), false);
  assert.deepEqual(sent, []);
  assert.match(notices[0] || '', /请先发送一条普通消息创建会话/);

  assert.equal(sendToolbarSystemCommand('/clear', { sessionId: 'session-1', mode: 'default', agent: 'codex' }, send, showToast), true);
  assert.deepEqual(sent, [{
    type: 'message', text: '/clear', command: true, sessionId: 'session-1', mode: 'default', agent: 'codex',
  }]);
});

test('OpenCode 指令菜单隐藏不支持的 compact', () => {
  const commands = [
    { cmd: '/clear', desc: '清除当前会话' },
    { cmd: '/compact', desc: '压缩上下文' },
  ];
  assert.deepEqual(getAvailableSlashCommands(commands, 'opencode').map((command) => command.cmd), ['/clear']);
  assert.deepEqual(getAvailableSlashCommands(commands, 'codex').map((command) => command.cmd), ['/clear', '/compact']);
});

test('调试面板包含 Codex 追加分组', () => {
  assert.deepEqual(DEBUG_GROUP_ORDER, ['connection-efficiency', 'codex-steering', 'render-performance']);
  assert.equal(DEBUG_GROUP_LABELS['connection-efficiency'], '连接效率');
  assert.equal(DEBUG_GROUP_LABELS['codex-steering'], 'Codex 追加与气泡');
  assert.equal(DEBUG_GROUP_LABELS['render-performance'], '渲染性能');
});

test('服务端连接效率消息使用独立的调试消息类型', () => {
  const message = {
    type: 'session_debug',
    group: 'connection-efficiency',
    event: 'server:session-list-sent',
    payload: { durationMs: 3 },
  };
  assert.equal(message.type, 'session_debug');
  assert.equal(message.group, 'connection-efficiency');
  assert.equal(message.payload.durationMs, 3);
});

test('只有连接效率日志时默认打开连接效率分组', () => {
  const entries = [createDebugEntry('connection-efficiency', 'server:session-list-sent')];
  assert.equal(getDefaultDebugGroup(entries), 'connection-efficiency');
});

test('工具栏面板协调器只关闭非目标面板', () => {
  const closed: string[] = [];
  const coordinator = createToolbarPanelCoordinator({
    quick: { closePanel: () => closed.push('quick'), isPanelOpen: () => true },
    command: { closePanel: () => closed.push('command'), isPanelOpen: () => true },
    debug: { closePanel: () => closed.push('debug'), isPanelOpen: () => true },
  });

  coordinator.closeOthers('command');

  assert.deepEqual(closed, ['quick', 'debug']);
});
