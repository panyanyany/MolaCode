// 未完成的 task（子代理）调用提取：服务端空闲看门狗与前端 meta bar 共用这一份规则。
// 错误示范：两侧各写一份字段判定——取值优先级一旦分叉，同一份数据会得出两种结论
// （看门狗说「在等子代理」、界面说「可能卡住」），且改动必须记得改两处。

/** 未完成 task 的展示信息；label 由调用方按自己的展示口径拼接，避免把展示逻辑下沉到共享层。 */
export type PendingTask = {
  /** 子代理类型（opencode 的 input.subagent_type），缺失时为空串。 */
  subagentType: string;
  /** 展示标题：优先 tool meta.title，其次 input.description。 */
  title: string;
};

/**
 * 从未完成的 task 工具调用里提取待等待的子代理。
 * 输入是 toolCalls 数组（runtime entry 的 entry.toolCalls 或前端 message.toolCalls 是同一形状）。
 * 只有 `done === true` 才算完成：opencode 的 running / pending 状态都不带 done。
 */
export function listPendingTasks(toolCalls: unknown): PendingTask[] {
  if (!Array.isArray(toolCalls)) return [];
  const pending: PendingTask[] = [];
  for (const call of toolCalls) {
    if (!call || typeof call !== 'object') continue;
    const record = call as { name?: unknown; done?: unknown; input?: unknown; meta?: unknown };
    if (String(record.name || '') !== 'task' || record.done === true) continue;
    const input = (record.input && typeof record.input === 'object' ? record.input : {}) as {
      subagent_type?: unknown;
      description?: unknown;
    };
    const meta = (record.meta && typeof record.meta === 'object' ? record.meta : {}) as { title?: unknown };
    pending.push({
      subagentType: String(input.subagent_type || '').trim(),
      title: String(meta.title || input.description || '').trim(),
    });
  }
  return pending;
}

/** 展示标签：子代理类型优先，退回标题；供 UI 一行显示「等待子代理 N 个（explore / general）」。 */
export function pendingTaskLabel(task: PendingTask): string {
  return String(task?.subagentType || task?.title || '').trim();
}
