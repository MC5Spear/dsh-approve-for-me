/**
 * 真实调用链探针：用 DeepSeek 的 OpenAI 兼容接口跑一次完整的审查循环。
 *
 * 它把本插件的 `ctx.llm.stream` 请求映射成 `/chat/completions` 的 SSE 流，先用一个最小组装器
 * （`DeltaAssembler`）把 delta 还原成内容块并记录流末 `finish_reason` 与 `usage`——finish
 * 只在供应商显式给出 `finish_reason` 时记录实际值，HTTP 正常 EOF 仍未收到则保持未观测，
 * 不伪造缺省收尾——再把块与这两个观测值装进同一个流块交给消费侧组装器（`ProbeBlockAssembler`，与宿主
 * `BlockAssembler` 同形）——finish/usage 从生产侧原样贯通到 `lib/reviewer.js` 的判据读取处，
 * 不在消费侧另建空记录。验证的是 `lib/reviewer.js` 的消息序列（assistant tool_calls +
 * role:'tool' 回喂）与解析容错在真实模型上成立。
 *
 * PASS 判据（探针自身独立把关，不采信不可靠结论）：审查结论可解析（allow/deny）**且**审计行
 * 记录的流末 finish 为正常收尾（`stop`/`tool-calls`）。截断（`max-tokens`）、供应商失败
 * （`error:*`）或观测缺失的 finish 一律 FAIL——供应商 length 截断的残文恰为合法 JSON 也不得
 * 通过。用量（reasoningTokens/outputTokens）作为观测打印，缺失如实标注。
 *
 * 用法：node tools/probe-reviewer-live.mjs
 * 退出码：0 = 通过或优雅跳过（未验证）；1 = 协议被拒、结论不可解析或流末状态不可采信。
 * 任何输出都不含密钥。
 * @module tools/probe-reviewer-live
 */
import { pathToFileURL } from 'node:url';
import { readCredentialRef, credentialsFile } from './credentials.mjs';
import { createReadonlyTools } from '../lib/readonly-tools.js';
import * as prompt from '../lib/prompt.js';
import { createReviewer } from '../lib/reviewer.js';

const BASE_URL = (process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com').replace(/\/+$/u, '');
const TIMEOUT_MS = 180000;

/**
 * 解析命令行参数；默认不设输出上限（与 lib/config.js 的 reviewer.maxTokens 缺省 0 一致）。
 * 模型与档位缺省取 deepseek-flash/max，是本探针的手动诊断缺省，非插件 schema 缺省。
 * @returns {{model: string, effort: string, maxTokens: number, maxToolSteps: number}} 选项。
 */
function options() {
  const argv = process.argv.slice(2);
  const read = (flag, fallback) => {
    const index = argv.indexOf(flag);
    return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback;
  };
  return {
    model: read('--model', process.env.DSAFM_PROBE_MODEL ?? 'deepseek-flash'),
    effort: read('--effort', 'max'),
    maxTokens: Number(read('--max-tokens', '0')),
    maxToolSteps: Number(read('--max-tool-steps', '2')),
  };
}

const OPTIONS = options();

/**
 * 最小内容块组装器：文本按 index 累加，工具调用按 index 累加参数；
 * 另按宿主的 `BlockAssembler` 接口暴露 `finish` / `usage`（`lib/reviewer.js` 的判据来源）。
 * 这是**生产侧**记录器：真实 SSE 增量推进这里，流末观测值以它为准。
 */
export class DeltaAssembler {
  constructor() {
    this.texts = new Map();
    this.calls = new Map();
    // 未观测初态：只在供应商显式给出 finish_reason 时记录映射结果；EOF 仍未收到时保持
    // undefined。不得用 {kind:'stop'} 作回退值——缺失观测会伪装成正常收尾，让评估假 PASS。
    this.finishReason = undefined;
    this.usage = undefined;
  }

  /** @param {{index: number, delta: object, finishReason?: string, usage?: object}} chunk - 归一化增量。 */
  push(chunk) {
    if (typeof chunk.text === 'string' && chunk.text.length > 0) {
      this.texts.set(chunk.index, `${this.texts.get(chunk.index) ?? ''}${chunk.text}`);
    }
    for (const call of chunk.toolCalls ?? []) {
      const current = this.calls.get(call.index) ?? { id: '', name: '', arguments: '' };
      this.calls.set(call.index, {
        id: call.id ?? current.id,
        name: call.name ?? current.name,
        arguments: `${current.arguments}${call.arguments ?? ''}`,
      });
    }
    if (typeof chunk.finishReason === 'string') this.finishReason = mapFinishReason(chunk.finishReason);
    if (chunk.usage !== undefined) {
      this.usage = {
        outputTokens: chunk.usage.completion_tokens,
        ...(chunk.usage.completion_tokens_details?.reasoning_tokens === undefined
          ? {}
          : { reasoningTokens: chunk.usage.completion_tokens_details.reasoning_tokens }),
      };
    }
  }

  /** @returns {object[]} 组装后的块。 */
  blocks() {
    const blocks = [];
    for (const text of this.texts.values()) blocks.push({ type: 'text', text });
    for (const call of this.calls.values()) {
      blocks.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments });
    }
    return blocks;
  }

  /** 宿主 `BlockAssembler.finish` 的同名访问器；流未显式给出 finish_reason 时为 undefined（未观测）。 */
  get finish() {
    return this.finishReason;
  }
}

