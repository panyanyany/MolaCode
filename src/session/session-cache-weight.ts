// 估重不是实际堆内存或磁盘字节数，继续沿用正文长度与工具 JSON 长度的原口径。
const jsonWeights = new WeakMap<object, number>();
const messageWeights = new WeakMap<object, number>();

/** 结构共享对象只序列化一次；变化的分段会生成新对象，不复用旧权重。 */
function jsonWeight(value: unknown): number {
  if (value !== null && typeof value === 'object') {
    const known = jsonWeights.get(value);
    if (known !== undefined) return known;
    let weight: number;
    if (Array.isArray(value)) {
      weight = 2 + Math.max(0, value.length - 1);
      for (const item of value) weight += jsonWeight(item);
    } else weight = JSON.stringify(value).length;
    jsonWeights.set(value, weight);
    return weight;
  }
  // JSON 数组中的空槽/undefined 按 null 计数，正常协议对象没有函数或 Symbol。
  return JSON.stringify(value)?.length ?? 4;
}

/** 不变的历史消息可直接复用权重，避免每次 token 更新重扫数十 MB 工具结果。 */
export function estimateSessionMessageWeight(message: any): number {
  const known = message && typeof message === 'object' ? messageWeights.get(message) : undefined;
  if (known !== undefined) return known;
  const content = typeof message?.content === 'string' ? message.content.length : jsonWeight(message?.content || '');
  const toolCalls = Array.isArray(message?.toolCalls) ? jsonWeight(message.toolCalls) : 0;
  const segments = Array.isArray(message?.segments) ? jsonWeight(message.segments) : 0;
  const timing = `${message?.firstResponseAt || ''}${message?.lastAppendedAt || ''}`.length;
  const weight = content + toolCalls + segments + timing + 64;
  if (message && typeof message === 'object') messageWeights.set(message, weight);
  return weight;
}

/** 仅重算小型元数据，再按消息身份累加；容量阈值和既有估重口径保持一致。 */
export function estimateSessionSnapshotWeight(snapshot: any): number {
  const base = JSON.stringify({
    title: snapshot.title || '', mode: snapshot.mode || '', model: snapshot.model || '',
    displayModel: snapshot.displayModel || '', agent: snapshot.agent || '',
    activeRuntime: snapshot.activeRuntime || null, runtimeCount: snapshot.runtimeCount || 0,
    cwd: snapshot.cwd || '', updated: snapshot.updated || '',
  }).length;
  return base + (snapshot.messages || []).reduce((sum: number, message: any) => sum + estimateSessionMessageWeight(message), 0);
}
