import test from "node:test";
import assert from "node:assert/strict";
import { importRelayUserHistory } from "../../srv/relay-session-history";
const event = (cursor: number, text = "same") => ({
  sessionId: "relay-id",
  cursor,
  timestamp: `2026-11-07T00:00:0${cursor}.000Z`,
  type: "message",
  payload: { role: "user", text, complete: true },
});
test("终端同文不同游标分别保留，重复重放不重复写入", () => {
  const session: any = { messages: [] };
  importRelayUserHistory(session, "relay-id", [event(1), event(2)]);
  importRelayUserHistory(session, "relay-id", [event(1), event(2)]);
  assert.equal(session.messages.length, 2);
  assert.notEqual(session.messages[0].messageId, session.messages[1].messageId);
});
test("只消耗当前网页准确messageID一次，不泛匹配旧同文历史", () => {
  const session: any = {
    messages: [
      {
        messageId: "web-own",
        role: "user",
        content: "same",
        timestamp: "2026-11-07T00:00:02.000Z",
      },
    ],
  };
  const pending = {
    messageId: "web-own",
    text: "same",
    sentAt: "2026-11-07T00:00:02.000Z",
  };
  importRelayUserHistory(
    session,
    "relay-id",
    [event(1), event(2), event(3)],
    pending,
  );
  assert.equal(session.messages.length, 3);
  assert.equal(
    session.messages.find((m: any) => m.messageId === "web-own")
      .relayMessageKey,
    "relay-id:cursor-2",
  );
});

test("只读打开导入用户、完整助手与工具，重复刷新不追加，不调用模型", async () => {
  const { createRequire } = await import("node:module");
  const { importRelayReadHistory } =
    await import("../../srv/relay-session-history");
  const { createAgentRuntime } = createRequire(import.meta.url)(
    "../../lib/agent-runtime.js",
  );
  const runtime = createAgentRuntime({ wsSend: () => {} });
  const session: any = { id: "web", messages: [] };
  const events = [
    event(1),
    {
      ...event(2),
      payload: {
        role: "assistant",
        text: "answer",
        complete: true,
        messageId: "a1",
      },
    },
    {
      ...event(3),
      type: "tool",
      payload: {
        callId: "t1",
        name: "pwd",
        phase: "completed",
        text: "/workspace",
      },
    },
  ];
  importRelayReadHistory(
    session,
    "relay-id",
    events,
    (entry: any, projection: any) =>
      runtime.processCodexEvent(entry, projection, "web"),
  );
  assert.deepEqual(
    session.messages.map((m: any) => m.role),
    ["user", "assistant", "assistant"],
  );
  assert.equal(session.messages[1].content, "answer");
  assert.equal(session.messages[2].toolCalls[0].id, "t1");
  importRelayReadHistory(
    session,
    "relay-id",
    events,
    (entry: any, projection: any) =>
      runtime.processCodexEvent(entry, projection, "web"),
  );
  assert.equal(session.messages.length, 3);
});