/**
 * 线格式 → 宿主 FinishReason 映射。目标 kind 与宿主 `dsh-llm-deepseek` 的 `stopReason`
 * 一致（stop/tool-calls/max-tokens）；注意词汇表不同——本表按 OpenAI 词汇
 * （`stop`/`tool_calls`/`length`）读线，宿主现行实现用 anthropic 词汇。
 * @param {string} reason - 线格式 `finish_reason`。
 * @returns {{kind: string, failure?: object}} 宿主 FinishReason。
 */
export function mapFinishReason(reason) {
  if (reason === 'stop') return { kind: 'stop' };
  if (reason === 'tool_calls') return { kind: 'tool-calls' };
  if (reason === 'length') return { kind: 'max-tokens' };
  return { kind: 'error', failure: { message: `model stopped: ${reason}`, code: reason.toUpperCase() } };
}

/** 假消息构造器：输入签名与 `@deepseek-ai/dsh-llm` 一致；user/assistant 输出同形，tool-result 为探针私有形状（由 toWireMessages 翻译成线格式）。 */
export const probeMessages = {
  createUserMessage: (input) => ({ role: 'user', content: input.content, source: input.source }),
  createAssistantMessage: (input) => ({ role: 'assistant', content: input.content, source: { kind: 'model', ...input.source } }),
  createToolResultMessage: (input) => ({
    role: 'user',
    content: [{ type: 'tool-result', toolCallId: input.callId, content: input.content, isError: input.isError }],
    source: { kind: 'tool', callId: input.callId },
  }),
};

/**
 * 把审查请求的 messages 翻译成 OpenAI 兼容线格式。
 * @param {object[]} list - 本插件的消息数组。
 * @returns {object[]} 线格式消息。
 */
function toWireMessages(list) {
  const wire = [];
  for (const message of list) {
    if (message.role === 'assistant') {
      const calls = message.content.filter((block) => block.type === 'tool-call');
      const text = message.content.filter((block) => block.type === 'text').map((block) => block.text).join('');
      wire.push({
        role: 'assistant',
        content: text,
        ...(calls.length === 0 ? {} : { tool_calls: calls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })) }),
      });
      continue;
    }
    const results = message.content.filter((block) => block.type === 'tool-result');
    if (results.length > 0) {
      for (const block of results) {
        wire.push({ role: 'tool', tool_call_id: block.toolCallId, content: block.content.map((inner) => inner.text ?? '').join('') });
      }
      continue;
    }
    wire.push({ role: 'user', content: message.content.map((block) => block.text ?? '').join('\n') });
  }
  return wire;
}

/**
 * 发起一次流式请求并把 SSE 增量交给组装器。
 * @param {string} apiKey - 凭据值。
 * @param {object} options - 本插件的 `GenerateOptions`。
 * @param {DeltaAssembler} assembler - 组装器。
 * @returns {Promise<{ok: true} | {ok: false, message: string}>} 结果。
 */
async function streamOnce(apiKey, options, assembler) {
  let response;
  try {
    response = await fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: options.model,
        messages: [{ role: 'system', content: options.system }, ...toWireMessages(options.messages)],
        ...(options.tools === undefined ? {} : { tools: options.tools.map((tool) => ({ type: 'function', function: tool })) }),
        // `maxTokens` 未设置（undefined）时不传该字段，与插件默认行为一致。
        ...(Number.isFinite(options.maxTokens) && options.maxTokens > 0 ? { max_tokens: options.maxTokens } : {}),
        ...(options.reasoningEffort === undefined || options.reasoningEffort === 'none' ? {} : { reasoning_effort: options.reasoningEffort }),
        temperature: options.temperature,
        stream: true,
        // 请供应商在流末附带 usage（OpenAI 兼容口径 `stream_options.include_usage`）；
        // 缺它多数实现不在流里送用量，流末观测只能缺失——缺失时如实打印，不假造数值。
        stream_options: { include_usage: true },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return { ok: false, message: `${error.name}: ${error.message}` };
  }
  if (!response.ok) {
    return { ok: false, message: `HTTP ${response.status}: ${(await response.text().catch(() => '')).slice(0, 300)}` };
  }
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') continue;
      let parsed;
      try {
        parsed = JSON.parse(payload);
      } catch {
        continue;
      }
      const choice = parsed?.choices?.[0];
      const delta = choice?.delta ?? {};
      assembler.push({
        index: 0,
        text: delta.content ?? '',
        toolCalls: (delta.tool_calls ?? []).map((call) => ({
          index: call.index ?? 0,
          id: call.id,
          name: call.function?.name,
          arguments: call.function?.arguments,
        })),
        ...(typeof choice?.finish_reason === 'string' ? { finishReason: choice.finish_reason } : {}),
        ...(parsed?.usage === undefined || parsed.usage === null ? {} : { usage: parsed.usage }),
      });
    }
  }
  return { ok: true };
}

