import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { scanAgyUsageIndex } from '../../srv/model-usage-agy';
import { emptyUsageAgentIndex, selectIndexedUsage } from '../../srv/model-usage-index';
import type { UsageIndex } from '../../srv/model-usage-index';

const ROOT = '11111111-1111-4111-8111-111111111111';
const CHILD = '22222222-2222-4222-8222-222222222222';
const GRANDCHILD = '33333333-3333-4333-8333-333333333333';

function usage(roots: string[], home: string) {
  const index: UsageIndex = { checkedAt: 0, errors: [], codex: emptyUsageAgentIndex(), agy: scanAgyUsageIndex(roots, home) };
  return selectIndexedUsage(index, { codex: [], agy: roots });
}

function fixture(withIndex = true) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-usage-agy-'));
  const conversations = path.join(home, 'conversations');
  fs.mkdirSync(conversations, { recursive: true });
  if (withIndex) {
    const index = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
    index.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, parent_conversation_id TEXT)');
    index.close();
  }
  return { home, conversations, close: () => fs.rmSync(home, { recursive: true, force: true }) };
}

/** 生成 chat_model.usage protobuf；各计数均按原生字段编号写入。 */
function usageRecord(model: string, display: string, values: { input?: number; cached?: number; output?: number; reasoning?: number }) {
  const usage = new BinaryWriter();
  for (const [field, value] of [[2, values.input ?? 0], [3, values.output ?? 0], [5, values.cached ?? 0], [9, values.reasoning ?? 0]] as const) {
    usage.tag(field, WireType.Varint).uint64(BigInt(value));
  }
  const chat = new BinaryWriter();
  chat.tag(4, WireType.LengthDelimited).bytes(usage.finish());
  chat.tag(19, WireType.LengthDelimited).string(model);
  chat.tag(21, WireType.LengthDelimited).string(display);
  const generator = new BinaryWriter();
  generator.tag(1, WireType.LengthDelimited).bytes(chat.finish());
  return generator.finish();
}

function invalidRecord() {
  // 缺少 required usage 结构的无效行，供 partial 读取场景覆盖。
  const chat = new BinaryWriter();
  chat.tag(19, WireType.LengthDelimited).string('ignored');
  const generator = new BinaryWriter();
  generator.tag(1, WireType.LengthDelimited).bytes(chat.finish());
  return generator.finish();
}

function openConversation(f: ReturnType<typeof fixture>, id: string) {
  const file = path.join(f.conversations, `${id}.db`);
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE gen_metadata (data BLOB)');
  return { file, db, add: (data: Uint8Array) => db.prepare('INSERT INTO gen_metadata(data) VALUES (?)').run(data) };
}

function addEdges(home: string, edges: Array<[string, string]>) {
  const db = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
  try {
    const insert = db.prepare('INSERT INTO conversation_summaries(conversation_id, parent_conversation_id) VALUES (?, ?)');
    for (const [child, parent] of edges) insert.run(child, parent);
  } finally { db.close(); }
}

test('解析 input 不含缓存，output 包含 reasoning，并合并强度但区分模型', () => {
  const f = fixture();
  const conversation = openConversation(f, ROOT);
  try {
    conversation.add(usageRecord('model-a', 'Model A (low)', { input: 100, cached: 30, output: 20, reasoning: 8 }));
    conversation.add(usageRecord('model-a', 'Model A (high)', { input: 150, cached: 50, output: 35, reasoning: 15 }));
    conversation.add(usageRecord('model-b', 'Model B (xhigh)', { input: 12, cached: 2, output: 11, reasoning: 7 }));
    const result = usage([ROOT], f.home);
    assert.equal(result.missing, 0);
    assert.deepEqual(result.rows, [
      { agent: 'agy', id: ROOT, name: '主代理', role: 'main', model: 'Model A', input: 250, cached: 80, output: 55, reasoning: 23 },
      { agent: 'agy', id: ROOT, name: '主代理', role: 'main', model: 'Model B', input: 12, cached: 2, output: 11, reasoning: 7 },
    ]);
    assert.equal(result.rows[0].input, 250, 'input 不减缓存；cached 独立记录');
    assert.equal(result.rows[0].output, 55, 'output 已含 reasoning，不应再相加');
  } finally {
    conversation.db.close();
    f.close();
  }
});

