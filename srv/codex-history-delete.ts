/** 使用本机 app-server 的原生删除协议；缺失目标可重试，其他协议错误原样抛出。 */
export async function deleteCodexThreadRecords(
  request: (method: string, params: { threadId: string }) => Promise<unknown>, ids: string[],
): Promise<void> {
  for (const id of ids) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('无效的 Codex thread ID');
    try { await request('thread/delete', { threadId: id }); }
    catch (error) {
      // 隔离本机 0.162.1 验证的明确缺失响应；不能把 -32601（不支持）或任意磁盘错误视为已删除。
      if (error?.code === -32600 && error.message === `no rollout found for thread id ${id}`) continue;
      throw error;
    }
  }
}
