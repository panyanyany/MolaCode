import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { scanCodexUsageIndex } from '../../srv/model-usage-codex';
import { emptyUsageAgentIndex, selectIndexedUsage } from '../../srv/model-usage-index';
import type { UsageIndex } from '../../srv/model-usage-index';

function usage(roots: string[], home: string) {
  const index: UsageIndex = { checkedAt: 0, errors: [], codex: scanCodexUsageIndex(roots, home), agy: emptyUsageAgentIndex() };
  return selectIndexedUsage(index, { codex: roots, agy: [] });
}

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-usage-codex-'));
  const sessions = path.join(home, 'sessions', '2026', '12', '17');
  fs.mkdirSync(sessions, { recursive: true });
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL,
      agent_nickname TEXT, agent_role TEXT, title TEXT, first_user_message TEXT
    );
    CREATE TABLE thread_spawn_edges (
      parent_thread_id TEXT NOT NULL, child_thread_id TEXT NOT NULL,
      PRIMARY KEY(parent_thread_id, child_thread_id)
    );
  `);
  return { home, sessions, db, close: () => { db.close(); fs.rmSync(home, { recursive: true, force: true }); } };
}

function appendRecord(file: string, record: unknown): void {
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
}

function context(model: string) {
  return { type: 'turn_context', payload: { model } };
}

function tokens(input: number, cached: number, output: number, reasoning: number) {
  return {
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: {
        input_tokens: input,
        cached_input_tokens: cached,
        output_tokens: output,
        reasoning_output_tokens: reasoning,
      } },
    },
  };
}

function addThread(f: ReturnType<typeof fixture>, id: string, nickname = '', role = '', filename = `${id}.jsonl`): string {
  const file = path.join(f.sessions, `rollout-2026-12-17T00-00-00-${filename}`);
  fs.writeFileSync(file, '');
  f.db.prepare('INSERT INTO threads (id, rollout_path, agent_nickname, agent_role, title, first_user_message) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, file, nickname, role, '标题中的敏感正文', '绝不应该返回的消息内容');
  return file;
}

test('Codex 用量按模型累计快照去重，并递归读取子代理及增量缓存刷新', () => {
  const f = fixture();
  try {
    const parent = addThread(f, 'thread-main');
    const child = addThread(f, 'thread-child', '检索子代理', 'worker');
    f.db.prepare('INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id) VALUES (?, ?)').run('thread-main', 'thread-child');

    // 超大正文行不应参与 JSON 解析，也不能阻断后续 token_count。
    fs.appendFileSync(parent, `${JSON.stringify({ type: 'response_item', payload: { content: 'x'.repeat(300_000) } })}\n`);
    appendRecord(parent, context('gpt-main'));
    appendRecord(parent, tokens(100, 20, 10, 4));
    appendRecord(parent, tokens(100, 20, 10, 4)); // 同一累计快照不能重复入账。
    appendRecord(parent, context('gpt-next'));
    appendRecord(parent, tokens(140, 30, 20, 8));
    appendRecord(child, context('gpt-child'));
    appendRecord(child, tokens(12, 2, 7, 3));

    const first = usage(['thread-main'], f.home);
    assert.equal(first.missing, 0);
    assert.deepEqual(first.rows, [
      { agent: 'codex', id: 'thread-main', name: '主代理', role: 'main', model: 'gpt-main', input: 80, cached: 20, output: 10, reasoning: 4 },
      { agent: 'codex', id: 'thread-main', name: '主代理', role: 'main', model: 'gpt-next', input: 30, cached: 10, output: 10, reasoning: 4 },
      { agent: 'codex', id: 'thread-child', name: '检索子代理', role: 'child', model: 'gpt-child', input: 10, cached: 2, output: 7, reasoning: 3 },
    ]);
    assert.equal(JSON.stringify(first).includes('敏感正文'), false);
    assert.equal(JSON.stringify(first).includes('绝不应该返回'), false);

    // 复读未变化文件应命中内存缓存；追加新快照只计算其增量。
    assert.deepEqual(usage(['thread-main'], f.home), first);
    appendRecord(parent, tokens(160, 35, 27, 11));
    const refreshed = usage(['thread-main'], f.home);
    const nextModel = refreshed.rows.find(row => row.id === 'thread-main' && row.model === 'gpt-next');
    assert.deepEqual(nextModel && { input: nextModel.input, cached: nextModel.cached, output: nextModel.output, reasoning: nextModel.reasoning }, {
      input: 45, cached: 15, output: 17, reasoning: 7,
    });
  } finally {
    f.close();
  }
});

test('缺少线程或有效 token_count 统计时计入 missing', () => {
  const f = fixture();
  try {
    const noStats = addThread(f, 'thread-no-stats');
    appendRecord(noStats, { type: 'response_item', payload: { type: 'message', role: 'assistant', content: 'ignore' } });
    const result = usage(['thread-no-stats', 'thread-absent'], f.home);
    assert.deepEqual({ rows: result.rows, missing: result.missing }, { rows: [], missing: 2 });
  } finally {
    f.close();
  }
});

test('缺少 Codex 必需表时是渠道错误而非空成功索引', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-usage-codex-schema-'));
  try {
    const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
    db.close();
    assert.throws(() => scanCodexUsageIndex(['thread-main'], home), /schema unavailable/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
