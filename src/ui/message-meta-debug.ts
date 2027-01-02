import { logAssistantRebuildDebug } from './session-debug';
import type { MessageAnchor } from './message-anchor';

export function logAssistantRebuildMenuClick(anchor: MessageAnchor, content: string): void {
  logAssistantRebuildDebug('assistant-rebuild:user-menu-click', {
    anchorClientMessageId: anchor.clientMessageId || null,
    anchorTimestamp: anchor.timestamp || null,
    contentLength: content.length,
    contentPreview: content.slice(0, 240),
    contentTail: content.slice(-240),
  });
}

export function logAssistantRebuildUiClick(sessionId: string, agent: string, mode: string, anchor: MessageAnchor | null | undefined): void {
  logAssistantRebuildDebug('assistant-rebuild:ui-click', {
    sessionId,
    agent,
    mode,
    anchorClientMessageId: anchor?.clientMessageId || null,
    anchorTimestamp: anchor?.timestamp || null,
  });
}

export function logAssistantRebuildUiSend(sessionId: string, payload: Record<string, unknown>): void {
  logAssistantRebuildDebug('assistant-rebuild:ui-send', {
    sessionId,
    payload,
  });
}
