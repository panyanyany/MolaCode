import assert from 'node:assert/strict';
import test from 'node:test';
import { projectMessageToolDetails } from '../../srv/session-tool-details';
import { extractToolInputSubtitle, isToolDetailRef } from '../../src/shared/tool-details';

Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null }, configurable: true });
Object.defineProperty(globalThis, 'location', { value: { protocol: 'http:', host: 'localhost' }, configurable: true });

test('分层扫描抗性缓存：后台 lossy 预览绝不淘汰 authoritative 工作集，且预览区优先保留列表顶部热门会话', async () => {
  const { sessionState } = await import('../../src/state');
  const { pruneSessionMemoryCache } = await import('../../src/session/session-cache-budget');
  const { SESSION_INITIAL_PRELOAD_LIMIT, SESSION_PREVIEW_CACHE_LIMIT } = await import('../../src/constants');

  const prevCache = sessionState.sessionCache;
  const prevSessions = sessionState.sessions;
  const prevCurrent = sessionState.currentSessionId;
  sessionState.sessionCache = new Map();
  sessionState.currentSessionId = 'active-current';

  try {
    // 1. 放入一个较早访问的 authoritative 权威会话。
    const authId = 'auth-hot-session';
    sessionState.sessionCache.set(authId, {
      snapshot: { sessionId: authId, messages: [], agent: 'codex' } as any,
      meta: null,
      version: 'v1',
      lastUsed: 1000,
      weight: 50_000,
      contentAuthority: 'authoritative',
    });

    // 2. 模拟 50 个会话列表（rank 0 最热，rank 49 最冷），冷门预览最后到达（lastUsed 更新更大）。
    const totalPreviews = SESSION_PREVIEW_CACHE_LIMIT + 18;
    const list: Array<{ id: string; updated: string }> = [];
    for (let i = 0; i < totalPreviews; i += 1) {
      const id = `preview-${i}`;
      list.push({ id, updated: `2026-12-15T12:${String(59 - i).padStart(2, '0')}:00.000Z` });
      sessionState.sessionCache.set(id, {
        snapshot: { sessionId: id, messages: [], agent: 'codex', projection: 'preview' } as any,
        meta: null,
        version: 'v1',
        // 故意让最冷的会话拥有最新的 lastUsed，模拟分批 preload 最后完成。
        lastUsed: 2000 + i * 100,
        weight: 3000,
        contentAuthority: 'lossy',
      });
    }
    sessionState.sessions = list as any;

    pruneSessionMemoryCache();

    // 权威会话必须纹丝不动。
    assert.equal(sessionState.sessionCache.has(authId), true);
    // 顶部 Top-20 最热会话常驻保护（即使它们的 lastUsed 最旧）。
    assert.equal(sessionState.sessionCache.has('preview-0'), true);
    assert.equal(sessionState.sessionCache.has(`preview-${SESSION_INITIAL_PRELOAD_LIMIT - 1}`), true);
    // 剩余 12 个意图 LRU 槽位保留最近访问/悬停的冷门会话（如 preview-49），淘汰中间较早访问的冷门会话（如 preview-20）。
    assert.equal(sessionState.sessionCache.has(`preview-${totalPreviews - 1}`), true);
    assert.equal(sessionState.sessionCache.has(`preview-${SESSION_INITIAL_PRELOAD_LIMIT}`), false);
    assert.equal(sessionState.sessionCache.size, SESSION_PREVIEW_CACHE_LIMIT + 1);
  } finally {
    sessionState.sessionCache = prevCache;
    sessionState.sessions = prevSessions;
    sessionState.currentSessionId = prevCurrent;
  }
});