/**
 * 生产侧观测打包成一次流块：块与流末 finish/usage **同块**送出——消费侧组装器从这一个块
 * 取得全部观测值，不另建第二份（空）记录，真实截断原因与用量由此贯通到审查判据。
 * finish 未观测（供应商未给出 finish_reason）时不占位伪造，该键缺席，消费侧同样停留在
 * 未观测状态。
 * @param {DeltaAssembler} assembler - 生产侧组装器（已收完线格式增量）。
 * @returns {{type: 'blocks', blocks: object[], finish?: object, usage?: object}} 流块。
 */
export function blocksChunk(assembler) {
  return {
    type: 'blocks',
    blocks: assembler.blocks(),
    ...(assembler.finish === undefined ? {} : { finish: assembler.finish }),
    ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
  };
}

/**
 * 与宿主 `BlockAssembler` 同形的**消费侧**桩：`push` 接收 `blocksChunk` 的块并记录随块
 * 送出的 finish/usage；`finish` / `usage` 访问器正是 `lib/reviewer.js` 的判据读取处。
 * 观测值来自生产侧的真实记录；流未送来 finish 时保持与 `DeltaAssembler` 同义的**未观测**
 * 初值 undefined（不伪造 stop），不在消费侧自造截断或失败，也不吞掉它们。
 */
export class ProbeBlockAssembler {
  constructor() {
    this.current = [];
    this.finishValue = undefined;
    this.usageValue = undefined;
  }

  /** @param {{blocks?: object[], finish?: object, usage?: object}} chunk - 流块。 */
  push(chunk) {
    if (chunk?.blocks !== undefined) {
      this.current = chunk.blocks;
      if (chunk.finish !== undefined) this.finishValue = chunk.finish;
      if (chunk.usage !== undefined) this.usageValue = chunk.usage;
    }
    // 其余 delta 形态在探针的流里不出现；出现即忽略，不在消费侧做第二套组装。
  }

  /** @returns {object[]} 组装后的块。 */
  blocks() {
    return this.current;
  }

  /** 宿主 `BlockAssembler.finish` 的同名访问器；流未送来 finish 时为 undefined（未观测）。 */
  get finish() {
    return this.finishValue;
  }

  /** 宿主 `BlockAssembler.usage` 的同名访问器。 */
  get usage() {
    return this.usageValue;
  }
}

/** 审计行 finish 标签里可支撑 PASS 的正常收尾；`max-tokens` 与 `error:*` 不在其中。 */
const SOUND_FINISH = new Set(['stop', 'tool-calls']);

/**
 * 探针自身的 PASS 门槛（独立于 reviewer 内部实现的善意）：结论可解析**且**审计行记录的
 * 流末 finish 为正常收尾才 PASS。截断（`max-tokens`）、供应商失败（`error:*`）或 finish
 * 观测缺失一律 FAIL——残文恰为合法 JSON 也不得通过，验证工具不自造通过。
 * @param {{decision?: string, reason?: unknown}} verdict - 审查判定。
 * @param {{finish?: string} | undefined} reviewLine - 审计行的 review 阶段记录。
 * @returns {{code: number, text: string}} 退出码与结果行。
 */
export function assessOutcome(verdict, reviewLine) {
  const finish = reviewLine?.finish;
  const parsed = verdict?.decision === 'allow' || verdict?.decision === 'deny';
  if (parsed && typeof finish === 'string' && SOUND_FINISH.has(finish)) {
    return { code: 0, text: `RESULT: PASS — 审查循环在真实模型上完成并给出可解析结论（finish=${finish}）` };
  }
  const detail = parsed
    ? typeof finish === 'string'
      ? `流末状态不可采信（finish=${finish}）——截断/失败收尾的残文不作数`
      : 'finish 观测缺失（EOF 未收到 finish_reason）——按未验证处理，不得计为正常收尾'
    : `结论不可解析：${verdict?.reason}`;
  return { code: 1, text: `RESULT: FAIL — ${detail}` };
}

