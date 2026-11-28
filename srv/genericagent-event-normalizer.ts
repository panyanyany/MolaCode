// @ts-nocheck

/**
 * @typedef {{ type: 'summary', text: string, turn: number | null }} GenericAgentSummaryItem
 * @typedef {{ type: 'turn', turn: number }} GenericAgentTurnItem
 * @typedef {{ type: 'stage', text: string, turn: number | null }} GenericAgentStageItem
 * @typedef {{ type: 'final_marker' }} GenericAgentFinalMarkerItem
 * @typedef {GenericAgentSummaryItem | GenericAgentTurnItem | GenericAgentStageItem | GenericAgentFinalMarkerItem} GenericAgentProcessItem
 * @typedef {{
 *   processItems: GenericAgentProcessItem[],
 *   summaries: GenericAgentSummaryItem[],
 *   activities: Array<GenericAgentTurnItem | GenericAgentStageItem>,
 *   finalText: string,
 * }} GenericAgentStructuredText
 */

export function normalizeGenericAgentReplyText(text) {
  const structured = parseGenericAgentStructuredText(text);
  const normalizedText = cleanGenericAgentMarkdownLayout(structured.finalText);
  const plainFence = normalizedText.match(/^```(?:text|txt|plaintext)?\s*\n([\s\S]*?)\n```$/i);
  return plainFence ? `${plainFence[1].trim()}\n` : normalizedText ? `${normalizedText}\n` : '';
}

function pushProcessItem(processItems, nextItem) {
  if (!nextItem || typeof nextItem !== 'object') return;
  processItems.push(nextItem);
}

function summarizeStructuredItems(processItems) {
  const summaries = [];
  const activities = [];
  for (const item of processItems) {
    if (item?.type === 'summary') summaries.push(item);
    if (item?.type === 'turn' || item?.type === 'stage') activities.push(item);
  }
  return { summaries, activities };
}

function stripInlineProtocolArtifacts(line, processItems, turnState) {
  let nextLine = String(line || '');

  nextLine = nextLine.replace(/<summary>([\s\S]*?)<\/summary>/g, (_match, inner) => {
    const summary = String(inner || '').trim();
    if (summary) {
      pushProcessItem(processItems, { type: 'summary', text: summary, turn: turnState.currentTurn });
    }
    return '';
  });

  nextLine = nextLine.replace(/\*\*LLM Running \(Turn (\d+)\) \.\.\.\*\*/g, (_match, turn) => {
    const turnNumber = Number(turn);
    turnState.currentTurn = Number.isFinite(turnNumber) ? turnNumber : null;
    pushProcessItem(processItems, { type: 'turn', turn: turnState.currentTurn || 0 });
    return '';
  });

  nextLine = nextLine.replace(/`````\s*\[Info\] Final response to user\.\s*`````/g, () => {
    pushProcessItem(processItems, { type: 'final_marker' });
    return '';
  });

  return nextLine;
}

function parseProtocolLine(line, processItems, turnState) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return { consumed: false, line };

  let match = trimmed.match(/^LLM Running \(Turn (\d+)\)$/);
  if (match) {
    const turnNumber = Number(match[1]);
    turnState.currentTurn = Number.isFinite(turnNumber) ? turnNumber : null;
    pushProcessItem(processItems, { type: 'turn', turn: turnState.currentTurn || 0 });
    return { consumed: true, line: '' };
  }

  match = trimmed.match(/^当前阶段[：:]?[^\n]*$/);
  if (match) {
    pushProcessItem(processItems, { type: 'stage', text: trimmed, turn: turnState.currentTurn });
    return { consumed: true, line: '' };
  }

  match = trimmed.match(/^摘要[：:]\s*([^\n]+)$/);
  if (match) {
    const summary = String(match[1] || '').trim();
    if (summary) {
      pushProcessItem(processItems, { type: 'summary', text: summary, turn: turnState.currentTurn });
    }
    return { consumed: true, line: '' };
  }

  if (/^\[Info\]\s*Final response to user\.$/.test(trimmed) || /^Final response to user$/.test(trimmed)) {
    pushProcessItem(processItems, { type: 'final_marker' });
    return { consumed: true, line: '' };
  }

  return { consumed: false, line };
}

