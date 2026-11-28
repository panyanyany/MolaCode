/** 保留服务端分类与私有原因链，不能把所有失败都变成一次无效的旧引用重试。 */
export class ToolDetailRequestError extends Error {
  readonly cause?: unknown;
  constructor(readonly status: number, readonly code?: string, cause?: unknown) {
    super(`Tool detail request failed (${status}${code ? `: ${code}` : ''})`);
    this.name = 'ToolDetailRequestError';
    this.cause = cause;
  }
}

/** 仅临时失败允许原请求重试；版本变化必须重新取得会话引用。 */
export function toolDetailRecovery(error: unknown): { message: string; action: 'retry' | 'refresh' | 'authenticate' | 'none' } {
  if (error instanceof ToolDetailRequestError) {
    if (error.status === 401) return { message: '登录状态已失效，请重新登录。', action: 'authenticate' };
    if (error.status === 409) return { message: '工具详情版本已变化，请刷新会话。', action: 'refresh' };
    if (error.status === 404) return { message: '会话、消息或工具详情已不存在。', action: 'none' };
    if (error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) {
      return { message: `工具详情请求无效（${error.status}），请检查引用。`, action: 'none' };
    }
  }
  return { message: '工具详情加载失败，请重试。', action: 'retry' };
}
