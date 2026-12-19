import test from "node:test";
import assert from "node:assert/strict";
import { setupRelaySessionActions } from "../../srv/relay-session-actions";
import { RELAY_FINGERPRINT } from "../../srv/relay-session-link";
const id = "00000000-0000-4000-8000-000000000001";
test("打开必须同项目，认证动作只调用CLI并回显requestId", async () => {
  const sent: any[] = [];
  const calls: any[] = [];
  const session: any = { id: "web", agent: "relay", cwd: process.cwd() };
  const actions = setupRelaySessionActions({
    loadSession: () => session,
    saveSession: () => {},
    setRuntimeSessionState: (_s: any, value: any) => {
      session.runtime = value;
    },
    getRuntimeSessionState: () => ({ entry: session.runtime }),
    wsSend: (_ws: any, v: any) => sent.push(v),
    run: async (args: any) => {
      calls.push(args);
      return { session: { id, version: 2, cwd: process.cwd() } };
    },
  });
  await actions.handleRelaySessionAction(
    {},
    { sessionId: "web", action: "open", relaySessionId: id, requestId: id },
  );
  assert.equal(session.runtime.runtimeId, id);
  assert.equal(session.runtime.runtimeFingerprint, RELAY_FINGERPRINT);
  assert.equal(sent[0].requestId, id);
  await actions.handleRelaySessionAction(
    {},
    { sessionId: "web", action: "stop" },
  );
  assert.deepEqual(calls.at(-1), ["session-stop", id, "--json"]);
  assert.equal(sent[1].type, "relay_session_result");
});
test("跨项目和未配置v2拒绝，不执行review模型", async () => {
  const sent: any[] = [];
  const session = { agent: "relay", cwd: process.cwd() };
  let reviews = 0;
  const actions = setupRelaySessionActions({
    loadSession: () => session,
    saveSession: () => {},
    wsSend: (_w: any, m: any) => sent.push(m),
    getRuntimeSessionState: () => ({
      entry: { runtimeId: id, runtimeFingerprint: "old" },
    }),
    run: async (args: any) => {
      if (args[0] === "review") reviews++;
      return { session: { cwd: "/tmp" } };
    },
  });
  await actions.handleRelaySessionAction(
    {},
    { sessionId: "web", action: "open", relaySessionId: id },
  );
  await actions.handleRelaySessionAction(
    {},
    { sessionId: "web", action: "review" },
  );
  assert.equal(sent[0].type, "relay_session_error");
  assert.equal(sent[1].type, "relay_session_error");
  assert.equal(reviews, 0);
});

