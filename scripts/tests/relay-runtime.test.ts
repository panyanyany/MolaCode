import test from "node:test";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { RELAY_FINGERPRINT } from "../../srv/relay-session-link";
import { setupRelayRuntime } from "../../srv/relay-runtime";
import { normalizeServerAgent } from "../../srv/agent-registry";
import { createEmptyRuntimeContexts } from "../../srv/runtime-contexts";

// 用真实适配器验证身份、参数与环境边界，不调用模型。
test("中转沙箱可发现，stdin 传正文，续接使用自己的会话 ID", () => {
  const saved: any[] = [],
    projected: any[] = [];
  const session = { cwd: "/tmp/relay project" };
  const adapter = setupRelayRuntime(
    {
      processEnv: {
        HOME: "/home/test",
        PATH: "/bin",
        CC_WEB_PASSWORD: "private",
      },
      getRuntimeSessionState: () => ({
        entry: {
          runtimeId: "00000000-0000-4000-8000-000000000001",
          runtimeFingerprint: RELAY_FINGERPRINT,
        },
        key: "relay:local",
      }),
      loadSession: () => session,
      saveSession: (s: any) => saved.push(s),
      setRuntimeSessionState: (_s: any, value: any, scope: any) =>
        saved.push({ value, scope }),
    },
    { processCodexEvent: (...args: any[]) => projected.push(args) },
  );
  assert.equal(normalizeServerAgent("relay"), "relay");
  assert.deepEqual(createEmptyRuntimeContexts().relay, {});
  const spec = adapter.buildRelaySpawnSpec(session, {
    inputText: "private prompt",
  });
  assert.equal(spec.parser, "relay");
  assert.equal(spec.command, "relay-sandbox");
  assert.ok(!spec.args.includes("private prompt"));
  assert.ok(!("CC_WEB_PASSWORD" in spec.env));
  assert.equal(
    JSON.parse(spec.inputText).sessionId,
    "00000000-0000-4000-8000-000000000001",
  );
  const entry: any = { agent: "relay" };
  adapter.processRelayEvent(
    entry,
    { type: "thread.started", thread_id: "native-codex" },
    "web-session",
  );
  assert.equal(saved.length, 0);
  adapter.processRelayEvent(
    entry,
    {
      type: "relay.session",
      sessionId: "00000000-0000-4000-8000-000000000002",
      version: 2,
    },
    "web-session",
  );
  assert.equal(
    saved[0].value.runtimeId,
    "00000000-0000-4000-8000-000000000002",
  );
  assert.equal(saved[0].scope.agent, "relay");
  adapter.processRelayEvent(
    entry,
    {
      type: "relay.event",
      event: {
        sessionId: "00000000-0000-4000-8000-000000000002",
        cursor: 1,
        type: "message",
        payload: {
          role: "assistant",
          text: "done",
          complete: true,
          messageId: "message1",
        },
      },
    },
    "web-session",
  );
  assert.equal(projected.length, 1);
  adapter.processRelayEvent(
    entry,
    { type: "relay.error", message: "failed" },
    "web-session",
  );
  assert.equal(entry.lastError, "failed");
  assert.throws(
    () => adapter.buildRelaySpawnSpec(session, { attachments: [{}] }),
    /附件/,
  );
  assert.throws(
    () => adapter.buildRelaySpawnSpec({ ...session, permissionMode: "plan" }),
    /Plan/,
  );
});

// 经过真实旧投影器验证网页文字消息，不以空壳 spy 代替协议检查。
test("中转沙箱原生消息经真实投影器生成网页 text_delta", () => {
  const require = createRequire(import.meta.url);
  const { createAgentRuntime } = require("../../lib/agent-runtime.js");
  const sent: any[] = [];
  const deps = { wsSend: (_ws: any, message: any) => sent.push(message) };
  const session = {};
  const adapter = setupRelayRuntime(
    { loadSession: () => session, saveSession: () => {} },
    createAgentRuntime(deps),
  );
  const entry: any = {
    agent: "relay",
    fullText: "",
    segments: [],
    relaySessionId: "00000000-0000-4000-8000-000000000002",
  };
  adapter.processRelayEvent(
    entry,
    {
      type: "relay.event",
      event: {
        sessionId: "00000000-0000-4000-8000-000000000002",
        cursor: 1,
        type: "message",
        payload: {
          messageId: "message-1",
          role: "assistant",
          text: "已完成检查",
          complete: true,
        },
      },
    },
    "web-session",
  );
  assert.equal(entry.fullText, "已完成检查");
  assert.equal(entry.segments[0].text, "已完成检查");
  assert.equal(sent[0].type, "text_delta");
  assert.equal(sent[0].sessionId, "web-session");
});

