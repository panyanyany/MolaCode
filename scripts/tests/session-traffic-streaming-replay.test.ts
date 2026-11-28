import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrontendTrafficHarness } from '../replay/session-traffic-frontend';

/** 服务端身份和正文均由场景声明；不能以录制终态反推正确预期。 */
test('真实流式/工具/运行状态与追加入口录制后，回放保留服务器身份和回复前缀', async () => {
  const app = await createFrontendTrafficHarness();
  const sessionId = 'streaming-replay';
  try {
    app.sessionState.currentSessionId = sessionId;
    app.sessionState.sessions = [{ id: sessionId, agent: 'codex', title: '流式测试' } as any];
    app.setPeer(() => {});
    const sample = await app.capture(async () => {
      app.inbound({ type: 'session_info', sessionId, agent: 'codex', authoritative: true, eventSequence: 1,
        isRunning: true, complete: true, messages: [
          { role: 'user', messageId: 'server-user', content: '开始' },
          { role: 'assistant', messageId: 'server-assistant', status: 'streaming', content: '完整前缀。',
            segments: [{ type: 'text', text: '完整前缀。', phase: 'final' }] },
        ] });
      app.steer('补充要求');
      app.inbound({ type: 'text_delta', sessionId, text: '后续正文。', phase: 'final' });
      app.inbound({ type: 'text_delta', sessionId, text: '检查文件', phase: 'process' });
      app.inbound({ type: 'tool_start', sessionId, toolUseId: 'server-tool', name: 'Read', input: { path: 'src/app.ts' } });
      app.inbound({ type: 'tool_end', sessionId, toolUseId: 'server-tool', result: '工具原文结果' });
      app.inbound({ type: 'runtime_activity', sessionId, activityId: 'server-runtime', title: '核验中', status: 'running' });
      app.inbound({ type: 'runtime_activity', sessionId, activityId: 'server-runtime', title: '核验完成', status: 'completed' });
    });
    assert.deepEqual(sample.incomplete, []);
    assert.equal(sample.events.filter(event => event.kind === 'action' && (event.data as any).name === 'steer').length, 1);
    assert.ok(sample.events.some(event => event.kind === 'ws-send' && (event.data as any).type === 'steer'));
    const verify = () => {
      const snapshot = app.sessionState.sessionCache.get(sessionId)!.snapshot;
      assert.deepEqual(snapshot.messages.map(message => [message.role, message.content]), [
        ['user', '开始'], ['user', '补充要求'], ['assistant', '完整前缀。后续正文。'],
      ]);
      const assistant = snapshot.messages.at(-1)!;
      assert.equal(snapshot.messages[0].messageId, 'server-user');
      assert.equal(assistant.messageId, 'server-assistant');
      assert.equal(assistant.status, 'streaming');
      assert.equal(snapshot.isRunning, true);
      assert.equal(snapshot.complete, false);
      assert.deepEqual(assistant.toolCalls?.map(tool => [tool.id, tool.name, tool.result, tool.done]),
        [['server-tool', 'Read', '工具原文结果', true]]);
      assert.deepEqual(app.rendered.map(message => message.content), ['开始', '补充要求', '完整前缀。后续正文。']);
      assert.deepEqual(app.streamingSegments.filter((segment: any) => segment.type === 'runtime_activity')
        .map((segment: any) => [segment.activityId, segment.title, segment.status]), [['server-runtime', '核验完成', 'completed']]);
      assert.equal(app.composeState.isGenerating, true);
      assert.deepEqual(app.errors, []);
    };
    verify();
    app.reset(); await app.replay(sample); verify();
    // 网络身份受损或遗漏真实 delta 时，即使回放流程结束也必须被显式正确性断言拦住。
    for (const corruption of ['identity', 'missing-delta']) {
      const corrupt = structuredClone(sample);
      if (corruption === 'identity') {
        const frame = corrupt.events.find(event => event.kind === 'ws-receive' && (event.data as any).type === 'session_info')!.data as any;
        frame.messages[1].messageId = 'wrong-server-identity';
      } else corrupt.events.splice(corrupt.events.findIndex(event => event.kind === 'ws-receive' && (event.data as any).phase === 'final'), 1);
      await assert.rejects(async () => { app.reset(); await app.replay(corrupt); verify(); }, /AssertionError/);
    }
  } finally { await app.dispose(); }
});

