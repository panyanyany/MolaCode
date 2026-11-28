// 会话 URL 同步：把当前会话 ID 写入 URL query 参数，支持深链接打开指定会话。
// 使用 replaceState 不产生浏览器历史记录，返回键行为与不带此功能时一致。

const SESSION_URL_PARAM = 'session';

// 只在浏览器初始加载时调用；Node.js 测试需显式 mock window，无守卫可让 mock 缺失时立即暴露。
// 读取 URL 中的会话 ID；无参数或空值返回 null。
export function getSessionIdFromUrl(): string | null {
  const params = new URLSearchParams(window.location.search);
  return params.get(SESSION_URL_PARAM) || null;
}

// 把会话 ID 同步到 URL；null 时移除参数。
export function syncSessionToUrl(sessionId: string | null): void {
  // Node.js 测试环境没有 window/history；跳过是正确的，单元测试单独验证 URL 逻辑。
  if (typeof window === 'undefined' || typeof window.history === 'undefined') return;
  const url = new URL(window.location.href);
  if (sessionId) {
    url.searchParams.set(SESSION_URL_PARAM, sessionId);
  } else {
    url.searchParams.delete(SESSION_URL_PARAM);
  }
  window.history.replaceState(null, '', url.href);
}
