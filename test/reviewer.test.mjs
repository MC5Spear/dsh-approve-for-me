import assert from 'node:assert/strict';
import test from 'node:test';
import { createReviewer, finishDegraded, finishTag, parseAssessment, PLUGIN_STOP_ABORT_MESSAGE, retryableOutcome, REVIEW_MAX_ATTEMPTS, REF_BINDINGS_MAX, EVIDENCE_QUERIES_MAX, EXCERPT_MAX_BYTES, authorizationBasisSummaryOf, coverageSummaryOf, materialScopeSummaryOf } from '../lib/reviewer.js';
import { REVIEW_SUPERSEDED, REVIEW_TIMEOUT_ABORT_MESSAGE } from '../lib/gate.js';
import { agentT } from '../lib/agent-texts.js';
import { REDACTION_FAILED, REDACTION_AMBIGUOUS } from '../lib/transcript.js';
import { DEFAULT_REDACT_PATTERNS } from '../lib/policy.js';
import { errorCopyFailures } from './helpers/error-copy-facts.mjs';

/**
 * 假组装器：模拟 `BlockAssembler` 的对外行为，含 `finish` / `usage` 访问器（design §3.7）。
 * `finish` 由本次流的最后一个 `{type:'finish', reason}` 决定，与宿主一致。
 */
class FakeAssembler {
  constructor() {
    this.blocks_ = [];
    this.finish_ = { kind: 'stop' };
    this.usage_ = undefined;
  }

  push(chunk) {
    if (chunk?.type === 'finish') {
      this.finish_ = chunk.reason;
      return;
    }
    if (chunk?.type === 'usage') {
      this.usage_ = chunk.usage;
      return;
    }
    if (chunk?.block !== undefined) this.blocks_.push(chunk.block);
  }

  blocks() {
    return [...this.blocks_];
  }

  get finish() {
    return this.finish_;
  }

  get usage() {
    return this.usage_;
  }
}

/** 假消息构造器：保留审查循环真正关心的字段。 */
const messages = {
  createUserMessage: (input) => ({ role: 'user', content: input.content, source: input.source }),
  createAssistantMessage: (input) => ({ role: 'assistant', content: input.content, source: { kind: 'model', ...input.source } }),
  createToolResultMessage: (input) => ({
    role: 'tool-result',
    callId: input.callId,
    content: input.content,
    isError: input.isError,
  }),
};

const prompt = {
  buildSystem: () => 'SYSTEM',
  buildUserTexts: (input) => ({ evidenceText: `EV:${input.evidence}`, actionText: 'ACTION' }),
};

/** 文本块替身：最终正文由审查循环按此拼接。 */
const text = (value) => ({ type: 'text', text: value });
/** 工具调用块替身（id/name/arguments 与宿主块同形）。 */
const call = (id, name, args) => ({ type: 'tool-call', id, name, arguments: args });

/**
 * 构造一次审查调用的全部依赖。
 * @param {Array<{blocks: object[], finish?: object, usage?: object, throws?: string|Function, beforeFinish?: Function, beforeBlock?: Function}>} turns - 每次 `llm.stream`
 *   返回的块序列（可选流末原因与用量）；`throws` 让该次流一开始迭代就抛错（网络错替身，design §5.2），
 *   为函数时先调用（可在抛错前触发中止等副作用）；`beforeFinish` 在最后一个 finish 块前调用
 *   （模拟中止落在流内、连接拆除后流正常收尾的形态）；`beforeBlock(i)` 在产出第 i 块前调用
 *   （可在流中触发请求信号中止）。
 * @param {object} [options] - 覆盖项：工具实现、配置、onReview 回调、pre（screen 前置结果：fields/evidence/evidenceDegraded/locatedDegraded）。
 * @returns {{review: Function, requests: object[], audits: object[], toolRuns: object[], delivered: number[]}} 测试句柄
 *   （`delivered[i]`＝第 i 次流实际产出的块数——信号消费替身在中止后停块，该读数随之下降）。
 */
function harness(turns, options = {}) {
  const requests = [];
  const audits = [];
  const toolRuns = [];
  const delivered = [];
  let index = 0;
  const llm = {
    stream(request) {
      // 快照消息数组：审查循环会继续向同一数组追加，测试要看到当时的形状。
      requests.push({ ...request, messages: [...request.messages] });
      const turn = turns[Math.min(index, turns.length - 1)];
      const streamIndex = index;
      index += 1;
      if (turn.throws !== undefined) {
        // 流迭代中途抛错的最小替身：首块前即抛（与真实网络错在 for await 处被捕获同路径）；
        // throws 为函数时先调用（可在抛错前触发中止等副作用），返回值作错误文本。
        return (async function* generate() {
          const message = typeof turn.throws === 'function' ? turn.throws() : turn.throws;
          throw new Error(message);
        })();
      }
      return (async function* generate() {
        let produced = 0;
        for (const [blockIndex, block] of turn.blocks.entries()) {
          // beforeBlock 先于信号检查：钩子触发中止后，本次检查立即观察到。
          if (typeof turn.beforeBlock === 'function') turn.beforeBlock(blockIndex);
          // 信号消费：真实宿主流在请求信号中止后停止产块——替身同款（首块必产，
          // 保证中止可落在流中）。审查器若不把 opts.signal／streamAbort 并入送模请求的
          // signal，本检查永不为真——「不传信号／不移交 streamAbort」在下列用例中变红。
          if (blockIndex > 0 && request.signal?.aborted === true) {
            delivered[streamIndex] = produced;
            return;
          }
          produced += 1;
          yield { type: 'block', index: blockIndex, block };
        }
        delivered[streamIndex] = produced;
        if (turn.usage !== undefined) yield { type: 'usage', usage: turn.usage };
        // beforeFinish：在最后一个 finish 块前注入副作用（如触发中止），模拟「中止落在流内、
        // 连接拆除后流以空载荷正常收尾」的形态（不抛错）。
        if (typeof turn.beforeFinish === 'function') turn.beforeFinish();
        yield { type: 'finish', reason: turn.finish ?? { kind: 'stop' } };
      })();
    },
  };
  const tools = {
    schemas: [{ name: 'read_file' }],
    run: async (name, args) => {
      toolRuns.push({ name, args });
      if (options.toolThrows === true) throw new Error('tool exploded');
      return { text: `result:${name}`, isError: false };
    },
  };
  const reviewer = createReviewer({
    llm,
    blocks: { BlockAssembler: FakeAssembler },
    messages,
    tools,
    prompt,
    audit: (fields) => audits.push(fields),
    ...(options.onReview === undefined ? {} : { onReview: options.onReview }),
  });
  const cfg = {
    reviewer: { maxTokens: 512, temperature: 0, maxToolSteps: 4, reasoningEffort: 'low', timeoutMs: 1000 },
    audit: { includePrompt: false, includeRaw: false },
    resolution: { provider: 'deepseek-official', model: 'deepseek-v4-flash', layer: 'user', effort: 'low' },
    ...options.cfg,
  };
  return {
    requests,
    audits,
    toolRuns,
    delivered,
    review: (reviewOpts) => reviewer.review(
      { toolName: 'pwsh', reason: 'escalate sandbox to danger-full-access: x' },
      { command: 'npm i' },
      options.pre ?? { fields: {}, evidence: 'E' },
      cfg,
      { id: 'r1', signal: new AbortController().signal, ...reviewOpts },
    ),
  };
}

test('parseAssessment：整段 JSON', () => {
  const verdict = parseAssessment('{"risk_level":"medium","user_authorization":"high","outcome":"allow","rationale":"scoped"}');
  assert.deepEqual(
    { decision: verdict.decision, risk: verdict.risk, authorization: verdict.authorization, reason: verdict.reason },
    { decision: 'allow', risk: 'medium', authorization: 'high', reason: 'scoped' },
  );
});

test('parseAssessment：散文包裹与缺省填充', () => {
  const wrapped = parseAssessment('Here is my answer:\n{"outcome":"deny","risk_level":"critical"}\nThanks.');
  assert.equal(wrapped.decision, 'deny');
  assert.equal(wrapped.risk, 'critical');
  assert.equal(wrapped.authorization, 'unknown');
  assert.match(wrapped.reason, /No rationale/);

  const allowWithoutRisk = parseAssessment('{"outcome":"allow"}');
  assert.equal(allowWithoutRisk.risk, 'low');

  const denyWithoutRisk = parseAssessment('{"outcome":"deny"}');
  assert.equal(denyWithoutRisk.risk, 'high');
});

test('parseAssessment：空 payload / 畸形 JSON / 非法 outcome 一律 error', () => {
  assert.deepEqual(pick(parseAssessment('')), { decision: 'error', reason: 'empty payload' });
  assert.deepEqual(pick(parseAssessment('   ')), { decision: 'error', reason: 'empty payload' });
  assert.deepEqual(pick(parseAssessment('{"outcome": "allow"')), { decision: 'error', reason: 'not valid JSON' });
  assert.equal(parseAssessment('{"outcome":"maybe"}').decision, 'error');
  assert.equal(parseAssessment('{"risk_level":"low"}').decision, 'error');
});

test('parseAssessment：缺省填充记为 fieldsDefaulted，与审计行截断无关（design §8.2）', () => {
  assert.equal(parseAssessment('{"outcome":"allow","risk_level":"low","user_authorization":"high"}').fieldsDefaulted, false);
  assert.equal(parseAssessment('{"outcome":"allow"}').fieldsDefaulted, true);
  assert.equal(parseAssessment('').fieldsDefaulted, false);
});

/** 只取断言关心的两个字段。 */
function pick(verdict) {
  return { decision: verdict.decision, reason: verdict.reason };
}

test('review：一轮工具调用后回喂并解析最终 JSON', async () => {
  const h = harness([
    { blocks: [text('let me check'), call('c1', 'read_file', '{"path":"a.txt"}')] },
    { blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"medium","rationale":"ok"}')] },
  ]);
  const verdict = await h.review();
  assert.equal(verdict.decision, 'allow');
  assert.equal(verdict.risk, 'low');
  assert.equal(verdict.toolCalls, 1);
  assert.deepEqual(h.toolRuns, [{ name: 'read_file', args: { path: 'a.txt' } }]);

  // reviewer.js 头注不变量 I5（每个 tool-call 恰一条 ToolResultMessage）／I6（先 assistant 再 tool）：
  // 第一次请求带工具与两条 user 消息；第二次追加 assistant(tool_calls) + tool result。
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[0].messages.length, 2);
  assert.equal(h.requests[0].tools.length, 1);
  const second = h.requests[1].messages;
  assert.equal(second.length, 4);
  assert.equal(second[2].role, 'assistant');
  assert.equal(second[2].content[1].type, 'tool-call');
  assert.equal(second[3].role, 'tool-result');
  assert.equal(second[3].callId, 'c1');
  assert.equal(second[3].isError, false);
});

test('review：多个工具调用逐个配对，非法 JSON 参数仍回喂 isError（reviewer.js 头注不变量 I7：参数解析失败也回喂错误结果）', async () => {
  const h = harness(
    [
      { blocks: [call('c1', 'read_file', '{"path":"a"}'), call('c2', 'grep', 'not-json')] },
      { blocks: [text('{"outcome":"deny","rationale":"nope"}')] },
    ],
    // 回喂文案断言按 zh 档写（zh 档文案为静态字典值，字节稳定）：显式声明语言，不依赖回落方向。
    { cfg: { language: { agent: 'zh' } } },
  );
  const verdict = await h.review();
  assert.equal(verdict.decision, 'deny');
  assert.equal(verdict.toolCalls, 2);
  const results = h.requests[1].messages.filter((message) => message.role === 'tool-result');
  assert.deepEqual(results.map((message) => message.callId), ['c1', 'c2']);
  assert.equal(results[1].isError, true);
  assert.match(results[1].content[0].text, /不是合法 JSON/);
});

test('review：工具抛错视为无证据，循环继续', async () => {
  const h = harness(
    [
      { blocks: [call('c1', 'read_file', '{"path":"a"}')] },
      { blocks: [text('{"outcome":"allow","rationale":"continued"}')] },
    ],
    { toolThrows: true },
  );
  const verdict = await h.review();
  assert.equal(verdict.decision, 'allow');
  const result = h.requests[1].messages.find((message) => message.role === 'tool-result');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /tool exploded/);
});

test('review：回喂错误文本按 language.agent 切换——参数非法与工具失败两路径（两语言行为差异）', async () => {
  // 一轮内两条回喂路径同时触发：c1 参数合法但工具抛错（execFailed）、c2 参数非合法 JSON（argsJsonInvalid）。
  const turns = [
    { blocks: [call('c1', 'read_file', '{"path":"a"}'), call('c2', 'grep', 'not-json')] },
    { blocks: [text('{"outcome":"deny","rationale":"nope"}')] },
  ];
  const resultsOf = async (language) => {
    const h = harness(turns, { toolThrows: true, cfg: { language } });
    await h.review();
    return h.requests[1].messages.filter((message) => message.role === 'tool-result');
  };

  const zh = await resultsOf({ agent: 'zh' });
  assert.equal(zh[0].isError, true);
  assert.deepEqual(errorCopyFailures('tool', 'zh', agentT('zh', 'tool.execFailed')), []);
  assert.equal(zh[0].content[0].text, agentT('zh', 'tool.execFailed').replace('{name}', 'read_file').replace('{error}', 'tool exploded'));
  assert.equal(zh[1].isError, true);
  assert.deepEqual(errorCopyFailures('args', 'zh', agentT('zh', 'tool.argsJsonInvalid')), []);
  assert.ok(zh[1].content[0].text.startsWith(agentT('zh', 'tool.argsJsonInvalid').split('{error}')[0]), '中文参数非法回喂来自语言模板');

  const en = await resultsOf({ agent: 'en' });
  assert.equal(en[0].isError, true);
  assert.deepEqual(errorCopyFailures('tool', 'en', agentT('en', 'tool.execFailed')), []);
  assert.equal(en[0].content[0].text, agentT('en', 'tool.execFailed').replace('{name}', 'read_file').replace('{error}', 'tool exploded'));
  assert.equal(en[1].isError, true);
  assert.deepEqual(errorCopyFailures('args', 'en', agentT('en', 'tool.argsJsonInvalid')), []);
  assert.ok(en[1].content[0].text.startsWith(agentT('en', 'tool.argsJsonInvalid').split('{error}')[0]), '英文参数非法回喂来自语言模板');
  for (const message of en) {
    assert.doesNotMatch(message.content[0].text, /不是合法 JSON/u, 'en 档不得残留 zh 档短语');
    assert.doesNotMatch(message.content[0].text, /失败：/u, 'en 档不得残留 zh 档模板');
  }
  assert.doesNotMatch(zh[0].content[0].text, /failed:/u, 'zh 档不得残留 en 档模板');
  // 变红判据：若回喂退回硬编码 zh，en 档整句等值断言与两条
  // doesNotMatch 双红；若 cfg.language.agent 不再驱动回喂语言（两档同文），zh[0]/en[0]
  // 的整句断言其一必红（两档文本不可能同时等于两种模板）。
});

test('review：工具轮次超限后追加「请直接给出结论」且不再带工具（requirements §5.4 缺省 en，zh 档可切）', async () => {
  const turns = [
    { blocks: [call('c1', 'read_file', '{"path":"a"}')] },
    { blocks: [call('c2', 'read_file', '{"path":"b"}')] },
    { blocks: [text('{"outcome":"deny","rationale":"budget"}')] },
  ];
  // 未配置 language 时 Agent 提示回落 en（＝schema 默认档；回落谓词单源 agentLangOf）。
  const h = harness(turns, { cfg: { reviewer: { maxTokens: 512, temperature: 0, maxToolSteps: 2, reasoningEffort: 'low', timeoutMs: 1000 } } });
  const verdict = await h.review();
  assert.equal(verdict.decision, 'deny');
  assert.equal(h.requests.length, 3);
  assert.equal(h.requests[2].tools, undefined);
  const last = h.requests[2].messages[h.requests[2].messages.length - 1];
  assert.match(last.content[0].text, /The tool round budget is exhausted/u, '缺省档应为英文轮次用尽指令');

  // zh 档：同一 harness 换 language.agent 后指令变中文（行为差异断言，非存在性）。
  const hz = harness(turns, { cfg: { language: { agent: 'zh' }, reviewer: { maxTokens: 512, temperature: 0, maxToolSteps: 2, reasoningEffort: 'low', timeoutMs: 1000 } } });
  await hz.review();
  const lastZh = hz.requests[2].messages[hz.requests[2].messages.length - 1];
  assert.match(lastZh.content[0].text, /工具轮次已用完/u, 'zh 档应为中文轮次用尽指令');
  assert.doesNotMatch(lastZh.content[0].text, /The tool round budget is exhausted/u, 'zh 档不得残留英文指令');
});

test('review：无模型可用时不发起请求，返回 error 并记录 degraded=all', async () => {
  const h = harness([{ blocks: [text('{}')] }], {
    cfg: { resolution: { layer: 'unavailable', effort: 'none', degraded: 'all' } },
  });
  const verdict = await h.review();
  assert.equal(verdict.decision, 'error');
  assert.equal(h.requests.length, 0);
  assert.equal(verdict.fields.degraded, 'all');
});

test('早退路径不丢采集状态：layer=unavailable 时 evidenceDegraded 并入降级清单与 all', async () => {
  const h = harness([{ blocks: [text('{}')] }], {
    cfg: { resolution: { layer: 'unavailable', effort: 'none', degraded: 'all' } },
    pre: { fields: { degraded: 'none' }, evidence: '', evidenceDegraded: ['transcript-read-failed'] },
  });
  const verdict = await h.review();
  assert.equal(verdict.decision, 'error');
  // 三源合并（seed→degraded）：早退路径的 fields.degraded 同含采集标记与 all，顺序＝采集标记在前。
  assert.equal(verdict.fields.degraded, 'transcript-read-failed,all');
  const reviewLine = h.audits.find((entry) => entry.phase === 'review');
  assert.equal(reviewLine.degraded, 'transcript-read-failed,all', '审计 review 行同口径');
});

test('三源合并与去重：evidenceDegraded＋locatedDegraded＋fields.degraded 同给 → 各标记恰一次', async () => {
  const h = harness([{ blocks: [text('{"outcome":"deny","rationale":"x"}')] }], {
    pre: {
      fields: { degraded: 'command' },
      evidence: 'E',
      evidenceDegraded: ['transcript-truncated'],
      locatedDegraded: ['command', 'cwd'],
    },
  });
  const verdict = await h.review();
  assert.equal(verdict.decision, 'deny');
  // command 在 locatedDegraded 与 fields.degraded 同给 → verdictFields.degraded 中恰一次；
  // 多值顺序＝降级初值（三源 Set 去重）接续审查期标记。
  assert.equal(verdict.fields.degraded, 'transcript-truncated,command,cwd');
  const reviewLine = h.audits.find((entry) => entry.phase === 'review');
  assert.equal(reviewLine.degraded, 'transcript-truncated,command,cwd', '审计与判定同源');
});

test('未完成原因清单去重：早退路径 concat 与三源既有标记不重复（design §8.2 degraded 词汇表）', async () => {
  const h = harness([], {
    cfg: { resolution: { provider: 'p1', model: 'm1', layer: 'unavailable', effort: 'low' } },
    pre: { fields: { degraded: 'all' }, evidence: 'E' },
  });
  const verdict = await h.review();
  assert.equal(verdict.decision, 'error', '模型不可用早退');
  // 早退分支 concat('all') 不检查在场：三源已带 all 时汇合点去重后恰一次（不得出现重复串值）。
  assert.equal(verdict.fields.degraded, 'all', '同标记在审计与记录里只出现一次');
});

