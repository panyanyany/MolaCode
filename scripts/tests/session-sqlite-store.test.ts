import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createSessionSqliteStore } from '../../srv/session-sqlite-store';
import { inspectSharedHistory } from '../../srv/session-history-targets';

function makeMessages(count: number, sessionPrefix = 'm') {
  return Array.from({ length: count }, (_, idx) => ({
    role: idx % 2 === 0 ? 'user' : 'assistant',
    clientMessageId: idx % 2 === 0 ? `${sessionPrefix}-u-${idx}` : undefined,
    messageId: idx % 2 === 1 ? `${sessionPrefix}-a-${idx}` : undefined,
    timestamp: `2026-12-10T01:${String(Math.floor(idx / 60)).padStart(2, '0')}:${String(idx % 60).padStart(2, '0')}.000Z`,
    content: `msg-${idx}`,
    status: 'completed',
    ...(idx === 3 ? { attachments: [{ id: 'att-shared-1', name: 'a.txt' }] } : {}),
    ...(idx === 15 ? { toolCalls: [{ id: 'tool-img-1', name: 'generate_image', kind: 'image_generation', done: true }] } : {}),
  }));
}

test('SQLite 会话存储支持旧 JSON 自动懒迁移并归档原文件，热路径免全量读', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-sqlite-store-'));
  const sessionsDir = path.join(root, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const store = createSessionSqliteStore({ sessionsDir });
  try {
    // 1) 写入一个遗留 JSON 会话文件（60 条消息）
    const legacyId = 'legacy-sess-1';
    const legacyPath = path.join(sessionsDir, `${legacyId}.json`);
    const legacyMessages = makeMessages(60, 'leg');
    fs.writeFileSync(legacyPath, JSON.stringify({
      id: legacyId,
      title: '遗留大会话',
      updated: '2026-12-10T07:38:11.498Z',
      hasUnread: true,
      agent: 'codex',
      projectId: 'proj-1',
      cwd: '/tmp/proj-1',
      codexThreadId: 'thread-abc',
      eventSequence: 42,
      runtimeContexts: { codex: { default: { runtimeId: 'thread-abc' } } },
      messages: legacyMessages,
    }));

    // 2) getSessionMeta 自动懒迁移并把原 JSON 安全归档至 _migrated-json/
    const meta = store.getSessionMeta(legacyId);
    assert.ok(meta);
    assert.equal(meta.title, '遗留大会话');
    assert.equal(meta.messageCount, 60);
    assert.equal(meta.eventSequence, 42);
    assert.equal(store.hasUserMessage(legacyId, 'leg-u-0'), true);
    assert.equal(store.hasUserMessage(legacyId, 'leg-u-1'), false);
    assert.equal(fs.existsSync(legacyPath), false, '迁移后原根目录 JSON 应已移走');
    assert.equal(fs.existsSync(path.join(sessionsDir, '_migrated-json', `${legacyId}.json`)), true, '原 JSON 应保留备份在 _migrated-json/');

    // 3) 仅查尾窗 12 条（ORDER BY seq DESC LIMIT 12）
    const tail = store.getSessionTailWindow(legacyId, 12);
    assert.ok(tail);
    assert.equal(tail.totalCount, 60);
    assert.equal(tail.messages.length, 12);
    assert.equal(tail.messages[0].content, 'msg-48');
    assert.equal(tail.messages[11].content, 'msg-59');

    // 4) 按锚点分页读取前 20 条（不读全量）
    const chunk = store.getSessionHistoryChunk(legacyId, {
      loadedAnchor: 'leg-u-48',
      loadedCount: 12,
      chunkSize: 20,
    });
    assert.ok(chunk);
    assert.equal(chunk.anchorResolved, true);
    assert.equal(chunk.start, 28);
    assert.equal(chunk.end, 48);
    assert.equal(chunk.messages.length, 20);
    assert.equal(chunk.messages[0].content, 'msg-28');
    assert.equal(chunk.messages[19].content, 'msg-47');

    // 5) 单行索引直查 messageId 与 O(1) 字节估算
    const byId = store.getSessionMessageById(legacyId, 'leg-a-15');
    assert.equal(byId?.message.content, 'msg-15');
    assert.ok(store.getSessionPayloadBytes(legacyId) > 0, '迁移后应记录 sessions.payload_bytes');

    // 6) 元数据局部更新不破坏消息表
    store.updateSessionMeta(legacyId, (m) => { m.hasUnread = false; m.title = '仅改标题'; });
    const afterMeta = store.getSessionMeta(legacyId);
    assert.equal(afterMeta?.hasUnread, false);
    assert.equal(afterMeta?.title, '仅改标题');
    assert.equal(afterMeta?.messageCount, 60);

    // 7) Codex 流式 checkpoint 单行 upsert：追加后再原地更新不产生重复行
    assert.equal(store.upsertCheckpointMessage(legacyId, 'cp-1', {
      role: 'assistant', status: 'streaming', content: '半截', meta: { streamingCheckpointId: 'cp-1' },
    }, '2026-12-10T07:40:00.000Z'), true);
    assert.equal(store.getSessionMeta(legacyId)?.messageCount, 61);
    assert.equal(store.upsertCheckpointMessage(legacyId, 'cp-1', {
      role: 'assistant', status: 'streaming', content: '半截续写', meta: { streamingCheckpointId: 'cp-1' },
    }, '2026-12-10T07:40:01.000Z'), true);
    assert.equal(store.getSessionMeta(legacyId)?.messageCount, 61);
    assert.equal(store.getSessionTailWindow(legacyId, 1)?.messages[0].content, '半截续写');

    // 8) 运行引用、项目查询、跨会话附件引用与截断保存
    assert.deepEqual(store.listSessionIdsByProject('proj-1'), [legacyId]);
    const refs = store.listSessionRuntimeRefs();
    assert.equal(refs[0].codexThreadId, 'thread-abc');
    assert.equal(store.findAttachmentIdsInOtherSessions('other-session').has('att-shared-1'), true);
    assert.equal(store.findAttachmentIdsInOtherSessions(legacyId).has('att-shared-1'), false);

    const loaded = store.loadSession(legacyId)!;
    loaded.messages = loaded.messages.slice(0, 5);
    store.saveSession(loaded);
    assert.equal(store.loadSession(legacyId)?.messages.length, 5);

    assert.equal(store.deleteSession(legacyId), true);
    assert.equal(store.getSessionMeta(legacyId), null);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SQLite 存储边界回归：steer 后 checkpoint 归尾、严格模式拦坏 JSON、并发防覆写、ID 校验、删除不留备份、同毫秒锚点、附件清洗与只读模式', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-sqlite-edge-'));
  const sessionsDir = path.join(root, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const logs: Array<{ level: string; event: string }> = [];
  const store = createSessionSqliteStore({
    sessionsDir,
    plog: (level, event) => { logs.push({ level, event }); },
  });
  try {
    // 1) F-02：Codex 运行中追加 steer 用户消息后，upsertCheckpointMessage 必须把 checkpoint 移回最末尾
    const steerId = 'sess-steer-1';
    store.saveSession({
      id: steerId,
      title: 'Steer Order',
      updated: '2026-12-10T08:00:00.000Z',
      agent: 'codex',
      messages: [
        { role: 'user', clientMessageId: 'u-0', timestamp: '2026-12-10T08:00:00.000Z', content: 'q0' },
      ],
    });
    store.upsertCheckpointMessage(steerId, 'cp-steer', {
      role: 'assistant', status: 'streaming', content: '第一段', meta: { streamingCheckpointId: 'cp-steer' },
    }, '2026-12-10T08:00:01.000Z');
    // 模拟运行中 steer 追加用户消息落盘在末尾
    const mid = store.loadSession(steerId)!;
    mid.messages.push({ role: 'user', clientMessageId: 'u-steer', timestamp: '2026-12-10T08:00:02.000Z', content: '追加一句' });
    store.saveSession(mid);
    // 500ms 后下一次 checkpoint 必须把 cp-steer 移到 u-steer 之后
    store.upsertCheckpointMessage(steerId, 'cp-steer', {
      role: 'assistant', status: 'streaming', content: '第一段+继续', meta: { streamingCheckpointId: 'cp-steer' },
    }, '2026-12-10T08:00:03.000Z');
    const afterSteer = store.loadSession(steerId)!;
    assert.deepEqual(afterSteer.messages.map((m: any) => `${m.role}:${m.content}`), [
      'user:q0',
      'user:追加一句',
      'assistant:第一段+继续',
    ]);

    // 2) F-08：同毫秒带 clientMessageId 的消息不能截胡纯 timestamp 锚点
    const anchorId = 'sess-anchor-1';
    store.saveSession({
      id: anchorId,
      title: 'Anchor Match',
      updated: '2026-12-10T08:01:00.000Z',
      agent: 'codex',
      messages: [
        { role: 'user', clientMessageId: 'u-old', timestamp: '2026-12-10T08:01:00.000Z', content: 'old' },
        { role: 'assistant', messageId: 'a-same-ms', timestamp: '2026-12-10T08:01:01.000Z', content: 'assistant-anchor' },
        { role: 'user', clientMessageId: 'u-same-ms', timestamp: '2026-12-10T08:01:01.000Z', content: 'user-same-ms' },
      ],
    });
    const chunk = store.getSessionHistoryChunk(anchorId, {
      loadedAnchor: '2026-12-10T08:01:01.000Z',
      loadedCount: 2,
      chunkSize: 10,
    });
    assert.equal(chunk?.anchorResolved, true);
    assert.equal(chunk?.end, 1, '纯 timestamp 锚点应命中无 clientMessageId 的 seq=1，而不是同毫秒 seq=2');
    assert.deepEqual(chunk?.messages.map((m: any) => m.content), ['old']);

    // 导出按明确的 before 排他边界读取，并与消息块共用一次读取的元数据版本。
    const exportChunk = store.getSessionHistoryChunk(anchorId, { before: 2, chunkSize: 1 });
    assert.equal(exportChunk?.start, 1);
    assert.equal(exportChunk?.end, 2);
    assert.equal(exportChunk?.sessionMeta.updated, '2026-12-10T08:01:00.000Z');
    assert.deepEqual(exportChunk?.messages.map((m: any) => m.content), ['assistant-anchor']);
    assert.equal(store.getSessionHistoryChunk(anchorId, { before: 4, chunkSize: 1 }), null, '超出总数的导出边界应拒绝');

    // 3) F-04：已存在于 SQLite 的会话再次出现同名旧 JSON 时绝不覆写新数据，仅归档旧文件
    const stalePath = path.join(sessionsDir, `${steerId}.json`);
    fs.writeFileSync(stalePath, JSON.stringify({
      id: steerId,
      title: 'Stale Old Title',
      messages: [{ role: 'user', content: 'stale-msg' }],
    }));
    assert.equal(store.ensureSessionMigrated(steerId), false);
    assert.equal(store.getSessionMeta(steerId)?.title, 'Steer Order', '旧 JSON 不得覆盖 SQLite 已有新数据');
    assert.equal(store.loadSession(steerId)?.messages.length, 3);
    assert.equal(fs.existsSync(stalePath), false, '残留旧 JSON 应被归档移除');

    // 4) F-04：文件名与 payload.id 不一致时必须报错，不得污染其他会话
    const mismatchId = 'sess-mismatch-a';
    const mismatchPath = path.join(sessionsDir, `${mismatchId}.json`);
    fs.writeFileSync(mismatchPath, JSON.stringify({ id: steerId, title: 'Wrong ID', messages: [] }));
    assert.throws(() => store.ensureSessionMigrated(mismatchId), /mismatch/);
    fs.unlinkSync(mismatchPath);

    // 5) F-04 + F-07：删除未迁移旧会话时原地解析并直接删除，不在 _migrated-json 留明文副本，且过滤危险附件 ID
    const delId = 'sess-unmigrated-del';
    const delLegacyPath = path.join(sessionsDir, `${delId}.json`);
    fs.writeFileSync(delLegacyPath, JSON.stringify({
      id: delId,
      agent: 'claude',
      messages: [{
        role: 'user',
        content: 'secret',
        attachments: [{ id: 'att-safe-1' }, { id: '../escape' }, { id: 'bad/path' }],
      }],
    }));
    const delInfo = store.inspectSessionForDeletion(delId);
    assert.equal(delInfo.meta?.id, delId);
    assert.deepEqual(delInfo.attachmentIds, ['att-safe-1'], '非法路径附件 ID 必须被白名单过滤');
    assert.equal(store.deleteSession(delId), true);
    assert.equal(fs.existsSync(delLegacyPath), false);
    assert.equal(fs.existsSync(path.join(sessionsDir, '_migrated-json', `${delId}.json`)), false, '已删未迁移会话不得残留明文备份');

    // 6) F-03 + F-15：损坏遗留 JSON 在非严格列表扫描下节流防刷屏，但在 /clear 严格共享检查下必须报错中止
    const corruptId = 'sess-corrupt-1';
    const corruptPath = path.join(sessionsDir, `${corruptId}.json`);
    fs.writeFileSync(corruptPath, '{ broken json');
    const logsBefore = logs.length;
    store.listSessionMetas();
    const logsAfterFirst = logs.length;
    store.listSessionMetas();
    assert.equal(logsAfterFirst, logsBefore + 1, '首次遇坏文件应记录一次 ERROR');
    assert.equal(logs.length, logsAfterFirst, '坏文件未变化时后续列表扫描不得反复刷 ERROR 日志');
    await assert.rejects(
      inspectSharedHistory(sessionsDir, { id: steerId, messages: [] } as any, undefined, store),
      /读取会话引用失败/,
      '/clear 共享引用检查遇损坏遗留 JSON 必须显式抛错中止清理',
    );
    fs.unlinkSync(corruptPath);

    // 7) F-11：readOnly 模式可跨进程只读 SQLite 与未迁移旧 JSON，不写盘不归档且拒绝写操作
    const roLegacyId = 'sess-ro-legacy';
    const roLegacyPath = path.join(sessionsDir, `${roLegacyId}.json`);
    fs.writeFileSync(roLegacyPath, JSON.stringify({ id: roLegacyId, title: 'RO Legacy', messages: [{ role: 'user', content: 'hi' }] }));
    const roStore = createSessionSqliteStore({ sessionsDir, readOnly: true });
    try {
      assert.equal(roStore.getSessionMeta(steerId)?.title, 'Steer Order');
      assert.equal(roStore.getSessionMeta(roLegacyId)?.title, 'RO Legacy');
      assert.equal(fs.existsSync(roLegacyPath), true, '只读模式不得归档未迁移 JSON');
      assert.throws(() => roStore.deleteSession(steerId), /read-only/);
    } finally {
      roStore.close();
    }
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('设置版本与正文独立，模型和档位联动只升一次，旧回合收尾保留新设置', t => {
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-revision-'));
  const store = createSessionSqliteStore({ sessionsDir });
  t.after(() => { store.close(); fs.rmSync(sessionsDir, { recursive: true, force: true }); });
  const id = 'settings-revision';
  store.saveSession({ id, agent: 'opencode', model: 'a', reasoningEffort: 'high', messages: [] });
  const old = store.loadSession(id)!;
  const changed = store.loadSession(id)!;
  changed.model = 'b';
  changed.reasoningEffort = null;
  store.saveSession(changed);
  assert.equal(changed.settingsRevision, 1);
  store.updateSessionMeta(id, meta => { meta.permissionMode = 'plan'; });
  store.updateSessionMeta(id, meta => { meta.title = 'rename'; });
  old.messages.push({ role: 'user', content: 'late' });
  store.saveSession(old);
  const saved = store.loadSession(id)!;
  assert.equal(saved.settingsRevision, 2);
  assert.equal(saved.permissionMode, 'plan');
  assert.equal(saved.model, 'b');
  assert.equal(saved.reasoningEffort, null);
  assert.equal(saved.messages[0].content, 'late');
});
