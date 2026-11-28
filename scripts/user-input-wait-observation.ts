/** 真实冒烟只观察协议事件；reasoning/exec 等待允许，任何业务工具开始均视为越过等待。 */
export function advancesWhileAwaitingInput(event: { method?: string; itemType?: string; tool?: string }): boolean {
  if (event.method === 'turn/completed') return true;
  if (event.method === 'item/completed' && event.itemType === 'dynamicToolCall') return true;
  if (event.method !== 'item/started') return false;
  return !['reasoning', 'agentMessage', 'userMessage', 'plan', 'contextCompaction'].includes(event.itemType ?? '');
}
