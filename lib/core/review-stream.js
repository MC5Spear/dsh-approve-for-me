/**
 * 审查模型流的组装与失败分类（design §6.4、§6.5）。
 *
 * 宿主 `ctx.llm.stream()` 只保证返回 `AsyncIterable<StreamChunk>`，一次调用没有重试。本模块按宿主
 * 流协议组装文本、推理、工具调用分片、usage 与终端 finish，并明确要求实际收到终止段：宿主
 * `BlockAssembler.finish` 在缺少终止段时会回退 `{kind:'stop'}`，不能用来证明回复完整，因此这里自行
 * 记录终止段是否到场、是否重复、终止后是否仍有数据。
 *
 * 失败分类只给出“是否可在剩余总时限内重建输入再试一次”及稳定原因码；换不换路由、是否重判由调用方
 * 决定，本模块不解析错误文本作为唯一依据，优先使用 `HarnessError.code`/`LlmFailure` 的结构化字段。
 *
 * @module dsh-approve-for-me/core/review-stream
 */

/** 可证明为瞬断的稳定失败码；其他未知码按状态位/是否抛错保守归类。 */
const TRANSIENT_CODES = new Set([
  'EMPTY_RESPONSE', 'EMPTY', 'NETWORK', 'NETWORK_ERROR', 'CONNECTION_ERROR', 'CONNECTION_RESET',
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENETUNREACH', 'ENETDOWN',
  'SOCKET_HANG_UP', 'SERVER_ERROR', 'INTERNAL_ERROR', 'INTERNAL_SERVER_ERROR', 'SERVICE_UNAVAILABLE',
  'OVERLOADED', 'UNAVAILABLE',
]);

/** 不原样重送的稳定失败码：模型/路由不存在、认证、上下文、参数/配置与额度。 */
const NON_RETRYABLE_CODES = new Set([
  'AUTH', 'AUTHENTICATION', 'UNAUTHORIZED', 'FORBIDDEN', 'API_KEY', 'INVALID_API_KEY', 'MISSING_API_KEY',
  'NO_CREDENTIAL', 'NO_CREDENTIALS', 'LOGIN_REQUIRED', 'NOT_LOGGED_IN',
  'QUOTA', 'QUOTA_EXCEEDED', 'INSUFFICIENT_QUOTA', 'BILLING', 'CREDITS_EXHAUSTED', 'BUDGET_EXCEEDED',
  'CONTEXT_LENGTH_EXCEEDED', 'CONTEXT_LENGTH', 'CONTEXT_WINDOW_EXCEEDED', 'TOKEN_LIMIT', 'INPUT_TOO_LONG',
  'INVALID_REQUEST', 'INVALID_REQUEST_ERROR', 'INVALID_PARAMETER', 'INVALID_PARAMETER_ERROR', 'INVALID_ARGUMENT',
  'INVALID_MODEL', 'MODEL_NOT_FOUND', 'UNSUPPORTED_MODEL', 'UNSUPPORTED_PARAMETER', 'CONFIG_ERROR',
  'CONFIGURATION_ERROR', 'NO_ADAPTER', 'UNSUPPORTED_MODALITY',
]);

/** 工具能力被明确拒绝的稳定码与文本形态。 */
const TOOL_REJECTION_CODES = new Set([
  'UNSUPPORTED_TOOLS', 'TOOLS_UNSUPPORTED', 'TOOL_UNSUPPORTED', 'TOOL_SCHEMA_UNSUPPORTED', 'INVALID_TOOLS',
  'TOOL_CALLS_UNSUPPORTED', 'FUNCTION_CALLING_UNSUPPORTED', 'UNSUPPORTED_FUNCTIONS',
]);

const stableCode = (value) => {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
};

/** 失败事实：finish.failure 与抛出的异常归一到同一结构，不丢状态位与供应商等待。 */
export function failureFactsOf(finish, error) {
  const failure = finish?.failure ?? error?.failure ?? error ?? undefined;
  const code = stableCode(failure?.code) || stableCode(error?.code);
  const status = failure?.status ?? failure?.statusCode ?? error?.status ?? error?.statusCode;
  const message = typeof failure?.message === 'string' ? failure.message : (error instanceof Error ? error.message : typeof error === 'string' ? error : '');
  const providerRetryAfterMs = failure?.providerRetryAfterMs ?? error?.providerRetryAfterMs;
  const retryAfterMs = typeof providerRetryAfterMs === 'number' && Number.isFinite(providerRetryAfterMs) && providerRetryAfterMs >= 0
    ? Math.round(providerRetryAfterMs)
    : undefined;
  return { code, status, message, retryAfterMs };
}