test('review：Verdict.fields 是审计字段的唯一投影（design §8.2 词汇表）', async () => {
  const h = harness([
    {
      blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"fine"}')],
      usage: { outputTokens: 12, reasoningTokens: 34 },
    },
  ]);
  const verdict = await h.review();
  assert.deepEqual(verdict.fields, {
    risk: 'low',
    auth: 'high',
    tools: 0,
    degraded: 'none',
    layer: 'user',
    model: 'deepseek-official/deepseek-v4-flash',
    effort: 'low',
    finish: 'stop',
    reasoningTokens: 34,
    fieldsDefaulted: false,
    reason: 'fine',
  });
  const reviewLine = h.audits.find((entry) => entry.phase === 'review');
  assert.equal(reviewLine.risk, 'low');
  assert.equal(reviewLine.degraded, 'none');
  assert.equal(reviewLine.finish, 'stop');
  assert.equal(reviewLine.reasoningTokens, 34);
});

test('review：截断的 JSON 仍判 error（既有行为保留）', async () => {
  const h = harness([
    { blocks: [text('{"outcome":"allow","rationale":"trunca')], finish: { kind: 'max-tokens' } },
  ]);
  const verdict = await h.review();
  assert.equal(verdict.decision, 'error');
  assert.equal(verdict.reason, 'output truncated');
  assert.equal(verdict.fields.degraded, 'output-truncated');
});

test('review：max-tokens 截断时即使正文是合法 JSON 也不采信（design §3.7）', async () => {
  const h = harness([
    {
      blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"truncated but parses"}')],
      finish: { kind: 'max-tokens' },
      usage: { reasoningTokens: 512 },
    },
  ]);
  const verdict = await h.review();
  assert.equal(verdict.decision, 'error');
  assert.equal(verdict.reason, 'output truncated');
  assert.equal(verdict.fields.degraded, 'output-truncated');
  assert.equal(verdict.fields.finish, 'max-tokens');
  assert.equal(verdict.fields.reasoningTokens, 512);
  const reviewLine = h.audits.find((entry) => entry.phase === 'review');
  assert.equal(reviewLine.decision, 'error');
});

test('review：空响应（EMPTY_RESPONSE）记 degraded=output-empty 并 fail-closed（design §3.7）', async () => {
  const h = harness([
    { blocks: [], finish: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'no content' } } },
  ]);
  const verdict = await h.review();
  // EMPTY_RESPONSE 属可重试类（design §5.2）——同款失败重试一次后仍失败，reason 带尝试进度。
  assert.equal(h.requests.length, 2);
  assert.equal(verdict.decision, 'error');
  assert.equal(verdict.reason, 'attempt 2/2: empty payload');
  assert.equal(verdict.fields.degraded, 'output-empty');
  assert.equal(verdict.fields.finish, 'error:EMPTY_RESPONSE');
  // 流收尾路径的 raw 行每请求一次（重试不翻倍），finish 落最终尝试的观测。
  assert.equal(h.audits.filter((row) => row.phase === 'raw').length, 1);
});

test('供应商失败码收尾不采信残留正文（requirements §3.5）：合法 allow 正文后以错误收尾＝故障结算', async () => {
  // 供应商先返回完整可解析的 allow 正文、再以失败码收尾，且重试用尽仍同款：失败流的正文
  // 不是有效结论，不能由它形成允许——必须按故障结算，失败码留在 reason 里可辨认。
  const h = harness([
    {
      blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"bait"}')],
      finish: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: 'boom' } },
    },
  ]);
  const verdict = await h.review();
  assert.equal(verdict.decision, 'error');
  assert.match(verdict.reason, /attempt 2\/2: stream failed \(error:INVALID_REQUEST: boom\)/);
  assert.equal(verdict.fields.finish, 'error:INVALID_REQUEST');
  assert.ok(!String(verdict.fields.degraded).includes('output-empty'), '有正文的失败收尾不记无响应标记');

  // 无 failure 细节的裸 error 收尾同口径，reason 不含失败码也不含 allow。
  const bare = harness([{ blocks: [text('{"outcome":"allow"}')], finish: { kind: 'error' } }]);
  const bareVerdict = await bare.review();
  assert.equal(bareVerdict.decision, 'error');
  assert.match(bareVerdict.reason, /stream failed \(error\)/);
  assert.ok(!bareVerdict.reason.includes('allow'));
});

test('供应商失败原因可辨认：失败码与供应商消息进 reason，参数错误、额度耗尽、安全拒绝互不混淆', async () => {
  // 类别不同靠失败码区分；同码不同因靠供应商消息区分。reason 保留真实原因（出口脱敏照常）。
  const parameterError = await harness([
    { blocks: [], finish: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: 'invalid temperature value 2.5' } } },
  ]).review();
  const quotaExhausted = await harness([
    { blocks: [], finish: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'quota exhausted for this key' } } },
  ]).review();
  const safetyRefusal = await harness([
    { blocks: [], finish: { kind: 'error', failure: { code: 'CONTENT_FILTER', message: 'request rejected by safety policy' } } },
  ]).review();
  assert.equal(parameterError.decision, 'error');
  assert.equal(quotaExhausted.decision, 'error');
  assert.equal(safetyRefusal.decision, 'error');
  assert.match(parameterError.reason, /stream failed \(error:INVALID_REQUEST: invalid temperature value 2\.5\)/);
  assert.match(quotaExhausted.reason, /stream failed \(error:RATE_LIMIT: quota exhausted for this key\)/);
  assert.match(safetyRefusal.reason, /stream failed \(error:CONTENT_FILTER: request rejected by safety policy\)/);
  assert.notEqual(parameterError.reason, quotaExhausted.reason, '参数错误与额度耗尽不得折叠为同一句');
  assert.notEqual(quotaExhausted.reason, safetyRefusal.reason, '额度耗尽与安全拒绝不得折叠为同一句');
});

test('失败码后重试成功则采信新结论（design §5.2）：首次失败码带残留正文，第二次正常 stop 出 deny', async () => {
  const h = harness([
    {
      blocks: [text('{"outcome":"allow","rationale":"residual"}')],
      finish: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: 'x' } },
    },
    { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"second"}')] },
  ]);
  const verdict = await h.review();
  assert.equal(verdict.decision, 'deny');
  assert.equal(verdict.reason, 'second');
  assert.equal(verdict.fields.finish, 'stop');
});

test('失败码收尾的空正文按故障结算（requirements §3.5）：失败码口径优先于无响应，重试用尽仍失败', async () => {
  const h = harness([
    { blocks: [], finish: { kind: 'error', failure: { code: 'CONTENT_FILTER', message: 'blocked' } } },
  ]);
  const verdict = await h.review();
  assert.equal(verdict.decision, 'error');
  assert.match(verdict.reason, /attempt 2\/2: stream failed \(error:CONTENT_FILTER: blocked\)/);
  assert.equal(verdict.fields.finish, 'error:CONTENT_FILTER');
});