test("CLI退出1的未完成审查仍返回结构化报告", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { runRelaySessionCli } =
    await import("../../srv/relay-session-actions");
  const dir = await mkdtemp(join(tmpdir(), "relay-cli-"));
  try {
    const entry = join(dir, "cli.cjs");
    await writeFile(
      entry,
      "console.log(JSON.stringify({record:{execution:{status:'incomplete'}},summary:'审查未完成'}));process.exitCode=1",
    );
    const result = await runRelaySessionCli(
      ["review", id, "--json"],
      dir,
      5000,
      { RELAY_SANDBOX_ENTRY: entry, PATH: process.env.PATH },
    );
    assert.equal(result.record.execution.status, "incomplete");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("审查和固定证据补审使用同一CLI且长超时，events只导入历史", async () => {
  const sent: any[] = [];
  const calls: any[] = [];
  let imported = 0;
  const session: any = { agent: "relay", cwd: process.cwd() };
  const actions = setupRelaySessionActions({
    loadSession: () => session,
    saveSession: () => {},
    getRuntimeSessionState: () => ({
      entry: { runtimeId: id, runtimeFingerprint: RELAY_FINGERPRINT },
    }),
    wsSend: (_w: any, m: any) => sent.push(m),
    run: async (...args: any[]) => {
      calls.push(args);
      return { events: [] };
    },
    importHistory: async () => {
      imported++;
    },
  });
  await actions.handleRelaySessionAction(
    {},
    { sessionId: "web", action: "review" },
  );
  await actions.handleRelaySessionAction(
    {},
    { sessionId: "web", action: "retry", evidenceId: id },
  );
  await actions.handleRelaySessionAction(
    {},
    { sessionId: "web", action: "events" },
  );
  assert.deepEqual(calls[0][0], ["review", id, "--json"]);
  assert.equal(calls[0][2], 0);
  assert.deepEqual(calls[1][0], ["review", id, "--json", "--evidence", id]);
  assert.equal(imported, 1);
  assert.equal(sent.length, 3);
});

test("停止动作使用180秒预算", async () => {
  const calls: any[] = [];
  const actions = setupRelaySessionActions({
    loadSession: () => ({ agent: "relay", cwd: process.cwd() }),
    getRuntimeSessionState: () => ({
      entry: { runtimeId: id, runtimeFingerprint: RELAY_FINGERPRINT },
    }),
    wsSend: () => {},
    run: async (...args: any[]) => {
      calls.push(args);
      return { stopped: true };
    },
  });
  await actions.handleRelaySessionAction(
    {},
    { sessionId: "web", action: "stop" },
  );
  assert.equal(calls[0][2], 180000);
});

test("停止菜单绑定运行中的原生会话身份并标记用户意图", async () => {
  const sent: any[] = [];
  const active: any = { agent: "relay", relaySessionId: id };
  const calls: any[] = [];
  const actions = setupRelaySessionActions({
    loadSession: () => ({ agent: "relay", cwd: process.cwd() }),
    activeProcesses: new Map([["web", active]]),
    getRuntimeSessionState: () => ({ entry: { runtimeId: id, runtimeFingerprint: RELAY_FINGERPRINT } }),
    wsSend: (_ws: any, message: any) => sent.push(message),
    run: async (...args: any[]) => { calls.push(args); assert.equal(active.userAbortRequested, true); return { stopped: true }; },
  });
  await actions.handleRelaySessionAction({}, { sessionId: "web", action: "stop" });
  assert.equal(calls.length, 1);
  assert.equal(active.userAbortRequested, true);
  active.relaySessionId = "another";
  await actions.handleRelaySessionAction({}, { sessionId: "web", action: "stop" });
  assert.equal(calls.length, 1);
  assert.equal(sent.at(-1).type, "relay_session_error");
});

test("停止菜单CLI失败时回滚本次用户停止标记", async () => {
  const active: any = { agent: "relay", relaySessionId: id };
  const actions = setupRelaySessionActions({
    loadSession: () => ({ agent: "relay", cwd: process.cwd() }),
    activeProcesses: new Map([["web", active]]),
    getRuntimeSessionState: () => ({ entry: { runtimeId: id, runtimeFingerprint: RELAY_FINGERPRINT } }),
    wsSend: () => {},
    run: async () => { throw new Error("stop rejected"); },
  });
  await actions.handleRelaySessionAction({}, { sessionId: "web", action: "stop" });
  assert.equal(active.userAbortRequested, false);
});

test("打开和刷新只读导入用户与助手，不调用开发模型", async () => {
  const { importRelayReadHistory } =
    await import("../../srv/relay-session-history");
  const { createRequire } = await import("node:module");
  const { createAgentRuntime } = createRequire(import.meta.url)(
    "../../lib/agent-runtime.js",
  );
  const runtime = createAgentRuntime({ wsSend: () => {} });
  const session: any = {
    id: "web",
    agent: "relay",
    cwd: process.cwd(),
    messages: [],
  };
  let mapping: any;
  const calls: string[] = [];
  const events = [
    {
      sessionId: id,
      cursor: 1,
      timestamp: "2026-11-07T00:00:01.000Z",
      type: "message",
      payload: { role: "user", text: "question", complete: true },
    },
    {
      sessionId: id,
      cursor: 2,
      timestamp: "2026-11-07T00:00:02.000Z",
      type: "message",
      payload: {
        role: "assistant",
        text: "answer",
        complete: true,
        messageId: "a1",
      },
    },
  ];
  const actions = setupRelaySessionActions({
    loadSession: () => session,
    saveSession: () => {},
    setRuntimeSessionState: (_s: any, value: any) => {
      mapping = value;
    },
    getRuntimeSessionState: () => ({ entry: mapping }),
    wsSend: () => {},
    run: async (args: any) => {
      calls.push(args[0]);
      if (args[0] === "session-status")
        return { session: { id, version: 2, cwd: process.cwd() } };
      assert.equal(args[0], "session-events");
      return { events };
    },
    importHistory: (s: any, rid: string, data: any[]) =>
      importRelayReadHistory(s, rid, data, (entry: any, e: any) =>
        runtime.processCodexEvent(entry, e, "web"),
      ),
  });
  await actions.handleRelaySessionAction(
    {},
    { sessionId: "web", action: "open", relaySessionId: id },
  );
  await actions.handleRelaySessionAction(
    {},
    { sessionId: "web", action: "events" },
  );
  assert.deepEqual(
    session.messages.map((m: any) => m.role),
    ["user", "assistant"],
  );
  assert.equal(session.messages[1].content, "answer");
  assert.deepEqual(calls, [
    "session-status",
    "session-events",
    "session-events",
  ]);
});