test("跨CLI轮次从持久游标续接，重复事件不重复投影", () => {
  const id = "00000000-0000-4000-8000-000000000003";
  const session: any = { cwd: "/tmp" };
  const projected: any[] = [];
  const adapter = setupRelayRuntime(
    {
      getRuntimeSessionState: () => ({
        entry: { runtimeId: id, runtimeFingerprint: RELAY_FINGERPRINT },
      }),
      loadSession: () => session,
      saveSession: () => {},
    },
    { processCodexEvent: (_entry: any, event: any) => projected.push(event) },
  );
  const entry: any = { relaySessionId: id };
  const event = {
    type: "relay.event",
    event: {
      sessionId: id,
      cursor: 7,
      type: "message",
      payload: {
        role: "assistant",
        messageId: "m7",
        text: "one",
        complete: true,
      },
    },
  };
  adapter.processRelayEvent(entry, event, "web");
  adapter.processRelayEvent(entry, event, "web");
  assert.equal(projected.length, 1);
  const payload = JSON.parse(
    adapter.buildRelaySpawnSpec(session, { inputText: "next" }).inputText,
  );
  assert.equal(payload.after, 7);
  assert.equal(payload.sessionId, id);
});

test("只读打开后新开发轮不重入旧助手或工具，未完成delta仍可续完", async () => {
  const { importRelayReadHistory } =
    await import("../../srv/relay-session-history");
  const { createAgentRuntime } = createRequire(import.meta.url)(
    "../../lib/agent-runtime.js",
  );
  const runtime = createAgentRuntime({ wsSend: () => {} });
  const id = "00000000-0000-4000-8000-000000000004";
  const session: any = { id: "web", messages: [] };
  const message = (
    cursor: number,
    text: string,
    complete: boolean,
    messageId = "old",
  ) => ({
    sessionId: id,
    cursor,
    timestamp: "2026-11-07T00:00:00.000Z",
    type: "message",
    payload: { role: "assistant", text, complete, messageId },
  });
  const old = [
    message(1, "old", false),
    message(2, "old answer", true),
    {
      sessionId: id,
      cursor: 3,
      type: "tool",
      timestamp: "2026-11-07T00:00:00.000Z",
      payload: {
        callId: "old-tool",
        name: "pwd",
        phase: "completed",
        text: "/workspace",
      },
    },
  ];
  importRelayReadHistory(session, id, old, (entry: any, e: any) =>
    runtime.processCodexEvent(entry, e, "web"),
  );
  const adapter = setupRelayRuntime(
    { loadSession: () => session, saveSession: () => {} },
    runtime,
  );
  const entry: any = {
    relaySessionId: id,
    fullText: "",
    segments: [],
    toolCalls: [],
  };
  for (const event of [
    ...old,
    message(4, "new", false, "new"),
    message(5, "new answer", true, "new"),
  ])
    adapter.processRelayEvent(entry, { type: "relay.event", event }, "web");
  adapter.processRelayEvent(
    entry,
    { type: "relay.event", event: message(5, "new answer", true, "new") },
    "web",
  );
  assert.equal(entry.fullText, "new answer");
  assert.equal(entry.toolCalls.length, 0);
  const partial: any = { id: "partial", messages: [] };
  importRelayReadHistory(
    partial,
    id,
    [message(1, "par", false)],
    (e: any, v: any) => runtime.processCodexEvent(e, v, "partial"),
  );
  const partialAdapter = setupRelayRuntime(
    { loadSession: () => partial, saveSession: () => {} },
    runtime,
  );
  const fresh: any = {
    relaySessionId: id,
    fullText: "",
    segments: [],
    toolCalls: [],
  };
  for (const event of [
    message(1, "par", false),
    message(2, "partial answer", true),
  ])
    partialAdapter.processRelayEvent(
      fresh,
      { type: "relay.event", event },
      "partial",
    );
  assert.equal(fresh.fullText, "partial answer");
});

test("live增量与只读刷新交错时全部语义只有一个写入者", async () => {
  const { importRelayReadHistory, relayReadEventImported } =
    await import("../../srv/relay-session-history");
  const { createAgentRuntime } = createRequire(import.meta.url)(
    "../../lib/agent-runtime.js",
  );
  const runtime = createAgentRuntime({ wsSend: () => {} });
  const id = "00000000-0000-4000-8000-000000000005",
    session: any = { id: "web", messages: [] };
  const adapter = setupRelayRuntime(
      { loadSession: () => session, saveSession: () => {} },
      runtime,
    ),
    entry: any = {
      relaySessionId: id,
      fullText: "",
      segments: [],
      toolCalls: [],
    };
  const message = (cursor: number, text: string, complete: boolean) => ({
    sessionId: id,
    cursor,
    timestamp: "2026-11-07T00:00:00.000Z",
    type: "message",
    payload: { role: "assistant", text, complete, messageId: "a1" },
  });
  const delta = message(1, "par", false),
    complete = message(3, "partial answer", true);
  adapter.processRelayEvent(
    entry,
    { type: "relay.event", event: delta },
    "web",
  );
  const user = {
    ...message(2, "question", true),
    payload: { role: "user", text: "question", complete: true },
  };
  importRelayReadHistory(
    session,
    id,
    [delta, user, complete],
    (e: any, v: any) => runtime.processCodexEvent(e, v, "web"),
    { live: true },
  );
  assert.equal(session.messages.length, 0);
  assert.equal(relayReadEventImported(session, id, 3), false);
  assert.equal(session.relayReadHistoryCursors?.[id], undefined);
  adapter.processRelayEvent(entry, { type: "relay.event", event: user }, "web");
  adapter.processRelayEvent(
    entry,
    { type: "relay.event", event: complete },
    "web",
  );
  assert.equal(entry.fullText, "partial answer");
  assert.equal(
    session.messages.filter((m: any) => m.role === "assistant").length,
    0,
  );
});

