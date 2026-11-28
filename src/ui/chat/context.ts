import type { ChatHandlerConfig } from './types';

const defaults: ChatHandlerConfig = {
  buildWelcomeMarkup: () => '',
  nextLocalId: (prefix = 'tmp') => `${prefix}-${Date.now()}`,
  renderAttachmentLabels: () => '',
  autoResize: () => {},
  recoverToolDetails: () => { throw new Error('Tool detail recovery handler is not configured'); },
  saveQuickMessage: () => false,
  hasQuickMessage: () => false,
  rebuildCurrentSession: () => {},
  truncateSessionForEdit: () => {},
};

let handlers: ChatHandlerConfig = { ...defaults };

export function configureChatHandlers(nextHandlers: ChatHandlerConfig): void {
  handlers = { ...defaults, ...nextHandlers };
}

export function buildWelcomeMarkup(agent: string): string {
  return handlers.buildWelcomeMarkup(agent);
}

export function nextLocalId(prefix?: string): string {
  return handlers.nextLocalId(prefix);
}

export function renderAttachmentLabels(attachments: unknown[], options?: unknown): string {
  return handlers.renderAttachmentLabels(attachments, options);
}

export function autoResize(): void {
  handlers.autoResize();
}

/** 复用应用已配置的会话刷新/认证入口，工具视图不自行维护登录状态。 */
export function recoverToolDetails(action: 'refresh' | 'authenticate'): void {
  handlers.recoverToolDetails(action);
}

export function saveQuickMessage(text: string): boolean {
  return handlers.saveQuickMessage(text);
}

export function hasQuickMessage(text: string): boolean {
  return handlers.hasQuickMessage(text);
}

export function rebuildCurrentSession(anchor?: { clientMessageId?: string; timestamp?: string }): void {
  handlers.rebuildCurrentSession(anchor);
}

export function truncateSessionForEdit(anchor: { clientMessageId?: string; timestamp?: string }): void {
  handlers.truncateSessionForEdit(anchor);
}