/** finish 的稳定标签，用于记录。 */
export function finishTag(finish) {
  if (finish === null || finish === undefined) return undefined;
  if (typeof finish === 'string') return finish;
  if (typeof finish.kind !== 'string') return 'unknown';
  if (finish.kind === 'error' || finish.kind === 'aborted') {
    const code = stableCode(finish.failure?.code);
    return `${finish.kind}${code.length > 0 ? `:${code}` : ''}`;
  }
  return finish.kind;
}

const isToolRejection = (facts) => {
  if (TOOL_REJECTION_CODES.has(facts.code)) return true;
  return /(?:tools?|functions?|tool schemas?).{0,40}(?:not supported|unsupported|not available|rejected)/iu.test(facts.message)
    || /unsupported.{0,20}(?:tools?|functions?|tool schemas?)/iu.test(facts.message);
};

const isAuth = (facts) => NON_RETRYABLE_CODES.has(facts.code)
  && (facts.status === 401 || facts.status === 403 || /AUTH|CREDENTIAL|API_KEY|LOGIN|FORBIDDEN/u.test(facts.code));

const isRateLimited = (facts) => facts.code === 'RATE_LIMIT' || facts.code === 'RATE_LIMITED'
  || facts.code === 'TOO_MANY_REQUESTS' || facts.code === '429' || facts.status === 429
  || /rate.?limit|too many requests/iu.test(facts.message);

const isNonRetryable = (facts) => {
  if (facts.status === 400 || facts.status === 401 || facts.status === 403 || facts.status === 404
    || facts.status === 409 || facts.status === 413 || facts.status === 422) return true;
  return NON_RETRYABLE_CODES.has(facts.code);
};

/**
 * 归类一次失败的模型流/调用。
 * @param {object} input
 * @param {object} [input.assembled] - `ReviewStreamAssembler.result()`；无终止段/协议失败时使用。
 * @param {unknown} [input.thrown] - 流迭代抛出的异常。
 * @param {boolean} [input.timedOut]
 * @param {boolean} [input.cancelled]
 * @returns {{kind: 'timeout'|'cancelled'|'truncated'|'failure', retryable: boolean, code: string,
 *   detail?: string, waitMs?: number, toolRejected?: boolean, facts?: object} | undefined}
 *   `undefined` 表示流以 stop/tool-calls 正常结束（由调用方继续解析或执行工具）。
 */
export function classifyStreamFailure(input = {}) {
  if (input.timedOut === true) return { kind: 'timeout', retryable: false, code: 'timeout' };
  if (input.cancelled === true) return { kind: 'cancelled', retryable: false, code: 'cancelled' };
  const assembled = input.assembled;
  if (input.thrown !== undefined && input.thrown !== null) {
    const facts = failureFactsOf(undefined, input.thrown);
    if (isToolRejection(facts)) return { kind: 'failure', retryable: false, code: 'tools-unsupported', detail: facts.message, toolRejected: true, facts };
    if (isRateLimited(facts)) return rateLimitPlan(facts);
    if (isNonRetryable(facts)) return { kind: 'failure', retryable: false, code: facts.code || 'model-call-failed', detail: facts.message, facts };
    return { kind: 'failure', retryable: true, code: facts.code || 'stream-failure', detail: facts.message, facts };
  }
  if (assembled === undefined) return { kind: 'failure', retryable: true, code: 'stream-failure' };
  if (assembled.ok !== true) {
    const finish = assembled.finish;
    if (finish?.kind === 'error') {
      const facts = failureFactsOf(finish);
      if (isToolRejection(facts)) return { kind: 'failure', retryable: false, code: 'tools-unsupported', detail: facts.message, toolRejected: true, facts };
      if (isRateLimited(facts)) return rateLimitPlan(facts);
      if (isNonRetryable(facts)) return { kind: 'failure', retryable: false, code: facts.code || 'stream-failure', detail: facts.message, facts };
    }
    return { kind: 'failure', retryable: true, code: assembled.code ?? 'stream-failure', detail: assembled.detail };
  }
  const finish = assembled.finish;
  if (finish?.kind === 'max-tokens') return { kind: 'truncated', retryable: false, code: 'truncated' };
  if (finish?.kind === 'error') {
    const facts = failureFactsOf(finish);
    if (isToolRejection(facts)) return { kind: 'failure', retryable: false, code: 'tools-unsupported', detail: facts.message, toolRejected: true, facts };
    if (isRateLimited(facts)) return rateLimitPlan(facts);
    if (isNonRetryable(facts)) return { kind: 'failure', retryable: false, code: facts.code || 'model-call-failed', detail: facts.message, facts };
    return { kind: 'failure', retryable: true, code: facts.code || 'stream-failure', detail: facts.message, facts };
  }
  if (finish?.kind === 'aborted') {
    const facts = failureFactsOf(finish);
    if (isNonRetryable(facts)) return { kind: 'failure', retryable: false, code: facts.code || 'cancelled', detail: facts.message, facts };
    return { kind: 'failure', retryable: true, code: facts.code || 'stream-failure', detail: facts.message, facts };
  }
  if (finish?.kind === 'stop' || finish?.kind === 'tool-calls') return undefined;
  return { kind: 'failure', retryable: false, code: 'stream-failure', detail: `unknown finish: ${String(finish?.kind)}` };
}

