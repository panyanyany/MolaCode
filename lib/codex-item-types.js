// Codex item 类型单一事实来源：协议侧和 runtime 侧必须使用同一组用户输入项判断。

const CODEX_USER_MESSAGE_ITEM_TYPES = new Set(['userMessage', 'user_message']);

/**
 * 判断是否为 Codex 用户输入项；这类 item 不是 assistant 发起的工具调用。
 */
function isCodexUserMessageItem(item) {
  return CODEX_USER_MESSAGE_ITEM_TYPES.has(item?.type);
}

module.exports = {
  CODEX_USER_MESSAGE_ITEM_TYPES,
  isCodexUserMessageItem,
};
