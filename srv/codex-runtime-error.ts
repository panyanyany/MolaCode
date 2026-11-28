/** 错误首行用于参数和权限提示，保留原有分类的文案边界。 */
function firstMeaningfulLine(text: string) {
  return String(text || '')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean) || '';
}

/** Codex 本地协议错误先于通用网络匹配；原始错误与堆栈仍由调用层记录。 */
export function formatCodexRuntimeError(condensed: string, exitInfo = '', raw = condensed): string {
  // 退出等待发生在新进程准备之前，不应让用户误以为新任务已发送或需要调整网络。
  if (/Codex process close timed out:/.test(condensed)) {
    return 'Codex 旧进程退出超时，本轮任务尚未启动。请等待旧进程退出后重试。';
  }
  const protocolTimeout = condensed.match(/Codex app-server request timed out: ([\w/-]+)/);
  if (protocolTimeout) {
    const method = protocolTimeout[1];
    // 错误示范：仅用 /timed out/ 归为网络故障，会把本地历史恢复失败误导为代理或证书问题。
    if (method === 'thread/resume') return 'Codex 恢复会话超时（thread/resume），本轮任务尚未启动。请重试。';
    return `Codex 本地运行时请求超时（${method}）。`;
  }
  if (/ENOENT|not found|No such file/i.test(condensed)) {
    return '找不到 Codex CLI。请检查 Codex 设置里的 CLI 路径，或确认系统 PATH 中可直接运行 `codex`。';
  }
  if (/unexpected argument|unexpected option|Usage:\s*codex/i.test(raw || '')) {
    return `Codex CLI 参数不兼容：${firstMeaningfulLine(condensed)}。建议检查当前 CLI 版本与 webcoding 的参数约定是否匹配。`;
  }
  if (/permission denied|EACCES|EPERM/i.test(condensed)) {
    return 'Codex CLI 启动失败：当前环境没有足够权限执行该命令或访问目标目录。';
  }
  if (/authentication|unauthorized|forbidden|login|api key|credential/i.test(condensed)) {
    return 'Codex 鉴权失败。请确认本机 Codex CLI 已完成登录，且当前凭据仍然有效。';
  }
  if (/rate limit|quota|billing|credits/i.test(condensed)) {
    return 'Codex 请求被额度或速率限制拦截。请检查账号配额、计费状态或稍后重试。';
  }
  if (/network|timed out|timeout|ECONNRESET|ENOTFOUND|TLS|certificate|fetch failed/i.test(condensed)) {
    return 'Codex 运行时网络请求失败。请检查当前网络、代理或证书环境后重试。';
  }
  if (/sandbox|approval|read-only|bypass-approvals/i.test(condensed)) {
    return `Codex 当前的审批或沙箱设置阻止了这次执行：${firstMeaningfulLine(condensed)}`;
  }
  return `Codex 任务失败${exitInfo}：${condensed}`;
}
