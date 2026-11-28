// Claude 运行失败文案：把 CLI / 子进程抛出的原始错误收敛成一句用户能看懂的话。
// 独立成模块是为了能单测——这段映射曾把 "Settings file not found" 误报成「找不到 Claude CLI」。

/** condensed 是已压缩空白与截断的原始错误文本；exitInfo 形如「（退出码 1）」。 */
export function formatClaudeRuntimeError(condensed: string, exitInfo = ''): string {
  const text = String(condensed || '');

  // --settings 文件缺失是 webcoding 自己拼参数的问题，必须排在下面的「找不到 CLI」探测之前。
  // 错误示范：只按 `not found` 匹配文本，任何含该词的错误都会被报成「找不到 Claude CLI」。
  if (/settings file not found/i.test(text)) {
    return `Claude 启动参数错误${exitInfo}：${text}`;
  }
  if (/ENOENT|not found|No such file/i.test(text)) {
    return '找不到 Claude CLI。请检查当前环境是否能直接运行 `claude`。';
  }
  if (/authentication|unauthorized|forbidden|not logged in|\/login|login|api key|credential/i.test(text)) {
    return 'Claude 本地认证不可用。请检查本机 Claude CLI 当前是账号登录态还是本地自定义 API 配置，并确认对应凭据仍然有效。';
  }
  return `Claude 任务失败${exitInfo}：${text}`;
}