test('递归纳入子代理且重复索引边与循环边只统计一次', () => {
  const f = fixture();
  const root = openConversation(f, ROOT);
  const child = openConversation(f, CHILD);
  const grandchild = openConversation(f, GRANDCHILD);
  try {
    root.add(usageRecord('root-model', 'Root', { input: 1, output: 1 }));
    child.add(usageRecord('child-model', 'Child', { input: 2, output: 2 }));
    grandchild.add(usageRecord('grand-model', 'Grand', { input: 3, output: 3 }));
    addEdges(f.home, [[CHILD, ROOT], [CHILD, ROOT], [GRANDCHILD, CHILD], [ROOT, GRANDCHILD]]);

    const result = usage([ROOT], f.home);
    assert.equal(result.missing, 0);
    assert.deepEqual(result.rows.map(row => [row.id, row.role, row.model]), [
      [ROOT, 'main', 'Root'],
      [CHILD, 'child', 'Child'],
      [GRANDCHILD, 'child', 'Grand'],
    ]);
  } finally {
    root.db.close(); child.db.close(); grandchild.db.close(); f.close();
  }
});

test('索引缺失时仍读取已知根会话并报告索引错误', () => {
  const f = fixture(false);
  const conversation = openConversation(f, ROOT);
  try {
    conversation.add(usageRecord('model', 'Model', { input: 5, output: 4 }));
    const result = usage([ROOT], f.home);
    assert.equal(result.missing, 0);
    assert.match(result.errors.join(' '), /索引不可用/);
    assert.equal(result.rows[0].model, 'Model');
  } finally { conversation.db.close(); f.close(); }
});

test('部分坏行保留可解析用量并标记 missing', () => {
  const f = fixture();
  const conversation = openConversation(f, ROOT);
  try {
    conversation.add(usageRecord('model', 'Model', { input: 8, cached: 3, output: 6, reasoning: 2 }));
    conversation.add(invalidRecord());
    const result = usage([ROOT], f.home);
    assert.equal(result.missing, 1);
    assert.deepEqual(result.rows, [
      { agent: 'agy', id: ROOT, name: '主代理', role: 'main', model: 'Model', input: 8, cached: 3, output: 6, reasoning: 2 },
    ]);
  } finally { conversation.db.close(); f.close(); }
});

test('重复读取稳定复用统计结果', () => {
  const f = fixture();
  const conversation = openConversation(f, ROOT);
  try {
    conversation.add(usageRecord('model', 'Model', { input: 9, output: 4 }));
    const first = usage([ROOT], f.home);
    const second = usage([ROOT], f.home);
    assert.deepEqual(second, first);
  } finally { conversation.db.close(); f.close(); }
});

test('WAL 追加记录后版本变化会刷新用量缓存', () => {
  const f = fixture();
  const conversation = openConversation(f, ROOT);
  try {
    conversation.db.exec('PRAGMA journal_mode=WAL');
    conversation.add(usageRecord('model', 'Model', { input: 10, cached: 2, output: 5, reasoning: 1 }));
    const first = usage([ROOT], f.home);
    assert.equal(first.rows[0].input, 10);

    conversation.add(usageRecord('model', 'Model', { input: 4, cached: 1, output: 3, reasoning: 2 }));
    const refreshed = usage([ROOT], f.home);
    assert.deepEqual(refreshed.rows[0], {
      agent: 'agy', id: ROOT, name: '主代理', role: 'main', model: 'Model',
      input: 14, cached: 3, output: 8, reasoning: 3,
    });
  } finally { conversation.db.close(); f.close(); }
});
