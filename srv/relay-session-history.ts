import { createMessageId } from "./message-identity";
import { projectRelayEvent } from "./relay-session-link";
// 原生用户消息使用稳定原生ID或事件游标去重，不按正文合并历史。
export function importRelayUserHistory(
  session: any,
  id: string,
  events: any[],
  pending?: {
    messageId: string;
    text: string;
    sentAt: string;
    consumed?: boolean;
  },
) {
  let cursor = session.relayHistoryCursors?.[id] ?? 0;
  let changed = false;
  session.messages ??= [];
  for (const event of events) {
    if (event.sessionId !== id || !Number.isSafeInteger(event.cursor))
      throw new Error("中转沙箱历史事件身份无效");
    if (event.cursor <= cursor) continue;
    if (
      event.type === "message" &&
      event.payload.role === "user" &&
      event.payload.complete
    ) {
      const nativeKey = event.payload.messageId || `cursor-${event.cursor}`;
      const key = `${id}:${nativeKey}`;
      if (
        !session.messages.some(
          (message: any) => message.relayMessageKey === key,
        )
      ) {
        const own =
          pending &&
          !pending.consumed &&
          event.timestamp >= pending.sentAt &&
          event.payload.text === pending.text
            ? session.messages.find(
                (message: any) => message.messageId === pending.messageId,
              )
            : null;
        if (own) {
          own.relayMessageKey = key;
          pending!.consumed = true;
        } else {
          const message = {
            messageId: createMessageId(),
            role: "user",
            content: event.payload.text,
            timestamp: event.timestamp,
            relayMessageKey: key,
          };
          const next = session.messages.findIndex(
            (existing: any) => existing.timestamp > event.timestamp,
          );
          if (next < 0) session.messages.push(message);
          else session.messages.splice(next, 0, message);
        }
        changed = true;
      }
    }
    cursor = event.cursor;
  }
  session.relayHistoryCursors = {
    ...(session.relayHistoryCursors || {}),
    [id]: cursor,
  };
  return changed;
}

// 只跳过确已存入完整历史的事件，不用只读高水位吞掉未完成增量。
export function relayReadEventImported(
  session: any,
  id: string,
  cursor: number,
) {
  return (session.messages ?? []).some(
    (message: any) =>
      message.relayMessageKey?.startsWith(`${id}:assistant:`) &&
      message.relayEventCursors?.includes(cursor),
  );
}
// 只读历史使用既有消息/工具投影器，不启动开发或补发任何模型请求。
export function importRelayReadHistory(
  session: any,
  id: string,
  events: any[],
  project: (entry: any, event: any) => unknown,
  options: { live?: boolean } = {},
) {
  // live独占全部语义投影；观察只返回事件，不推进导入游标。
  if (options.live) return false;
  let changed = importRelayUserHistory(session, id, events);
  let cursor = session.relayReadHistoryCursors?.[id] ?? 0;
  const liveCursor = session.relaySessionCursors?.[id] ?? 0;
  const pending = session.relayReadPendingEvents?.[id] ?? {};
  for (const event of events) {
    if (event.sessionId !== id || !Number.isSafeInteger(event.cursor))
      throw new Error("中转沙箱历史事件身份无效");
    if (event.cursor <= cursor) continue;
    const assistant =
      event.type === "message" &&
      event.payload.role === "assistant" &&
      event.payload.complete;
    const assistantEvent =
      event.type === "message" && event.payload.role === "assistant";
    const tool = event.type === "tool" && event.payload.phase !== "started";
    const pendingKey = assistantEvent
      ? `message:${event.payload.messageId || "unnamed"}`
      : event.type === "tool"
        ? `tool:${event.payload.callId}`
        : undefined;
    if (event.cursor > liveCursor && pendingKey && !assistant && !tool)
      pending[pendingKey] = [
        ...new Set([...(pending[pendingKey] ?? []), event.cursor]),
      ];
    if (event.cursor > liveCursor && (assistant || tool)) {
      const nativeKey = assistant
        ? event.payload.messageId || `cursor-${event.cursor}`
        : `tool-${event.payload.callId}`;
      const key = `${id}:assistant:${nativeKey}`;
      const existing = session.messages.find(
        (message: any) => message.relayMessageKey === key,
      );
      const entry: any = {
        sessionId: session.id,
        fullText: "",
        segments: [],
        toolCalls: [],
      };
      for (const projection of projectRelayEvent(entry, event))
        project(entry, projection);
      const message = {
        messageId: existing?.messageId || createMessageId(),
        role: "assistant",
        content: entry.fullText,
        segments: entry.segments,
        toolCalls: entry.toolCalls,
        timestamp: event.timestamp,
        relayMessageKey: key,
        relayEventCursors: [
          ...new Set([
            ...(existing?.relayEventCursors ?? []),
            ...(pending[pendingKey!] ?? []),
            event.cursor,
          ]),
        ],
      };
      if (pendingKey) delete pending[pendingKey];
      if (existing) Object.assign(existing, message);
      else {
        const next = session.messages.findIndex(
          (value: any) => value.timestamp > event.timestamp,
        );
        if (next < 0) session.messages.push(message);
        else session.messages.splice(next, 0, message);
      }
      changed = true;
    }
    cursor = event.cursor;
  }
  session.relayReadPendingEvents = {
    ...(session.relayReadPendingEvents ?? {}),
    [id]: pending,
  };
  session.relayReadHistoryCursors = {
    ...(session.relayReadHistoryCursors || {}),
    [id]: cursor,
  };
  return changed;
}
