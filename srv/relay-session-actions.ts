import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { RELAY_FINGERPRINT, relayResume } from "./relay-session-link";
import { markUserAbort } from "./process-user-abort";
export const RELAY_STOP_TIMEOUT_MS = 180000;
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export async function runRelaySessionCli(
  args: string[],
  cwd: string,
  timeout: number,
  environment: Record<string, string | undefined> = process.env,
) {
  const env = Object.fromEntries(
    Object.entries(environment).filter(
      ([key]) =>
        ["PATH", "HOME", "USERPROFILE", "LANG", "TERM"].includes(key) ||
        key.startsWith("LC_"),
    ),
  ) as Record<string, string>;
  const entry = environment.RELAY_SANDBOX_ENTRY;
  const command = entry
    ? process.execPath
    : environment.RELAY_SANDBOX_COMMAND || "relay-sandbox";
  const argv = [
    ...(entry ? [entry] : []),
    ...(environment.RELAY_SANDBOX_HOME
      ? ["--home", environment.RELAY_SANDBOX_HOME]
      : []),
    ...args,
  ];
  return new Promise<any>((resolve, reject) =>
    execFile(
      command,
      argv,
      { cwd, env, timeout, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        try {
          const result = JSON.parse(stdout);
          if (
            error &&
            !(
              args[0] === "review" &&
              result.record?.execution?.status === "incomplete"
            )
          )
            return reject(
              new Error(`中转沙箱CLI失败: ${stderr || error.message}`),
            );
          resolve(result);
        } catch {
          reject(
            new Error(
              error
                ? `中转沙箱CLI失败: ${stderr || error.message}`
                : "中转沙箱CLI未返回有效JSON",
            ),
          );
        }
      },
    ),
  );
}

// 传统停止按钮也必须停止同一后台开发；杀死观察CLI不会取消开发。
export async function stopRelayDevelopment(session: any, activeId?: string) {
  const entries = Object.values(session.runtimeContexts?.relay || {}) as any[];
  const candidates = entries.filter(
    (entry) =>
      entry.runtimeFingerprint === RELAY_FINGERPRINT &&
      (!activeId || entry.runtimeId === activeId),
  );
  const ids = [...new Set(candidates.map((entry) => relayResume(entry)))];
  if (ids.length !== 1)
    throw new Error("无法确定受信中转沙箱会话，请先打开v2会话");
  return runRelaySessionCli(
    ["session-stop", ids[0]!, "--json"],
    session.cwd,
    RELAY_STOP_TIMEOUT_MS,
  );
}
// 独立审查仍调用同一CLI；网页不持模型凭据，不另建模型通道。
export function setupRelaySessionActions(deps: any) {
  const environment = deps.processEnv ?? process.env;
  const run = (args: string[], cwd: string, timeout: number) =>
    deps.run
      ? deps.run(args, cwd, timeout)
      : runRelaySessionCli(args, cwd, timeout, environment);
  async function handleRelaySessionAction(ws: any, msg: any) {
    const action = msg.action,
      sessionId = String(msg.sessionId || "");
    const response = {
      sessionId,
      action,
      ...(msg.requestId ? { requestId: msg.requestId } : {}),
    };
    let rollbackAbort: (() => void) | null = null;
    try {
      if (msg.requestId && !uuid.test(msg.requestId))
        throw new Error("请求编号无效");
      if (
        !["open", "status", "events", "review", "retry", "stop"].includes(
          action,
        )
      )
        throw new Error("不支持的中转沙箱操作");
      const session = deps.loadSession(sessionId);
      if (!session || session.agent !== "relay")
        throw new Error("请先选择一个中转沙箱网页会话");
      const state = deps.getRuntimeSessionState?.(session, { agent: "relay" });
      let id: string;
      if (action === "open") {
        id = String(msg.relaySessionId || "");
        if (!uuid.test(id)) throw new Error("中转沙箱会话编号无效");
        if (deps.activeProcesses?.has(sessionId))
          throw new Error("网页会话正在运行，请等待当前轮次结束后再打开");
      } else {
        id = relayResume(state?.entry)!;
        if (!id) throw new Error("尚未打开中转沙箱会话");
      }
      if (action === "stop") {
        const active = deps.activeProcesses?.get(sessionId);
        if (active && (active.agent !== "relay" || active.relaySessionId !== id))
          throw new Error("当前运行身份已改变，未停止中转沙箱会话");
        if (active) rollbackAbort = markUserAbort(active, () => deps.activeProcesses?.get(sessionId) === active);
      }
      if (deps.isSessionClearing?.(sessionId))
        throw new Error("网页会话正在清理，请稍后操作");
      let result: any;
      if (action === "open" || action === "status") {
        result = await run(
          ["session-status", id, "--json"],
          session.cwd,
          15000,
        );
        if (
          result.session?.id !== id ||
          result.session?.version !== 2 ||
          !result.session?.cwd ||
          (await realpath(result.session.cwd)) !== (await realpath(session.cwd))
        )
          throw new Error("中转沙箱会话属于其他项目，不能附加");
        if (action === "open") {
          if (
            deps.activeProcesses?.has(sessionId) ||
            deps.isSessionClearing?.(sessionId)
          )
            throw new Error("网页会话状态已改变，请等待当前操作完成");
          deps.setRuntimeSessionState(
            session,
            { runtimeId: id, runtimeFingerprint: RELAY_FINGERPRINT },
            { agent: "relay" },
          );
          const history = await run(
            [
              "session-events",
              id,
              "--after",
              String(session.relayReadHistoryCursors?.[id] ?? 0),
            ],
            session.cwd,
            15000,
          );
          await deps.importHistory?.(session, id, history.events ?? []);
          deps.saveSession(session);
        }
      } else if (action === "events") {
        const after = session.relayReadHistoryCursors?.[id] ?? 0;
        result = await run(
          ["session-events", id, "--after", String(after)],
          session.cwd,
          15000,
        );
        await deps.importHistory?.(session, id, result.events ?? []);
      } else if (action === "stop")
        result = await run(
          ["session-stop", id, "--json"],
          session.cwd,
          RELAY_STOP_TIMEOUT_MS,
        );
      else {
        if (action === "retry" && !uuid.test(String(msg.evidenceId || "")))
          throw new Error("补审需要有效证据编号");
        result = await run(
          [
            "review",
            id,
            "--json",
            ...(action === "retry" ? ["--evidence", msg.evidenceId] : []),
          ],
          session.cwd,
          0, // 审查阶段预算由 CLI 管理，网页断线不取消后台审查。
        );
      }
      deps.wsSend(ws, {
        type: "relay_session_result",
        ...response,
        relaySessionId: id,
        result,
      });
    } catch (error) {
      rollbackAbort?.();
      deps.wsSend(ws, {
        type: "relay_session_error",
        ...response,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { handleRelaySessionAction };
}