function rateLimitPlan(facts) {
  if (facts.retryAfterMs === undefined) {
    return { kind: 'failure', retryable: false, code: 'provider-wait-unavailable', detail: facts.message, facts };
  }
  return { kind: 'failure', retryable: true, code: 'rate-limited', detail: facts.message, waitMs: facts.retryAfterMs, facts };
}

/** 文本块累积值；block-end 提供的完整块覆盖同名分片。 */
function textBlocksOf(map, order) {
  return order.filter((index) => map.has(index)).map((index) => map.get(index)).filter((text) => typeof text === 'string' && text.length > 0);
}

/**
 * 组装一次审查模型流。容忍只有 delta 的协议；但终止段、终止后数据和工具参数 JSON 必须成立。
 */
export class ReviewStreamAssembler {
  constructor() {
    this._finish = undefined;
    this._finishSeen = false;
    this._postFinish = false;
    this._usage = undefined;
    this._usageCount = 0;
    this._text = new Map();
    this._reasoning = new Map();
    this._toolCalls = new Map();
    this._blockTypes = new Map();
    this._protocolErrors = [];
    this._unknownChunks = 0;
  }

  /** 是否已经收到终止段。 */
  get sawFinish() {
    return this._finishSeen;
  }

  /** 终止段之后是否仍收到数据。 */
  get postFinish() {
    return this._postFinish;
  }

  /** 是否有可读的 usage。 */
  get usage() {
    return this._usage;
  }

  /** 终止段原值。 */
  get finish() {
    return this._finish;
  }

  /**
   * 喂入一个流分片。不抛错；协议问题记录后由 `result()` 统一报告。
   * @param {unknown} chunk
   */
  push(chunk) {
    if (chunk === null || typeof chunk !== 'object' || typeof chunk.type !== 'string') {
      this._protocolErrors.push('invalid-chunk');
      return;
    }
    if (this._finishSeen) {
      this._postFinish = true;
      return;
    }
    const index = chunk.index;
    switch (chunk.type) {
      case 'block-start':
        if (!Number.isInteger(index) || index < 0) {
          this._protocolErrors.push('invalid-block-index');
          return;
        }
        this._blockTypes.set(index, chunk.blockType);
        if (chunk.blockType === 'text' && !this._text.has(index)) this._text.set(index, '');
        if (chunk.blockType === 'reasoning' && !this._reasoning.has(index)) this._reasoning.set(index, '');
        if (chunk.blockType === 'tool-call' && !this._toolCalls.has(index)) this._toolCalls.set(index, { id: '', name: '', arguments: '' });
        return;
      case 'text-delta':
        if (!Number.isInteger(index) || typeof chunk.text !== 'string') {
          this._protocolErrors.push('invalid-text-delta');
          return;
        }
        this._text.set(index, `${this._text.get(index) ?? ''}${chunk.text}`);
        return;
      case 'reasoning-delta':
        if (!Number.isInteger(index) || typeof chunk.text !== 'string') {
          this._protocolErrors.push('invalid-reasoning-delta');
          return;
        }
        this._reasoning.set(index, `${this._reasoning.get(index) ?? ''}${chunk.text}`);
        return;
      case 'tool-call-delta': {
        if (!Number.isInteger(index) || typeof chunk.argumentsDelta !== 'string') {
          this._protocolErrors.push('invalid-tool-call-delta');
          return;
        }
        const partial = this._toolCalls.get(index) ?? { id: '', name: '', arguments: '' };
        if (typeof chunk.id === 'string' && chunk.id.length > 0) partial.id = chunk.id;
        if (typeof chunk.name === 'string' && chunk.name.length > 0) partial.name = chunk.name;
        partial.arguments += chunk.argumentsDelta;
        this._toolCalls.set(index, partial);
        return;
      }
      case 'block-end': {
        if (!Number.isInteger(index) || chunk.block === null || typeof chunk.block !== 'object') {
          this._protocolErrors.push('invalid-block-end');
          return;
        }
        const block = chunk.block;
        this._blockTypes.set(index, block.type);
        if (block.type === 'text' && typeof block.text === 'string') this._text.set(index, block.text);
        else if (block.type === 'reasoning' && typeof block.text === 'string') this._reasoning.set(index, block.text);
        else if (block.type === 'tool-call') {
          this._toolCalls.set(index, {
            id: typeof block.id === 'string' ? block.id : '',
            name: typeof block.name === 'string' ? block.name : '',
            arguments: typeof block.arguments === 'string' ? block.arguments : '',
          });
        }
        return;
      }
      case 'usage':
        this._usage = chunk.usage;
        this._usageCount += 1;
        return;
      case 'finish':
        if (chunk.reason === null || typeof chunk.reason !== 'object' || typeof chunk.reason.kind !== 'string') {
          this._protocolErrors.push('invalid-finish');
          return;
        }
        this._finish = chunk.reason;
        this._finishSeen = true;
        return;
      default:
        this._unknownChunks += 1;
    }
  }