test('projectMessageToolDetails 按字节阈值卸载重型工具并保留紧凑副标题，小工具保持内联', () => {
  const smallTool = {
    type: 'tool_call',
    id: 'small-1',
    name: 'Read',
    done: true,
    input: { file_path: 'src/a.ts' },
    result: 'ok',
  };
  const heavyTool = {
    type: 'tool_call',
    id: 'heavy-1',
    name: 'Bash',
    done: true,
    input: { command: 'pnpm test --filter cache' },
    result: 'x'.repeat(4096),
  };
  const askTool = {
    type: 'tool_call',
    id: 'ask-1',
    name: 'Run ask_question',
    done: true,
    input: { questions: [{ question: '选哪个？', options: ['A'.repeat(3000), 'B'] }] },
  };

  // 小消息不触发卸载。
  const smallMsg = {
    role: 'assistant',
    messageId: 'msg-small',
    toolCalls: [smallTool],
    segments: [smallTool],
  };
  const projectedSmall = projectMessageToolDetails(smallMsg, 'sess-1');
  assert.equal(projectedSmall, smallMsg);

  // 含重型工具（> 2 KB）时仅卸载重型工具，保留小工具与提问工具内联，并提取紧凑副标题。
  const mixedMsg = {
    role: 'assistant',
    messageId: 'msg-mixed',
    toolCalls: [smallTool, heavyTool, askTool],
    segments: [smallTool, heavyTool, askTool],
  };
  const projectedMixed = projectMessageToolDetails(mixedMsg, 'sess-1');
  assert.equal(projectedMixed.toolDetailsDeferred, true);
  assert.equal(isToolDetailRef(projectedMixed.toolCalls[0].detailRef), false);
  assert.equal(isToolDetailRef(projectedMixed.toolCalls[1].detailRef), true);
  assert.equal(projectedMixed.toolCalls[1].meta?.subtitle, 'pnpm test --filter cache');
  assert.equal(isToolDetailRef(projectedMixed.toolCalls[2].detailRef), false);
});

test('projectMessageToolDetails 在 SQLite JSON.parse 独立对象克隆下按 tool.id 计算净体积，不双倍误触发卸载', () => {
  // 10 条各 1 KB 的工具，净体积约 10 KB（< 16 KB），但 JSON.parse 后 toolCalls 与 segments 是独立对象引用（总串 ~20 KB）。
  const baseTools = Array.from({ length: 10 }, (_, i) => ({
    type: 'tool_call',
    id: `cloned-${i}`,
    name: 'Read',
    done: true,
    input: { file_path: `src/cloned-${i}.ts` },
    result: 'z'.repeat(1000),
  }));
  const parsedFromSqlite = JSON.parse(JSON.stringify({
    role: 'assistant',
    messageId: 'msg-sqlite-cloned',
    toolCalls: baseTools,
    segments: baseTools,
  }));
  // 确认两个数组中的确是不同 JS 对象引用。
  assert.notEqual(parsedFromSqlite.toolCalls[0], parsedFromSqlite.segments[0]);
  const projected = projectMessageToolDetails(parsedFromSqlite, 'sess-sqlite');
  assert.equal(projected, parsedFromSqlite);
});

test('extractToolInputSubtitle 跳过空字符串并统一支持 filePath/CommandLine/Path/description', () => {
  assert.equal(extractToolInputSubtitle({ command: '   ', filePath: 'src/shared/tool-details.ts' }), 'src/shared/tool-details.ts');
  assert.equal(extractToolInputSubtitle({ CommandLine: 'pnpm test' }), 'pnpm test');
  assert.equal(extractToolInputSubtitle({ Path: '/home/ubuntu/webcoding/AGENTS.md' }), '/home/ubuntu/webcoding/AGENTS.md');
  assert.equal(extractToolInputSubtitle({ description: '检查构建产物' }), '检查构建产物');
});

test('projectMessageToolDetails 在总载荷超过 16 KB（即使不足 128 条）时卸载整条消息的可延迟工具', () => {
  const tools = Array.from({ length: 20 }, (_, i) => ({
    type: 'tool_call',
    id: `t-${i}`,
    name: 'Read',
    done: true,
    input: { file_path: `src/file-${i}.ts` },
    result: 'y'.repeat(1200),
  }));
  const msg = {
    role: 'assistant',
    messageId: 'msg-total-heavy',
    toolCalls: tools,
    segments: tools,
  };
  const projected = projectMessageToolDetails(msg, 'sess-2');
  assert.equal(projected.toolDetailsDeferred, true);
  assert.equal(projected.toolCalls.every((t: any) => isToolDetailRef(t.detailRef)), true);
  assert.equal(projected.toolCalls[0].meta?.subtitle, 'src/file-0.ts');
});
