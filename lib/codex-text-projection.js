/** 同一原生 item 的 delta 连续拼接；同一 turn 中不同 item 之间必须留出 Markdown 段落。 */
function projectCodexText(entry, item, turnId) {
  const turn = turnId || entry.codexTurnCount || 0;
  const previous = entry.codexLastTextItem;
  entry.codexLastTextItem = { id: item.id, turn };
  // 错误示范：无条件 += item.text，会把列表末尾与下一条消息的标题粘成同一行。
  const boundary = previous && previous.turn === turn && previous.id !== item.id && entry.fullText
    && !entry.fullText.endsWith('\n\n') ? '\n\n' : '';
  return boundary + item.text;
}

module.exports = { projectCodexText };