/** 重复、乱序输入必须穿过真实同步器；补偿请求和 ack 由实际出站边界录制。 */
test('真实有序会话事件缺口补齐与重复去重录制后，回放产生相同请求和最终完整快照', async () => {
  const app = await createFrontendTrafficHarness();
  const sessionId = 'ordered-replay';
  const snapshot = (text: string) => ({ sessionId, agent: 'codex', authoritative: true, isRunning: false, complete: true,
    messages: [{ role: 'assistant', messageId: 'ordered-server-message', content: text, status: 'completed' }] });
  const event = (seq: number, text: string) => ({ type: 'session_event', event: {
    eventId: `server-event-${seq}`, sessionId, sessionSeq: seq, type: 'session_snapshot',
    timestamp: '2026-11-12T00:00:00.000Z', payload: { snapshot: snapshot(text) },
  } });
  try {
    app.sessionState.currentSessionId = sessionId;
    app.sessionState.sessions = [{ id: sessionId, agent: 'codex', title: '顺序测试' } as any];
    app.setPeer(() => {});
    const sample = await app.capture(async () => {
      app.inbound({ type: 'session_info', ...snapshot('初态'), eventSequence: 1 });
      app.inbound(event(3, '最终正确正文'));
      assert.equal(app.sessionState.sessionCache.get(sessionId)!.snapshot.messages[0].content, '初态');
      app.inbound(event(2, '中间正文'));
      app.inbound(event(3, '重复事件不得覆盖正文'));
    });
    assert.deepEqual(sample.incomplete, []);
    const sends = sample.events.filter(item => item.kind === 'ws-send').map(item => item.data);
    assert.deepEqual(sends, [{ type: 'replay_session_events', sessionId, afterSeq: 1 },
      { type: 'session_event_ack', sessionId, lastAppliedSeq: 3 }]);
    const verify = () => {
      const cached = app.sessionState.sessionCache.get(sessionId)!.snapshot;
      assert.deepEqual(cached.messages.map(message => [message.messageId, message.content, message.status]),
        [['ordered-server-message', '最终正确正文', 'completed']]);
      assert.equal(cached.isRunning, false);
      assert.equal(cached.complete, true);
      assert.deepEqual(app.rendered.map(message => [message.messageId, message.content]), [['ordered-server-message', '最终正确正文']]);
      assert.equal(app.sessionState.activeSessionLoad, null);
      assert.deepEqual(app.errors, []);
    };
    verify(); app.reset(); await app.replay(sample); verify();
    const corrupt = structuredClone(sample);
    corrupt.events.splice(corrupt.events.findIndex(item => item.kind === 'ws-receive' && (item.data as any).event?.sessionSeq === 2), 1);
    await assert.rejects(async () => { app.reset(); await app.replay(corrupt); verify(); }, /replay event|AssertionError/);
  } finally { await app.dispose(); }
});

test('最终快照在 done 缺失时收尾旧流式回合的诊断摘要', async () => {
  const summaries: unknown[] = [];
  const app = await createFrontendTrafficHarness({ onStreamingSummary: (source, snapshot) => summaries.push({ source, snapshot }) });
  const sessionId = 'snapshot-summary';
  try {
    app.sessionState.currentSessionId = sessionId;
    app.sessionState.sessions = [{ id: sessionId, agent: 'codex', title: '流式摘要' } as any];
    app.composeState.isGenerating = true;
    app.sessionState.currentSessionRunning = true;
    app.inbound({ type: 'session_info', sessionId, agent: 'codex', authoritative: true,
      eventSequence: 1, isRunning: false, complete: true,
      messages: [{ role: 'assistant', messageId: 'completed', content: '完整回复' }] });
    assert.deepEqual(summaries, [{ source: 'snapshot_reset', snapshot: {
      reason: 'server_completed', targetSessionId: sessionId, loadRequestId: null,
    } }]);
    assert.equal(app.composeState.isGenerating, false);
    assert.equal(app.rendered.at(-1)?.content, '完整回复');

    const nextSessionId = 'snapshot-summary-target';
    app.composeState.isGenerating = true;
    app.sessionState.activeSessionLoad = { sessionId: nextSessionId, loadRequestId: 'navigation-a',
      blocking: false, context: null, snapshot: null };
    app.inbound({ type: 'session_info', sessionId: nextSessionId, loadRequestId: 'navigation-a',
      agent: 'codex', authoritative: true, eventSequence: 1, isRunning: false, complete: true,
      messages: [{ role: 'assistant', messageId: 'target', content: '新会话' }] });
    assert.deepEqual(summaries.at(-1), { source: 'snapshot_reset', snapshot: {
      reason: 'session_switch', targetSessionId: nextSessionId, loadRequestId: 'navigation-a',
    } });
  } finally { await app.dispose(); }
});