test("live尚未绑定网页自有输入时只读刷新不重复写入用户消息", async () => {
  const { importRelayReadHistory } =
    await import("../../srv/relay-session-history");
  const { createAgentRuntime } = createRequire(import.meta.url)(
    "../../lib/agent-runtime.js",
  );
  const runtime = createAgentRuntime({ wsSend: () => {} });
  const id = "00000000-0000-4000-8000-000000000006",
    session: any = {
      id: "web",
      cwd: process.cwd(),
      messages: [
        {
          messageId: "web-own-exact",
          role: "user",
          content: "question",
          timestamp: new Date().toISOString(),
        },
      ],
    };
  const adapter = setupRelayRuntime(
    { loadSession: () => session, saveSession: () => {} },
    runtime,
  );
  adapter.buildRelaySpawnSpec(session, { inputText: "question" });
  const user = {
    sessionId: id,
    cursor: 1,
    timestamp: new Date().toISOString(),
    type: "message",
    payload: { role: "user", text: "question", complete: true },
  };
  importRelayReadHistory(
    session,
    id,
    [user],
    (e: any, v: any) => runtime.processCodexEvent(e, v, "web"),
    { live: true },
  );
  assert.equal(session.messages.length, 1);
  assert.equal(session.relayHistoryCursors?.[id], undefined);
  adapter.processRelayEvent(
    { relaySessionId: id, fullText: "", segments: [], toolCalls: [] },
    { type: "relay.event", event: user },
    "web",
  );
  assert.equal(session.messages.length, 1);
  assert.equal(session.messages[0].messageId, "web-own-exact");
  assert.equal(session.messages[0].relayMessageKey, `${id}:cursor-1`);
});

// 只读命令不是模型回复，也不凭回执中的可选编号创建正式映射。
test('统一命令通过原CLI，readonly无正式身份仍显示系统结果', () => {
  const notices: any[] = [], bindings: any[] = [], projections: any[] = [];
  const adapter = setupRelayRuntime({processEnv: {}, loadSession: () => ({}),
    setRuntimeSessionState: (...args: any[]) => bindings.push(args), saveSession() {},
    wsSend: (_ws: any, value: any) => notices.push(value)},
    {processCodexEvent: (...args: any[]) => projections.push(args)});
  assert.deepEqual(JSON.parse(adapter.buildRelaySpawnSpec({}, {inputText: '/skills'}).inputText), {prompt: '/skills'});
  assert.deepEqual(JSON.parse(adapter.buildRelaySpawnSpec({}, {command: 'skills'}).inputText), {command: 'skills'});
  const message = {type: 'message', prompt: '继续检查'};
  assert.deepEqual(JSON.parse(adapter.buildRelaySpawnSpec({}, {request: message}).inputText), {request: message});
  const request = {type: 'skill', name: 'review', args: 'src'};
  assert.deepEqual(JSON.parse(adapter.buildRelaySpawnSpec({}, {request}).inputText), {request});
  const entry: any = {ws: {}};
  adapter.processRelayEvent(entry, {type: 'relay.readonly', command: 'skills', result: {supported: false}}, 'web');
  assert.equal(notices[0].type, 'system_message');
  assert.match(notices[0].message, /skills.*supported/s);
  assert.equal(notices[0].sessionId, 'web');
  assert.equal(entry.relaySessionId, undefined);
  assert.equal(bindings.length, 0);
  assert.equal(projections.length, 0);
  adapter.processRelayEvent(entry, {type: 'relay.error', phase: 'prepare', message: 'failed'}, 'web');
  assert.equal(entry.lastErrorPhase, 'prepare');
  assert.match(entry.lastError, /prepare.*failed/);
});

test('正式身份只由可靠session事件绑定，重复冲突不覆盖现有上下文', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const bindings: any[] = [];
  const adapter = setupRelayRuntime({loadSession: () => ({}), saveSession() {},
    setRuntimeSessionState: (...args: any[]) => bindings.push(args)}, {});
  const entry: any = {};
  adapter.processRelayEvent(entry, {type: 'relay.readonly', command: 'status', sessionId: id, result: {}}, 'web');
  assert.equal(bindings.length, 0);
  adapter.processRelayEvent(entry, {type: 'relay.session', version: 2, sessionId: id}, 'web');
  adapter.processRelayEvent(entry, {type: 'relay.error', phase: 'prepare', message: 'failed'}, 'web');
  assert.equal(entry.relaySessionId, id);
  assert.throws(() => adapter.processRelayEvent(entry, {type: 'relay.session', version: 2,
    sessionId: '00000000-0000-4000-8000-000000000002'}, 'web'), /身份/);
  assert.equal(bindings.length, 1);
});
