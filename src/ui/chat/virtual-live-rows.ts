import type { ChatMessage } from './types';
import { buildMessageKeys } from './virtual-message-keys';

/**
 * 行键属于当前视图。收到服务端 messageId 时只增加身份映射，不改变正在使用的键。
 * 只保留当前窗口对应的映射，离开会话后书签仍使用可重建的业务键。
 */
export class VirtualLiveRows {
  private serial = 0;
  private readonly elements = new Map<string, HTMLElement>();
  private aliases = new Map<string, string>();
  private pinnedIndexes: number[] | null = null;

  reset(): void {
    this.elements.clear();
    this.pinnedIndexes = null;
    this.aliases.clear();
  }

  /** 本地占位没有服务端身份。不要把临时行键回写到会话或发给服务端。 */
  insert(element: HTMLElement): string {
    const key = 'live:' + ++this.serial;
    this.elements.set(key, element);
    this.pinnedIndexes = null;
    return key;
  }

  adopt(key: string, element: HTMLElement): void {
    this.elements.set(key, element);
    this.pinnedIndexes = null;
  }

  get(key: string): HTMLElement | undefined {
    return this.elements.get(key);
  }

  remove(key: string): void {
    this.elements.delete(key);
    this.pinnedIndexes = null;
  }

  /** 前插历史只改变位置，不改变当前气泡的行键。 */
  prepend(count: number): void {
    if (this.pinnedIndexes) this.pinnedIndexes = this.pinnedIndexes.map(index => index + count);
  }

  /** 只在插入或移除实时行后重算索引，不在每次滚动时扫描整段历史。 */
  includeLive(indexes: number[], keys: readonly string[]): number[] {
    if (!this.elements.size) return indexes;
    if (!this.pinnedIndexes) {
      this.pinnedIndexes = [];
      keys.forEach((key, index) => {
        if (this.elements.has(key)) this.pinnedIndexes?.push(index);
      });
    }
    return [...new Set([...indexes, ...this.pinnedIndexes])].sort((a, b) => a - b);
  }

  resolve(key: string): string {
    return this.aliases.get(key) ?? key;
  }

  /** 对账只认稳定身份。没有助手 ID 的旧帧必须在同一条用户请求下按回复顺序匹配。 */
  reconcile(previous: readonly ChatMessage[], keys: readonly string[], incoming: readonly ChatMessage[]): string[] {
    const canonical = buildMessageKeys(incoming);
    if (!this.elements.size && !this.aliases.size) return canonical;
    const byClient = new Map<string, string>();
    const byItem = new Map<string, string>();
    const partCounts = new Map<string, number>();
    const byAssistant = new Map<string, string>();
    const unbound = new Map<string, string[]>();
    let user = '';
    previous.forEach((message, index) => {
      const key = keys[index];
      if (message.role === 'user') user = message.clientMessageId || '';
      const element = this.elements.get(key);
      if (!element) return;
      if (message.role === 'user' && user) byClient.set(user, key);
      if (message.role !== 'assistant') return;
      // process-finalizer 按运行条目和段序号保存拆分后的助手回复。
      const item = element.dataset.assistantItemId;
      if (item) {
        const part = partCounts.get(item) ?? 0;
        byItem.set(item + ':' + part, key);
        partCounts.set(item, part + 1);
      }
      const id = element.dataset.assistantMessageId || message.messageId;
      if (typeof id === 'string' && id) byAssistant.set(id, key);
      else if (user) {
        const pending = unbound.get(user) ?? [];
        pending.push(key);
        unbound.set(user, pending);
      }
    });

    const aliases = new Map<string, string>();
    const used = new Set<string>();
    const previousKeys = new Set(keys);
    user = '';
    const result = canonical.map((key, index) => {
      const message = incoming[index];
      let row = this.resolve(key);
      if (message.role === 'user') {
        user = message.clientMessageId || '';
        row = byClient.get(user) ?? row;
      } else if (message.role === 'assistant' && !previousKeys.has(row)) {
        row = byAssistant.get(String(message.messageId || ''))
          ?? byItem.get(String(message.assistantItemId || ''))
          ?? unbound.get(user)?.shift() ?? row;
      }
      if (used.has(row)) row = key;
      used.add(row);
      if (row !== key) aliases.set(key, row);
      return row;
    });
    this.elements.clear();
    this.pinnedIndexes = null;
    this.aliases = aliases;
    return result;
  }
}