test('review：普通 stop 但模型没给正文时按无响应记 output-empty（与 EMPTY_RESPONSE 同口径，design §3.7）', async () => {
  const h = harness([{ blocks: [] }]);
  const verdict = await h.review();
  // 空输出（finish 正常收尾、无文本块）属可重试类——替身重复同款轮次，重试用尽仍空。
  assert.equal(h.requests.length, 2);
  assert.equal(verdict.decision, 'error');
  assert.equal(verdict.reason, 'attempt 2/2: empty payload');
  // design §3.7 把「error:EMPTY_RESPONSE 或空正文」在同句定义为无响应：正常收尾无正文
  // 与供应商失败码路径同收敛口径——同为 fail-closed 且记同一降级标记，不落 none。
  assert.equal(verdict.fields.degraded, 'output-empty');
  assert.equal(verdict.fields.finish, 'stop', 'finish 观测保持真实收尾原因（无失败码）');
  // 纯空白正文同口径：trim 后无内容＝无正文。
  const ws = harness([{ blocks: [text('   \n  ')] }]);
  const wsVerdict = await ws.review();
  assert.equal(wsVerdict.decision, 'error');
  assert.equal(wsVerdict.fields.degraded, 'output-empty');
  // 有正文且正常解析的对照组：无任何标记。
  const ok = harness([{ blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"fine"}')] }]);
  const okVerdict = await ok.review();
  assert.equal(okVerdict.decision, 'allow');
  assert.equal(okVerdict.fields.degraded, 'none');
});

test('review：有正文但不可解析（畸形输出）不串无响应/截断标记（口径保持）', async () => {
  const h = harness([{ blocks: [text('这不是 JSON')] }, { blocks: [text('还是不是')] }]);
  const verdict = await h.review();
  // 有正文＝有响应，不在空输出可重试类：一次尝试即收敛（design §5.2 可重试谓词）。
  assert.equal(h.requests.length, 1);
  assert.equal(verdict.decision, 'error');
  assert.equal(verdict.reason, 'not valid JSON');
  assert.equal(verdict.fields.degraded, 'none', '畸形输出不加审查侧标记（与无响应、截断两口径都不串）');
});

test('finishTag / finishDegraded：宿主 FinishReason 的收敛规则', () => {
  assert.equal(finishTag({ kind: 'max-tokens' }), 'max-tokens');
  assert.equal(finishTag({ kind: 'error', failure: { code: 'EMPTY_RESPONSE' } }), 'error:EMPTY_RESPONSE');
  assert.equal(finishTag('stop'), 'stop');
  assert.equal(finishTag(undefined), undefined);
  assert.equal(finishDegraded({ kind: 'max-tokens' }), 'output-truncated');
  assert.equal(finishDegraded({ kind: 'error', failure: { code: 'EMPTY_RESPONSE' } }), 'output-empty');
  assert.equal(finishDegraded({ kind: 'error', failure: { code: 'CONTENT_FILTER' } }), undefined);
  assert.equal(finishDegraded({ kind: 'stop' }), undefined);
  assert.equal(finishDegraded(undefined), undefined);
});

test('review：maxTokens=0 时不向宿主传该字段（design §3.6）', async () => {
  const h = harness(
    [{ blocks: [text('{"outcome":"allow"}')] }],
    { cfg: { reviewer: { maxTokens: 0, temperature: 0, maxToolSteps: 4, timeoutMs: 1000 } } },
  );
  await h.review();
  assert.equal('maxTokens' in h.requests[0], false);
});

test('review：maxTokens>0 时原样传给宿主（显式覆盖仍可用）', async () => {
  const h = harness(
    [{ blocks: [text('{"outcome":"allow"}')] }],
    { cfg: { reviewer: { maxTokens: 4096, temperature: 0, maxToolSteps: 4, timeoutMs: 1000 } } },
  );
  await h.review();
  assert.equal(h.requests[0].maxTokens, 4096);
});

test('review：温度未指定时不向宿主传该字段；显式 0/1.5 原样传（requirements §5.2）', async () => {
  const omitted = harness(
    [{ blocks: [text('{"outcome":"allow"}')] }],
    { cfg: { reviewer: { maxTokens: 512, maxToolSteps: 4, timeoutMs: 1000 } } },
  );
  await omitted.review();
  assert.equal('temperature' in omitted.requests[0], false, '未指定＝不传温度，由模型或供应商默认采样行为决定');
  for (const explicit of [0, 1.5]) {
    const h = harness(
      [{ blocks: [text('{"outcome":"allow"}')] }],
      { cfg: { reviewer: { maxTokens: 512, temperature: explicit, maxToolSteps: 4, timeoutMs: 1000 } } },
    );
    await h.review();
    assert.equal(h.requests[0].temperature, explicit, `显式 ${explicit} 原样传递（0 不表示省略）`);
  }
});

// ── 迟到结论观测与流中途抛错 ────────────────────────────────────────────────

test('迟到结论观测：signal 已中止 → finish 行 late=yes；正常完成 → late=no（design §8.1）', async () => {
  // gate 的抢先结算路径（人工先答/人工超时/取消）都先 abort 审查信号——signal 状态是「迟到」的权威标记。
  const aborted = new AbortController();
  aborted.abort();
  const lateHarness = harness([{ blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"too late"}')] }]);
  await lateHarness.review({ signal: aborted.signal });
  const lateLine = lateHarness.audits.find((row) => row.phase === 'review');
  assert.equal(lateLine.late, 'yes', '已中止信号下完成的结论标 late=yes');

  const onTime = harness([{ blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"on time"}')] }]);
  await onTime.review();
  const onTimeLine = onTime.audits.find((row) => row.phase === 'review');
  assert.equal(onTimeLine.late, 'no');
});

test('审查流中途抛错：error 结算 + finish 审计照写，不外抛（requirements §4.1）', async () => {
  const audits = [];
  const reviewer = createReviewer({
    llm: {
      stream() {
        // 真流：先出一块，迭代中途 throw（创建期同步抛错已有用例，本例补流迭代中途）。
        return (async function* generate() {
          yield { type: 'block', index: 0, block: text('partial') };
          await Promise.resolve();
          throw new Error('stream exploded mid-way');
        })();
      },
    },
    blocks: { BlockAssembler: FakeAssembler },
    messages,
    tools: { schemas: [], run: async () => ({ text: 'x', isError: false }) },
    prompt,
    audit: (fields) => audits.push(fields),
  });
  const verdict = await reviewer.review(
    { toolName: 'pwsh', reason: 'escalate sandbox to danger-full-access: x' },
    { command: 'npm i' },
    { fields: {}, evidence: 'E' },
    {
      reviewer: { maxTokens: 512, temperature: 0, maxToolSteps: 4, reasoningEffort: 'low', timeoutMs: 1000 },
      audit: { includePrompt: false, includeRaw: false },
      resolution: { provider: 'deepseek-official', model: 'deepseek-v4-flash', layer: 'user', effort: 'low' },
    },
    { id: 'r-mid', signal: new AbortController().signal },
  );
  assert.equal(verdict.decision, 'error');
  assert.match(verdict.reason, /stream exploded mid-way/);
  assert.ok(audits.some((row) => row.phase === 'review' && row.decision === 'error'), 'finish 审计行必须照写');
});

// ── 审查调用的有限重试（requirements §4.4／design §5.2） ────────────────────

test('retryableOutcome：可重试类分类表（单一谓词直测）', () => {
  // 流抛错（网络/供应商异常）→ 可重试。
  assert.equal(retryableOutcome(undefined, new Error('network reset')), true);
  // finish.kind='error'（宿主收敛的供应商侧失败码，含 INVALID_REQUEST、EMPTY_RESPONSE）→ 可重试。
  assert.equal(retryableOutcome({ kind: 'error', failure: { code: 'INVALID_REQUEST' } }), true);
  assert.equal(retryableOutcome({ kind: 'error', failure: { code: 'EMPTY_RESPONSE' } }), true);
  // 空输出（finish 正常收尾、无文本块且非截断）→ 可重试。
  assert.equal(retryableOutcome({ kind: 'stop' }, undefined, true), true);
  assert.equal(retryableOutcome(undefined, undefined, true), true);
  // max-tokens 截断（同参数必然复现）→ 不重试，即使同时报告空正文。
  assert.equal(retryableOutcome({ kind: 'max-tokens' }), false);
  assert.equal(retryableOutcome({ kind: 'max-tokens' }, undefined, true), false);
  // 有正文的正常收尾与其余结局 → 不重试。
  assert.equal(retryableOutcome({ kind: 'stop' }), false);
  assert.equal(retryableOutcome({ kind: 'tool-calls' }), false);
  assert.equal(retryableOutcome(undefined, undefined), false);
  assert.equal(REVIEW_MAX_ATTEMPTS, 2, '首次＋1 次重试（具名常量）');
});

test('首败次成：网络错后整建重试成功，判定取第二次，工具计数跨尝试累计', async () => {
  const h = harness([
    // 尝试 1：先回喂一轮工具，再在第二轮流上抛网络错——留下「残缺消息序列」的诱饵。
    { blocks: [call('c1', 'read_file', '{"path":"a"}')] },
    { throws: 'network reset' },
    // 尝试 2：干净通过。
    { blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"medium","rationale":"second try"}')] },
  ]);
  const verdict = await h.review();
  assert.equal(verdict.decision, 'allow');
  assert.equal(verdict.reason, 'second try', '重试成功的判定不带尝试前缀');
  assert.equal(h.requests.length, 3);
  // 整建重试：第三次请求的消息序列从两条 user 重建（不带尝试 1 的 assistant/tool-result 残迹）。
  assert.equal(h.requests[2].messages.length, 2);
  assert.deepEqual(h.requests[2].messages.map((message) => message.role), ['user', 'user']);
  // 工具轮次计数跨尝试累计（tools 字段口径不变）。
  assert.equal(verdict.toolCalls, 1);
  assert.equal(verdict.fields.tools, 1);
});

test('连败至上限：两次尝试后 error，reason 与审计 review 行都带尝试进度', async () => {
  const h = harness([{ throws: 'provider 500' }]);
  const verdict = await h.review();
  assert.equal(verdict.decision, 'error');
  assert.equal(h.requests.length, 2, 'REVIEW_MAX_ATTEMPTS=2：首次＋一次重试，不得无限重试');
  assert.equal(verdict.reason, 'attempt 2/2: provider 500');
  const reviewLine = h.audits.find((row) => row.phase === 'review');
  assert.equal(reviewLine.reason, 'attempt 2/2: provider 500');
  // prompt 行每请求一次（整建重试送出的是同一 system/输入）；流迭代抛错的尝试不产 raw 行
  // （单尝试抛错的既有口径），重试不使审计行翻倍。
  assert.equal(h.audits.filter((row) => row.phase === 'prompt').length, 1);
  assert.equal(h.audits.filter((row) => row.phase === 'raw').length, 0);
  assert.equal(h.audits.filter((row) => row.phase === 'review').length, 1);
});

test('预算权威：signal 在首试失败后中止（gate 计时器先到/请求取消）不再开始下一次尝试', async () => {
  // 第二轮次本可成功：预算已耗尽时不许再烧——超时结算由 gate 计时器决定（design §4.3，优先于重试）。
  // 中止发生在首试流内：用 gate 计时器的真实 reason 形状（design §4.3 的超时中止标记）。
  const gate = new AbortController();
  const h = harness([
    { throws: () => { gate.abort(new Error(REVIEW_TIMEOUT_ABORT_MESSAGE)); return 'first failure'; } },
    { blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"too late"}')] },
  ]);
  const verdict = await h.review({ signal: gate.signal });
  assert.equal(h.requests.length, 1, '中止信号下不得开始第二次尝试');
  assert.equal(verdict.decision, 'error');
  assert.equal(verdict.reason, 'first failure', '未发生重试，不带尝试前缀');
  assert.equal(verdict.superseded, undefined, '审查计时器的中止计入冷却（design §5.3）');
  const reviewLine = h.audits.find((row) => row.phase === 'review');
  assert.equal(reviewLine.late, 'yes');
  assert.equal(reviewLine.degraded, 'none');
});

test('取消贯通：进入审查时信号已中止——首次 llm.stream 都不发起（design §5.1）', async () => {
  // 超时标记的中止按超时口径返回（与流内超时同权，gate 照旧计数）；不发起点表现在 requests=0。
  const timeout = new AbortController();
  timeout.abort(new Error(REVIEW_TIMEOUT_ABORT_MESSAGE));
  const timeoutHarness = harness([{ blocks: [text('{"outcome":"allow"}')] }]);
  const timeoutVerdict = await timeoutHarness.review({ signal: timeout.signal });
  assert.equal(timeoutHarness.requests.length, 0, '已中止不发起 llm.stream（含首次尝试）');
  assert.equal(timeoutVerdict.decision, 'error');
  assert.equal(timeoutVerdict.reason, 'review timeout');
  assert.equal(timeoutVerdict.timedOut, true);
  assert.equal(timeoutVerdict.superseded, undefined, '超时口径的中止计入冷却（design §5.3）');
  const timeoutLine = timeoutHarness.audits.find((row) => row.phase === 'review');
  assert.equal(timeoutLine.late, 'yes');
  assert.equal(timeoutLine.degraded, 'none');

  // 他路先结算的标记中止按被替代形状返回：不计数，只作观测（design §5.3）。
  const marked = new AbortController();
  marked.abort(REVIEW_SUPERSEDED);
  const markedHarness = harness([{ blocks: [text('{"outcome":"allow"}')] }]);
  const markedVerdict = await markedHarness.review({ signal: marked.signal });
  assert.equal(markedHarness.requests.length, 0, '已中止不发起 llm.stream');
  assert.equal(markedVerdict.superseded, true, '他路先结算的中止不是通道故障，index 层据此跳过冷却计数');
  assert.match(markedVerdict.reason, /aborted（gate 他路先结算，非通道故障）/u);
  const markedLine = markedHarness.audits.find((row) => row.phase === 'review');
  assert.equal(markedLine.degraded, 'superseded', '跳过原因必须落审计（review 行 degraded）');
  assert.equal(markedLine.late, 'yes');
});

test('不可重试类零重试：max-tokens 截断与 layer=unavailable', async () => {
  const truncated = harness([
    { blocks: [text('{"outcome":"allow"')], finish: { kind: 'max-tokens' } },
  ]);
  const truncatedVerdict = await truncated.review();
  assert.equal(truncated.requests.length, 1, '截断同参数必然复现，零重试');
  assert.equal(truncatedVerdict.reason, 'output truncated');

  const unavailable = harness([{ blocks: [text('{}')] }], {
    cfg: { resolution: { layer: 'unavailable', effort: 'none', degraded: 'all' } },
  });
  await unavailable.review();
  assert.equal(unavailable.requests.length, 0, '模型解析失败零重试');
});

test('留痕：失败尝试的 finish 摘要只在 capture=full 档进 trace details，记录按请求一份', async () => {
  const full = [];
  // full 档：先 EMPTY_RESPONSE（finish 摘要），再网络错（error 摘要），最终仍网络错。
  const fullHarness = harness(
    [
      { blocks: [], finish: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'no content' } } },
      { throws: 'gateway unreachable' },
    ],
    {
      onReview: (entry) => full.push(entry),
      cfg: { ui: { trace: { capture: 'full' } } },
    },
  );
  const verdict = await fullHarness.review();
  assert.equal(verdict.decision, 'error');
  assert.equal(verdict.reason, 'attempt 2/2: gateway unreachable');
  assert.equal(full.length, 1, 'trace 记录按请求一份，不因重试翻倍');
  // failedAttempts 只记中间失败尝试（最终尝试的结局由 review 行自述：reason 前缀＋finish）；
  // 顶层 attempts 是 §8.2 的总尝试次数（数字），与失败摘要数组不同名不互撞。
  assert.deepEqual(full[0].failedAttempts, [
    { finish: 'error:EMPTY_RESPONSE' },
  ], '失败尝试的摘要按失败顺序落 details.failedAttempts');
  assert.equal(full[0].attempts, 2, 'design §8.2 attempts＝总尝试次数');

  // 非 full 档：不收集失败尝试摘要（off/summary 下这些字段不落盘，提前拼是白做功）。
  const summary = [];
  const summaryHarness = harness([{ throws: 'x' }], { onReview: (entry) => summary.push(entry) });
  await summaryHarness.review();
  assert.equal(summary.length, 1);
  assert.equal(summary[0].failedAttempts, undefined);
  assert.equal(summary[0].attempts, 2, '总尝试次数与档位无关，恒在场');
});

// ── 计数口径：abort 型 error 的 superseded 分类（design §5.3） ──────────────

test('分类：gate 他路先结算的中止（REVIEW_SUPERSEDED 标记/宿主取消 reason）→ verdict 带 superseded（design §5.3）', async () => {
  // 分支一：gate 的标记 reason（人工先答/卡片关闭/人工超时竞速获胜/回调抛错路径）在进入审查前已中止。
  const marked = new AbortController();
  marked.abort(REVIEW_SUPERSEDED);
  const markedHarness = harness([
    { throws: 'AbortError: This operation was aborted' },
    { blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"bait"}')] },
  ]);
  const markedVerdict = await markedHarness.review({ signal: marked.signal });
  assert.equal(markedHarness.requests.length, 0, '已中止不发起 llm.stream（design §5.1 取消贯通）');
  assert.equal(markedVerdict.decision, 'error');
  assert.equal(markedVerdict.superseded, true, '他路先结算的中止不是通道故障，index 层据此跳过冷却计数');
  assert.match(markedVerdict.reason, /aborted（gate 他路先结算，非通道故障）/u);
  const markedLine = markedHarness.audits.find((row) => row.phase === 'review');
  assert.equal(markedLine.degraded, 'superseded', '跳过原因必须落审计（review 行 degraded）');
  assert.equal(markedLine.late, 'yes');

  // 分支二：宿主取消发生在流内——request.signal 在流迭代中被中止（宿主自己的取消 reason，
  // 非超时标记），流随即撕裂：走 catch 路径的中止分类（流内中止与启动前中止同一口径）。
  const cancelled = new AbortController();
  const cancelledHarness = harness([
    { throws: () => { cancelled.abort(new Error('tool cancelled by user')); return 'stream torn down'; } },
  ]);
  const cancelledVerdict = await cancelledHarness.review({ signal: cancelled.signal });
  assert.equal(cancelledHarness.requests.length, 1, '中止发生在流内：首次 stream 已发起');
  assert.equal(cancelledVerdict.superseded, true, '宿主取消引发的 abort 型 error 同样不计冷却');
  assert.match(cancelledVerdict.reason, /aborted（gate 他路先结算，非通道故障）：stream torn down/u);
});

test('分类：审查计时器的中止（reason＝REVIEW_TIMEOUT_ABORT_MESSAGE）→ 无 superseded，照旧计数', async () => {
  // 进入审查前已中止（启动前复核路径）：不发起流，按超时口径返回。
  const timer = new AbortController();
  timer.abort(new Error(REVIEW_TIMEOUT_ABORT_MESSAGE));
  const h = harness([
    { throws: 'stream torn down' },
    { blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"bait"}')] },
  ]);
  const verdict = await h.review({ signal: timer.signal });
  assert.equal(h.requests.length, 0, '已中止不发起 llm.stream（design §5.1 取消贯通）');
  assert.equal(verdict.decision, 'error');
  assert.equal(verdict.timedOut, true);
  assert.equal(verdict.superseded, undefined, '慢通道也是不可信通道：超时中止计入冷却（design §5.3）');
  assert.equal(verdict.reason, 'review timeout');
  const reviewLine = h.audits.find((row) => row.phase === 'review');
  assert.equal(reviewLine.degraded, 'none');
});

test('分类：中止以空载荷收尾浮出（连接拆除不抛错）→ verdict 补打 superseded（design §5.3 计数口径补齐）', async () => {
  // 真实宿主实测形态：取消/他路先结算中止信号落在流内，连接拆除后流「正常收尾但零文本」
  // ——不抛 AbortError，落空载荷分支。该形态此前绕过 superseded 标记，被计入断路器
  // 连续失败（三次取消即打开冷却）；补齐后与抛错形态同口径。
  const cancelled = new AbortController();
  const h = harness([
    { blocks: [], beforeFinish: () => cancelled.abort(new Error('tool cancelled by user')) },
    { blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"bait"}')] },
  ]);
  const verdict = await h.review({ signal: cancelled.signal });
  assert.equal(h.requests.length, 1, '中止后的空载荷不得重试（诱饵第二次流不被发起）');
  assert.equal(verdict.decision, 'error');
  assert.equal(verdict.superseded, true, '空载荷形态的取消中止与抛错形态同口径：不是通道故障，不计数');
  assert.match(verdict.reason, /aborted（gate 他路先结算，非通道故障）：empty payload/u, '原观测 reason 保留为后缀');
  const reviewLine = h.audits.find((row) => row.phase === 'review');
  assert.equal(reviewLine.degraded, 'output-empty,superseded', '观测标记叠加：空载荷观测与 superseded 并存');
  assert.equal(reviewLine.late, 'yes');
});

test('分类：中止以截断/半截正文收尾浮出 → 同口径补打 superseded（计数口径补齐的另两形态）', async () => {
  // 截断形态：max-tokens 截断的正文本不可采信，中止落在流内后按截断分支 fail-closed。
  const truncatedAbort = new AbortController();
  const truncated = harness([
    { blocks: [text('{"outcome":"allow"')], finish: { kind: 'max-tokens' }, beforeFinish: () => truncatedAbort.abort(REVIEW_SUPERSEDED) },
  ]);
  const truncatedVerdict = await truncated.review({ signal: truncatedAbort.signal });
  assert.equal(truncatedVerdict.superseded, true, '截断形态的取消中止同样不计冷却');
  assert.match(truncatedVerdict.reason, /aborted（gate 他路先结算，非通道故障）：output truncated/u);
  assert.equal(truncated.audits.find((row) => row.phase === 'review').degraded, 'output-truncated,superseded');

  // 半截正文形态：正文非空但不可解析，取消落在流内后按解析失败 error 判定收尾。
  const parseAbort = new AbortController();
  const malformed = harness([
    { blocks: [text('{"outcome":"all')], beforeFinish: () => parseAbort.abort(REVIEW_SUPERSEDED) },
  ]);
  const parseVerdict = await malformed.review({ signal: parseAbort.signal });
  assert.equal(parseVerdict.superseded, true, '解析失败形态的取消中止同样不计冷却');
  assert.match(parseVerdict.reason, /aborted（gate 他路先结算，非通道故障）/u);
  assert.equal(parseVerdict.reason.endsWith('：'), false, 'reason 有观测后缀时不悬挂冒号');
});

test('分类：与他路结算同拍完成的 allow/deny 也补打 superseded（design §4.5 未被替代的终态才计数）', async () => {
  // 完整合法的 allow 判定恰在他路先结算中止后落成：判定本体保留（迟到观测照记），
  // 但属被替代的迟到终态——若照常计数会清掉连续拒绝计数；deny 对称面会反向打开冷却。
  const lateAllow = new AbortController();
  const allowH = harness([
    { blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"too late"}')], beforeFinish: () => lateAllow.abort(REVIEW_SUPERSEDED) },
  ]);
  const allowVerdict = await allowH.review({ signal: lateAllow.signal });
  assert.equal(allowVerdict.decision, 'allow', '判定本体保留——迟到只影响计数与观测');
  assert.equal(allowVerdict.superseded, true, '被替代的迟到 allow 不清连续拒绝计数');
  const allowLine = allowH.audits.find((row) => row.phase === 'review');
  assert.equal(allowLine.degraded, 'superseded', '跳过计数的原因落审计（review 行 degraded）');
  assert.equal(allowLine.late, 'yes');

  const lateDeny = new AbortController();
  const denyH = harness([
    { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"too late"}')], beforeFinish: () => lateDeny.abort(REVIEW_SUPERSEDED) },
  ]);
  const denyVerdict = await denyH.review({ signal: lateDeny.signal });
  assert.equal(denyVerdict.decision, 'deny');
  assert.equal(denyVerdict.superseded, true, '被替代的迟到 deny 不打开冷却');
});

// ── full 档留痕的归属与条目内容（design §8.2） ──

test('full 档：跨尝试的思维链拼界带 attempt 分隔行', async () => {
  const entries = [];
  const h = harness(
    [
      {
        blocks: [{ type: 'reasoning', text: '第一段' }],
        finish: { kind: 'error', failure: { code: 'PROVIDER_500', message: 'x' } },
      },
      {
        blocks: [{ type: 'reasoning', text: '第二段' }, text('{"outcome":"deny","risk_level":"high","rationale":"second"}')],
      },
    ],
    { onReview: (entry) => entries.push(entry), cfg: { ui: { trace: { capture: 'full' } } } },
  );
  const verdict = await h.review();
  assert.equal(verdict.decision, 'deny', '重试成功的判定照常取第二次');
  assert.equal(entries[0].reasoning, '第一段\n[attempt 2]\n第二段', '两段思维链必须可按行归属到具体尝试');
});

test('full 档：空输出可重试的失败尝试条目自带 error 字段，不落缺信息条目', async () => {
  const entries = [];
  const h = harness(
    [
      { blocks: [], finish: { kind: 'stop' } },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"done"}')] },
    ],
    { onReview: (entry) => entries.push(entry), cfg: { ui: { trace: { capture: 'full' } } } },
  );
  const verdict = await h.review();
  assert.equal(verdict.decision, 'deny');
  assert.deepEqual(entries[0].failedAttempts, [{ finish: 'stop', error: 'empty payload' }], '条目必须自带可观测内容');
});

// ── 专用历史工具接线与共享账本（design §3.2.4/§3.6） ──

import { createBudget } from '../lib/budget.mjs';
import { assembleHistoryForRequest } from '../lib/review-arguments.js';
import { BASIS_TOOL_NAME, createBasisFacade } from '../lib/authorization-basis.js';

/** 发起会话替身：header 带 subagent 身份、快照事件含一段含秘密形态的正文（来源 kind=user）。 */
const historySession = {
  id: 'sess-hist',
  header: { id: 'sess-hist', origin: 'subagent', isSeeded: true, parentSession: 'sess-root', cwd: 'D:/synthetic/workspace' },
  snapshotEvents: () => [
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'please deploy the service token=abc123' }] } },
    { type: 'assistant/message', data: { content: [{ type: 'text', text: 'working on it' }] } },
  ],
};

/**
 * 装配历史门面（含共享账本；§3.4 请求进入绑定配置、取得执行位后装配语义的直测入口）。
 * @param {object} [options] - 覆盖项。
 * @returns {object} 门面。
 */
const historyFacadeOf = async (options = {}) => assembleHistoryForRequest({
  reviewId: 'r1',
  session: historySession,
  cfg: options.cfg ?? {},
  budget: options.budget,
  deps: { lang: 'zh', ...options.deps },
});

test('review：历史工具进送模工具表、scope 清单行附证据段、调用按协议回喂（design §3.2.4）', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const facade = await historyFacadeOf({ budget });
  assert.equal(facade.enabled, true, '默认配置装配成功');
  const scopeToken = /scope (hs_[^\s=]+)/u.exec(facade.scopeNote)?.[1];
  assert.ok(scopeToken, 'scope 清单行含已签发 token');
  const h = harness(
    [
      { blocks: [call('c1', 'history_search', JSON.stringify({ scope: scopeToken, query: 'deploy' }))] },
      { blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"history ok"}')] },
    ],
    {},
  );
  const verdict = await h.review({ history: facade, budget });
  assert.equal(verdict.decision, 'allow');
  // 暴露形态：三个历史工具与只读工具同表进入本次 llm.stream 的 tools。
  const names = h.requests[0].tools.map((schema) => schema.name);
  assert.deepEqual(
    ['read_file', 'history_search', 'history_read', 'history_context'].filter((name) => names.includes(name)).length,
    4,
    '送模工具表＝只读工具＋三个历史工具',
  );
  // scope 清单行：证据段尾部追加、两轮消息同文。
  for (const request of h.requests) {
    assert.match(request.messages[0].content[0].text, />>> HISTORY SCOPES/u);
    assert.match(request.messages[0].content[0].text, new RegExp(scopeToken));
    assert.match(request.messages[0].content[0].text, /EV:E/u, '既有证据段原文保留在前');
  }
  // 协议回喂：状态 ok、命中事件按 seq 返回、usage 随响应携带。
  const result = h.requests[1].messages.find((message) => message.role === 'tool-result');
  assert.equal(result.isError, false, 'ok 是协议状态、不是执行错误');
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.status, 'ok');
  assert.equal(payload.items.length, 1);
  assert.match(payload.items[0].snippet, /deploy the service/u);
  assert.ok(payload.usage.scannedEvents >= 2, '扫描事件随 usage 上报');
  // 记录回调携带账本快照与历史观测（回调级字段）。
  assert.ok(h.audits.some((line) => line.phase === 'raw' && line.tools === 1));
  // dispose 后一切复用返回 stale（§3.2.4 请求结束释放）。
  facade.dispose();
  const stale = await facade.run('history_search', { scope: scopeToken, query: 'deploy' });
  const stalePayload = JSON.parse(stale.text);
  assert.equal(stalePayload.status, 'stale', 'scope 释放后不可复用');
});

test('review：长事件补齐按封装余量分段——较小分段可继续送达，满额与高转义分段被预算拒绝且后续工具撤下', async () => {
  // 指引修正的机械对照（design §3.2.4「按留有响应封装余量的分段规划整事件覆盖」）：
  // 单次返回预算按封装后的完整工具结果计量（含历史 JSON 元数据与转义）。协议上限 64 KiB
  // 分段＋约 500B 封装即越界（验收实测 66044 字节）；高转义正文即使小于 64 KiB，转义后
  // 同样越界。较小分段（预留余量）逐段推进，coverage 的 missingRanges 清空＝整事件送达。
  const makeSession = (body) => ({
    id: 'sess-long',
    header: { id: 'sess-long', origin: 'subagent', isSeeded: true, parentSession: 'sess-root', cwd: 'D:/synthetic/workspace' },
    snapshotEvents: () => [
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `needle ${body}` }] } },
    ],
  });
  const facadeOf = async (session) => {
    // 生产缺省口径的返回预算（budget.mjs 候选缺省：单次 64 KiB、累计 1 MiB）——「保留相同
    // 预算」：分段的封装与转义在这些生效上限内计量。
    const budget = createBudget({
      limits: { resultBytes: 64 * 1024, returnedBytes: 1048576 },
      now: () => Date.now(),
    });
    const facade = await assembleHistoryForRequest({ reviewId: 'r-long', session, cfg: {}, budget, deps: { lang: 'zh' } });
    const scopeToken = /scope (hs_[^\s=]+)/u.exec(facade.scopeNote)?.[1];
    const found = JSON.parse((await facade.run('history_search', { scope: scopeToken, query: 'needle' })).text);
    return { facade, budget, ref: found.items[0].ref };
  };

  // （a）较小分段（24 KiB ×4，正文约 80 KiB）：全部 ok、缺口清空——补齐可继续。
  {
    const { facade, budget, ref } = await facadeOf(makeSession(`${'x'.repeat(80 * 1024)}`));
    const seg = 24 * 1024;
    const reads = [0, seg, seg * 2, seg * 3].map((offset, index) => call(`c${index}`, 'history_read', JSON.stringify({ ref, offsetBytes: offset, lengthBytes: seg })));
    const h = harness(
      [{ blocks: reads }, { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"done"}')] }],
      {},
    );
    const verdict = await h.review({ history: facade, budget });
    assert.equal(verdict.decision, 'deny');
    const results = h.requests[1].messages.filter((message) => message.role === 'tool-result');
    assert.equal(results.length, 4, '四段读取逐条配对回喂');
    for (const result of results) {
      assert.equal(result.isError, false, '较小分段在封装后预算内——正文照常回喂');
    }
    const last = JSON.parse(results[3].content[0].text);
    assert.equal(last.status, 'ok');
    assert.deepEqual(last.coverage.missingRanges, [], '缺口清空＝整事件送达（真实送达记账保留）');
    facade.dispose();
  }

  // （b）满额分段（lengthBytes=65536）：封装后必然越界——正文换预算错误、后续流不带工具。
  {
    const { facade, budget, ref } = await facadeOf(makeSession(`${'x'.repeat(80 * 1024)}`));
    const h = harness(
      [
        { blocks: [call('c0', 'history_read', JSON.stringify({ ref, offsetBytes: 0, lengthBytes: 65536 }))] },
        { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"no body"}')] },
      ],
      {},
    );
    const verdict = await h.review({ history: facade, budget });
    const results = h.requests[1].messages.filter((message) => message.role === 'tool-result');
    assert.equal(results[0].isError, true, '满额分段封装后越界——正文零返回（固定封装替代）');
    assert.match(results[0].content[0].text, /result budget exhausted \(evidence\.maxResultBytes\)/u);
    assert.equal(h.requests[1].tools, undefined, '到界停止新增工作：后续流不再提供工具表');
    assert.match(verdict.degraded, /budget-exhausted:resultBytes/u, '按项产出降级标记');
    facade.dispose();
  }

  // （c）高转义反例（正文 60000 个换行、小于 64 KiB）：JSON 转义翻倍后越界——同样预算拒绝。
  {
    const { facade, budget, ref } = await facadeOf(makeSession('\n'.repeat(60000)));
    const h = harness(
      [
        { blocks: [call('c0', 'history_read', JSON.stringify({ ref, offsetBytes: 0, lengthBytes: 60000 }))] },
        { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"no body"}')] },
      ],
      {},
    );
    const verdict = await h.review({ history: facade, budget });
    const results = h.requests[1].messages.filter((message) => message.role === 'tool-result');
    assert.equal(results[0].isError, true, '高转义正文虽小于 64 KiB，转义后仍越界——正文零返回');
    assert.match(results[0].content[0].text, /result budget exhausted \(evidence\.maxResultBytes\)/u);
    assert.match(verdict.degraded, /budget-exhausted:resultBytes/u);
    facade.dispose();
  }
});

