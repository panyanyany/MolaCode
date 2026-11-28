function assistantIdentity(message) {
  if (!message || message.role !== 'assistant') return '';
  return String(message.firstResponseAt || message.timestamp || message.lastAppendedAt || '').trim();
}

function assistantContent(message) {
  return JSON.stringify({
    content: String(message?.content || ''),
    segments: Array.isArray(message?.segments) ? message.segments : [],
    toolCalls: Array.isArray(message?.toolCalls) ? message.toolCalls : [],
  });
}

export function appendRunningAssistantWithoutDuplicate(messages, runningAssistant) {
  const result = Array.isArray(messages) ? messages.slice() : [];
  if (!runningAssistant) return result;

  const lastMessage = result[result.length - 1];
  const runningIdentity = assistantIdentity(runningAssistant);
  const lastIdentity = assistantIdentity(lastMessage);
  const sameIdentity = !!runningIdentity && runningIdentity === lastIdentity;
  const sameContent = !runningIdentity && !!lastMessage && assistantContent(lastMessage) === assistantContent(runningAssistant);

  // 运行中的 assistant 已经落入历史时，用最新运行态替换它，避免快照出现两个相同气泡。
  if (sameIdentity || sameContent) {
    result[result.length - 1] = runningAssistant;
    return result;
  }

  result.push(runningAssistant);
  return result;
}
