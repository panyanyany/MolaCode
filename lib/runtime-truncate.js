// 运行态展示对象的统一截断工具：所有进入会话 JSON 的外部对象都必须有体积上限。

/**
 * 自定义 JSON 序列化：不因循环引用或 BigInt 破坏运行时，同时保留可读类型信息。
 */
function safeJsonStringify(value, seen = new WeakSet()) {
  if (value === null) return 'null';
  const valueType = typeof value;
  if (valueType === 'string') return JSON.stringify(value);
  if (valueType === 'number' || valueType === 'boolean') return String(value);
  if (valueType === 'bigint') return `"${value.toString()}n"`;
  if (valueType === 'undefined') return 'null';
  if (valueType === 'function') return '"[Function]"';
  if (valueType !== 'object') return `"${String(value)}"`;
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);

  if (Array.isArray(value)) {
    return `[${value.map((item) => safeJsonStringify(item, seen)).join(',')}]`;
  }

  const fields = Object.entries(value)
    .map(([key, item]) => `${JSON.stringify(key)}:${safeJsonStringify(item, seen)}`);
  return `{${fields.join(',')}}`;
}

/**
 * 将对象截断到字符预算内；超限时只保留原长度和预览，避免大输入进入会话 JSON。
 * 错误示范：注入 value => value 会让 truncateObj(item, 500) 退化成原样透传。
 */
function truncateObj(value, maxChars = 500) {
  if (!Number.isInteger(maxChars) || maxChars <= 0) {
    throw new RangeError(`maxChars must be a positive integer; received ${maxChars}`);
  }

  // 字符串保持字符串形态，便于 command.subtitle 这类字段继续按原类型渲染。
  if (typeof value === 'string') return value.slice(0, maxChars);

  const serialized = safeJsonStringify(value);
  if (serialized.length <= maxChars) return JSON.parse(serialized);

  return {
    __truncated: true,
    originalLength: serialized.length,
    preview: serialized.slice(0, maxChars),
  };
}

module.exports = { truncateObj };
