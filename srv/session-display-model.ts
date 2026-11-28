// @ts-nocheck

export function createSessionDisplayModelResolver(deps) {
  const {
    getModelList,
    normalizeAgent,
  } = deps;

  function resolveSessionDisplayModel(session) {
    const explicitModel = String(session?.model || '').trim();
    const agent = normalizeAgent(session?.agent);
    if (explicitModel) {
      return explicitModel;
    }

    if (agent === 'claude') {
      const models = getModelList();
      return String(models?.sonnet || models?.opus || models?.haiku || '').trim();
    }
    // Codex 全局渠道已移除：没有显式模型时展示交给本机 / 会话自身，不再有全局默认模型。
    return '';
  }

  function buildSessionModelMeta(session) {
    const model = String(session?.model || '').trim();
    return {
      model,
      displayModel: resolveSessionDisplayModel(session) || model || '',
    };
  }

  return { buildSessionModelMeta, resolveSessionDisplayModel };
}