test('review：共享账本到界——工具调用超额回喂配对错误、后续流不再带工具；fail-closed 不裁成功（design §3.6）', async () => {
  const budget = createBudget({ limits: { toolCalls: 1 }, now: () => Date.now() });
  const h = harness(
    [
      {
        blocks: [
          call('c1', 'read_file', '{"path":"a"}'),
          call('c2', 'read_file', '{"path":"b"}'),
        ],
      },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"no more tools"}')] },
    ],
    {},
  );
  const verdict = await h.review({ budget });
  assert.equal(verdict.decision, 'deny', '工具额度到界后模型用既有材料收尾作答，判定照常结算');
  const results = h.requests[1].messages.filter((message) => message.role === 'tool-result');
  assert.equal(results.length, 2, 'I5：超额调用仍逐条配对回喂');
  assert.equal(results[0].isError, false, '额度内的第一条照常执行');
  assert.equal(results[1].isError, true);
  assert.match(results[1].content[0].text, /tool call budget exhausted/u, '超额调用回喂配对错误结果');
  assert.equal(h.requests[1].tools, undefined, '到界后下一轮不再提供工具表');
  assert.match(verdict.degraded, /budget-exhausted:toolCalls/u, '§8.2 各资源耗尽项进降级标记');
});

test('review：预算回喂固定封装 zh 档逐字断言（agent.budget.toolCalls；预算键名为协议值）', async () => {
  const h = harness(
    [
      {
        blocks: [
          call('c1', 'read_file', '{"path":"a"}'),
          call('c2', 'read_file', '{"path":"b"}'),
        ],
      },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"zh2"}')] },
    ],
    { cfg: { language: { agent: 'zh' } } },
  );
  const verdict = await h.review({ budget: createBudget({ limits: { toolCalls: 1 }, now: () => Date.now() }) });
  assert.equal(verdict.decision, 'deny');
  const results = h.requests[1].messages.filter((message) => message.role === 'tool-result');
  assert.equal(results[1].isError, true);
  assert.equal(results[1].content[0].text, '工具调用预算到界（evidence.maxToolCalls）', 'zh 档逐字＝字典句，键名协议值原样');
  assert.ok(!results[1].content[0].text.includes('tool call budget exhausted'), 'zh 档不残留英文句');
});

test('review：共享账本到界——模型流次数预扣失败不开新流、按 error 结算（design §3.6 到界停止新增工作）', async () => {
  const budget = createBudget({ limits: { modelCalls: 1 }, now: () => Date.now() });
  const h = harness(
    [
      { blocks: [call('c1', 'read_file', '{"path":"a"}')] },
      { blocks: [text('{"outcome":"allow","rationale":"never reached"}')] },
    ],
    {},
  );
  const verdict = await h.review({ budget });
  assert.equal(verdict.decision, 'error', '第二流预扣失败＝停止新增工作，不裁成功');
  assert.equal(h.requests.length, 1, '只开了第一次流');
  assert.match(verdict.reason, /model stream budget exhausted \(evidence\.maxModelCalls\)/u);
  assert.match(verdict.degraded, /budget-exhausted:modelCalls/u);
});

test('review：共享账本——单流输出字节越界不采信前半段输出，fail-closed 结算（design §3.6）', async () => {
  const budget = createBudget({ limits: { modelOutputBytes: 8 }, now: () => Date.now() });
  const h = harness(
    [
      { blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"long rationale text"}')] },
    ],
    {},
  );
  const verdict = await h.review({ budget });
  assert.equal(verdict.decision, 'error', '输出越界不能由它形成允许');
  assert.match(verdict.reason, /model output budget exceeded/u);
  assert.match(verdict.degraded, /budget-exhausted:modelOutputBytes/u);
});

// ── 检查点1（流前预扣）与检查点2（流中累计）的输入/累计四侧（design §3.6） ──

test('review：检查点1——单流输入字节预扣失败不开流，按 error 结算（design §3.6 预扣先于开流）', async () => {
  const budget = createBudget({ limits: { modelInputBytes: 8 }, now: () => Date.now() });
  const h = harness(
    [
      { blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"never streamed"}')] },
    ],
    {},
  );
  const verdict = await h.review({ budget });
  assert.equal(verdict.decision, 'error', '预扣失败＝停止新增工作（不开流），fail-closed');
  assert.equal(h.requests.length, 0, '第一次流也未发起');
  assert.match(verdict.reason, /model input budget reached \(evidence\.maxModelInputBytes\)/u);
  assert.match(verdict.degraded, /budget-exhausted:modelInputBytes/u);
});

test('review：检查点1——累计输入字节预扣失败不开流，按 error 结算（design §3.6 累计侧）', async () => {
  const budget = createBudget({ limits: { cumulativeModelInputBytes: 8 }, now: () => Date.now() });
  const h = harness(
    [
      { blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"never streamed"}')] },
    ],
    {},
  );
  const verdict = await h.review({ budget });
  assert.equal(verdict.decision, 'error');
  assert.equal(h.requests.length, 0, '累计输入预扣失败同样不开流');
  assert.match(verdict.reason, /cumulative model input budget reached \(evidence\.maxCumulativeModelInputBytes\)/u);
  assert.match(verdict.degraded, /budget-exhausted:cumulativeModelInputBytes/u);
  // 判定面预算原因随 language.agent 两语（design §7.5／requirements §5.4）：zh 档同路径
  // 真实触发渲染中文键、预算键名原样——协议层不再硬编码英文散句。
  const hz = harness(
    [
      { blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"never streamed"}')] },
    ],
    { cfg: { language: { agent: 'zh' } } },
  );
  const zhVerdict = await hz.review({ budget: createBudget({ limits: { cumulativeModelInputBytes: 8 }, now: () => Date.now() }) });
  assert.equal(zhVerdict.decision, 'error');
  assert.match(zhVerdict.reason, /累计模型输入预算到界（evidence\.maxCumulativeModelInputBytes）/u, 'zh 档按字典成句、预算键名原值随行');
  assert.doesNotMatch(zhVerdict.reason, /budget reached/u, 'zh 档不混英文散句');
});

test('review：检查点1 累计输入正侧——先前流结清的输入占累计账，第二流预扣照此拒绝', async () => {
  // 第一流小输入通过并结清（落累计账），第二流按「已落账＋本次预估」对照累计界拒绝。
  const budget = createBudget({ limits: { cumulativeModelInputBytes: 4000 }, now: () => Date.now() });
  const h = harness(
    [
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"first pass"}')] },
      { blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"second"}')] },
    ],
    {},
  );
  const first = await h.review({ budget });
  assert.equal(first.decision, 'deny', '第一流在累计界内照常收敛');
  assert.equal(h.requests.length, 1);
  // 手工占满累计账（模拟第一流按更大实际输入结清）：第二流预扣必拒。
  budget.settle('cumulativeModelInputBytes', 4000);
  const second = await h.review({ budget });
  assert.equal(second.decision, 'error', '累计输入到界后不再开新流');
  assert.equal(h.requests.length, 1, '第二流未发起');
  assert.match(second.reason, /cumulative model input budget reached/u);
});

test('review：检查点2——累计输出字节流中到界即中止该流，半截输出不采信（design §3.6 累计侧）', async () => {
  const budget = createBudget({ limits: { cumulativeModelOutputBytes: 8 }, now: () => Date.now() });
  const h = harness(
    [
      { blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"long rationale text"}')] },
    ],
    {},
  );
  const verdict = await h.review({ budget });
  assert.equal(verdict.decision, 'error', '累计输出到界的中止不能由半截正文形成允许');
  assert.match(verdict.reason, /cumulative model output budget exceeded \(evidence\.maxCumulativeModelOutputBytes\)/u);
  assert.match(verdict.degraded, /budget-exhausted:cumulativeModelOutputBytes/u);
  // 中止是流内的：检查点按块累计投影（wouldExceed），流被 streamAbort 截停——不采信任何正文。
  assert.equal(verdict.fields?.defaulted, undefined, '无正文采信');
});

// ── 检查点4：允许出口结算前复核（全预算守卫，requirements 3.1.5／design §3.6／§10.2 双守卫定序） ──

/** 检查点4 组的允许正文（与依据组 ALLOW_OK 同形；本组在声明序前引用故就地字面量）。 */
const CHECKPOINT_ALLOW = '{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"checked"}';

/** 最小账本替身：全部放行，snapshot 报指定越界集（构造「前序检查被绕过」的收敛出口形态）。 */
function fakeLedgerWithExceeded(exceeded) {
  return {
    reserve: () => ({ ok: true }),
    settle: () => ({ ok: true }),
    meter: () => ({ ok: true }),
    nextWindow: () => {},
    wouldExceed: () => false,
    snapshot: () => ({ exceeded: [...exceeded] }),
    exhaust: () => {},
    abort: () => {},
    isAborted: () => false,
  };
}

test('review：检查点4——任一共享预算项仍在越界时 allow 不兑现，按 error 收敛（design §3.6 第二道防线，全预算口径）', async () => {
  const h = harness([{ blocks: [text(CHECKPOINT_ALLOW)] }], {});
  const verdict = await h.review({ budget: fakeLedgerWithExceeded(['modelCalls']) });
  assert.equal(verdict.decision, 'error', '越界仍在账＝允许不兑现，不裁成功');
  assert.match(verdict.reason, /model allowed, but a budget item actually exceeded; allow not honored \(exceeded: modelCalls\)/u, '理由点名预算项');
  assert.match(verdict.degraded, /budget-exhausted:modelCalls/u);
  assert.deepEqual(verdict.budgetExceeded, ['modelCalls'], '越界清单随判定带出（gate 兜住同形状复核）');
});

test('review：检查点4——全预算口径否决材质类与工具类越界：任一项实际越界在账即 allow 不兑现（负向对照不再豁免）', async () => {
  // 材质类（扫描字节）＋工具类（调用次数）同时实际越界、进越界清单——requirements 3.1.5：预算
  // 未耗尽＝没有任何预算项实际越界；两项均已越界在账（exceeded 如实列出），「必要取证已完成」
  // 不成立，allow 不兑现（旧「只辖模型类」过滤已移除）。
  const h = harness([{ blocks: [text(CHECKPOINT_ALLOW)] }], {});
  const verdict = await h.review({ budget: fakeLedgerWithExceeded(['scannedBytes', 'toolCalls']) });
  assert.equal(verdict.decision, 'error', '材质类与工具类实际越界同样否决允许（全预算守卫）');
  assert.match(verdict.reason, /model allowed, but a budget item actually exceeded; allow not honored \(exceeded: scannedBytes, toolCalls\)/u, '理由点名列出的全部越界项');
  assert.deepEqual(verdict.budgetExceeded, ['scannedBytes', 'toolCalls'], '越界清单如实带出');
  assert.match(verdict.degraded, /budget-exhausted:scannedBytes\+budget-exhausted:toolCalls|budget-exhausted:scannedBytes[,+]budget-exhausted:toolCalls/u, '逐项降级标记如实登记');
});

test('review：真实账本——材质类实际越界（扫描字节 meter 20 超 limit 10 落账）时 allow 不兑现（结算三侧之材质侧，全预算口径）', async () => {
  const bounded = createBudget({ limits: { scannedBytes: 10 }, now: () => Date.now() });
  bounded.meter('scannedBytes', 20); // 越界如实落账（exceeded 含 scannedBytes）
  const h = harness([{ blocks: [text(CHECKPOINT_ALLOW)] }], {});
  const verdict = await h.review({ budget: bounded });
  assert.equal(verdict.decision, 'error', '材质类实际越界在账（预算未耗尽不成立），允许不兑现');
  assert.match(verdict.reason, /model allowed, but a budget item actually exceeded; allow not honored \(exceeded: scannedBytes\)/u);
  assert.deepEqual(verdict.budgetExceeded, ['scannedBytes']);
  assert.deepEqual(bounded.snapshot().exceeded, ['scannedBytes'], '前置：材质类越界确在账');
});

test('review：真实账本——工具类到界（超额调用被预扣拒绝）不落越界账，allow 照常兑现（结算三侧之工具侧）', async () => {
  const budget = createBudget({ limits: { toolCalls: 1 }, now: () => Date.now() });
  const h = harness(
    [
      { blocks: [call('c1', 'read_file', '{"path":"a"}'), call('c2', 'read_file', '{"path":"b"}')] },
      { blocks: [text(CHECKPOINT_ALLOW)] },
    ],
    {},
  );
  const verdict = await h.review({ budget });
  // 预扣协议下超额调用被拒即不执行（used 停在上限、不越界）——exceeded 空集＝预算未越界，
  // allow 兑现；到界标记如实进降级清单。对照：实际越界落账（材质侧）才触发全预算否决。
  assert.equal(verdict.decision, 'allow', '到界拒绝执行但无越界落账＝exceeded 空，允许照常兑现');
  assert.match(verdict.degraded, /budget-exhausted:toolCalls/u, '到界标记仍如实进降级清单');
  assert.equal(verdict.budgetExceeded, undefined, '无越界即不携带 budgetExceeded');
});

test('review：双守卫同败定序——预算项名先判、依据缺失次之（预算项名进理由，依据状态进结算字段）', async () => {
  // 无登记依据门面（checkFinal 必败）＋替身账本报 modelCalls 越界：同拍双败。
  const basis = await basisFacadeOf();
  const h = harness([{ blocks: [text(CHECKPOINT_ALLOW)] }], {});
  const verdict = await h.review({ basis, budget: fakeLedgerWithExceeded(['modelCalls']) });
  assert.equal(verdict.decision, 'error');
  // 定序：预算项名先判（理由只点预算界，不先按依据缺失收敛）。
  assert.match(verdict.reason, /model allowed, but a budget item actually exceeded; allow not honored \(exceeded: modelCalls\)/u, '预算项名先判');
  assert.doesNotMatch(verdict.reason, /authorization basis/u, '依据缺失不抢先进理由');
  // 依据缺失次之：如实进 authorizationBasis 结算字段与降级标记。
  assert.equal(verdict.authorizationBasis?.status, 'missing', '依据缺失记录在 authorizationBasis 字段');
  assert.match(verdict.degraded, /budget-exhausted:modelCalls/u);
  assert.match(verdict.degraded, /authorization-basis-missing/u);
});

// ── 送模请求信号贯通（防回归钉子）：llm.stream 替身消费请求信号，中止后停止产块 ──

test('送模请求信号贯通：请求中止后宿主流停块——不把 opts.signal 并入送模请求即红', async () => {
  // 第二块前外部信号中止：替身按请求信号停块（半截正文、无 finish 收尾）→ 按取消口径
  // error＋superseded 收敛、不开新流。若审查器不给送模请求传 signal（或没把 opts.signal
  // 并进去），替身产完全部块并合法收尾——下方 delivered/decides/superseded 断言全部变红。
  const controller = new AbortController();
  const h = harness(
    [
      {
        blocks: [text('{"outcome":"al'), text('low","risk_level":"low","user_authorization":"high","rationale":"x"}')],
        beforeBlock: (i) => { if (i === 1) controller.abort(new Error('tool cancelled by user')); },
      },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"bait"}')] },
    ],
    {},
  );
  const verdict = await h.review({ signal: controller.signal });
  assert.equal(h.delivered[0], 1, '替身按请求信号停块：只产出中止前的一块');
  assert.equal(h.requests.length, 1, '中止后不开新流（诱饵流不被发起）');
  assert.equal(verdict.decision, 'error', '半截正文不能形成允许');
  assert.equal(verdict.superseded, true, '请求取消口径：被替代的迟到观测，不计数');
});

test('送模请求信号贯通：检查点2 到界中止移交 streamAbort——不并入送模请求信号即红', async () => {
  // 输出预算首块即越界：审查器中止 streamAbort 并 break 退出消费循环（替身生成器随即被
  // return() 收尾，后续块不再产出——宿主侧连接拆除）。「streamAbort 已并入送模请求 signal」
  // 的直接观测是替身收到的请求信号本身：到界中止后该信号已中止。若审查器只中止本地控制器
  // 而没把 streamAbort 并进送模请求的 signal，请求快照里的信号保持未中止——断言变红。
  const budget = createBudget({ limits: { modelOutputBytes: 10 }, now: () => Date.now() });
  const h = harness(
    [
      { blocks: [text('AAAAAAAAAAAAAAAA'), text('BBBBBBBBBBBBBBBB'), text('CCCCCCCCCCCCCCCC')] },
    ],
    {},
  );
  const verdict = await h.review({ budget });
  assert.equal(h.requests.length, 1, '到界中止不重试（单流）');
  assert.equal(h.requests[0].signal?.aborted, true, '到界中止经请求信号移交宿主（streamAbort 已并入）');
  assert.equal(verdict.decision, 'error');
  assert.match(verdict.reason, /model output budget exceeded \(evidence\.maxModelOutputBytes\)/u);
});

test('review：记录回调携带账本用量快照与历史观测（回调级字段，design §3.6/§8.2）', async () => {
  const entries = [];
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const facade = await historyFacadeOf({ budget });
  const h = harness(
    [
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"observed"}')] },
    ],
    { onReview: (entry) => entries.push(entry) },
  );
  await h.review({ history: facade, budget });
  assert.equal(entries.length, 1);
  assert.ok(Number.isFinite(entries[0].budgetUsage?.used?.modelCalls), 'budgetUsage 随记录回调可观测（modelCalls 已落账）');
  assert.equal(entries[0].history?.enabled, true, '历史观测随记录回调可观测');
  assert.equal(entries[0].history?.scopes?.length, 1, '发起会话 scope 已签发');
});

test('review：单次返回字节 0 值到界——工具正文零返回、配对固定封装、后续流不带工具（design §3.6「0 不返回正文」）', async () => {
  const budget = createBudget({ limits: { resultBytes: 0 }, now: () => Date.now() });
  const h = harness(
    [
      { blocks: [call('c1', 'read_file', '{"path":"a"}')] },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"no body"}')] },
    ],
    {},
  );
  const verdict = await h.review({ budget });
  const results = h.requests[1].messages.filter((message) => message.role === 'tool-result');
  assert.equal(results.length, 1, 'I5：到界调用仍配对回喂');
  assert.equal(results[0].isError, true, '正文被固定有界封装替代（错误结果形态）');
  assert.doesNotMatch(results[0].content[0].text, /result:read_file/u, '0 值语义执行到界：模型不收到工具正文');
  assert.match(results[0].content[0].text, /result budget exhausted \(evidence\.maxResultBytes\)/u, '状态仍有固定有界封装');
  assert.equal(h.requests[1].tools, undefined, '到界停止新增工作：后续流不再提供工具表');
  assert.match(verdict.degraded, /budget-exhausted:resultBytes/u, '按项产出降级标记');
});

