/**
 * 审查调查工具注册与回喂（design §4.2、§4.5、§5.1；W3 的只读实现）。
 *
 * 只暴露文件与会话读取工具，不提供写入、进程、网络、凭据或子代理入口。工具结果以结构化状态回喂，
 * 错误/超时/取消不抛异常；模型要求未提供的操作时返回明确的不支持状态，而不是执行或伪造结果。
 * 工具结果里的错误说明按 `language.agent` 取两语，结构化字段（status/code/truncated/nextOffset 等）
 * 保持原样。
 *
 * @module dsh-approve-for-me/core/review-tools
 */
import { FS_TOOL_DEFINITIONS, createFsTools } from './fs-tools.js';
import { HISTORY_TOOL_DEFINITIONS, createHistoryTools } from './history-tools.js';
import { localizedToolMessage } from './review-texts.js';

/** 文件工具集合与历史工具集合，便于分派。 */
const FS_TOOL_NAMES = new Set(FS_TOOL_DEFINITIONS.map((definition) => definition.name));
const HISTORY_TOOL_NAMES = new Set(HISTORY_TOOL_DEFINITIONS.map((definition) => definition.name));

/** 安全序列化工具结果；循环引用或不可序列化时返回结构化内部错误。 */
function stringifyResult(payload) {
  try {
    return JSON.stringify(payload);
  } catch (error) {
    return JSON.stringify({ status: 'error', code: 'INTERNAL', message: String(error?.message ?? error) });
  }
}

/**
 * 建立本次审查的工具注册表。
 * @param {object} input
 * @param {any} input.fs - 宿主 `ctx.fs`（可缺失）。
 * @param {object} input.reader - W2 会话读取器；缺失时历史工具返回不可用。
 * @param {object} input.materials - W2 材料对象（取 chain 与 cutSeq）。
 * @param {object} input.binding - W1 动作绑定（取 sessionId 与 cwd）。
 * @param {AbortSignal} input.signal - 本次审查的复合信号。
 * @param {() => number} [input.deadline] - 剩余总时限（毫秒）。
 * @param {() => number} [input.now]
 * @param {'zh' | 'en'} [input.language]
 * @returns {{definitions: readonly object[], execute: Function, state: Function}}
 */
export function createReviewTools(input) {
  const language = input.language === 'zh' ? 'zh' : 'en';
  const remaining = input.deadline ?? (() => Number.POSITIVE_INFINITY);
  const now = input.now ?? Date.now;
  const signal = input.signal;
  const cwdKnown = input.binding?.cwdKnown === true && typeof input.binding?.cwd === 'string' && input.binding.cwd.length > 0;
  const fsTools = createFsTools({
    fs: input.fs,
    cwd: { known: cwdKnown, path: cwdKnown ? input.binding.cwd : undefined },
    signal,
    deadline: remaining,
    now,
  });
  const reader = input.reader ?? {
    observe: async () => ({ ok: false, error: { message: 'session reader unavailable' } }),
  };
  const chain = input.materials?.chain ?? { current: input.binding?.sessionId, parent: null, root: null };
  const historyTools = createHistoryTools({
    chain: {
      current: typeof chain.current === 'string' ? chain.current : input.binding?.sessionId,
      parent: typeof chain.parent === 'string' ? chain.parent : null,
      root: typeof chain.root === 'string' ? chain.root : null,
    },
    reader,
    cutSeq: typeof input.materials?.cutSeq === 'number' ? input.materials.cutSeq : Number.POSITIVE_INFINITY,
    signal,
    deadline: remaining,
    filterEvents: input.filterEvents,
  });

  /**
   * 执行一次工具调用；永不抛错。
   * @param {unknown} name
   * @param {unknown} args
   * @returns {Promise<{tool: string, text: string, isError: boolean, payload: object}>}
   */
  async function execute(name, args) {
    const tool = typeof name === 'string' ? name : String(name);
    let result;
    try {
      if (FS_TOOL_NAMES.has(tool)) result = await fsTools.execute(tool, args);
      else if (HISTORY_TOOL_NAMES.has(tool)) result = await historyTools.execute(tool, args);
      else result = { status: 'error', code: 'UNSUPPORTED_OPERATION', tool, message: '调查工具不支持该操作' };
    } catch (error) {
      result = { status: 'error', code: 'INTERNAL', message: String(error?.message ?? error) };
    }
    const normalized = result !== null && typeof result === 'object' ? result : { status: 'error', code: 'INTERNAL', message: 'tool returned a non-object result' };
    const localized = localizedToolMessage(language, normalized);
    const payload = { tool, ...normalized, ...localized };
    const status = normalized.status;
    const isError = status === 'error' || status === 'cancelled' || status === 'timeout' || status === 'unavailable'
      || (typeof normalized.code === 'string' && status !== 'empty' && status !== 'ok' && status !== 'hit');
    return { tool, payload, text: stringifyResult(payload), isError };
  }

  return {
    definitions: Object.freeze([...FS_TOOL_DEFINITIONS, ...HISTORY_TOOL_DEFINITIONS]),
    execute,
    state: () => ({
      fs: typeof fsTools.state === 'object' ? { ...fsTools.state } : undefined,
      history: typeof historyTools.state === 'object' ? { ...historyTools.state } : undefined,
      cwdKnown,
      cutSeq: input.materials?.cutSeq,
    }),
  };
}
