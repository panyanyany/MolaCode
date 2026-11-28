// OpenCode 运行失败文案：把 CLI / 子进程抛出的原始错误收敛成一句用户能看懂的话。
// 独立成模块是为了能单测——这段映射曾把 "File not found: <附件>" 误报成「找不到 OpenCode CLI」。

/** condensed 是已压缩空白与截断的原始错误文本；exitInfo 形如「（退出码 1）」。 */
export function formatOpencodeRuntimeError(condensed: string, exitInfo = ''): string {
  const text = String(condensed || '');

  // --file 传入的附件不存在是 webcoding 自己拼参数的问题，必须排在下面的「找不到 CLI」探测之前。
  // 错误示范：只按 `not found` 匹配文本，任何含该词的错误都会被报成「找不到 OpenCode CLI」。
  if (/file not found/i.test(text)) {
    return `OpenCode 启动参数错误${exitInfo}：${text}`;
  }
  if (/ENOENT|not found|No such file/i.test(text)) {
    return '找不到 OpenCode CLI。请检查当前环境是否能直接运行 `opencode`。';
  }
  if (/authentication|unauthorized|forbidden|login|api key|credential/i.test(text)) {
    return 'OpenCode 鉴权失败。请确认本机 OpenCode CLI 已完成 provider 配置，且当前凭据仍然有效。';
  }
  if (/permission denied|EACCES|EPERM/i.test(text)) {
    return 'OpenCode CLI 启动失败：当前环境没有足够权限执行该命令或访问目标目录。';
  }
  if (/rate limit|quota|billing|credits/i.test(text)) {
    return 'OpenCode 请求被额度或速率限制拦截。请检查账号配额、计费状态或稍后重试。';
  }
  return `OpenCode 任务失败${exitInfo}：${text}`;
}
