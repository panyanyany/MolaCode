import { AssistantCompletedEvent, AssistantFailedEvent, AssistantStartedEvent } from '../src/session/message-protocol';

type AssistantState = {
  sessionId: string;
  messageId: string;
  turnId: string | null;
  itemIds: Set<string>;
  status: 'streaming' | 'completed' | 'failed';
};

type CoordinatorDeps = {
  createMessageId: () => string;
};

// 服务端 assistant 身份协调器：一个 runtime assistant item 首次出现时建立唯一 messageId。
export function createAssistantMessageCoordinator(deps: CoordinatorDeps) {
  const statesByItemId = new Map<string, AssistantState>();
  const statesByMessageId = new Map<string, AssistantState>();

  function key(sessionId: string, assistantItemId: string) {
    return `${sessionId}:${assistantItemId}`;
  }

  function beginAssistant(input: {
    sessionId: string;
    assistantItemId: string;
    turnId?: string | null;
    replyToClientMessageId?: string | null;
  }): {
    messageId: string;
    startedEvent: AssistantStartedEvent | null;
  } {
    const stateKey = key(input.sessionId, input.assistantItemId);
    const existing = statesByItemId.get(stateKey);
    if (existing) return { messageId: existing.messageId, startedEvent: null };

    const sameTurnState = input.turnId
      ? Array.from(statesByItemId.values()).reverse().find((state) => (
        state.sessionId === input.sessionId && state.turnId === input.turnId
      ))
      : null;

    // 同一 runtime turn 的后续 item 属于同一条 assistant 消息。
    const state: AssistantState = sameTurnState || {
      sessionId: input.sessionId,
      messageId: deps.createMessageId(),
      turnId: input.turnId || null,
      itemIds: new Set(),
      status: 'streaming',
    };
    state.itemIds.add(input.assistantItemId);
    statesByItemId.set(stateKey, state);
    statesByMessageId.set(state.messageId, state);

    if (sameTurnState) return { messageId: state.messageId, startedEvent: null };
    return {
      messageId: state.messageId,
      startedEvent: {
        type: 'assistant_started',
        sessionId: input.sessionId,
        messageId: state.messageId,
        assistantItemId: input.assistantItemId,
        turnId: input.turnId || null,
        replyToClientMessageId: input.replyToClientMessageId || null,
      },
    };
  }

  function completeAssistant(input: {
    sessionId: string;
    messageId: string;
    status: 'completed' | 'failed';
  }): AssistantCompletedEvent | AssistantFailedEvent | null {
    const state = statesByMessageId.get(input.messageId);
    if (!state || state.sessionId !== input.sessionId || state.status !== 'streaming') return null;
    state.status = input.status;
    return input.status === 'completed'
      ? { type: 'assistant_completed', sessionId: input.sessionId, messageId: input.messageId }
      : { type: 'assistant_failed', sessionId: input.sessionId, messageId: input.messageId };
  }

  function getMessageIdForItem(sessionId: string, assistantItemId: string): string | null {
    return statesByItemId.get(key(sessionId, assistantItemId))?.messageId || null;
  }

  return {
    beginAssistant,
    completeAssistant,
    getMessageIdForItem,
  };
}