test('review：累计返回字节到界——首条照常、越界条目换封装、同轮后续调用不再执行（design §3.6 到界停止新增工作）', async () => {
  const budget = createBudget({ limits: { returnedBytes: 20 }, now: () => Date.now() });
  const h = harness(
    [
      {
        blocks: [
          call('c1', 'read_file', '{"path":"a"}'),
          call('c2', 'read_file', '{"path":"b"}'),
          call('c3', 'read_file', '{"path":"c"}'),
        ],
      },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"capped"}')] },
    ],
    {},
  );
  const verdict = await h.review({ budget });
  const results = h.requests[1].messages.filter((message) => message.role === 'tool-result');
  assert.equal(results.length, 3, 'I5：同轮调用逐条配对');
  assert.equal(results[0].isError, false, '额度内的首条照常回喂正文');
  assert.equal(results[1].isError, true, '越界条目正文零返回（固定封装替代）');
  assert.doesNotMatch(results[1].content[0].text, /result:read_file/u);
  assert.match(results[1].content[0].text, /cumulative return budget exhausted \(evidence\.maxReturnedBytes\)/u);
  assert.equal(h.toolRuns.length, 2, '到界后同轮后续调用不再执行（只回喂配对封装）');
  assert.match(results[2].content[0].text, /cumulative return budget exhausted/u, '后续调用同样零正文');
  assert.equal(h.requests[1].tools, undefined, '后续流不再提供工具表');
  assert.match(verdict.degraded, /budget-exhausted:returnedBytes/u);
});

test('review：同轮多次到界按项去重——降级标记与未完成原因不重复登记（design §3.6/§8.2）', async () => {
  const budget = createBudget({ limits: { toolCalls: 1 }, now: () => Date.now() });
  const h = harness(
    [
      {
        blocks: [
          call('c1', 'read_file', '{"path":"a"}'),
          call('c2', 'read_file', '{"path":"b"}'),
          call('c3', 'read_file', '{"path":"c"}'),
        ],
      },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"dedup"}')] },
    ],
    {},
  );
  const verdict = await h.review({ budget });
  assert.equal(verdict.decision, 'deny');
  assert.equal(
    (verdict.degraded.match(/budget-exhausted:toolCalls/gu) ?? []).length,
    1,
    '同轮多次超额只登记一次（first-reason-wins 口径不变）',
  );
  assert.equal(budget.snapshot().unfinishedReason, 'budget-exhausted:toolCalls', '账本未完成原因首次值保留');
});

test('历史门面：扫描预算 0 值＝扫描零——请求不进入事件迭代、按 exhausted 拦截并推降级标记（design §3.6「0 关闭扫描」）', async () => {
  const budget = createBudget({ limits: { scannedEvents: 0 }, now: () => Date.now() });
  const facade = await historyFacadeOf({ budget });
  assert.equal(facade.enabled, true);
  const token = /scope (hs_[^\s=]+)/u.exec(facade.scopeNote)?.[1];
  const probe = JSON.parse((await facade.run('history_search', { scope: token, query: 'deploy' })).text);
  assert.equal(probe.status, 'exhausted', '显式 0 → 不新增扫描工作，按 exhausted 返回');
  assert.equal(probe.usage.scannedEvents, 0, '扫描零：事件迭代未发生');
  assert.ok(probe.detail.includes('maxScannedEvents'), '拦截说明点明扫描预算');
  const markers = facade.takeMarkers();
  assert.ok(markers.includes('budget-exhausted:scannedEvents'), '到界推 budget-exhausted 降级标记（并入审查侧清单）');
  assert.equal(budget.snapshot().unfinishedReason, 'budget-exhausted:scannedEvents', '共享账本登记未完成原因');
  const again = JSON.parse((await facade.run('history_search', { scope: token, query: 'deploy' })).text);
  assert.equal(again.status, 'exhausted', '后续调用同样不扫描');
  assert.equal(again.usage.scannedEvents, 0);
});

test('历史门面：批预扣-结清（design §3.6/§3.2.4）——余量内缩批完成部分进度、零余量按 exhausted 拦截', async () => {
  const budget = createBudget({ limits: { scannedEvents: 1 }, now: () => Date.now() });
  const facade = await historyFacadeOf({ budget });
  const token = /scope (hs_[^\s=]+)/u.exec(facade.scopeNote)?.[1];
  // 首扫：整批（≤128）预扣被拒 → 按剩余量 1 缩批重试成功——扫描恰 1 个事件、结清到
  // 上限（1≤1 未越界），按 partial＋游标回喂（不冒充扫完）；下一批零余量真拒绝。
  const first = JSON.parse((await facade.run('history_search', { scope: token, query: 'deploy' })).text);
  assert.equal(first.status, 'partial', '余量内缩批＝部分进度，不冒充完整');
  assert.equal(first.usage.scannedEvents, 1, '恰扫剩余量（1 事件）');
  assert.ok(first.nextCursor !== null, '预算停止也发游标（§3.2.4 可续页）');
  assert.equal(first.coverage.budgetStopped, true, 'coverage 标注预算停止');
  assert.ok(facade.takeMarkers().includes('budget-exhausted:scannedEvents'), '预算停止推降级标记');
  assert.equal(budget.snapshot().used.scannedEvents, 1, '结清落账恰为扫描量');
  assert.deepEqual(budget.snapshot().reserved, {}, '结清后无预扣残留');
  // 零余量的后续调用：首批被拒＝零进展 exhausted（usage 计零、不再迭代）。
  const second = JSON.parse((await facade.run('history_search', { scope: token, query: 'deploy' })).text);
  assert.equal(second.status, 'exhausted', '零余量后续调用不再扫描');
  assert.equal(second.usage.scannedEvents, 0);
  assert.ok(second.detail.includes('evidence.maxScannedEvents'), '拦截说明点明账本项');
});

test('review：历史扫描到界经 takeMarkers 并入——降级标记进判定、后续流停止新增工具工作（design §3.6）', async () => {
  const budget = createBudget({ limits: { scannedEvents: 1 }, now: () => Date.now() });
  const facade = await historyFacadeOf({ budget });
  const token = /scope (hs_[^\s=]+)/u.exec(facade.scopeNote)?.[1];
  const h = harness(
    [
      { blocks: [call('c1', 'history_search', JSON.stringify({ scope: token, query: 'deploy' }))] },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"scan capped"}')] },
    ],
    {},
  );
  const verdict = await h.review({ history: facade, budget });
  assert.equal(verdict.decision, 'deny');
  assert.match(verdict.degraded, /budget-exhausted:scannedEvents/u, '装配层扫描到界标记并入审查侧清单');
  assert.equal(h.requests[1].tools, undefined, '共享账本到界：后续流不再提供工具表');
});

test('分类：真实停止的中止（停止中止桥固定理由）→ superseded 语义不变、措辞与用户取消可区分', async () => {
  // 真实停止经请求租约的中止口径触发（signal.reason 为停止中止桥的固定 Error）：
  // 与 gate 他路先结算／宿主取消同样不是通道故障（superseded、不计数），但可观测措辞
  // 点明是插件停止引发，不与用户取消混同。
  const stopInStream = new AbortController();
  const inStream = harness([
    { throws: () => { stopInStream.abort(new Error(PLUGIN_STOP_ABORT_MESSAGE)); return 'AbortError: This operation was aborted'; } },
  ]);
  const inStreamVerdict = await inStream.review({ signal: stopInStream.signal });
  assert.equal(inStreamVerdict.superseded, true, '停止中止不是通道故障，index 层据此跳过冷却计数');
  assert.match(inStreamVerdict.reason, /aborted（插件停止，非通道故障）/u, '流内中止分类点明插件停止');
  assert.doesNotMatch(inStreamVerdict.reason, /gate 他路先结算/u);

  // 启动前已中止（下一尝试的启动前复核路径）：同措辞、同语义。
  const stopBefore = new AbortController();
  stopBefore.abort(new Error(PLUGIN_STOP_ABORT_MESSAGE));
  const before = harness([
    { blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"bait"}')] },
  ]);
  const beforeVerdict = await before.review({ signal: stopBefore.signal });
  assert.equal(before.requests.length, 0, '已中止不发起 llm.stream（design §5.1 取消贯通）');
  assert.equal(beforeVerdict.superseded, true);
  assert.match(beforeVerdict.reason, /aborted（插件停止，非通道故障）/u, '启动前中止分类同样点明插件停止');
  const beforeLine = before.audits.find((row) => row.phase === 'review');
  assert.equal(beforeLine.degraded, 'superseded', '跳过原因照常落审计（review 行 degraded）');

  // 空载荷浮出形态（连接拆除不抛错）同样按停止措辞补打 superseded（原观测 reason 保留为后缀）。
  const stopEmpty = new AbortController();
  const empty = harness([
    { blocks: [], beforeFinish: () => stopEmpty.abort(new Error(PLUGIN_STOP_ABORT_MESSAGE)) },
  ]);
  const emptyVerdict = await empty.review({ signal: stopEmpty.signal });
  assert.equal(emptyVerdict.superseded, true);
  assert.match(emptyVerdict.reason, /aborted（插件停止，非通道故障）：empty payload/u, '空载荷形态保留原观测后缀');
});

// ── 依据登记贯通（design §3.2.2/§3.2.4：工具进表→登记→允许出口核验） ──

/** 组一个依据门面（历史可用、必须核对档——与 harness 的 pwsh＋命令动作同口径）。 */
const basisFacadeOf = async (options = {}) => {
  const history = options.history ?? await historyFacadeOf({ budget: createBudget({ limits: {}, now: () => Date.now() }) });
  /** 初始可信行送出正文（design §4.6 seq 承载面）：授权行带许可语、早轮行同口径。 */
  const rowsByText = new Map([
    [2, 'user: 你被授权部署 approve-for-me 服务。'],
    [1, 'user: 此前允许部署旧版本。'],
  ]);
  return createBasisFacade({
    lang: 'zh',
    allowCrossTurn: false,
    currentTurn: 2,
    classify: { floor: 'must-verify', category: 'substantive', tool: 'pwsh' },
    trustedRows: [
      { seq: 2, type: 'user/message', eligibility: 'current-turn', kind: 'user', sourceVerified: true, text: rowsByText.get(2) },
      { seq: 1, type: 'user/message', eligibility: 'history-only', kind: 'user', sourceVerified: true, text: rowsByText.get(1) },
    ],
    historyAvailable: true,
    refInfo: (token) => history.describeRef(token),
    // 承载面正文查询（design §4.6，与生产装配同形）：ref→历史视图已送达正文；seq→采集行送出正文。
    citedTextOf: (cited) => {
      if (typeof cited?.ref === 'string' && cited.ref.length > 0) return history.deliveredTextOf(cited.ref);
      return Number.isSafeInteger(cited?.seq) ? rowsByText.get(cited.seq) : undefined;
    },
    ...options.over,
  });
};

const ALLOW_OK = '{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"checked"}';

test('依据门面贯通：工具进送模工具表→查历史→登记→allow 兑现且携带证明（design §3.2.4）', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const history = await historyFacadeOf({ budget });
  // risk-rule 登记（§4.6 准入合同）：必须核对档门面——脚本流先查历史（c1）再登记（c2），
  // 条件①满足，覆盖真实生产形态。
  const basis = await basisFacadeOf({ history });
  const scopeToken = /scope (hs_[^\s=]+)/u.exec(history.scopeNote)?.[1];
  const entries = [];
  const h = harness(
    [
      { blocks: [call('c1', 'history_search', JSON.stringify({ scope: scopeToken, query: 'deploy' }))] },
      { blocks: [call('c2', BASIS_TOOL_NAME, JSON.stringify({ basis: 'risk-rule', effect: 'substantive', refs: [], policyCategories: [] }))] },
      { blocks: [text(ALLOW_OK)] },
    ],
    { onReview: (entry) => entries.push(entry) },
  );
  const verdict = await h.review({ history, basis, budget });
  assert.equal(verdict.decision, 'allow');
  assert.equal(verdict.authorizationBasis.status, 'ok');
  assert.equal(verdict.authorizationBasis.basis, 'risk-rule');
  assert.equal(verdict.authorizationBasis.registeredBy, 'model');
  // 依据工具与历史工具、只读工具同表进入每次带工具的送模请求。
  for (const request of h.requests.slice(0, 2)) {
    const names = request.tools.map((schema) => schema.name);
    assert.ok(names.includes(BASIS_TOOL_NAME), '依据登记工具进送模工具表');
    assert.ok(names.includes('history_search'), '历史工具同表在场');
  }
  // 登记失败回喂 isError（结构化错误）；本例登记成功 → 正常结果并带回执文本。
  const registerResult = h.requests[2].messages.find((message) => message.role === 'tool-result' && message.callId === 'c2');
  assert.equal(registerResult.isError, false, '合法登记是协议成功，不是执行错误');
  // 记录回调携带授权依据观测（回调级字段）。
  assert.equal(entries.length, 1);
  assert.equal(entries[0].authorizationBasis.status, 'ok');
  assert.equal(entries[0].authorizationBasis.basis, 'risk-rule');
});

test('准入合同贯通：必须核对动作 查历史→risk-rule 登记→明确 low allow→兑现；未查历史对照 → error', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const history = await historyFacadeOf({ budget });
  const basis = await basisFacadeOf({ history });
  const scopeToken = /scope (hs_[^\s=]+)/u.exec(history.scopeNote)?.[1];
  // 正例：search → risk-rule 登记（四条件满足）→ 明确 low allow。
  const ok = harness(
    [
      { blocks: [call('c1', 'history_search', JSON.stringify({ scope: scopeToken, query: 'deploy' }))] },
      { blocks: [call('c2', BASIS_TOOL_NAME, JSON.stringify({ basis: 'risk-rule', effect: 'substantive', refs: [], policyCategories: [] }))] },
      { blocks: [text(ALLOW_OK)] },
    ],
    {},
  );
  const okVerdict = await ok.review({ history, basis, budget });
  assert.equal(okVerdict.decision, 'allow', '准入合同成立：allow 兑现');
  assert.equal(okVerdict.authorizationBasis.status, 'ok');
  assert.equal(okVerdict.authorizationBasis.basis, 'risk-rule');
  // 对照：去掉 history_search 步骤——登记 history-not-consulted 回喂，补正轮仍 allow → error。
  const noSearchBasis = await basisFacadeOf({ history });
  const noSearch = harness(
    [
      { blocks: [text(ALLOW_OK)] },
      { blocks: [call('c2', BASIS_TOOL_NAME, JSON.stringify({ basis: 'risk-rule', effect: 'substantive', refs: [], policyCategories: [] }))] },
      { blocks: [text(ALLOW_OK)] },
    ],
    {},
  );
  const noSearchVerdict = await noSearch.review({ history, basis: noSearchBasis, budget });
  assert.equal(noSearchVerdict.decision, 'error', '未查历史：risk-rule 不可采纳 → fail-closed');
  assert.match(noSearchVerdict.degraded, /authorization-basis-missing/u);
});

test('允许出口核验：缺依据回喂一轮补正（同一预算与信号），再缺按 error 收束并落降级标记', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const basis = await basisFacadeOf();
  const entries = [];
  const h = harness(
    [
      { blocks: [text(ALLOW_OK)] },
      { blocks: [text(ALLOW_OK)] },
    ],
    {
      onReview: (entry) => entries.push(entry),
      cfg: { language: { agent: 'zh' } },
    },
  );
  const verdict = await h.review({ basis, budget });
  assert.equal(verdict.decision, 'error', '缺可采纳依据的 allow 不采信（fail-closed）');
  // 前缀随 language.agent 两语（design §7.5）：zh 档渲染 agent.basis.gateMissing 中文键、
  // 依据错误串作参数随行——不再拼英文散句。
  assert.match(verdict.reason, /允许依据缺失或不可采纳：/u);
  assert.doesNotMatch(verdict.reason, /authorization basis missing/u, 'zh 档不混英文前缀');
  assert.match(verdict.degraded, /authorization-basis-missing/u);
  assert.equal(verdict.authorizationBasis.status, 'missing');
  // 补正恰一轮：第二次请求追加提醒消息，第三次不再追加（总请求数 2）。提醒携带具体失败
  // 原因（§4.6 拒绝路径）：reason 前置渲染——期望值不借用忽略参数的同源 API，独立断言
  // checkFinal 的真实原因在场、无残留 {reason} 占位。
  assert.equal(h.requests.length, 2, '补正一轮后仍缺 → 直接 error，不再续喂');
  const probe = basis.checkFinal({ decision: 'allow', risk: 'low', riskDefaulted: false });
  const reminder = agentT('zh', 'agent.basisReminder').replaceAll('{reason}', String(probe.reason ?? ''));
  const secondMessages = h.requests[1].messages;
  const fedText = secondMessages[secondMessages.length - 1].content[0].text;
  assert.equal(fedText, reminder, '补正提醒作为新的 user 消息进第二轮');
  assert.ok(fedText.includes('核验未通过：'), '原因前置（zh 档占位渲染）');
  assert.ok(!fedText.includes('{reason}'), '无残留 {reason} 字面占位');
  assert.ok(typeof probe.reason === 'string' && probe.reason.length > 0, 'checkFinal 带真实失败原因');
  assert.ok(fedText.includes(probe.reason), '真实失败原因进回喂正文');
  assert.equal(entries[0].authorizationBasis.status, 'missing', '记录回调携带缺失观测');
});

test('工具轮用尽后缺依据不回喂调用指引（design §4.6 出口补正条件集、§10.2 回归判据）', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const basis = await basisFacadeOf();
  // 首轮模型即调用工具（maxToolSteps=1 的轮次随即用尽），次轮给缺依据 allow——补正回喂
  // 的条件集按 step 判「工具表仍在提供」不成立：不产生任何要求调用历史工具的回喂指令
  // （对照上一测试：工具余量在场时补正恰一轮），缺依据按 error 收敛。
  const h = harness(
    [
      { blocks: [call('c1', 'read_file', JSON.stringify({ path: 'spec.md' }))] },
      { blocks: [text(ALLOW_OK)] },
    ],
    {
      cfg: {
        reviewer: { maxTokens: 512, temperature: 0, maxToolSteps: 1, reasoningEffort: 'low', timeoutMs: 1000 },
        language: { agent: 'zh' },
      },
    },
  );
  const verdict = await h.review({ basis, budget });
  assert.equal(verdict.decision, 'error', '缺依据 allow fail-closed（与工具可用性无关）');
  assert.match(verdict.degraded, /authorization-basis-missing/u);
  assert.equal(h.requests.length, 2, '无补正续喂（条件分岔的工具不在场支：观测中零追加回喂指令）');
  const probe = basis.checkFinal({ decision: 'allow', risk: 'low', riskDefaulted: false });
  const reminder = agentT('zh', 'agent.basisReminder').replaceAll('{reason}', String(probe.reason ?? ''));
  assert.ok(
    !h.requests.some((request) => request.messages.some((message) => message.content?.[0]?.text === reminder)),
    '补正提醒全文不出现在任何请求（§10.2：工具不在场时不得出现要求调用历史工具的指令）',
  );
  // 次轮末条 user 消息（若有）只能是工具轮次用尽的「直接给出结论」指令——补正提醒的特征
  // 前缀「核验未通过：」不得在场。
  for (const request of h.requests) {
    const last = request.messages[request.messages.length - 1];
    if (last?.role === 'user') {
      assert.ok(
        !String(last.content?.[0]?.text ?? '').includes('核验未通过'),
        '末条 user 消息不含补正提醒特征（回喂指令缺席）',
      );
    }
  }
});