export function parseGenericAgentStructuredText(text) {
  const raw = String(text || '').replace(/\r\n?/g, '\n');
  const processItems = [];
  const turnState = { currentTurn: null };
  const finalLines = [];
  for (const sourceLine of raw.split('\n')) {
    const withoutInlineArtifacts = stripInlineProtocolArtifacts(sourceLine, processItems, turnState);
    const parsed = parseProtocolLine(withoutInlineArtifacts, processItems, turnState);
    if (!parsed.consumed) finalLines.push(parsed.line);
  }
  const working = finalLines.join('\n').replace(/`````\s*/g, '');
  const { summaries, activities } = summarizeStructuredItems(processItems);

  return {
    processItems,
    summaries,
    activities,
    finalText: String(working || '').trim(),
  };
}

function cleanGenericAgentMarkdownLayout(text) {
  const raw = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!raw) return '';

  const lines = raw.split('\n');
  const output = [];
  let inFence = false;

  function isBulletLine(line) {
    return /^\s*(?:[-*+]|\d+\.)\s+/.test(line);
  }

  function isIndentedContinuation(line) {
    return /^\s{2,}\S/.test(line);
  }

  function isLikelyParagraphContinuation(line) {
    return !!line && !isBulletLine(line) && !isIndentedContinuation(line) && !/^#{1,6}\s+/.test(line) && !/^```/.test(line);
  }

  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      output.push(line);
      continue;
    }

    if (inFence) {
      output.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      if (output[output.length - 1] !== '') output.push('');
      continue;
    }

    const prev = output[output.length - 1];
    if (
      typeof prev === 'string'
      && prev
      && !isBulletLine(prev)
      && !isIndentedContinuation(prev)
      && isLikelyParagraphContinuation(trimmed)
    ) {
      output[output.length - 1] = `${prev} ${trimmed}`;
      continue;
    }

    output.push(line);
  }

  return output.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function tryParseJsonObject(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch {}
  return null;
}

export function parseGenericAgentToolStart(text) {
  const match = String(text || '').match(/🛠️ Tool:\s*`([^`]+)`[\s\S]*?````text\s*\n([\s\S]*?)\n````/);
  if (!match) return null;
  return { name: match[1], input: tryParseJsonObject(match[2]) || match[2].trim() };
}

export function parseGenericAgentToolResult(text) {
  const raw = String(text || '');
  const statusMatch = raw.match(/\[Status\]\s*([^\n]+)/);
  if (statusMatch) {
    const stdoutMatch = raw.match(/\[Stdout\]\s*\n([\s\S]*?)(?=\n\[Stderr\]|\n`````|$)/);
    const stderrMatch = raw.match(/\[Stderr\]\s*\n([\s\S]*?)(?=\n`````|$)/);
    return {
      status: statusMatch[1].trim(),
      stdout: String(stdoutMatch?.[1] || '').trim(),
      stderr: String(stderrMatch?.[1] || '').trim(),
    };
  }
  const patchMatch = raw.match(/\{['"]status['"]:\s*['"]([^'"]+)['"][\s\S]*?['"]msg['"]:\s*['"]([^'"]+)['"][\s\S]*?\}/);
  if (patchMatch) return { status: patchMatch[1], message: patchMatch[2] };
  return null;
}

export function shouldBufferGenericAgentChunk(text) {
  const bufferedText = String(text || '');
  return (bufferedText.includes('<summary>') && !bufferedText.includes('</summary>'))
    || (bufferedText.includes('🛠️ Tool:') && !parseGenericAgentToolStart(bufferedText))
    || ((bufferedText.includes('[Action]') || bufferedText.includes('[Status]')) && !bufferedText.includes('`````') && !parseGenericAgentToolResult(bufferedText));
}