/**
 * 组装假 `ctx.llm`：每次 `stream` 用独立 `DeltaAssembler` 收线格式增量，收尾后把
 * `blocksChunk`（块＋流末观测）一次给全。`lastObserved` 返回最后一次流的 finish/usage，
 * 供主流程打印用量观测；观测不到时保持 undefined，如实标注。
 * @param {string} apiKey - 凭据值。
 * @returns {{llm: object, lastObserved: () => {finish?: object, usage?: object} | undefined}} 桩。
 */
function createLlmStub(apiKey) {
  let last;
  return {
    llm: {
      stream(options) {
        const assembler = new DeltaAssembler();
        let result;
        const ready = (async () => {
          result = await streamOnce(apiKey, options, assembler);
        })();
        return (async function* generate() {
          await ready;
          if (result?.ok !== true) throw new Error(result?.message ?? 'stream failed');
          last = { finish: assembler.finish, ...(assembler.usage === undefined ? {} : { usage: assembler.usage }) };
          yield blocksChunk(assembler);
        })();
      },
    },
    lastObserved: () => last,
  };
}

/** 主流程：读凭据 → 组审查器 → 真实跑一轮 → 按独立门槛判定并退出。 */
async function main() {
  const credentials = credentialsFile();
  const credential = readCredentialRef(credentials, 'DEEPSEEK_API_KEY');
  if (credential.ok !== true) {
    process.stdout.write(`RESULT: SKIP — 未验证：${credential.reason}\n`);
    process.exit(0);
  }

  const auditLines = [];
  const tools = createReadonlyTools({ rootDir: process.cwd(), timeoutMs: 5000, audit: (fields) => auditLines.push(fields) });
  const { llm, lastObserved } = createLlmStub(credential.value);
  const reviewer = createReviewer({
    llm,
    blocks: { BlockAssembler: ProbeBlockAssembler },
    messages: probeMessages,
    tools,
    prompt,
    audit: (fields) => auditLines.push(fields),
  });

  const verdict = await reviewer.review(
    { toolName: 'pwsh', reason: 'escalate sandbox to danger-full-access: probe' },
    { command: 'node tools/probe-reviewer-live.mjs', cwd: process.cwd(), arguments: { command: 'node tools/probe-reviewer-live.mjs' } },
    { fields: { mode: 'danger-full-access' }, evidence: 'user: 请运行这个探针脚本检查插件行为' },
    {
      // 与生产同形：`reviewer` 分节用 `lib/config.js` 的字段名，默认 `maxTokens = 0`（不传上限）；
      // 温度不硬编码——未指定＝审查请求不传温度（requirements §5.2）。
      reviewer: { maxTokens: OPTIONS.maxTokens, maxToolSteps: OPTIONS.maxToolSteps },
      audit: { includePrompt: false, includeRaw: false },
      resolution: { provider: 'deepseek-official', model: OPTIONS.model, layer: 'user', effort: OPTIONS.effort },
    },
    { id: 'probe', signal: AbortSignal.timeout(TIMEOUT_MS) },
  );

  const toolLines = auditLines.filter((entry) => entry.phase === 'tool');
  const reviewLine = auditLines.find((entry) => entry.phase === 'review');
  const observed = lastObserved();
  process.stdout.write(`[probe] model=${OPTIONS.model} effort=${OPTIONS.effort} maxTokens=${OPTIONS.maxTokens > 0 ? OPTIONS.maxTokens : 'unset'}\n`);
  process.stdout.write(`[probe] decision=${verdict.decision} risk=${verdict.risk ?? '-'} tools=${verdict.toolCalls}\n`);
  process.stdout.write(`[probe] last stream: finish=${observed?.finish?.kind ?? '-'} usage=${observed === undefined || observed.usage === undefined ? '-' : JSON.stringify(observed.usage)}\n`);
  process.stdout.write(`[probe] audit: finish=${reviewLine?.finish ?? '-'} reasoningTokens=${reviewLine?.reasoningTokens ?? '-'} degraded=${reviewLine?.degraded ?? '-'}\n`);
  process.stdout.write(`[probe] tool audit lines=${toolLines.length}\n`);
  process.stdout.write(`[probe] reason=${String(verdict.reason).slice(0, 200)}\n`);
  const assessment = assessOutcome(verdict, reviewLine);
  process.stdout.write(`${assessment.text}\n`);
  process.exit(assessment.code);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