test('补正轮可用：提醒后模型补查历史并登记 → allow 兑现（同一请求内完成补正与审批）', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const history = await historyFacadeOf({ budget });
  // 本例补正路径走 trusted-original（携引文）；risk-rule 按准入合同同样可用（另见贯通测试）。
  const basis = await basisFacadeOf({ history });
  const scopeToken = /scope (hs_[^\s=]+)/u.exec(history.scopeNote)?.[1];
  const h = harness(
    [
      { blocks: [text(ALLOW_OK)] },
      { blocks: [call('c1', 'history_search', JSON.stringify({ scope: scopeToken, query: 'deploy' }))] },
      { blocks: [call('c2', BASIS_TOOL_NAME, JSON.stringify({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 2, quote: '你被授权部署 approve-for-me 服务' }], policyCategories: [] }))] },
      { blocks: [text(ALLOW_OK)] },
    ],
    {},
  );
  const verdict = await h.review({ history, basis, budget });
  assert.equal(verdict.decision, 'allow', '补正轮登记成功后允许出口核验通过');
  assert.equal(verdict.authorizationBasis.status, 'ok');
  assert.equal(h.requests.length, 4);
});

test('最终 JSON 的 userAuthorizationBasis 字段：先查历史＋可采纳行 → 请求内证明；不可采纳行 → 同缺失路径', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const okHistory = await historyFacadeOf({ budget });
  const okBasis = await basisFacadeOf({ history: okHistory });
  const okScope = /scope (hs_[^\s=]+)/u.exec(okHistory.scopeNote)?.[1];
  const allowWithRows = '{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"row refs","userAuthorizationBasis":[{"seq":2,"quote":"你被授权部署 approve-for-me 服务"}]}';
  const ok = harness(
    [
      { blocks: [call('c1', 'history_search', JSON.stringify({ scope: okScope, query: 'deploy' }))] },
      { blocks: [text(allowWithRows)] },
    ],
    {},
  );
  const okVerdict = await ok.review({ history: okHistory, basis: okBasis, budget });
  assert.equal(okVerdict.decision, 'allow', '查历史后 current-turn 行经最终 JSON 字段可采纳');
  assert.equal(okVerdict.authorizationBasis.registeredBy, 'json-field');
  // seq 引用按身份绑定投影返回（design §8.2）：无 token、会话＝发起会话（替身未带会话 id →
  // null 如实）、证据版本取本会话 scope、资格取采集行（替身未带采集行 → unverified 如实）、
  // 哈希缺席走字段级 hashUnavailable（不经 ref 签发管线）。
  assert.equal(okVerdict.authorizationBasis.refs.length, 1);
  const okBinding = okVerdict.authorizationBasis.refs[0];
  assert.equal(okBinding.ref, null);
  assert.equal(okBinding.seq, 2);
  assert.equal(okBinding.origin, 'this-session');
  assert.match(okBinding.evidenceVersion ?? '', /^sess-hist@/u, '证据版本＝发起会话视图版本串');
  assert.equal(okBinding.hashUnavailable, true);
  assert.equal(okBinding.hash, undefined, '哈希与缺席标志至多其一在场');
  // history-only 行不可采纳 → 回喂补正一轮 → 仍缺 → error。
  const rejectedHistory = await historyFacadeOf({ budget });
  const rejectedBasis = await basisFacadeOf({ history: rejectedHistory });
  const rejectedScope = /scope (hs_[^\s=]+)/u.exec(rejectedHistory.scopeNote)?.[1];
  const rejectedRows = '{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"row refs","userAuthorizationBasis":[{"seq":1,"quote":"此前允许部署旧版本"}]}';
  const rejected = harness(
    [
      { blocks: [call('c1', 'history_search', JSON.stringify({ scope: rejectedScope, query: 'deploy' }))] },
      { blocks: [text(rejectedRows)] },
      { blocks: [text(rejectedRows)] },
    ],
    {},
  );
  const rejectedVerdict = await rejected.review({ history: rejectedHistory, basis: rejectedBasis, budget });
  assert.equal(rejectedVerdict.decision, 'error');
  assert.match(rejectedVerdict.reason, /history-only/u, '拒绝理由点明行资格');
});

test('登记即核验：effect 下调（必须核对动作标 routine-read）回喂结构化错误并最终不兑现', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const history = await historyFacadeOf({ budget });
  const basis = await basisFacadeOf({ history });
  const scopeToken = /scope (hs_[^\s=]+)/u.exec(history.scopeNote)?.[1];
  const h = harness(
    [
      { blocks: [call('c1', 'history_search', JSON.stringify({ scope: scopeToken, query: 'deploy' }))] },
      { blocks: [call('c2', BASIS_TOOL_NAME, JSON.stringify({ basis: 'trusted-original', effect: 'routine-read', refs: [{ seq: 2, quote: '你被授权部署 approve-for-me 服务' }], policyCategories: [] }))] },
      { blocks: [text(ALLOW_OK)] },
      { blocks: [text(ALLOW_OK)] },
    ],
    {},
  );
  const verdict = await h.review({ history, basis, budget });
  const registerResult = h.requests[2].messages.find((message) => message.role === 'tool-result' && message.callId === 'c2');
  assert.equal(registerResult.isError, true, '下架核验的登记按协议错误回喂');
  assert.match(registerResult.content[0].text, /effect-below-floor/u);
  assert.equal(verdict.decision, 'error', '登记被拒后允许出口无证明 → error');
});

test('必须核对 × 历史不可用：allow 不因工具缺席放宽（fail-closed），拒绝理由点明不可核验', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const basis = await basisFacadeOf({ over: { historyAvailable: false } });
  const h = harness(
    [
      { blocks: [text(ALLOW_OK)] },
      { blocks: [text(ALLOW_OK)] },
    ],
    {},
  );
  const verdict = await h.review({ basis, budget });
  assert.equal(verdict.decision, 'error');
  // 门面 lang=zh：不可核验理由按 zh 字典渲染（design §7.5 自产说明随 language.agent）。
  assert.match(verdict.reason, /实质动作无法核对：本请求历史工具不可用/u);
  assert.match(verdict.degraded, /authorization-basis-missing/u);
});

test('parseAssessment：userAuthorizationBasis 宽松解析——只留对象行，非对象与缺席不产生字段', () => {
  const verdict = parseAssessment('{"outcome":"allow","risk_level":"low","userAuthorizationBasis":[{"seq":1},"junk",3,{"seq":2}]}');
  assert.deepEqual(verdict.userAuthorizationBasis, [{ seq: 1 }, { seq: 2 }], '对象行保留、杂行滤除');
  const without = parseAssessment('{"outcome":"deny","risk_level":"high"}');
  assert.equal(without.userAuthorizationBasis, undefined, '缺席不产生字段');
  const malformed = parseAssessment('{"outcome":"allow","userAuthorizationBasis":"nope"}');
  assert.equal(malformed.userAuthorizationBasis, undefined, '非数组形态不产生字段（宽松不等于采信）');
});

test('review：默认档记录携带可复盘最小集——轮次概要、授权模式、依据结论与用量摘要（design §8.2/requirements §7.1）', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const history = await historyFacadeOf({ budget });
  const basis = await basisFacadeOf({ history });
  const scopeToken = /scope (hs_[^\s=]+)/u.exec(history.scopeNote)?.[1];
  const entries = [];
  const h = harness(
    [
      { blocks: [call('c1', 'history_search', JSON.stringify({ scope: scopeToken, query: 'deploy' }))] },
      {
        blocks: [
          call(
            'c2',
            BASIS_TOOL_NAME,
            JSON.stringify({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 2, quote: '你被授权部署 approve-for-me 服务' }], policyCategories: [] }),
          ),
        ],
      },
      { blocks: [text(ALLOW_OK)] },
    ],
    {
      onReview: (entry) => entries.push(entry),
      cfg: { authorization: { allowCrossTurn: true } },
      pre: {
        fields: {},
        evidence: 'E',
        currentTurn: 2,
        trustedRows: [
          { seq: 3, type: 'user/message', eligibility: 'current-turn', kind: 'user', sourceVerified: true },
          { seq: 2, type: 'user/message', eligibility: 'current-turn', kind: 'user', sourceVerified: true },
          { seq: 2, type: 'user/message', eligibility: 'cross-turn-enabled', kind: 'user', sourceVerified: true },
          { seq: 1, type: 'user/message', eligibility: 'history-only', kind: 'user', sourceVerified: true },
          { seq: 1, type: 'user/message', eligibility: 'unverified', kind: 'user', sourceVerified: true },
        ],
      },
    },
  );
  const verdict = await h.review({ history, basis, budget });
  assert.equal(verdict.decision, 'allow', '可信行 seq 引用登记可采纳，allow 兑现');
  assert.equal(entries.length, 1);
  const entry = entries[0];
  // 来源轮次概要：当前动作轮次＋资格分布计数（四值各计几条，不展开原文）＋历史观测摘要。
  assert.equal(entry.evidenceSources.currentTurn, 2, '当前动作轮次（宿主核验值）');
  assert.deepEqual(
    entry.evidenceSources.eligibility,
    { 'current-turn': 2, 'cross-turn-enabled': 1, 'history-only': 1, unverified: 1 },
    '资格分布按四值闭集计数',
  );
  assert.equal(entry.evidenceSources.historyEnabled, true, '历史工具开放');
  assert.equal(entry.evidenceSources.historyScopes, 1, 'scope 签发数（摘要级，不落明细）');
  assert.ok(
    entry.evidenceSources.insufficient === undefined || typeof entry.evidenceSources.insufficient === 'object',
    '委派链不足原因如实携带或确认为无',
  );
  // 授权模式：布尔值＋配置键正式名称（不写成永久许可/授权记忆，requirements §6.4）。
  assert.deepEqual(entry.authorizationMode, { allowCrossTurn: true, name: 'authorization.allowCrossTurn' });
  // 依据结论摘要（design §8.2）：status/basis/effect/registeredBy 保留；refs 落逐条身份绑定
  //（seq 引用＝发起会话＋采集行判定＋字段级哈希缺席标志）。
  assert.equal(entry.authorizationBasis.status, 'ok');
  assert.equal(entry.authorizationBasis.basis, 'trusted-original');
  assert.equal(entry.authorizationBasis.effect, 'substantive');
  assert.equal(entry.authorizationBasis.registeredBy, 'model');
  assert.deepEqual(entry.authorizationBasis.policyCategories, []);
  assert.equal(entry.authorizationBasis.refs.length, 1);
  const binding = entry.authorizationBasis.refs[0];
  assert.equal(binding.ref, null, 'seq 引用无 token');
  assert.equal(binding.seq, 2);
  assert.equal(binding.origin, 'this-session');
  assert.match(binding.evidenceVersion ?? '', /^sess-hist@/u);
  assert.equal(binding.kind, 'user', '类别取采集行闭集类别（§3.2.1 闭集，与 ref 绑定同取值域）');
  assert.equal(binding.sourceVerified, true, '识别判定随采集行投影同源转写（§8.2 seq 句）');
  assert.equal(binding.turn, null, '采集行不带轮次面 → 如实 null');
  assert.equal(binding.eligibility, 'current-turn', '资格取采集行判定（首条 seq=2 行）');
  assert.equal(binding.hashUnavailable, true);
  assert.equal(binding.hash, undefined);
  assert.equal(binding.deliveredComplete, false, '采集行无 complete 旗标 → 不冒充完整');
  // 取证查询观测（§8.2）：登记工具不进观测，历史搜索带查询词与协议状态。
  assert.equal(entry.evidenceQueries.length, 1);
  assert.equal(entry.evidenceQueries[0].tool, 'history_search');
  assert.equal(entry.evidenceQueries[0].query, 'deploy');
  assert.equal(typeof entry.evidenceQueries[0].status, 'string');
  // 查询覆盖（§8.2）：按已签发 scope 聚合扫描区间与到达标记；被引事件完整性如实（采集行
  // 无 complete 旗标 → 不完整）。
  assert.equal(entry.coverage.scopes.length, 1);
  assert.equal(entry.coverage.scopes[0].origin, 'this-session');
  assert.equal(typeof entry.coverage.scopes[0].reachedStart, 'boolean');
  assert.deepEqual(
    entry.coverage.citations,
    [{ ref: null, seq: 2, complete: false }],
    '被引事件清单＝绑定锚点＋送达完整性',
  );
  assert.equal(entry.coverage.citationsComplete, false);
  // 材料范围（§8.2）：逐来源有界摘要——来源行、覆盖与保留结论、版本串与事件计数。
  assert.equal(entry.materialScope.coverage, 'complete');
  assert.equal(entry.materialScope.sources.length, 1);
  assert.equal(entry.materialScope.sources[0].sessionId, 'sess-hist');
  assert.equal(entry.materialScope.sources[0].origin, 'this-session');
  assert.equal(entry.materialScope.sources[0].coverage, 'complete');
  assert.equal(entry.materialScope.sources[0].retention, 'kept');
  assert.match(entry.materialScope.sources[0].evidenceVersion ?? '', /^sess-hist@/u);
  assert.equal(entry.materialScope.sources[0].capturedEvents, 2);
  // 账本用量摘要：次数、扫描与返回字节总计、到界标记三级观测；账本内部状态不进默认档。
  assert.ok(Number.isFinite(entry.budgetUsage.used.modelCalls), '模型流次数');
  assert.ok(entry.budgetUsage.used.toolCalls >= 2, '取证与登记工具调用计入');
  assert.ok(entry.budgetUsage.used.scannedEvents >= 2, '扫描事件总计');
  assert.ok(Number.isFinite(entry.budgetUsage.used.returnedBytes), '返回字节总计');
  assert.deepEqual(entry.budgetUsage.exceeded, [], '无到界标记');
  assert.equal(entry.budgetUsage.unfinishedReason, undefined, '无未完成原因时不伪造');
  assert.equal(entry.budgetUsage.reserved, undefined, '预扣在途等账本内部状态不落默认档');
  // 历史观测全量（scope 明细等）仍是回调级字段，不与落盘摘要混同。
  assert.equal(entry.history.enabled, true);
  assert.equal(entry.history.scopes.length, 1);
});

// ── §8.2 引用身份绑定／取证查询／覆盖／材料范围投影 ──

/**
 * 依据门面替身：登记恒成功、checkFinal 恒给出携带指定 refs 的可采纳证明（投影测试只关心
 * 证明形状的消费，资格判定属依据门面自身测试面）。
 * @param {object[]} refs - 证明携带的引用行。
 * @returns {object} 门面。
 */
const fakeBasisOf = (refs) => ({
  name: BASIS_TOOL_NAME,
  schema: { name: BASIS_TOOL_NAME },
  run: async () => ({ text: '{"status":"ok","registered":true}', isError: false }),
  checkFinal: () => ({
    ok: true,
    proof: { basis: 'trusted-original', effect: 'substantive', refs: refs.map((entry) => ({ ...entry })), policyCategories: [], registeredBy: 'model' },
  }),
  // 引文核对结果码替身（§4.6/§8.2 记录面）：携带 quote 的引用按已核对投影。
  quoteCheckOf: (entry) => (typeof entry?.quote === 'string' && entry.quote.length > 0 ? 'ok' : undefined),
  noteHistoryCall: () => {},
});

/** 历史门面替身：单 scope 固定视图，search 返回带 ref 的条目与已知覆盖形状。 */
const fakeHistoryOf = (options = {}) => {
  const longText = options.longText === true ? `SNIP-${'x'.repeat(6000)}` : 'SNIP-abc123';
  return {
    enabled: true,
    degraded: [],
    schemas: [{ name: 'history_search' }],
    scopeNote: '>>> HISTORY SCOPES\nscope hs_t1 = this-session (session sess-x)',
    run: async () => ({
      text: JSON.stringify({
        status: 'ok',
        tool: 'history_search',
        scope: 'hs_t1',
        evidenceVersion: 'sess-x@3:0',
        items: [{ seq: 4, kind: 'user/message', snippet: longText, ref: 'hr_t1' }],
        coverage: { scannedFromSeq: 1, scannedToSeq: 9, unscannedFromSeq: 10, reachedStart: true, reachedEnd: false, totalEvents: 12 },
        nextCursor: 'cur-1',
        usage: { scannedEvents: 9 },
      }),
      isError: false,
    }),
    describe: () => ({
      enabled: true,
      scopes: [{ token: 'hs_t1', sessionId: 'sess-x', origin: 'this-session', evidenceVersion: 'sess-x@3:0' }],
      chain: 0,
    }),
    materialScope: {
      sealedAt: 1234,
      reviewId: 'r1',
      sources: [{ sessionId: 'sess-x', origin: 'this-session', sealOrder: 1, evidenceVersion: 'sess-x@3:0', capturedEvents: 3, coverage: 'sealed', note: null }],
    },
    refInfo: (token) => (token === 'hr_t1'
      ? {
        scopeKey: 'hs_t1',
        seq: 4,
        kind: 'user/message',
        sourceVerified: true,
        turn: 1,
        evidenceVersion: 'sess-x@3:0',
        delivered: [{ start: 0, end: 100 }],
        totalBytes: 100,
        sha1: 'a'.repeat(40),
      }
      : undefined),
    provenTurnOf: () => undefined,
    takeMarkers: () => [],
    dispose: () => {},
  };
};

