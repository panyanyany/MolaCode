import crypto from 'node:crypto';
import { QUICK_MESSAGE_LIMIT } from '../src/shared/quick-message-protocol';

export { QUICK_MESSAGE_LIMIT } from '../src/shared/quick-message-protocol';

export const DEFAULT_QUICK_MESSAGE_GROUP_ID = '';

export function normalizeQuickMessageText(value: any): string {
  return String(value || '').replace(/\r\n/g, '\n').trim();
}

function createId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

function normalizeGroupId(groupId: any): string | null {
  const value = String(groupId || '').trim();
  return value && value !== DEFAULT_QUICK_MESSAGE_GROUP_ID ? value : null;
}

function asOrder(value: any, fallback: number): number {
  const next = Number(value);
  return Number.isFinite(next) ? next : fallback;
}

export function normalizeQuickMessagesConfig(input: any = {}, limit = QUICK_MESSAGE_LIMIT) {
  const rawGroups = Array.isArray(input?.groups) ? input.groups : [];
  const groups: any[] = [];
  const groupIds = new Set<string>();

  rawGroups.forEach((group: any, index: number) => {
    const id = String(group?.id || '').trim() || createId('grp');
    const name = String(group?.name || '').trim().slice(0, 40);
    if (!name || groupIds.has(id)) return;
    groups.push({ id, name, order: asOrder(group?.order, index + 1) });
    groupIds.add(id);
  });
  groups.sort((a, b) => a.order - b.order || String(a.name).localeCompare(String(b.name), 'zh-CN'));

  const rawItems = Array.isArray(input)
    ? input
    : Array.isArray(input?.items)
      ? input.items
      : [];
  const seen = new Set<string>();
  const items: any[] = [];

  rawItems.forEach((rawItem: any, index: number) => {
    const isObject = rawItem && typeof rawItem === 'object';
    const text = normalizeQuickMessageText(isObject ? rawItem.text : rawItem);
    if (!text || seen.has(text)) return;
    seen.add(text);
    const rawGroupId = isObject ? normalizeGroupId(rawItem.groupId) : null;
    items.push({
      id: String(isObject ? rawItem.id || '' : '').trim() || createId('qm'),
      text,
      groupId: rawGroupId && groupIds.has(rawGroupId) ? rawGroupId : null,
      order: asOrder(isObject ? rawItem.order : undefined, index + 1),
      immediateSend: isObject ? rawItem.immediateSend === true : false,
    });
  });
  items.sort((a, b) => a.order - b.order || String(a.text).localeCompare(String(b.text), 'zh-CN'));

  return { groups, items: items.slice(0, limit) };
}
