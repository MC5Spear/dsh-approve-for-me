/**
 * 审计出口使用的同步文本脱敏：把 `context.redactPatterns` 中的普通串或 `/source/flags`
 * 编译为替换规则。只用于审计/通知这类已确认可承受同步代价的短字段；不是审查材料读取通道。
 * @module dsh-approve-for-me/runtime/redact
 */

/** 编译一条配置模式；无效模式跳过，不让审计出口抛错。 */
function compilePattern(source) {
  if (typeof source !== 'string' || source.length === 0) return undefined;
  let body = source;
  let flags = 'gi';
  if (source.startsWith('/')) {
    const slash = source.lastIndexOf('/');
    if (slash > 0) {
      body = source.slice(1, slash);
      const given = source.slice(slash + 1);
      flags = `${given.includes('g') ? '' : 'g'}${given.replace(/[gy]/gu, '')}`;
    }
  }
  try {
    return new RegExp(body, flags.includes('g') ? flags : `${flags}g`);
  } catch {
    return undefined;
  }
}

/**
 * 对文本应用脱敏规则。
 * @param {string} text
 * @param {readonly string[]} [patterns]
 * @returns {string}
 */
export function redactText(text, patterns) {
  if (typeof text !== 'string' || text.length === 0) return '';
  if (!Array.isArray(patterns) || patterns.length === 0) return text;
  let out = text;
  for (const source of patterns) {
    const pattern = compilePattern(source);
    if (pattern === undefined) continue;
    out = out.replace(pattern, '[redacted]');
  }
  return out;
}