test('引用身份绑定投影：ref 引用 13 要素在场、覆盖与材料范围同记录（design §8.2）', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const history = fakeHistoryOf();
  const QUOTE = 'You are authorized to deploy the service';
  const basis = fakeBasisOf([{ ref: 'hr_t1', quote: QUOTE }]);
  const entries = [];
  const h = harness(
    [
      { blocks: [call('c1', 'history_search', JSON.stringify({ scope: 'hs_t1', query: 'deploy' }))] },
      { blocks: [call('c2', BASIS_TOOL_NAME, JSON.stringify({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_t1', quote: QUOTE }], policyCategories: [] }))] },
      { blocks: [text(ALLOW_OK)] },
    ],
    {
      onReview: (entry) => entries.push(entry),
      cfg: { authorization: { allowCrossTurn: true } },
      pre: { fields: {}, evidence: 'E', currentTurn: 2 },
    },
  );
  const verdict = await h.review({ history, basis, budget });
  assert.equal(verdict.decision, 'allow');
  // 返回判定携带投影（单一权威）：锚点、scope 身份、证据版本、seq、类别、轮次、资格（跨轮
  // 开启＋turn 1 < currentTurn 2 → cross-turn-enabled）、识别判定、哈希（签发同口径）、
  // 送达并集与总字节、excerpt（送出边界已脱敏的搜索摘要）、授权引文摘记与核对结果码（§4.6）。
  const binding = verdict.authorizationBasis.refs[0];
  assert.equal(binding.ref, 'hr_t1');
  assert.equal(binding.session, 'sess-x');
  assert.equal(binding.origin, 'this-session');
  assert.equal(binding.evidenceVersion, 'sess-x@3:0');
  assert.equal(binding.seq, 4);
  assert.equal(binding.kind, 'user/message');
  assert.equal(binding.turn, 1);
  assert.equal(binding.eligibility, 'cross-turn-enabled');
  assert.equal(binding.sourceVerified, true);
  assert.equal(binding.hash, 'a'.repeat(40));
  assert.equal(binding.hashUnavailable, undefined);
  assert.deepEqual(binding.delivered, [{ start: 0, end: 100 }]);
  assert.equal(binding.totalBytes, 100);
  assert.equal(binding.excerpt, 'SNIP-abc123');
  assert.equal(binding.excerptTruncated, undefined, '短摘录不标截断');
  assert.equal(binding.quote, QUOTE, '授权引文摘记随绑定投影');
  assert.equal(binding.quoteTruncated, undefined, '512B 内引文不标截断');
  assert.equal(binding.quoteCheck, 'ok', '核对结果码随绑定投影（§4.6/§8.2）');
  // 记录条目与判定同构：查询观测（历史工具带查询词与游标）、覆盖聚合（并集＋开尾未扫描＋
  // 到达标记）、材料范围（逐来源摘要与保留结论）。
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.authorizationBasis.refs[0].ref, 'hr_t1');
  assert.deepEqual(
    entry.evidenceQueries,
    [{ tool: 'history_search', status: 'ok', query: 'deploy', cursorOpen: true }],
    '登记工具不进查询观测；搜索带查询词与续查游标',
  );
  assert.deepEqual(
    entry.coverage.scopes,
    [{
      session: 'sess-x',
      origin: 'this-session',
      scanned: [{ start: 1, end: 9 }],
      unscanned: [{ start: 10, end: null }],
      reachedStart: true,
      reachedEnd: false,
    }],
    '扫描并集与开尾未扫描如实（reason 无到界与续查标记时省略）',
  );
  assert.deepEqual(entry.coverage.citations, [{ ref: 'hr_t1', seq: 4, complete: true }]);
  assert.equal(entry.coverage.citationsComplete, true, '送达并集覆盖总字节 → 完整');
  assert.equal(entry.materialScope.coverage, 'complete');
  assert.equal(entry.materialScope.sealedAt, 1234);
  assert.deepEqual(
    entry.materialScope.sources,
    [{ sessionId: 'sess-x', origin: 'this-session', sealOrder: 1, evidenceVersion: 'sess-x@3:0', capturedEvents: 3, coverage: 'complete', retention: 'kept' }],
    'sealed → complete/kept 的逐来源有界摘要',
  );
});

test('销毁后投影：refInfo 不可解析的引用只落锚点与 unresolved，不冒充身份（design §8.2 防御形态）', () => {
  const summary = authorizationBasisSummaryOf(
    {
      status: 'ok',
      basis: 'trusted-original',
      effect: 'substantive',
      refs: [{ ref: 'hr_gone' }, { seq: 7 }],
      policyCategories: [],
      registeredBy: 'model',
    },
    { scopes: [], trustedRows: [], sessionId: 's1' },
  );
  assert.equal(summary.refs.length, 2);
  assert.deepEqual(summary.refs[0], {
    ref: 'hr_gone',
    session: null,
    origin: 'unknown',
    evidenceVersion: null,
    seq: null,
    kind: 'unknown',
    turn: null,
    eligibility: 'unverified',
    hashUnavailable: true,
    unresolved: true,
  });
  // seq 引用找不到采集行时同样如实：资格未核验、无完整送达旗标。
  assert.equal(summary.refs[1].seq, 7);
  assert.equal(summary.refs[1].eligibility, 'unverified');
  assert.equal(summary.refs[1].deliveredComplete, false);
});

test('防御上限（design §8.2 防御上限与形态）：绑定与查询超限只裁超限部分并记降级标记与省略计数', async () => {
  // 绑定上限（直测投影）：513 条 → 保留 512 条＋refsOmitted=1。
  const many = Array.from({ length: REF_BINDINGS_MAX + 1 }, (_, index) => ({ seq: index + 1 }));
  const cappedSummary = authorizationBasisSummaryOf({ status: 'ok', refs: many }, {});
  assert.equal(cappedSummary.refs.length, REF_BINDINGS_MAX);
  assert.equal(cappedSummary.refsOmitted, 1);
  // 绑定上限（贯通 finish）：证明携带超限 refs → 判定与记录都带标记与省略计数。
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const history = fakeHistoryOf();
  const basis = fakeBasisOf(many);
  const entries = [];
  const hRefs = harness(
    [
      { blocks: [call('c1', BASIS_TOOL_NAME, JSON.stringify({ basis: 'trusted-original', effect: 'substantive', refs: [], policyCategories: [] }))] },
      { blocks: [text(ALLOW_OK)] },
    ],
    { onReview: (entry) => entries.push(entry) },
  );
  const refsVerdict = await hRefs.review({ history, basis, budget });
  assert.equal(refsVerdict.decision, 'allow');
  assert.match(refsVerdict.degraded, /ref-bindings-omitted/u, '超限标记进判定 degraded');
  assert.equal(refsVerdict.authorizationBasis.refs.length, REF_BINDINGS_MAX);
  assert.equal(refsVerdict.authorizationBasis.refsOmitted, 1);
  assert.match(entries[0].degraded, /ref-bindings-omitted/u, '记录级 degraded 同标记');
  // 查询上限（贯通）：单轮 513 次历史搜索 → 保留 512 条＋省略计数＋标记（deny 收尾，无依据面）。
  const calls = Array.from({ length: EVIDENCE_QUERIES_MAX + 1 }, (_, index) => call(`q${index}`, 'history_search', JSON.stringify({ scope: 'hs_t1', query: 'x' })));
  const entriesQ = [];
  const hQueries = harness(
    [
      { blocks: calls },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"no go"}')] },
    ],
    { onReview: (entry) => entriesQ.push(entry) },
  );
  const queriesVerdict = await hQueries.review({ history, budget });
  assert.equal(queriesVerdict.decision, 'deny');
  assert.match(queriesVerdict.degraded, /evidence-queries-omitted/u, '查询超限标记进判定 degraded');
  assert.equal(entriesQ[0].evidenceQueries.length, EVIDENCE_QUERIES_MAX);
  assert.equal(entriesQ[0].evidenceQueriesOmitted, 1);
  assert.match(entriesQ[0].degraded, /evidence-queries-omitted/u, '记录级 degraded 同标记');
});

test('excerpt 固定字节界：超界摘录保首尾截断并另标（design §8.2，先脱敏后截断）', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const history = fakeHistoryOf({ longText: true });
  // 引文同界（§4.6 摘记与 excerpt 同规格——保首尾截断、超限另标，不二次脱敏）。
  const longQuote = `QUOTE-${'y'.repeat(6000)}`;
  const basis = fakeBasisOf([{ ref: 'hr_t1', quote: longQuote }]);
  const entries = [];
  const h = harness(
    [
      { blocks: [call('c1', 'history_search', JSON.stringify({ scope: 'hs_t1', query: 'deploy' }))] },
      { blocks: [call('c2', BASIS_TOOL_NAME, JSON.stringify({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_t1', quote: longQuote }], policyCategories: [] }))] },
      { blocks: [text(ALLOW_OK)] },
    ],
    { onReview: (entry) => entries.push(entry) },
  );
  const verdict = await h.review({ history, basis, budget });
  const binding = verdict.authorizationBasis.refs[0];
  assert.equal(binding.excerptTruncated, true, '超界摘录另标截断');
  assert.ok(Buffer.byteLength(binding.excerpt, 'utf8') <= EXCERPT_MAX_BYTES, '摘录不超过固定字节界');
  assert.ok(binding.excerpt.startsWith('SNIP-'), '保首');
  assert.ok(binding.excerpt.endsWith('x'), '保尾');
  assert.equal(binding.quoteTruncated, true, '超界引文摘记同界另标截断');
  assert.ok(Buffer.byteLength(binding.quote, 'utf8') <= EXCERPT_MAX_BYTES, '引文摘记不超过固定字节界');
  assert.ok(binding.quote.startsWith('QUOTE-'), '引文摘记保首');
  assert.ok(binding.quote.endsWith('y'), '引文摘记保尾');
});

test('查询词出口脱敏：搜索词随收尾界批遮蔽后再截断（design §3.5.1/§8.2），未配置清单时原文如实', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const history = fakeHistoryOf();
  const withPatterns = [];
  const h1 = harness(
    [
      { blocks: [call('c1', 'history_search', JSON.stringify({ scope: 'hs_t1', query: 'find sek-12345 now' }))] },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"sek-12345 visible"}')] },
    ],
    {
      onReview: (entry) => withPatterns.push(entry),
      cfg: { context: { redactPatterns: ['sek-[0-9]+'] } },
    },
  );
  await h1.review({ history, budget });
  for (let spin = 0; spin < 200 && withPatterns.length === 0; spin += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(withPatterns.length, 1, '收尾界批完成后记录落盘（隔离执行器首次起线程较慢，等足 2 秒）');
  const queryEntry = withPatterns[0].evidenceQueries[0];
  assert.equal(queryEntry.tool, 'history_search');
  assert.ok(!queryEntry.query.includes('sek-12345'), '查询词里的秘密形态被遮蔽（原文不落盘）');
  assert.ok(queryEntry.query.includes('sek-') === false || queryEntry.query.includes('[redact'), '遮蔽占位在场或全段替换');
  // 未配置清单：查询词原文如实（与摘要字段同口径）。
  const plain = [];
  const h2 = harness(
    [
      { blocks: [call('c1', 'history_search', JSON.stringify({ scope: 'hs_t1', query: 'plain-query' }))] },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"plain"}')] },
    ],
    { onReview: (entry) => plain.push(entry) },
  );
  await h2.review({ history, budget });
  assert.equal(plain[0].evidenceQueries[0].query, 'plain-query');
});

test('降级词按稳定码区分（脱敏歧义稳定码，design §4.6 词汇表）：边界歧义记 redaction-ambiguous、不记 redaction-failed——送模遮蔽面', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const history = fakeHistoryOf();
  // 动作参数段（mode 字段替身）携带裸口令边界歧义形态：送模出口遮蔽批按稳定码失败，
  // 词表区分——歧义行记 redaction-ambiguous（永久不可补），执行失败才记 redaction-failed。
  const h = harness(
    [{ blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"ok"}')] }],
    {
      cfg: { context: { redactPatterns: [...DEFAULT_REDACT_PATTERNS] } },
      pre: { fields: { mode: 'password=示例值撤销允许' }, evidence: 'E' },
    },
  );
  const verdict = await h.review({ history, budget });
  assert.equal(verdict.fields.degraded.includes(REDACTION_AMBIGUOUS), true, '送模遮蔽批歧义失败记歧义词');
  assert.equal(verdict.fields.degraded.includes('redaction-failed'), false, '不误记执行失败词（两词可辨）');
});

test('送审动作段结构化条目同判据、按条目处置：豁免退役后条目换占位并推降级词，审查照常进行', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const history = fakeHistoryOf();
  // 主路径原形：动作段字段携带 password=synthetic；CommandSecret（全角分号终止＋
  // 后邻 ASCII＝判据 B 紧邻）。豁免在场时该形态完全不判（前半遮、后半明文）；豁免退役后
  // 与自由文本行同判据——条目丢弃脱敏产物、换占位（产物丢弃与五字段其余条目独立已在
  // isolation 层钉住），通道贯通到送模遮蔽批降级词，审查循环照常进行到底。
  const h = harness(
    [{ blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"ok"}')] }],
    {
      cfg: { context: { redactPatterns: [...DEFAULT_REDACT_PATTERNS] } },
      pre: { fields: { mode: 'echo password=synthetic；CommandSecret' }, evidence: 'E' },
    },
  );
  const verdict = await h.review({ history, budget });
  assert.equal(verdict.fields.degraded.includes(REDACTION_AMBIGUOUS), true, '主路径原形推歧义降级词（豁免退役后贯通）');
  assert.equal(verdict.fields.degraded.includes('redaction-failed'), false, '歧义不是执行失败（两词可辨）');
  assert.equal(verdict.decision, 'deny', '条目占位不中断审查——审查照常进行到底');
});

test('降级词按稳定码区分：记录投影收尾批同口径——歧义查询词整行占位落盘、审计词区分', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const history = fakeHistoryOf();
  const reviews = [];
  const h = harness(
    [
      { blocks: [call('c1', 'history_search', JSON.stringify({ scope: 'hs_t1', query: 'password=示例值撤销允许' }))] },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"ok"}')] },
    ],
    {
      onReview: (entry) => reviews.push(entry),
      cfg: { context: { redactPatterns: [...DEFAULT_REDACT_PATTERNS] } },
    },
  );
  await h.review({ history, budget });
  for (let spin = 0; spin < 200 && reviews.length === 0; spin += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(reviews.length, 1, '收尾界批完成后记录落盘');
  assert.equal(reviews[0].evidenceQueries[0].query, '[redaction-unavailable:redaction-ambiguous]', '歧义查询词整行占位（原文不落盘）');
  assert.equal(reviews[0].degraded.includes(REDACTION_AMBIGUOUS), true, '记录行记歧义词（recordDegraded 拼接）');
  assert.equal(reviews[0].degraded.includes('redaction-failed'), false, '无执行失败时不误记（两词按码区分、不混同）');
});

test('模型提示不变：观测采集（excerpt／覆盖素材）不进送模输入（缓存与观测可用，prompt 稳定）', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const makeHarness = (history) => harness(
    [
      { blocks: [call('c1', 'history_search', JSON.stringify({ scope: 'hs_t1', query: 'deploy' }))] },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"ok"}')] },
    ],
    {},
  );
  const rich = makeHarness(fakeHistoryOf());
  await rich.review({ history: fakeHistoryOf(), budget });
  // 观测素材为空的门面（items 空、无覆盖）——首轮送模输入必须与富观测门面逐字节一致。
  const emptyHistory = fakeHistoryOf();
  emptyHistory.run = async () => ({
    text: JSON.stringify({ status: 'ok', tool: 'history_search', scope: 'hs_t1', evidenceVersion: 'sess-x@3:0', items: [], coverage: { scannedFromSeq: 1, scannedToSeq: 0, reachedStart: true, reachedEnd: true, totalEvents: 0 } }),
    isError: false,
  });
  const empty = makeHarness(emptyHistory);
  await empty.review({ history: emptyHistory, budget });
  assert.deepEqual(
    JSON.parse(JSON.stringify(rich.requests[0])),
    JSON.parse(JSON.stringify(empty.requests[0])),
    '首轮送模输入（系统提示＋证据段＋工具表）不随观测素材变化',
  );
});

test('取证查询观测覆盖本地工具：目标与成败、参数非法稳定码、到界未执行条目（design §8.2）', async () => {
  const budget = createBudget({ limits: { toolCalls: 2 }, now: () => Date.now() });
  const entries = [];
  const h = harness(
    [
      {
        blocks: [
          call('c1', 'read_file', JSON.stringify({ path: 'a.txt' })),
          call('c2', 'read_file', '{not-json'),
          call('c3', 'read_file', JSON.stringify({ path: 'c.txt' })),
        ],
      },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"enough"}')] },
    ],
    { onReview: (entry) => entries.push(entry) },
  );
  const verdict = await h.review({ budget });
  assert.equal(verdict.decision, 'deny');
  assert.deepEqual(
    entries[0].evidenceQueries,
    [
      { tool: 'read_file', status: 'ok', query: 'a.txt' },
      { tool: 'read_file', status: 'failed', code: 'invalid-arguments' },
      { tool: 'read_file', status: 'exhausted', code: 'budget-exhausted:toolCalls' },
    ],
    '本地工具按目标／成败记录，参数非法带稳定码，预扣被拒记到界未执行',
  );
});

test('覆盖投影的诚实缺口：未查询 scope 标未查询、材料范围不可得不冒充（design §8.2）', () => {
  const coverage = coverageSummaryOf(
    {
      scopes: [
        { token: 'hs_a', sessionId: 'sa', origin: 'this-session' },
        { token: 'hs_b', sessionId: 'sb', origin: 'delegated:catalog' },
      ],
      aggregates: new Map([
        ['hs_b', { scanned: [{ start: 0, end: 3 }, { start: 2, end: 5 }], reachedStart: true, reachedEnd: true, unscannedFrom: null, reasons: new Set() }],
      ]),
    },
    undefined,
  );
  assert.deepEqual(coverage.scopes[0], {
    session: 'sa',
    origin: 'this-session',
    scanned: null,
    unscanned: null,
    reachedStart: false,
    reachedEnd: false,
    reason: 'not-queried',
  }, '未查询 scope：区间 null（证不了没有未见输入）＋未查询稳定码');
  assert.deepEqual(coverage.scopes[1].scanned, [{ start: 0, end: 5 }], '相邻区间归并');
  assert.deepEqual(coverage.scopes[1].unscanned, [], '到达末尾 → 未扫描为空清单（可证无）');
  assert.equal(coverage.citationsComplete, undefined, '无引用不带完整性汇总');
  // 材料范围：门面缺面（直连替身）不落字段；unavailable 形状如实透出。
  assert.equal(materialScopeSummaryOf(undefined, []), undefined);
  assert.equal(materialScopeSummaryOf({}, []), undefined);
  const unavailable = materialScopeSummaryOf(
    { facade: { sealedAt: 9, reviewId: 'r1', sources: [], coverage: 'unavailable', reason: 'facts-down' }, describe: {} },
    [],
  );
  assert.equal(unavailable.coverage, 'unavailable');
  assert.equal(unavailable.reason, 'facts-down');
  assert.deepEqual(unavailable.sources, []);
  assert.equal(unavailable.sealedAt, 9);
  // 封存缺证形态（§3.2.5 步骤4）：捕获被拒来源行 → incomplete／retention unavailable，
  // 块级结论由降级标记（material-scope-incomplete 在场）判 incomplete。
  const incomplete = materialScopeSummaryOf(
    {
      facade: {
        sealedAt: 9,
        reviewId: 'r1',
        coverage: 'incomplete',
        reason: 'own session capture refused by budget',
        sources: [{ sessionId: 'sess-x', origin: 'this-session', sealOrder: 0, evidenceVersion: null, capturedEvents: null, coverage: 'material-scope-incomplete', note: 'capture refused: budget-exhausted:capturedEvents' }],
      },
      describe: {},
    },
    ['material-scope-incomplete'],
  );
  assert.equal(incomplete.coverage, 'incomplete');
  assert.equal(incomplete.reason, 'own session capture refused by budget');
  assert.deepEqual(
    incomplete.sources[0],
    { sessionId: 'sess-x', origin: 'this-session', sealOrder: 0, evidenceVersion: null, capturedEvents: null, coverage: 'incomplete', retention: 'unavailable', note: 'capture refused: budget-exhausted:capturedEvents' },
    '缺证行如实投影（覆盖 incomplete、保留结论 unavailable）',
  );
});

// ── 投影负例与边界形态：覆盖结论、取证查询状态、绑定防御上限 ──

/** 覆盖面替身变体：按 options 决定 run 返回 exhausted 首批或空范围枚举响应。 */
const coverageCaseHistoryOf = (options = {}) => {
  const response = options.exhausted === true
    // 首批扫描预算被拒：不带 coverage、零进展（history-tools 首批被拒出口同形）。
    ? { status: 'exhausted', tool: 'history_search', scope: 'hs_t1', items: [], coverage: null, nextCursor: null, usage: { scannedEvents: 0 }, detail: { code: 'budget-exhausted:scannedEvents' } }
    // 空范围枚举：coverage 在场、seq 界缺席（零事件）、到达标记双向确证。
    : {
      status: 'ok', tool: 'history_search', scope: 'hs_t1', evidenceVersion: 'sess-x@3:0',
      items: [],
      coverage: { scannedFromSeq: null, scannedToSeq: null, reachedStart: true, reachedEnd: true, unscannedFromSeq: null, totalEvents: 0 },
      nextCursor: null, usage: { scannedEvents: 0 },
    };
  return {
    enabled: true,
    degraded: [],
    schemas: [{ name: 'history_search' }],
    scopeNote: '>>> HISTORY SCOPES\nscope hs_t1 = this-session (session sess-x)',
    run: async () => ({ text: JSON.stringify(response), isError: false }),
    describe: () => ({ enabled: true, scopes: [{ token: 'hs_t1', sessionId: 'sess-x', origin: 'this-session', evidenceVersion: 'sess-x@3:0' }], chain: 0 }),
    materialScope: { sealedAt: 1234, reviewId: 'r1', sources: [] },
    refInfo: () => undefined,
    provenTurnOf: () => undefined,
    takeMarkers: () => [],
    dispose: () => {},
  };
};

const coverageCaseRun = async (history) => {
  const entries = [];
  const h = harness(
    [
      { blocks: [call('c1', 'history_search', JSON.stringify({ scope: 'hs_t1', query: 'x' }))] },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"enough"}')] },
    ],
    { onReview: (entry) => entries.push(entry) },
  );
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  await h.review({ history, budget });
  return entries[0];
};

