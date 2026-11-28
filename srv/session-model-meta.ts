// 会话模型元数据解析：ordered snapshot、legacy snapshot 与 runtime entry 共用同一 fallback。

type SessionLike = Record<string, any>;

type SessionModelMeta = {
  model?: string;
  displayModel?: string;
};

type Resolvers = {
  buildSessionModelMeta?: (session: SessionLike) => SessionModelMeta;
  resolveSessionDisplayModel?: (session: SessionLike) => string | null;
};

/** 统一解析 model/displayModel，避免 broadcast 和 runtime entry 各自维护 fallback。 */
export function resolveSessionModelMeta(
  session: SessionLike,
  resolvers: Resolvers,
): { model: string; displayModel: string } {
  if (typeof resolvers.buildSessionModelMeta === 'function') {
    const resolved = resolvers.buildSessionModelMeta(session);
    return {
      model: resolved.model || '',
      displayModel: resolved.displayModel || '',
    };
  }
  const model = session.model || '';
  const displayModel = typeof resolvers.resolveSessionDisplayModel === 'function'
    ? (resolvers.resolveSessionDisplayModel(session) || model)
    : model;
  return { model, displayModel };
}