  /**
   * 收尾并返回本次流的结果。
   * @returns {object}
   */
  result() {
    const text = textBlocksOf(this._text, [...this._text.keys()].sort((a, b) => a - b)).join('\n');
    const reasoning = textBlocksOf(this._reasoning, [...this._reasoning.keys()].sort((a, b) => a - b)).join('\n');
    const base = {
      text,
      reasoning,
      usage: this._usage,
      finish: this._finish,
      sawFinish: this._finishSeen,
      unknownChunks: this._unknownChunks,
    };
    const fail = (code, detail) => ({
      ok: false,
      ...base,
      code,
      ...(detail === undefined ? {} : { detail }),
      toolCalls: [],
    });
    if (this._postFinish) return fail('data-after-finish');
    if (this._protocolErrors.length > 0) return fail(this._protocolErrors[0]);
    if (!this._finishSeen) return fail('missing-finish');
    const finish = this._finish;
    if (!['stop', 'tool-calls', 'max-tokens', 'aborted', 'error'].includes(finish.kind)) {
      return fail('stream-failure', `unknown finish: ${String(finish.kind)}`);
    }
    const toolCalls = [];
    if (finish.kind !== 'max-tokens') {
      const indexes = [...this._toolCalls.keys()].sort((a, b) => a - b);
      for (const index of indexes) {
        const partial = this._toolCalls.get(index);
        if (typeof partial.id !== 'string' || partial.id.length === 0 || typeof partial.name !== 'string' || partial.name.length === 0) {
          return fail('invalid-tool-call', 'tool call id/name missing');
        }
        const raw = partial.arguments.trim().length === 0 ? '{}' : partial.arguments;
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return fail('invalid-tool-arguments', `tool ${partial.name}`);
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return fail('invalid-tool-arguments', `tool ${partial.name}: arguments must be an object`);
        }
        toolCalls.push({ id: partial.id, name: partial.name, arguments: parsed, raw });
      }
      if (finish.kind === 'tool-calls' && toolCalls.length === 0) return fail('stream-failure', 'tool-calls finish without tool calls');
      if (finish.kind === 'stop' && toolCalls.length > 0) return fail('stream-failure', 'stop finish with unexecuted tool calls');
    }
    return { ok: true, ...base, toolCalls };
  }
}

/**
 * 消费一个 AsyncIterable 并按协议组装；用于不需要中途停止的调用方和测试。
 * @param {AsyncIterable<unknown>} iterable
 * @returns {Promise<object>}
 */
export async function assembleReviewStream(iterable) {
  const assembler = new ReviewStreamAssembler();
  for await (const chunk of iterable) {
    assembler.push(chunk);
    if (assembler.postFinish) break;
  }
  return assembler.result();
}