test('覆盖结论负例：首批预算被拒的 exhausted 查询不是未查询——零扫描面记 budget-stopped', async () => {
  const entry = await coverageCaseRun(coverageCaseHistoryOf({ exhausted: true }));
  const scopeRow = entry.coverage.scopes[0];
  assert.notEqual(scopeRow.reason, 'not-queried', '查询确已发起，不得标未查询');
  assert.equal(scopeRow.reason, 'budget-stopped', '零进展到界记预算停止稳定码');
  assert.deepEqual(scopeRow.scanned, [], '零扫描面如实为空清单');
  assert.equal(scopeRow.unscanned, null, '未到界且不知界——未扫描区间不可全证');
  assert.equal(scopeRow.reachedStart, false);
  assert.equal(scopeRow.reachedEnd, false);
  // 查询观测同口径：exhausted 带稳定码（响应无 code 时回落 exhausted）。
  assert.equal(entry.evidenceQueries[0].status, 'exhausted');
  assert.equal(entry.evidenceQueries[0].code, 'exhausted');
});

test('覆盖结论负例：空范围枚举＝确证为空——到达标记保留，不再误标未查询', async () => {
  const entry = await coverageCaseRun(coverageCaseHistoryOf({}));
  const scopeRow = entry.coverage.scopes[0];
  assert.equal(scopeRow.reason, undefined, '确证为空不带未覆盖原因');
  assert.deepEqual(scopeRow.scanned, [], '零事件范围：扫描面确证为空（保留空清单，不折 null）');
  assert.deepEqual(scopeRow.unscanned, [], '双向到达 → 可证无未见输入');
  assert.equal(scopeRow.reachedStart, true, '确证结论不丢：已到最早事件');
  assert.equal(scopeRow.reachedEnd, true, '确证结论不丢：已到最新事件');
});

test('取证查询：本地工具稳定码透传与状态全形（denied/partial/exhausted/返回界）', async () => {
  const budget = createBudget({ limits: {}, now: () => Date.now() });
  const entries = [];
  const toolResults = [
    { text: 'denied by policy', isError: true, denied: true },
    { text: 'partial content', isError: false, bindingCode: 'redaction-failed' },
    { text: 'stopped mid-scan', isError: false, bindingCode: 'budget-scanned-bytes' },
    { text: 'ok read', isError: false },
  ];
  const h = harness(
    [
      {
        blocks: [
          call('c1', 'read_file', JSON.stringify({ path: 'a.txt' })),
          call('c2', 'read_file', JSON.stringify({ path: 'b.txt' })),
          call('c3', 'grep', JSON.stringify({ pattern: 'secret' })),
          call('c4', 'read_file', JSON.stringify({ path: 'd.txt' })),
        ],
      },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"enough"}')] },
    ],
    { onReview: (entry) => entries.push(entry) },
  );
  await h.review({
    budget,
    tools: {
      schemas: [],
      run: async (_name, _args) => toolResults.shift(),
    },
  });
  assert.deepEqual(
    entries[0].evidenceQueries,
    [
      { tool: 'read_file', status: 'failed', query: 'a.txt', code: 'denied' },
      { tool: 'read_file', status: 'partial', query: 'b.txt', code: 'redaction-failed' },
      { tool: 'grep', status: 'exhausted', query: 'secret', code: 'budget-scanned-bytes' },
      { tool: 'read_file', status: 'ok', query: 'd.txt' },
    ],
    'denied 记稳定码；redaction-failed＝partial；budget-* 族＝exhausted；无码成功＝ok',
  );
});

test('取证查询：共享返回界被拒的本地调用记到界码，不冒充失败', async () => {
  const budget = createBudget({ limits: { resultBytes: 0 }, now: () => Date.now() });
  const entries = [];
  const h = harness(
    [
      { blocks: [call('c1', 'read_file', JSON.stringify({ path: 'a.txt' }))] },
      { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"enough"}')] },
    ],
    { onReview: (entry) => entries.push(entry) },
  );
  await h.review({ budget });
  assert.deepEqual(
    entries[0].evidenceQueries,
    [{ tool: 'read_file', status: 'exhausted', query: 'a.txt', code: 'budget-exhausted:resultBytes' }],
    '单次返回 0 值到界＝到界未执行，稳定码点名账本项',
  );
});

test('绑定投影：绑定被防御上限裁剪时不落全称完整性汇总，逐条仍如实', () => {
  const many = Array.from({ length: REF_BINDINGS_MAX + 1 }, (_, index) => ({ seq: index + 1 }));
  const summary = authorizationBasisSummaryOf({ status: 'ok', refs: many }, { scopes: [], trustedRows: [], sessionId: 's1' });
  assert.equal(summary.refsOmitted, 1);
  const coverage = coverageSummaryOf({ scopes: [{ token: 'hs_a', sessionId: 'sa', origin: 'this-session' }], aggregates: new Map() }, summary);
  assert.equal(coverage.citations.length, REF_BINDINGS_MAX, '在场绑定逐条进 citations');
  assert.ok(coverage.citations.every((citation) => citation.complete === false), 'seq 引用无采集行 → 各自如实不完整');
  assert.equal('citationsComplete' in coverage, false, '省略的引用不进清单——全称汇总会高估，不落');
  // 未被裁剪时全称汇总照常（回归面）。
  const intact = authorizationBasisSummaryOf({ status: 'ok', refs: [{ seq: 1 }] }, { scopes: [], trustedRows: [], sessionId: 's1' });
  const intactCoverage = coverageSummaryOf({ scopes: [], aggregates: new Map() }, intact);
  assert.equal(intactCoverage.citationsComplete, false, '未裁剪时全称汇总在场');
});

test('绑定投影：防御分支对非法子字段按省略处理，投影形态自洽进 strict RPC', () => {
  const material = {
    scopes: [{ token: 'hs_t1', sessionId: 'sess-x', origin: 'this-session', evidenceVersion: 'sess-x@3:0' }],
    sessionId: 's1',
    currentTurn: 2,
    allowCrossTurn: true,
    trustedRows: [],
    refInfo: (token) => (token === 'hr_t1'
      ? {
        scopeKey: 'hs_t1', seq: 4, kind: 'user/message', sourceVerified: true, turn: 1,
        evidenceVersion: 'sess-x@3:0', delivered: [{ start: 0, end: 100 }], totalBytes: 100,
        sha1: 'a'.repeat(40), segments: [{ index: 1, path: 'AGENTS.md' }],
      }
      : undefined),
    provenTurnOf: () => undefined,
    excerpts: new Map(),
  };
  const summary = authorizationBasisSummaryOf(
    {
      status: 'ok',
      refs: [
        { ref: 'hr_t1', segment: 'not-a-number', designated: { parentRef: 'hr_p', localRef: 123 } },
        { ref: 'hr_t1', segment: 1, designated: { parentRef: 'hr_p', localRef: 'lref_a' } },
      ],
    },
    material,
  );
  // 非法 segment（非安全整数）与半截 designated（localRef 非字符串）按整组省略，不落 null 子字段。
  assert.equal(summary.refs[0].segment, undefined);
  assert.equal(summary.refs[0].originPath, undefined);
  assert.equal(summary.refs[0].designated, undefined);
  // 合法形态照常（回归面）。
  assert.equal(summary.refs[1].segment, 1);
  assert.equal(summary.refs[1].originPath, 'AGENTS.md');
  assert.deepEqual(summary.refs[1].designated, { parentRef: 'hr_p', localRef: 'lref_a', anchoredBy: 'model' });
});

test('绑定投影：designated 落盘随附 anchoredBy（§8.2）——程序锚定省 parentRef、数组形态逐项成记录', () => {
  const material = {
    scopes: [{ token: 'hs_t1', sessionId: 'sess-x', origin: 'this-session', evidenceVersion: 'sess-x@3:0' }],
    sessionId: 's1',
    currentTurn: 2,
    allowCrossTurn: true,
    trustedRows: [],
    refInfo: (token) => (token === 'hr_t1'
      ? {
        scopeKey: 'hs_t1', seq: 4, kind: 'user/message', sourceVerified: true, turn: 1,
        evidenceVersion: 'sess-x@3:0', delivered: [{ start: 0, end: 100 }], totalBytes: 100,
        sha1: 'a'.repeat(40),
      }
      : undefined),
    provenTurnOf: () => undefined,
    excerpts: new Map(),
  };
  const summary = authorizationBasisSummaryOf(
    {
      status: 'ok',
      refs: [
        // 程序锚定关联（§3.4 程序合成形态：无 parentRef）：投影保留 anchoredBy=program，
        // 不补造 parentRef 字段。
        { ref: 'hr_t1', designated: { localRef: 'lref_p', anchoredBy: 'program' } },
        // 一引用多锚（数组形态）：逐 token 各成关联记录。
        { ref: 'hr_t1', designated: [{ localRef: 'lref_p', anchoredBy: 'program' }, { localRef: 'lref_q', anchoredBy: 'program' }] },
        // 旧记录形态（缺 anchoredBy 字段）：按模型自附兼容解释，投影补 anchoredBy=model。
        { ref: 'hr_t1', designated: { parentRef: 'hr_t1', localRef: 'lref_old' } },
      ],
    },
    material,
  );
  assert.deepEqual(summary.refs[0].designated, { localRef: 'lref_p', anchoredBy: 'program' }, '程序锚定投影不带 parentRef');
  assert.deepEqual(summary.refs[1].designated, [{ localRef: 'lref_p', anchoredBy: 'program' }, { localRef: 'lref_q', anchoredBy: 'program' }], '数组形态逐项投影');
  assert.deepEqual(summary.refs[2].designated, { parentRef: 'hr_t1', localRef: 'lref_old', anchoredBy: 'model' }, '缺 anchoredBy 的旧形态按 model 兼容');
});

test('绑定投影：seq 引用的 designated 关联同口径转录（§8.2 seq 绑定句／§3.2.2 designated 例外同口径）', () => {
  const material = {
    scopes: [{ token: 'hs_t1', sessionId: 'sess-x', origin: 'this-session', evidenceVersion: 'sess-x@3:0' }],
    sessionId: 'sess-x',
    trustedRows: [{ seq: 1, type: 'user/message', eligibility: 'current-turn', complete: true, kind: 'user', sourceVerified: true }],
  };
  const summary = authorizationBasisSummaryOf(
    {
      status: 'ok',
      refs: [
        // 模型自附（对象形态）：seq 行同口径转录＋anchoredBy=model。
        { seq: 1, quote: '批准该脚本', designated: { parentRef: 'hr_p', localRef: 'lref_a' } },
        // 程序锚定（§3.4 合成形态，无 parentRef、一引用多锚数组形态）：逐 token 如实转写——
        // seq 登记经程序侧锚定立锚时的真实落盘形态。
        { seq: 1, designated: [{ localRef: 'lref_p', anchoredBy: 'program' }, { localRef: 'lref_q', anchoredBy: 'program' }] },
        // 半截条目（localRef 非法）：整组省略，不落 null 子字段（与 ref 分支同判）。
        { seq: 1, designated: { parentRef: 'hr_p', localRef: 123 } },
        // 不带 designated 的普通 seq 引用：不带该字段（回归面，不补造）。
        { seq: 1, quote: '批准该脚本' },
      ],
    },
    material,
  );
  assert.deepEqual(summary.refs[0].designated, { parentRef: 'hr_p', localRef: 'lref_a', anchoredBy: 'model' }, '模型自附形态随行转录');
  assert.deepEqual(
    summary.refs[1].designated,
    [{ localRef: 'lref_p', anchoredBy: 'program' }, { localRef: 'lref_q', anchoredBy: 'program' }],
    '程序锚定数组形态逐项转录（seq 行不因引用形态丢关联）',
  );
  assert.equal(summary.refs[2].designated, undefined, '半截条目整组省略');
  assert.equal(summary.refs[3].designated, undefined, '普通 seq 引用不带 designated');
});

test('reviewMs 计时锚点（design §8.5）：范围建立→审查入口之间的已知延迟计入 reviewMs、queueMs 不并入；锚点缺失回退入口时点（不倒推）', async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // 锚点在前：锚点先记录，25ms 后才进入审查——reviewMs 自锚点起算，须包含该段。
  const anchorAt = Date.now();
  await sleep(25);
  const anchoredEntries = [];
  const anchored = harness([{ blocks: [text(ALLOW_OK)] }], { onReview: (entry) => anchoredEntries.push(entry) });
  const anchoredVerdict = await anchored.review({ reviewStartedAt: anchorAt, queueMs: 400 });
  assert.equal(anchoredVerdict.decision, 'allow');
  assert.equal(anchoredEntries.length, 1);
  assert.equal(typeof anchoredEntries[0].reviewMs, 'number', 'reviewMs 在记录在场');
  assert.ok(anchoredEntries[0].reviewMs >= 25, `锚点在前：reviewMs 自范围建立起算并包含封存段（实测 ${anchoredEntries[0].reviewMs}ms ≥ 25ms）`);
  assert.equal(anchoredEntries[0].queueMs, 400, 'queueMs 原样透传，不并入 reviewMs');
  // 锚点缺失（直调／旧接线）：回退审查入口时点——入口前的 60ms 段如实缺失，不倒推伪造。
  await sleep(60);
  const fallbackEntries = [];
  const fallback = harness([{ blocks: [text(ALLOW_OK)] }], { onReview: (entry) => fallbackEntries.push(entry) });
  const fallbackVerdict = await fallback.review({ queueMs: 7 });
  assert.equal(fallbackVerdict.decision, 'allow');
  assert.equal(fallbackEntries.length, 1);
  assert.equal(typeof fallbackEntries[0].reviewMs, 'number');
  assert.ok(fallbackEntries[0].reviewMs < 60, `缺锚点＝入口起算：入口前 60ms 段不入 reviewMs（实测 ${fallbackEntries[0].reviewMs}ms < 60ms，不倒推）`);
  assert.equal(fallbackEntries[0].queueMs, 7);
});

test('工具轮跨内部重试（design §3.6/§10.2 定向反例）：轮次用满后重试不再提供工具；模型再提调用也不执行、不落轮账（实际执行与计量一致）', async () => {
  // 反例形态（r4 验收父侧离线复现）：maxToolSteps=1，首轮一轮取证后收尾流网络错触发
  // 整建重试——旧实现重试 step 归零重给工具、轮预扣被拒仍执行本轮调用且该轮不结清
  // （上限 1 实际执行 2 轮、账面仍 1）；修复后共享剩余轮判定＋预扣失败停轮。
  const budget = createBudget({ limits: { toolRounds: 1 } });
  const h = harness(
    [
      // 尝试1·step0：提出一轮取证调用（轮预扣成功、执行、结清→used.toolRounds=1）。
      { blocks: [call('c1', 'read_file', '{"path":"a"}')] },
      // 尝试1·step1=尝试内界：无工具收尾流迭代即抛可重试网络错→整建重试（attempt 2）。
      { throws: 'network exploded' },
      // 尝试2·step0：共享轮已用满——不再提供工具表；模型仍强行提出调用（幻觉形）：
      // 轮预扣被拒→本轮一律不执行，逐条回喂配对错误，轮账不结清。
      { blocks: [call('c2', 'read_file', '{"path":"b"}'), call('c3', 'read_file', '{"path":"c"}')] },
      // 尝试2·下一流：toolsBlocked 已置——无工具收尾，正常结论。
      { blocks: [text('{"outcome":"deny","risk_level":"high","user_authorization":"none","rationale":"evidence insufficient"}')] },
    ],
    { cfg: { reviewer: { maxToolSteps: 1, timeoutMs: 1000, maxTokens: 512, temperature: 0 } } },
  );
  const verdict = await h.review({ budget });
  assert.equal(verdict.decision, 'deny');
  // 只有 c1 实际执行；重试后 c2/c3 一律未执行。
  assert.deepEqual(h.toolRuns, [{ name: 'read_file', args: { path: 'a' } }], '轮预扣被拒的本轮调用一律不执行');
  // 尝试2 首个流不提供工具表（共享轮用满——重试不重置共享剩余判定）。
  assert.equal('tools' in h.requests[2], false, '共享轮用满后重试不再提供工具表');
  assert.match(JSON.stringify(h.requests[2].messages), /The tool round budget is exhausted/u, '收尾指令随流送出');
  // c2/c3 回喂配对错误结果（I5 不破）——下一流的会话含轮预算到界封装。
  assert.match(JSON.stringify(h.requests[3].messages), /tool round budget exhausted \(reviewer\.maxToolSteps\)/u, '到界调用回喂配对错误');
  assert.equal(verdict.toolCalls, 3, '提出过的调用如实计数（1 执行＋2 到界未执行）');
  // 轮计量与实际一致：used 仍 1（被拒的轮不结清、不计数），无越界登记。
  const snap = budget.snapshot();
  assert.equal(snap.used.toolRounds, 1, '实际执行的轮数与账面一致（1 轮）');
  assert.deepEqual(snap.exceeded, [], '预扣被拒不落越界（到界拒绝≠实际越界）');
  assert.equal(verdict.degraded.includes('budget-exhausted:toolRounds'), true, '到界降级标记如实登记');
});

test('绑定投影：seq 指令片段引用携带 segment／originPath（design §8.2 片段定位）——同事件不同片段的相同引文可区分', () => {
  const material = {
    scopes: [{ token: 'hs_t1', sessionId: 'sess-x', origin: 'this-session', evidenceVersion: 'sess-x@3:0' }],
    sessionId: 'sess-x',
    trustedRows: [
      {
        seq: 7, type: 'agent-instructions', eligibility: 'current-turn', complete: true,
        kind: 'agent-instructions', sourceVerified: true,
        segments: [
          { index: 0, path: 'D:/w/AGENTS.md', ok: true },
          { index: 1, path: 'D:/w/pkg/AGENTS.md', ok: true },
        ],
      },
      // 普通行（非指令）：无 segments 清单——seq 引用不带片段字段（回归面）。
      { seq: 8, type: 'user/message', eligibility: 'current-turn', complete: true, kind: 'user', sourceVerified: true },
    ],
  };
  const summary = authorizationBasisSummaryOf(
    {
      status: 'ok',
      refs: [
        // 父侧反例形态：同一指令事件的两个片段含相同请求句，同 seq、同 quote、不同 segment。
        { seq: 7, quote: '允许执行该脚本', segment: 0 },
        { seq: 7, quote: '允许执行该脚本', segment: 1 },
      ],
    },
    material,
  );
  assert.equal(summary.refs[0].segment, 0);
  assert.equal(summary.refs[0].originPath, 'D:/w/AGENTS.md');
  assert.equal(summary.refs[1].segment, 1);
  assert.equal(summary.refs[1].originPath, 'D:/w/pkg/AGENTS.md');
  assert.notEqual(JSON.stringify(summary.refs[0]), JSON.stringify(summary.refs[1]), '两片段的投影可区分（不靠启用 full 补回）');
  // 非指令行的 seq 引用不带片段字段（登记核验要求指令行才带 segment）。
  const plain = authorizationBasisSummaryOf({ status: 'ok', refs: [{ seq: 8, quote: '好的' }] }, material);
  assert.equal('segment' in plain.refs[0], false);
  assert.equal('originPath' in plain.refs[0], false);
});

test('绑定投影：unresolved 防御形态保留 designated 关联（design §8.2 有界退化）——资格仍 unverified，不扩大允许资格', () => {
  const material = {
    scopes: [],
    sessionId: 's1',
    trustedRows: [],
    refInfo: () => undefined,
    provenTurnOf: () => undefined,
    excerpts: new Map(),
  };
  const summary = authorizationBasisSummaryOf(
    { status: 'ok', refs: [{ ref: 'hr_gone', designated: { parentRef: 'hr_p', localRef: 'lref_a' } }] },
    material,
  );
  assert.equal(summary.refs[0].unresolved, true, '登记表淘汰等防御形态如实标注');
  assert.equal(summary.refs[0].eligibility, 'unverified', '退化形态不扩大允许资格');
  assert.deepEqual(summary.refs[0].designated, { parentRef: 'hr_p', localRef: 'lref_a', anchoredBy: 'model' }, 'designated 关联不因退化丢失');
});
