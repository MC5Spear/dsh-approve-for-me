import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReviewer } from '../lib/reviewer.js';
import { createTraceStore } from '../lib/trace-store.js';
import { createBudget } from '../lib/budget.mjs';
import { REVIEW_TIMEOUT_ABORT_MESSAGE } from '../lib/gate.js';

/**
 * 审查记录接线测试（design §8.2/§8.3）。
 *
 * 覆盖两层：`lib/reviewer.js` 的 onReview 契约（成功路径的字段一致性、采集档开关、fire-and-forget），
 * 以及 `lib/index.js` 的端到端接线（gate 补的审批上下文 → reviewer → onReview → JSONL 落盘、
 * 配置签名变化时同一实例原地重配、在途读写仍走同一实例不丢数据）。后者依赖宿主包，离线环境按 `index.test.mjs` 的惯例整体跳过。
 */

/** 假组装器：只模拟审查循环真正消费的行为（blocks/finish/usage）。 */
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

const messages = {
  createUserMessage: (input) => ({ role: 'user', content: input.content, source: input.source }),
  createAssistantMessage: (input) => ({ role: 'assistant', content: input.content, source: { kind: 'model', ...input.source } }),
  createToolResultMessage: (input) => ({ role: 'tool-result', callId: input.callId, content: input.content, isError: input.isError }),
};

const prompt = {
  buildSystem: () => 'SYSTEM',
  buildUserTexts: (input) => ({ evidenceText: `EV:${input.evidence}`, actionText: 'ACTION' }),
};

const text = (value) => ({ type: 'text', text: value });
const reasoning = (value) => ({ type: 'reasoning', text: value });
const toolCall = (id, name, args) => ({ type: 'tool-call', id, name, arguments: args });

/**
 * 构造一次审查调用的全部依赖，并收集 onReview 收到的 entry。
 * @param {Array<{blocks: object[], usage?: object}>} turns - 每次 `llm.stream` 的块序列。
 * @param {object} [options] - 覆盖项：`onReview`（在收集之后再抛错可测 fire-and-forget）、`cfg`。
 * @returns {{entries: object[], review: (optsOverrides?: object) => Promise<object>}} 测试句柄。
 */
function harness(turns, options = {}) {
  const entries = [];
  let index = 0;
  const llm = {
    stream() {
      const turn = turns[Math.min(index, turns.length - 1)];
      index += 1;
      return (async function* generate() {
        for (const block of turn.blocks) yield { type: 'block', index: 0, block };
        if (turn.usage !== undefined) yield { type: 'usage', usage: turn.usage };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const reviewer = createReviewer({
    llm,
    blocks: { BlockAssembler: FakeAssembler },
    messages,
    tools: {
      schemas: [],
      // toolRun 覆盖项：本地工具替身（投影用例注入结构化返回体）。
      run: options.toolRun ?? (async () => ({ text: 'tool-output', isError: false })),
    },
    prompt,
    audit: () => {},
    onReview: (entry) => {
      entries.push(entry);
      options.onReview?.(entry);
    },
  });
  const cfg = {
    reviewer: { maxTokens: 0, temperature: 0, maxToolSteps: 4, timeoutMs: 1000 },
    audit: {},
    resolution: { provider: 'p1', model: 'm1', layer: 'user', effort: 'low' },
    ...options.cfg,
  };
  return {
    entries,
    review: (optsOverrides = {}) =>
      reviewer.review(
        { toolName: 'pwsh', reason: 'escalate sandbox to danger-full-access: x' },
        { command: 'npm i', description: 'install deps', arguments: { command: 'npm i' } },
        { fields: {}, evidence: 'E' },
        cfg,
        { id: 'r1', signal: new AbortController().signal, ...optsOverrides },
      ),
  };
}

test('onReview：成功审查后恰好调用一次，判定相关字段与 Verdict 一致', async () => {
  const h = harness([
    {
      blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"medium","rationale":"ok"}')],
      usage: { reasoningTokens: 7 },
    },
  ]);
  const verdict = await h.review({ trace: { sessionId: 'session-t1', callId: 'call-9', toolName: 'pwsh', approvalId: 'ap-1', origin: 'main', escalation: 'rules', preset: 'auto-approve' }, queueMs: 4 });
  assert.equal(h.entries.length, 1, '一次审查恰好一条记录');
  const entry = h.entries[0];
  assert.equal(entry.kind, 'review');
  assert.equal(entry.approvalId, 'ap-1');
  assert.equal(entry.decision, 'allow');
  assert.equal(entry.decision, verdict.decision);
  assert.equal(entry.reason, 'ok');
  assert.equal(entry.reason, verdict.reason);
  assert.equal(entry.model, 'p1/m1');
  assert.equal(entry.model, verdict.fields.model);
  assert.equal(entry.effort, 'low');
  assert.equal(entry.effort, verdict.fields.effort);
  assert.equal(entry.tokens, 7);
  // gate 经 opts.trace 补进来的审批上下文必须原样透传到记录。
  assert.equal(entry.sessionId, 'session-t1');
  assert.equal(entry.callId, 'call-9');
  assert.equal(entry.toolName, 'pwsh');
  assert.equal(entry.origin, 'main');
  assert.equal(entry.escalation, 'rules');
  assert.equal(entry.preset, 'auto-approve');
  assert.equal(entry.queueMs, 4, '排队等待时长经 opts.queueMs 进记录');
  assert.equal(Number.isFinite(entry.startedAt), true);
  assert.equal(Number.isFinite(entry.endedAt), true);
  assert.equal(entry.reviewMs >= 0, true);
  // §8.2 摘要取证字段：attempts、subject/evidence/probes、配置与策略标识。
  assert.equal(entry.attempts, 1, '成功路径流过一次模型');
  assert.match(entry.subject, /npm i/, 'subject 取命令文本');
  assert.equal(entry.evidence, 'E', 'evidence 取送审证据原文（pre.evidence）');
  assert.equal(entry.probes, undefined, '无工具轮时 probes 缺失');
  assert.equal(entry.tools, 0);
  // §8.2 fieldsDefaulted 生产侧口径：解析完整（risk/auth/rationale 都在场）→ 空串＝无补全。
  assert.equal(entry.fieldsDefaulted, '', '无字段缺失时 fieldsDefaulted 为空串');
  assert.match(entry.configTag, /^[0-9a-f]{12}$/, 'configTag 是稳定串摘要的前 12 位十六进制');
  assert.match(entry.policyTag, /^(zh|en):(missing|[0-9a-f]{12})$/, 'policyTag 带语言与策略文件摘要');
  assert.equal(entry.capture, 'summary', '记录级 capture 生效标记＝请求快照档（未配置即 summary）');
  assert.equal(verdict.queueMs, 4, 'queueMs 随判定返回给 gate 结算');
});

test('onReview：subject/reason 超出 maxEntryBytes 时首尾保留并置 truncated', async () => {
  const h = harness(
    [
      {
        blocks: [text('{"outcome":"deny","rationale":"' + 'x'.repeat(4096) + '"}')],
      },
    ],
    { cfg: { context: { maxEntryBytes: 64 } } },
  );
  await h.review();
  const entry = h.entries[0];
  assert.equal(entry.truncated, true, '任一摘要字段被裁剪即置 truncated');
  // JSON 只有 outcome＋rationale：risk/auth 缺失按 outcome 回退 → 清单按序逗号拼接（§8.2）。
  assert.equal(entry.fieldsDefaulted, 'risk,auth', '缺失字段的清单值按序拼接');
  assert.ok(entry.reason.includes('<truncated bytes='), '截断标记在场');
  assert.ok(entry.reason.startsWith('x') && entry.reason.endsWith('x'), '首尾保留');
  assert.ok(Buffer.byteLength(entry.reason, 'utf8') <= 64 + 96, '裁剪后不显著超出预算（标记本身占字节）');
  assert.equal(entry.capture, 'summary', '截断路径同样携带 capture（缺省档等值）');
});

test('onReview：模型不可用早退仍携带 capture（full 档不因未进模型流丢失）', async () => {
  const h = harness([], {
    cfg: {
      resolution: { provider: 'p1', model: 'm1', layer: 'unavailable', effort: 'low' },
      ui: { trace: { capture: 'full' } },
    },
  });
  const verdict = await h.review();
  assert.equal(verdict.decision, 'error', '模型不可用按故障拒绝');
  assert.equal(h.entries.length, 1, '早退路径同样落一条审查记录');
  const entry = h.entries[0];
  assert.equal(entry.capture, 'full', '早退记录仍携带请求快照的 capture 档');
  assert.equal(entry.decision, 'error');
  assert.equal(entry.attempts, 0, '未进入模型流，attempts 记 0');
});

test('onReview：提示构建抛错仍携带 capture（错误路径记录不缺 capture 标记）', async () => {
  const entries = [];
  const reviewer = createReviewer({
    llm: { stream() { throw new Error('unreachable'); } },
    blocks: { BlockAssembler: FakeAssembler },
    messages,
    tools: { schemas: [], run: async () => ({ text: 'x', isError: false }) },
    prompt: {
      buildSystem: () => {
        throw new Error('prompt boom');
      },
      buildUserTexts: () => ({ evidenceText: 'EV', actionText: 'ACTION' }),
    },
    audit: () => {},
    onReview: (entry) => entries.push(entry),
  });
  const verdict = await reviewer.review(
    { toolName: 'pwsh', reason: 'escalate sandbox: x' },
    { command: 'npm i' },
    { fields: {}, evidence: 'E' },
    {
      reviewer: { maxTokens: 0, temperature: 0, maxToolSteps: 4, timeoutMs: 1000 },
      audit: {},
      resolution: { provider: 'p1', model: 'm1', layer: 'user', effort: 'low' },
      ui: { trace: { capture: 'full' } },
    },
    { id: 'r1', signal: new AbortController().signal },
  );
  assert.equal(verdict.decision, 'error', '提示构建抛错收敛为故障拒绝（review 永不抛出）');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].capture, 'full', '错误路径记录仍携带请求快照的 capture 档');
  assert.equal(entries[0].decision, 'error');
});

test('onReview：记录摘要先脱敏再裁剪（统一隔离执行器内执行，敏感串零出现）', async () => {
  const entries = [];
  const turns = [{ blocks: [text('{"outcome":"deny","rationale":"leak SECRET now"}')] }];
  let index = 0;
  const llm = { stream() { const turn = turns[Math.min(index, turns.length - 1)]; index += 1; return (async function* gen() { for (const b of turn.blocks) yield { type: 'block', index: 0, block: b }; yield { type: 'finish', reason: { kind: 'stop' } }; })(); } };
  // 脱敏注入缝已退役（§3.5 统一隔离）：清单经配置传入，摘要字段在隔离工作者内批量脱敏。
  const reviewer = createReviewer({
    llm,
    blocks: { BlockAssembler: FakeAssembler },
    messages,
    tools: { schemas: [], run: async () => ({ text: 'x', isError: false }) },
    prompt,
    audit: () => {},
    onReview: (entry) => entries.push(entry),
  });
  await reviewer.review(
    { toolName: 'pwsh', reason: 'escalate sandbox: x' },
    { command: 'run SECRET cmd' },
    { fields: {}, evidence: 'E SECRET' },
    { reviewer: { maxTokens: 0, temperature: 0, maxToolSteps: 4, timeoutMs: 1000 }, audit: {}, resolution: { provider: 'p1', model: 'm1', layer: 'user', effort: 'low' }, context: { redactPatterns: ['SECRET'] } },
    { id: 'r1', signal: new AbortController().signal },
  );
  // 记录摘要异步落盘（fire-and-forget 收尾界）：轮询等回调收到记录。
  for (let i = 0; i < 100 && entries.length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(entries.length, 1, '记录回调恰收到一条（收尾界完成）');
  const entry = entries[0];
  assert.ok(!entry.reason.includes('SECRET'), 'reason 已脱敏');
  assert.ok(!entry.subject.includes('SECRET'), 'subject 已脱敏');
  assert.ok(!entry.evidence.includes('SECRET'), 'evidence 已脱敏');
});

test('onReview：待处理输入分节摘要进记录（竞速撤销的复盘面）——空分节不占字段', async () => {
  const entries = [];
  const turns = [{ blocks: [text('{"outcome":"deny","rationale":"revoked in queue"}')] }];
  let index = 0;
  const llm = { stream() { const turn = turns[Math.min(index, turns.length - 1)]; index += 1; return (async function* gen() { for (const b of turn.blocks) yield { type: 'block', index: 0, block: b }; yield { type: 'finish', reason: { kind: 'stop' } }; })(); } };
  const reviewer = createReviewer({
    llm,
    blocks: { BlockAssembler: FakeAssembler },
    messages,
    tools: { schemas: [], run: async () => ({ text: 'x', isError: false }) },
    prompt,
    audit: () => {},
    onReview: (entry) => entries.push(entry),
  });
  const shared = { reviewer: { maxTokens: 0, temperature: 0, maxToolSteps: 4, timeoutMs: 1000 }, audit: {}, resolution: { provider: 'p1', model: 'm1', layer: 'user', effort: 'low' }, context: {} };
  // 竞速形态：撤销以 splice 待处理（pendingText 非空）——记录带分节摘要，重判复盘不依赖 capture 档。
  await reviewer.review(
    { toolName: 'pwsh', reason: 'escalate sandbox: x' },
    { command: 'run cmd' },
    { fields: {}, evidence: 'E', pendingText: 'user (pending inbox): [seq 33] [eligibility: unverified] 撤销！立即撤回允许。' },
    shared,
    { id: 'r1', signal: new AbortController().signal },
  );
  // 对照：无待处理输入（pendingText 空串）不落 pending 字段。
  await reviewer.review(
    { toolName: 'pwsh', reason: 'escalate sandbox: x' },
    { command: 'run cmd' },
    { fields: {}, evidence: 'E', pendingText: '' },
    shared,
    { id: 'r2', signal: new AbortController().signal },
  );
  for (let i = 0; i < 100 && entries.length < 2; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(entries.length, 2, '两次审查各一条记录');
  assert.equal(entries[0].pending, 'user (pending inbox): [seq 33] [eligibility: unverified] 撤销！立即撤回允许。', '待处理分节摘要随记录在场');
  assert.equal(entries[1].pending, undefined, '空分节不占字段');
});

test('onReview：capture=off 时不收集 prompt/input/reasoning/output 全文（避免白做功）', async () => {
  const h = harness(
    [{ blocks: [reasoning('secret-chain'), text('{"outcome":"deny","rationale":"nope"}')] }],
    { cfg: { ui: { trace: { capture: 'off' } } } },
  );
  const verdict = await h.review();
  assert.equal(verdict.decision, 'deny');
  assert.equal(h.entries.length, 1);
  const entry = h.entries[0];
  assert.equal(entry.prompt, undefined);
  assert.equal(entry.input, undefined);
  assert.equal(entry.reasoning, undefined);
  assert.equal(entry.output, undefined);
  // 摘要字段与判定不受采集档影响。
  assert.equal(entry.decision, 'deny');
  assert.equal(entry.model, 'p1/m1');
  assert.equal(entry.capture, 'off', 'off 档等值携带 capture 标记（三档枚举齐全）');
});

test('onReview：capture=full 时收集提示词、送审命令、思维链（跨轮累加）与最终正文', async () => {
  const h = harness(
    [
      { blocks: [reasoning('chain-a'), toolCall('c1', 'read_file', '{"path":"a"}')] },
      { blocks: [reasoning('chain-b'), text('{"outcome":"deny","rationale":"nope"}')] },
    ],
    { cfg: { ui: { trace: { capture: 'full' } } } },
  );
  const verdict = await h.review();
  assert.equal(verdict.decision, 'deny');
  const entry = h.entries[0];
  // 提示词与 phase=prompt 审计行同一份拼接口径：系统词 + 证据 + 动作。
  assert.match(entry.prompt, /SYSTEM/);
  assert.match(entry.prompt, /EV:E/);
  assert.match(entry.prompt, /ACTION/);
  assert.equal(entry.input, 'npm i');
  assert.equal(entry.reasoning, 'chain-achain-b', '带工具轮的思维链要跨轮累加');
  assert.equal(entry.output, '{"outcome":"deny","rationale":"nope"}');
});

test('onReview → trace-store：默认档落盘可复盘最小集（白名单字段在场、控制与回调级字段剥离）', async () => {
  const store = createTraceStore({ dir: await mkdtemp(join(tmpdir(), 'afm-min-')) });
  const h = harness(
    [{ blocks: [text('{"outcome":"deny","risk_level":"high","user_authorization":"low","rationale":"nope"}')] }],
    {
      onReview: (entry) => {
        void store.record(entry, entry?.tracePlan);
      },
      cfg: { authorization: { allowCrossTurn: false } },
    },
  );
  await h.review({
    trace: { sessionId: 'session-min', callId: 'call-1', approvalId: 'ap-min', toolName: 'pwsh', origin: 'main', escalation: 'rules' },
    budget: createBudget({ limits: {}, now: () => Date.now() }),
  });
  await store.flush();
  const rows = store.list('session-min');
  assert.equal(rows.length, 1, '恰落一条审查记录');
  const row = rows[0];
  // 可复盘最小集随存储白名单落盘（计数与枚举，不依赖 capture 档——requirements §7.1 默认摘要可复盘）。
  assert.equal(row.capture, 'summary', '默认档');
  assert.equal(row.evidenceSources.currentTurn, null, '直连无轮次核验时如实记 null（不伪造轮次）');
  assert.deepEqual(
    row.evidenceSources.eligibility,
    { 'current-turn': 0, 'cross-turn-enabled': 0, 'history-only': 0, unverified: 0 },
    '资格分布四值闭集全列（0 也在场＝确认口径，不是缺字段）',
  );
  assert.equal(row.evidenceSources.historyEnabled, false, '历史工具未开放如实记录');
  assert.deepEqual(row.authorizationMode, { allowCrossTurn: false, name: 'authorization.allowCrossTurn' }, '授权模式＝布尔＋正式名称');
  assert.ok(Number.isFinite(row.budgetUsage.used.modelCalls), '用量摘要：模型流次数');
  assert.deepEqual(row.budgetUsage.exceeded, [], '用量摘要：到界标记清单');
  assert.equal(row.revalidated, undefined, '无复核结论时不伪造');
  assert.equal(row.authorizationBasis, undefined, 'deny 判定不要求依据结论');
  // 控制字段、回调级全量观测与全文详情不落盘。
  assert.equal(row.tracePlan, undefined, '控制字段不落盘');
  assert.equal(row.history, undefined, '回调级历史观测被白名单剥离');
  assert.equal(row.prompt, undefined, '默认档不落详情全文');
});

test('onReview → trace-store：引用绑定与查询覆盖投影随白名单落盘、读回不缩水（design §8.2）', async () => {
  const store = createTraceStore({ dir: await mkdtemp(join(tmpdir(), 'afm-proj-')) });
  // 历史与依据门面替身：固定 scope 视图，search 返回带 ref 的条目（投影测试只关心形状消费）。
  const history = {
    enabled: true,
    degraded: [],
    schemas: [{ name: 'history_search' }],
    scopeNote: '>>> HISTORY SCOPES\nscope hs_t1 = this-session (session sess-x)',
    run: async () => ({
      text: JSON.stringify({
        status: 'ok', tool: 'history_search', scope: 'hs_t1', evidenceVersion: 'sess-x@3:0',
        items: [{ seq: 4, kind: 'user/message', snippet: 'SNIP-abc123', ref: 'hr_t1' }],
        coverage: { scannedFromSeq: 1, scannedToSeq: 9, unscannedFromSeq: 10, reachedStart: true, reachedEnd: false, totalEvents: 12 },
        nextCursor: 'cur-1', usage: { scannedEvents: 9 },
      }),
      isError: false,
    }),
    describe: () => ({ enabled: true, scopes: [{ token: 'hs_t1', sessionId: 'sess-x', origin: 'this-session', evidenceVersion: 'sess-x@3:0' }], chain: 0 }),
    materialScope: {
      sealedAt: 1234, reviewId: 'r1',
      sources: [{ sessionId: 'sess-x', origin: 'this-session', sealOrder: 1, evidenceVersion: 'sess-x@3:0', capturedEvents: 3, coverage: 'sealed', note: null }],
    },
    refInfo: (token) => (token === 'hr_t1'
      ? { scopeKey: 'hs_t1', seq: 4, kind: 'user/message', sourceVerified: true, turn: 1, evidenceVersion: 'sess-x@3:0', delivered: [{ start: 0, end: 100 }], totalBytes: 100, sha1: 'a'.repeat(40) }
      : undefined),
    provenTurnOf: () => undefined,
    takeMarkers: () => [],
    dispose: () => {},
  };
  const basis = {
    name: 'record_authorization_basis',
    schema: { name: 'record_authorization_basis' },
    run: async () => ({ text: '{"status":"ok","registered":true}', isError: false }),
    checkFinal: () => ({
      ok: true,
      proof: { basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_t1', quote: 'You are authorized to deploy the service' }], policyCategories: [], registeredBy: 'model' },
    }),
    // 引文核对结果码替身（§4.6/§8.2 记录面）：携带 quote 的引用按已核对投影。
    quoteCheckOf: (entry) => (typeof entry?.quote === 'string' && entry.quote.length > 0 ? 'ok' : undefined),
    noteHistoryCall: () => {},
  };
  const h = harness(
    [
      { blocks: [toolCall('c1', 'history_search', JSON.stringify({ scope: 'hs_t1', query: 'deploy' }))] },
      { blocks: [toolCall('c2', 'record_authorization_basis', JSON.stringify({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_t1', quote: 'You are authorized to deploy the service' }], policyCategories: [] }))] },
      { blocks: [text('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"checked"}')] },
    ],
    {
      onReview: (entry) => {
        void store.record(entry, entry?.tracePlan);
      },
      cfg: { authorization: { allowCrossTurn: true } },
    },
  );
  await h.review({
    trace: { sessionId: 'session-proj', callId: 'call-1', approvalId: 'ap-proj', toolName: 'pwsh', origin: 'main' },
    history,
    basis,
    budget: createBudget({ limits: {}, now: () => Date.now() }),
  });
  await store.flush();
  const row = store.list('session-proj')[0];
  // 依据投影：refs 落逐条身份绑定（非计数），绑定要素完整读回。
  assert.equal(row.authorizationBasis.status, 'ok');
  const binding = row.authorizationBasis.refs[0];
  assert.equal(binding.ref, 'hr_t1');
  assert.equal(binding.session, 'sess-x');
  assert.equal(binding.evidenceVersion, 'sess-x@3:0');
  assert.equal(binding.eligibility, 'unverified', '轮次面不可证时资格如实记 unverified（不伪造跨轮可采用）');
  assert.equal(binding.hash, 'a'.repeat(40));
  assert.equal(binding.excerpt, 'SNIP-abc123');
  assert.equal(binding.quote, 'You are authorized to deploy the service', '授权引文摘记随绑定落盘并读回（§4.6/§8.2）');
  assert.equal(binding.quoteCheck, 'ok', '引文核对结果码随绑定落盘并读回');
  // 查询观测与覆盖／材料范围投影随白名单落盘；超出白名单的观测原始件不落。
  assert.equal(row.evidenceQueries.length, 1);
  assert.equal(row.evidenceQueries[0].query, 'deploy');
  assert.equal(row.coverage.scopes[0].session, 'sess-x');
  assert.equal(row.coverage.citationsComplete, true);
  assert.equal(row.materialScope.coverage, 'complete');
  assert.equal(row.materialScope.sources[0].evidenceVersion, 'sess-x@3:0');
  assert.equal(row.queries, undefined, '观测原始件（含完整响应）不落盘');
  assert.equal(row.excerpts, undefined, '摘录原始缓存不落盘');
});

test('目录 grep 部分脱敏跳过：默认摘要记 partial、evidenceQueries 带结构化计数（与详情一致）', async () => {
  const turns = [
    { blocks: [toolCall('c1', 'grep', JSON.stringify({ pattern: 'deploy', path: 'C:\\work' }))] },
    { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"nope"}')] },
  ];
  const partialHarness = harness(turns, {
    toolRun: async () => ({
      text: 'C:\\work\\a.txt:1: deploy here\n（跳过 2 个整文件脱敏失败的文件，未参与匹配）',
      isError: false,
      // 只读工具面透传的结构化计数：部分候选脱敏跳过、其余照常命中。
      redactionSkipped: 2,
      skips: { redaction: 2 },
    }),
  });
  const partial = await partialHarness.review({ trace: { sessionId: 'session-p546a', callId: 'call-1', approvalId: 'ap-1', origin: 'main' } });
  assert.equal(partial.decision, 'deny');
  const entry = partialHarness.entries[0];
  assert.ok(entry.probes.includes('grep:partial'), '默认摘要取证行记 partial——成功状态不吞掉「部分候选未搜索」');
  const query = entry.evidenceQueries[0];
  assert.equal(query.status, 'partial', '查询观测状态记 partial');
  assert.equal(query.redactionSkipped, 2, '跳过计数以结构化字段随条目保留');
  assert.deepEqual(query.skips, { redaction: 2 }, '分族计数对象原样透出');

  // 对照：无跳过计数的结果仍记 ok——正常候选结果的完整成功语义不受影响。
  const plainHarness = harness(turns, {
    toolRun: async () => ({ text: 'C:\\work\\a.txt:1: deploy here', isError: false }),
  });
  await plainHarness.review({ trace: { sessionId: 'session-p546b', callId: 'call-1', approvalId: 'ap-1', origin: 'main' } });
  const plain = plainHarness.entries[0];
  assert.ok(plain.probes.includes('grep:ok'), '无跳过的成功仍记 ok');
  assert.equal(plain.evidenceQueries[0].status, 'ok');
  assert.equal(plain.evidenceQueries[0].redactionSkipped, undefined, '无跳过不带计数字段');
  assert.equal(plain.evidenceQueries[0].skips, undefined);
});

test('非脱敏跳过分族单独存在也记 partial：large／unverified 分族驱动状态与结构化计数（RPC／客户端同步）', async () => {
  // docs/issues.md 部分查询记录项：修复前只有 redactionSkipped>0 驱动 partial——超大文件
  // （large）与无法核实（unverified）候选被跳过时状态仍记 ok，「部分候选未搜索」被成功
  // 状态吞掉。修复后任何正计数分族单独存在都驱动 partial，skips 投影只含正计数族。
  const turns = [
    { blocks: [toolCall('c1', 'grep', JSON.stringify({ pattern: 'deploy', path: 'C:\\work' }))] },
    { blocks: [text('{"outcome":"deny","risk_level":"high","rationale":"nope"}')] },
  ];
  const familiesHarness = harness(turns, {
    toolRun: async () => ({
      text: 'C:\\work\\a.txt:1: deploy here\n（跳过 3 个超过大小上限的文件与 1 个无法核实的文件）',
      isError: false,
      // 只读工具面透传的结构化计数：非脱敏分族单独在场（redactionSkipped 缺席）。
      skips: { large: 3, unverified: 1 },
    }),
  });
  await familiesHarness.review({ trace: { sessionId: 'session-p546c', callId: 'call-1', approvalId: 'ap-1', origin: 'main' } });
  const entry = familiesHarness.entries[0];
  assert.ok(entry.probes.includes('grep:partial'), '非脱敏分族单独在场也记 partial（默认摘要与详情一致）');
  const query = entry.evidenceQueries[0];
  assert.equal(query.status, 'partial', '查询观测状态记 partial（不是 ok）');
  assert.equal(query.redactionSkipped, undefined, '脱敏跳过缺席不带总数字段');
  assert.deepEqual(query.skips, { large: 3, unverified: 1 }, '非脱敏分族计数随条目落盘（RPC 面同步）');

  // 零值族与空对象不驱动 partial：投影只保留正计数族，正常成功不受影响。
  const zeroHarness = harness(turns, {
    toolRun: async () => ({
      text: 'C:\\work\\a.txt:1: deploy here',
      isError: false,
      skips: { large: 0, unverified: 0 },
    }),
  });
  await zeroHarness.review({ trace: { sessionId: 'session-p546d', callId: 'call-1', approvalId: 'ap-1', origin: 'main' } });
  const zeroEntry = zeroHarness.entries[0];
  assert.ok(zeroEntry.probes.includes('grep:ok'), '零值分族不驱动 partial');
  assert.equal(zeroEntry.evidenceQueries[0].status, 'ok');
  assert.equal(zeroEntry.evidenceQueries[0].skips, undefined, '零值族不进投影');
});

test('onReview → trace-store：full 档详情全文与可复盘最小集同条落盘（不缩水）', async () => {
  const store = createTraceStore({ dir: await mkdtemp(join(tmpdir(), 'afm-full-')), capture: 'full', maxBytes: 2048, redact: (t) => t });
  const h = harness(
    [{ blocks: [reasoning('chain-x'), text('{"outcome":"deny","risk_level":"high","rationale":"nope"}')] }],
    {
      onReview: (entry) => {
        void store.record(entry, entry?.tracePlan);
      },
      cfg: {
        ui: { trace: { capture: 'full' } },
        authorization: { allowCrossTurn: true },
      },
    },
  );
  await h.review({
    trace: { sessionId: 'session-full', callId: 'call-1', approvalId: 'ap-full', toolName: 'pwsh' },
    budget: createBudget({ limits: {}, now: () => Date.now() }),
  });
  await store.flush();
  const row = store.list('session-full')[0];
  assert.equal(row.capture, 'full');
  // 详情全文照常（既有行为不回退）。
  assert.ok(row.prompt !== undefined, '提示词全文在');
  assert.ok(row.reasoning !== undefined, '思维链在');
  assert.ok(row.output !== undefined, '最终正文在');
  // 可复盘最小集在 full 档同样在场（摘要字段不依赖采集档），开启跨轮授权的两态照实记录。
  assert.deepEqual(row.authorizationMode, { allowCrossTurn: true, name: 'authorization.allowCrossTurn' });
  assert.ok(Number.isFinite(row.budgetUsage.used.modelCalls));
  assert.equal(row.tracePlan, undefined, '控制字段不落盘');
});

test('onReview：回调抛错时 review() 仍正常返回判定（fire-and-forget，不外抛）', async () => {
  let calls = 0;
  const h = harness(
    [{ blocks: [text('{"outcome":"allow","risk_level":"low","rationale":"fine"}')] }],
    {
      onReview: () => {
        calls += 1;
        throw new Error('record channel exploded');
      },
    },
  );
  const verdict = await h.review();
  assert.equal(calls, 1);
  assert.equal(verdict.decision, 'allow');
  assert.equal(verdict.fields.reason, 'fine');
});

/**
 * 宿主接线冒烟：只有宿主解析环境能加载 `lib/index.js`；离线时与 `index.test.mjs` 同样跳过。
 * @returns {Promise<object | undefined>} 模块；宿主包不可解析时为 `undefined`。
 */
async function loadHost() {
  try {
    return await import('../lib/index.js');
  } catch (error) {
    const message = String(error?.message ?? error);
    const hostPackageMissing = error?.code === 'ERR_MODULE_NOT_FOUND' && message.includes('@deepseek-ai/');
    if (hostPackageMissing) return undefined;
    throw error;
  }
}

/**
 * 轮询等待 JSONL 落足期望行数：record 是 fire-and-forget，写盘发生在应答者返回之后。
 * @param {string} path - JSONL 文件路径。
 * @param {number} expect - 期望行数。
 * @param {number} [timeoutMs] - 超时。
 * @returns {Promise<object[]>} 解析后的记录行。
 */
async function waitForLines(path, expect, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const raw = await readFile(path, 'utf8');
      const lines = raw.split('\n').filter((line) => line.trim().length > 0);
      if (lines.length >= expect) return lines.map((line) => JSON.parse(line));
    } catch {
      // 文件还没建出来 / 还没写完：继续等。
    }
    if (Date.now() > deadline) throw new Error(`等待 ${path} 落盘 ${expect} 行超时`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// 按行数等待会在并行负载下提前返回：第 N 行可能还是同一次请求的 review 行，不是目标请求的结算行。
// 同步点是「这些 callId 的 settle 行都已落盘」，与写入顺序无关。
async function waitForSettles(path, callIds, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const raw = await readFile(path, 'utf8');
      const rows = raw.split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line));
      const settles = rows.filter((row) => row.kind === 'settle');
      if (callIds.every((id) => settles.some((row) => row.callId === id))) return rows;
    } catch {
      // 文件还没建出来 / 还没写完：继续等。
    }
    if (Date.now() > deadline) throw new Error(`等待 ${path} 的结算行（${callIds.join('、')}）超时`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('index 接线：record 收到 sessionId/callId/toolName，配置签名变化后单实例原地重配、同一 JSONL 不丢数据', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const tmp = await mkdtemp(join(tmpdir(), 'afm-trace-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmp; // reviews 目录取 $DSH_HOME/approve-for-me/reviews，借此注入临时目录。
  // 读通道：配置＝apply 的第二参数；current() 每次现算 normalizeConfig，
  // 「热改」＝原地改这个对象（真机上是宿主对 volatile 引用的原地更新，取值效果相同）。
  const config = { mode: 'rules', reviewer: { model: 'deepseek-official/probe-model' } };
  let callId = 'call-1';
  const listeners = [];
  const session = {
    id: 'session-trace-wire',
    header: { cwd: tmp },
    snapshotEvents: () => [
      // 折叠 permission/preset 命中默认 trigger.presets=['auto-approve']，接管本次审批。
      { type: 'permission/preset', data: { preset: 'auto-approve' } },
      // 回查 callId 对应的命令，让规则检查走到 LLM 审查。
      { type: 'tool/call', data: { callId, name: 'pwsh', arguments: JSON.stringify({ command: 'npm i' }) } },
    ],
  };
  const ctx = {
    on: (event, handler, prepend) => {
      listeners.push({ event, handler, prepend });
      return () => {};
    },
    llm: {
      listProviders: () => [{ id: 'deepseek-official' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }] } }),
      // 同步抛错即可：reviewer 内部收束为 decision=error，finish 仍会落一条记录，不需要真流。
      stream: () => {
        throw new Error('stream exploded');
      },
    },
  };
  try {
    host.apply(ctx, config);
    const answerer = listeners.find((entry) => entry.event === 'approval/request').handler;
    assert.ok(answerer, '未注册 approval/request 应答者');
    const request = () => ({
      agent: { session, inject: () => {} },
      callId,
      toolName: 'pwsh',
      reason: 'escalate sandbox to danger-full-access: run npm i',
    });
    const next = () => new Promise(() => {});

    assert.equal(await answerer(request(), next), 'rejected');
    const file = join(tmp, 'approve-for-me', 'reviews', 'trace-wire.jsonl');
    // 每审批恰两条：审查记录先落（reviewer 汇合点），结算记录随后（gate 按 fallback 结算）。
    const first = await waitForLines(file, 2);
    assert.equal(first.length, 2);
    assert.equal(first[0].kind, 'review');
    assert.equal(first[0].sessionId, 'trace-wire', 'record 收到 sessionId（存储侧按文件键归一化）');
    assert.equal(first[0].callId, 'call-1', 'callId 来自审批请求的 request.callId（gate.js 补入）');
    assert.equal(first[0].toolName, 'pwsh', 'toolName 来自审批请求的 request.toolName（gate.js 补入）');
    assert.equal(first[0].decision, 'error');
    assert.equal(first[0].model, 'deepseek-official/probe-model');
    assert.equal(first[0].effort, 'low');
    assert.equal(first[0].origin, 'main');
    assert.equal(first[0].preset, 'auto-approve', '接管命中的权限预设名（事件折叠回退）');
    assert.equal(first[0].attempts, 2, '同步抛错属可重试错误类：整建重试一次后仍失败（尝试次数 2）');
    assert.match(first[0].configTag, /^[0-9a-f]{12}$/);
    assert.equal(Number.isFinite(first[0].startedAt), true);
    assert.equal(Number.isFinite(first[0].reviewMs), true);
    assert.equal(first[0].prompt, undefined, 'capture=summary（默认档）不落详情全文');
    // capture 生效标记（design §8.2 词汇表）：请求快照未显式配置时取缺省 summary，随记录落盘。
    assert.equal(first[0].capture, 'summary', 'capture 标记随记录落盘（缺省 summary）');
    assert.equal(first[1].kind, 'settle');
    assert.equal(first[1].outcome, 'rejected');
    assert.equal(first[1].source, 'llm', '模型侧错误按 llm 来源结算');
    // §8.4 settle 行端到端落盘（gate→onSettle→trace-store）：摘要字段带脱敏后的理由与命令主题、
    // 跨度两端在场；非超时结算不带 stage。
    assert.match(first[1].reason, /stream exploded/, '结算理由来自审查判定的 reason 摘要');
    assert.equal(first[1].subject, 'npm i', 'subject 是脱敏后的命令主题');
    assert.equal(Number.isFinite(first[1].endedAt), true);
    assert.equal(first[1].stage, undefined, '非超时结算不带 stage');
    assert.equal(first[0].fieldsDefaulted, '', '模型没产出判定：解析未发生，fieldsDefaulted 为空串');
    assert.equal(first[1].approvalId, first[0].approvalId, '两类记录经 approvalId 关联');
    assert.equal(first[1].callId, 'call-1');
    assert.equal(first[1].origin, 'main');
    assert.equal(first[1].preset, 'auto-approve');
    assert.notEqual(first[1].reviewId, first[0].reviewId, 'kind 进键：两行主键不同');
    assert.ok(first[1].reviewId.endsWith(`:settle:${first[1].approvalId}`), '结算行主键＝四段键的 settle 段');

    // 改配置签名（maxBytes 变化）→ 单实例原地重配（不重建实例）；事实源是 JSONL，同一文件
    // 继续追加、旧数据不丢；写入与读回同源，热改窗口内不存在互相看不见的两组状态。
    // 直接原地改 config 对象——current() 现算即读到新签名，无需任何设置服务回调。
    config.ui = { trace: { maxBytes: 512 } };
    callId = 'call-2';
    assert.equal(await answerer(request(), next), 'rejected');
    const both = await waitForLines(file, 4);
    assert.equal(both.length, 4, '两次审批各两条记录都落在同一会话的 JSONL 里');
    assert.equal(both[0].callId, 'call-1', '重配前的记录仍在（数据不丢）');
    assert.equal(both[2].kind, 'review');
    assert.equal(both[2].callId, 'call-2');
    assert.equal(both[3].kind, 'settle');
    assert.equal(both[3].callId, 'call-2');
    assert.equal(both[2].sessionId, 'trace-wire');
    assert.notEqual(both[0].reviewId, both[2].reviewId);
    assert.notEqual(both[0].approvalId, both[2].approvalId, '两次审批是不同审批实例');

    // 重配热生效直接断言：再次热改签名到 full 档，下一审批的审查记录按新档落详情全文
    // （单实例重配后无计划的写入与计划缺省回退都取现行值），旧记录不回补详情。
    config.ui = { trace: { capture: 'full', maxBytes: 512 } };
    callId = 'call-3';
    assert.equal(await answerer(request(), next), 'rejected');
    const all = await waitForLines(file, 6);
    assert.equal(all.length, 6, '第三次审批两条记录照常落盘');
    assert.equal(all[4].capture, 'full', '重配后新请求的记录级 capture 标记取新档');
    assert.ok(all[4].prompt !== undefined, '重配 full 后新请求落详情全文');
    assert.ok(Buffer.byteLength(all[4].prompt, 'utf8') <= 512, '详情按重配后的字节预算裁剪');
    assert.equal(all[0].prompt, undefined, '重配前的 summary 记录不回补详情（采集改少不删改已有记录，反向也不追补）');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  }
});

// ── 真链：上下文采集与命令回查降级贯通审查装配 ────────

/**
 * 跑一次完整审批并捕获送审证据段与落盘审查记录（真 gate→screen→reviewer→record 链）。
 * @param {object} options - `snapshotEvents`（缺省＝会话带 () => events 正常事件流；传 `noSnapshot: true`
 *   时会话无该接口）、`noSnapshot`（布尔特例开关）、`callId`（覆盖默认 callId）、`sessionHeader`、
 *   `context`（context 配置覆盖）、`lang`（language.agent）、`events`（正常事件流快捷方式，含接管预设与 tool/call）。
 * @returns {Promise<object | undefined>} `{ evidenceText, reviewRow, stderr }`；宿主包不可解析时 `undefined`。
 */
async function contextChain(options = {}) {
  const host = await loadHost();
  if (host === undefined) return undefined;
  const tmp = await mkdtemp(join(tmpdir(), 'afm-ctx-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmp;
  const written = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const config = {
      mode: 'rules',
      language: { agent: options.lang ?? 'zh' },
      reviewer: { model: 'deepseek-official/probe-model' },
      unknownSubject: 'review',
      context: { ...(options.context ?? {}) },
    };
    const listeners = [];
    const events = options.events ?? [
      { type: 'permission/preset', data: { preset: 'auto-approve' } },
      { type: 'user/message', data: { content: [{ type: 'text', text: 'CONTEXT-LINE-A' }] } },
      { type: 'user/message', data: { content: [{ type: 'text', text: 'CONTEXT-LINE-B' }] } },
      { type: 'tool/call', data: { callId: 'call-ctx', name: 'pwsh', arguments: JSON.stringify({ command: 'npm i' }) } },
    ];
    const session = {
      id: 'session-ctx',
      header: options.sessionHeader === 'none' ? {} : { cwd: tmp },
      ...(options.snapshotEvents !== undefined ? { snapshotEvents: options.snapshotEvents } : {}),
      ...(options.snapshotEvents === undefined && options.noSnapshot !== true ? { snapshotEvents: () => events } : {}),
    };
    const evidenceTexts = [];
    const ctx = {
      // 生产宿主恒有 fiber，raw 用户配置层（_config）随行（§6.1「用户覆盖来源」）——
      // 正常路径的替身按生产形态提供（空对象＝无用户覆盖），只由个别用例显式移除。
      ...(options.noRawLayer === true ? {} : { fiber: { _config: options.rawConfig ?? {} } }),
      on: (event, handler, prepend) => {
        listeners.push({ event, handler, prepend });
        return () => {};
      },
      // 宿主侧服务读取器（index 经 ctx.get 取）：预设判定先读服务、不依赖会话事件折叠——
      // snapshotEvents 不可用（抛错或接口缺失）时仍能接管到审查（foldPresetEvent 只作回退）。
      get: (key) =>
        key === 'permissionPresets'
          ? { current: () => 'auto-approve' }
          : key === 'sessions'
            ? { list: () => [] }
            : undefined,
      llm: {
        listProviders: () => [{ id: 'deepseek-official' }],
        resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }] } }),
        // 捕获送审证据段（首条消息文本）后抛错：reviewer 收束为 error 判定，记录照落。
        stream: (streamOptions) => {
          evidenceTexts.push(streamOptions?.messages?.[0]?.content?.[0]?.text ?? '');
          throw new Error('stream exploded');
        },
      },
    };
    host.apply(ctx, config);
    const answerer = listeners.find((entry) => entry.event === 'approval/request').handler;
    const outcome = await answerer(
      {
        agent: { session, inject: () => {} },
        callId: options.callId ?? 'call-ctx',
        toolName: 'pwsh',
        reason: 'escalate sandbox to danger-full-access: run npm i',
      },
      () => new Promise(() => {}),
    );
    const file = join(tmp, 'approve-for-me', 'reviews', 'ctx.jsonl');
    const rows = await waitForLines(file, 2);
    const reviewRow = rows.find((row) => row.kind === 'review');
    return { outcome, evidenceText: evidenceTexts[0] ?? '', reviewRow, stderr: written.join('') };
  } finally {
    process.stderr.write = originalWrite;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  }
}

test('真链：snapshotEvents 抛错 → 证据段附读取失败说明行、记录与审计含 transcript-read-failed（zh/en 各一档）', async (t) => {
  for (const lang of ['zh', 'en']) {
    const result = await contextChain({ lang, snapshotEvents: () => { throw new Error('snapshot boom'); } });
    if (result === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    const marker = lang === 'zh' ? '上下文转录读取失败，本次没有可用会话上下文。' : 'Context transcript read failed;';
    assert.ok(result.evidenceText.includes(marker), `[${lang}] 证据段应含读取失败说明行：${result.evidenceText.slice(0, 120)}`);
    assert.ok(result.reviewRow.degraded.includes('transcript-read-failed'), `[${lang}] 落盘记录 degraded 含 transcript-read-failed`);
    assert.ok(!result.reviewRow.evidence, `[${lang}] 读取失败时 evidence 为空`);
    assert.match(result.stderr, /phase=review [^\n]*degraded=[^\n]*transcript-read-failed/, `[${lang}] 审计 review 行含标记`);
  }
});

test('真链：snapshotEvents 接口缺失与返回非数组两形态 → 同读取失败档断言', async (t) => {
  // 形态一：会话没有 snapshotEvents 接口。
  const missing = await contextChain({ noSnapshot: true });
  if (missing === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  assert.ok(missing.evidenceText.includes('上下文转录读取失败'), '接口缺失：证据段含读取失败说明行');
  assert.ok(missing.reviewRow.degraded.includes('transcript-read-failed'), '接口缺失：记录 degraded 含标记');
  // 形态二：返回非数组。
  const nonArray = await contextChain({ snapshotEvents: () => ({ not: 'an array' }) });
  assert.ok(nonArray.evidenceText.includes('上下文转录读取失败'), '非数组返回：证据段含读取失败说明行');
  assert.ok(nonArray.reviewRow.degraded.includes('transcript-read-failed'), '非数组返回：记录 degraded 含标记');
});

test('真链：maxTranscriptBytes 极小触发总量截断 → 内联截断标记与 transcript-truncated，evidence 在场', async (t) => {
  const result = await contextChain({ context: { maxTranscriptBytes: 24 } });
  if (result === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  assert.ok(result.evidenceText.includes('<truncated omitted_approx_tokens='), '证据段含内联截断标记');
  assert.ok(result.reviewRow.degraded.includes('transcript-truncated'), '记录 degraded 含 transcript-truncated');
  assert.ok(!result.reviewRow.degraded.includes('transcript-read-failed'), '预算截断不混用读取失败标记');
  assert.ok(result.reviewRow.evidence, '总量截断时 evidence 在场（非空）');
});

test('真链反例：正常事件（有上下文）→ evidence 在场、无采集标记、证据段无说明行', async (t) => {
  const result = await contextChain({});
  if (result === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  assert.ok(result.evidenceText.includes('CONTEXT-LINE-A'), '证据段含会话上下文');
  assert.ok(!result.evidenceText.includes('读取失败'), '正常路径无读取失败说明行');
  assert.equal(result.reviewRow.degraded, 'none', '无任何采集降级标记');
  assert.ok(result.reviewRow.evidence, 'evidence 在场');
  // 收束落盘的可复盘最小集（design §8.2）：默认档记录经 index 收束路径落盘，不要求开启
  // 全文即可解释决定（requirements §7.1）。
  assert.equal(result.reviewRow.authorizationMode.allowCrossTurn, false, '授权模式随记录落盘');
  assert.equal(result.reviewRow.evidenceSources.currentTurn, null, '无轮次核验记 null（不伪造轮次）');
  assert.deepEqual(
    result.reviewRow.evidenceSources.eligibility,
    { 'current-turn': 0, 'cross-turn-enabled': 0, 'history-only': 0, unverified: 0 },
    '资格分布四值闭集计数在场（本例事件无可信行，如实记全零）',
  );
  assert.ok(result.reviewRow.budgetUsage, '账本用量摘要随记录落盘');
});

test('真链反例：maxEntries=0（有意零取样）→ evidence 缺失、记主动关闭标记与说明行', async (t) => {
  const result = await contextChain({ context: { maxEntries: 0 } });
  if (result === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  assert.ok(!result.evidenceText.includes('CONTEXT-LINE'), '零取样：证据段无上下文行');
  assert.ok(!result.evidenceText.includes('读取失败'), '零取样不是读取失败：无读取失败说明行');
  assert.ok(result.evidenceText.includes('>>> TRUSTED CONTEXT START'), '两块边界标记恒在场');
  assert.ok(result.reviewRow.degraded.includes('transcript-disabled'), '零取样记主动关闭标记（design §3.2.3，可辨认非失败）');
  assert.ok(result.evidenceText.includes('会话上下文采集已主动关闭'), '主动关闭说明行在证据段');
  assert.ok(!result.reviewRow.evidence, 'evidence 缺失（空）');
});

test('真链：事件流无匹配 callId → degraded 含 command，动作段含 agent.commandMissing 行（zh/en 各一档）', async (t) => {
  for (const lang of ['zh', 'en']) {
    const result = await contextChain({
      lang,
      callId: 'call-unknown',
      events: [
        { type: 'permission/preset', data: { preset: 'auto-approve' } },
        { type: 'tool/call', data: { callId: 'call-other', name: 'pwsh', arguments: JSON.stringify({ command: 'npm i' }) } },
      ],
    });
    if (result === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    // 动作段是送审第二条消息：捕获只取了证据段，这里经 stderr 审计与记录断言（动作段文案另经 prompt 审计不可用时以记录为准）。
    assert.ok(result.reviewRow.degraded.includes('command'), `[${lang}] 回查不到调用：记录 degraded 含 command`);
    assert.ok(result.stderr.includes('degraded=command') || result.reviewRow.degraded.includes('command'), `[${lang}] 审计可见 command 标记`);
  }
});

test('真链：tool/call 的 arguments 是坏 JSON → 同回查不到调用档断言（degraded 含 command）', async (t) => {
  const result = await contextChain({
    events: [
      { type: 'permission/preset', data: { preset: 'auto-approve' } },
      { type: 'tool/call', data: { callId: 'call-ctx', name: 'pwsh', arguments: '{not json' } },
    ],
  });
  if (result === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  assert.ok(result.reviewRow.degraded.includes('command'), '坏参数：记录 degraded 含 command');
  assert.ok(!result.reviewRow.degraded.includes('cwd'), '目录在场：不含 cwd 标记');
});

test('真链：header.cwd 缺失 → degraded 含 cwd（无 command，回查成功），现行行为钉回归', async (t) => {
  const result = await contextChain({ sessionHeader: 'none' });
  if (result === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  assert.ok(result.reviewRow.degraded.includes('cwd'), '目录缺失：记录 degraded 含 cwd');
  assert.ok(!result.reviewRow.degraded.includes('command'), '回查成功：不含 command 标记');
  assert.ok(result.reviewRow.subject, 'subject 照常（按工具名与理由回退）');
});

test('真链反例：正常回查（命令与目录齐备）→ degraded 不含 cwd/command', async (t) => {
  const result = await contextChain({});
  if (result === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  assert.ok(!result.reviewRow.degraded.includes('cwd'), '正常路径不含 cwd');
  assert.ok(!result.reviewRow.degraded.includes('command'), '正常路径不含 command');
  assert.equal(result.reviewRow.subject, 'npm i', 'subject 取回查命令');
});

// ── 生产装配的取消贯通与在飞请求配置快照（design §5.1/§8.2） ──────────────────

test('真链：在飞审查期间配置热改采集档，记录按请求入口快照落盘（不被后续配置改写）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const tmp = await mkdtemp(join(tmpdir(), 'afm-race-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmp;
  const config = { mode: 'rules', reviewer: { model: 'deepseek-official/probe-model' } };
  const callId = 'call-race';
  /** 挂起流：等外部放行后才产出正文——制造「请求在飞、配置热改」的窗口。 */
  let releaseStream;
  const gateOfStream = new Promise((resolvePromise) => {
    releaseStream = resolvePromise;
  });
  const listeners = [];
  const session = {
    id: 'session-race',
    header: { cwd: tmp },
    snapshotEvents: () => [
      { type: 'permission/preset', data: { preset: 'auto-approve' } },
      { type: 'tool/call', data: { callId, name: 'pwsh', arguments: JSON.stringify({ command: 'npm i' }) } },
    ],
  };
  const ctx = {
    on: (event, handler, prepend) => {
      listeners.push({ event, handler, prepend });
      return () => {};
    },
    llm: {
      listProviders: () => [{ id: 'deepseek-official' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }] } }),
      stream: async function* generate() {
        await gateOfStream;
        // deny 收尾（allow 需可采纳授权依据，design §3.2.4——本测观测采集档快照，结论语义无关）。
        yield { type: 'text-delta', index: 0, text: '{"outcome":"deny","risk_level":"high","user_authorization":"unknown","rationale":"probe ok"}' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  };
  try {
    host.apply(ctx, config);
    const answerer = listeners.find((entry) => entry.event === 'approval/request').handler;
    const request = {
      agent: { session, inject: () => {} },
      callId,
      toolName: 'pwsh',
      reason: 'escalate sandbox to danger-full-access: run npm i',
    };
    const settled = answerer(request, () => new Promise(() => {}));
    // 在飞期间热改采集档 summary→full：本请求的记录必须仍按入口快照（summary）落。
    config.ui = { trace: { capture: 'full' } };
    releaseStream();
    assert.equal(await settled, 'rejected');
    const file = join(tmp, 'approve-for-me', 'reviews', 'race.jsonl');
    const lines = await waitForLines(file, 2);
    const reviewRow = lines.find((row) => row.kind === 'review');
    assert.equal(reviewRow.capture, 'summary', '采集档按请求入口快照：在飞热改 full 不穿透');
    assert.equal(reviewRow.prompt, undefined, '快照 summary：详情全文不落');
    assert.equal(reviewRow.tracePlan, undefined, '控制字段不落盘');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  }
});

test('真链：排队中的请求被取消——不执行审查、不写 error 审计行、按 cancelled 结算', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const tmp = await mkdtemp(join(tmpdir(), 'afm-qcancel-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmp;
  const config = {
    mode: 'rules',
    reviewer: { model: 'deepseek-official/probe-model' },
    concurrency: { max: 1, queueMax: 4, queueTimeoutMs: 60000 },
  };
  const listeners = [];
  let streamCalls = 0;
  let releaseStream;
  const gateOfStream = new Promise((resolvePromise) => {
    releaseStream = resolvePromise;
  });
  const makeSession = (sid, callId) => ({
    id: sid,
    header: { cwd: tmp },
    snapshotEvents: () => [
      { type: 'permission/preset', data: { preset: 'auto-approve' } },
      { type: 'tool/call', data: { callId, name: 'pwsh', arguments: JSON.stringify({ command: 'npm i' }) } },
    ],
  });
  const ctx = {
    on: (event, handler, prepend) => {
      listeners.push({ event, handler, prepend });
      return () => {};
    },
    llm: {
      listProviders: () => [{ id: 'deepseek-official' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }] } }),
      stream: async function* generate() {
        streamCalls += 1;
        await gateOfStream;
        throw new Error('stream exploded');
      },
    },
  };
  try {
    host.apply(ctx, config);
    const answerer = listeners.find((entry) => entry.event === 'approval/request').handler;
    // 请求 1：占住唯一执行位（流挂起）。请求 2：同会话串行 → 排队，随后被取消。
    const first = answerer({
      agent: { session: makeSession('session-qcancel', 'call-q1'), inject: () => {} },
      callId: 'call-q1',
      toolName: 'pwsh',
      reason: 'escalate sandbox to danger-full-access: run npm i',
    }, () => new Promise(() => {}));
    const controller = new AbortController();
    const second = answerer({
      agent: { session: makeSession('session-qcancel', 'call-q2'), inject: () => {} },
      callId: 'call-q2',
      toolName: 'pwsh',
      reason: 'escalate sandbox to danger-full-access: run npm i',
      signal: controller.signal,
    }, () => new Promise(() => {}));
    // 等第二个请求真正进入队列（gate 装配为异步）。
    await new Promise((resolve) => setTimeout(resolve, 80));
    controller.abort('user cancelled');
    assert.equal(await second, 'cancelled', '取消的请求按 cancelled 结算');
    releaseStream();
    assert.equal(await first, 'rejected');
    // streamCalls=2 都是占位请求的整建重试（可重试错误两尝试）；被取消的排队请求若误发起流，
    // 会多出一次调用并落一条 call-q2 的审查记录——由下面的记录断言钉住。
    assert.equal(streamCalls, 2, '取消的排队请求不追加 llm.stream（2＝占位请求的两尝试）');
    const file = join(tmp, 'approve-for-me', 'reviews', 'qcancel.jsonl');
    const lines = await waitForLines(file, 3);
    const reviewRows = lines.filter((row) => row.kind === 'review');
    const settleRows = lines.filter((row) => row.kind === 'settle');
    assert.equal(reviewRows.length, 1, '只有占位请求产出审查记录；被取消的排队请求不产 error 记录');
    assert.equal(reviewRows[0].callId, 'call-q1');
    const cancelledSettle = settleRows.find((row) => row.callId === 'call-q2');
    assert.ok(cancelledSettle, '取消请求的结算记录在场');
    assert.equal(cancelledSettle.outcome, 'cancelled');
    assert.equal(cancelledSettle.source, 'signal');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  }
});

test('真链：排队等待不消耗审查预算——出队后按剩余预算完成审查（三段预算划分）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const tmp = await mkdtemp(join(tmpdir(), 'afm-qtimer-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmp;
  // 排队等待上限远大于审查时限：旧实现里排队中的请求会被「从请求进入起算」的审查计时器击中；
  // 三段预算划分后排队段不武装审查计时器——排队请求等到执行位后按剩余预算照常完成审查。
  // 时限 800ms：送模遮蔽批经统一隔离执行器（工作者冷启动＋排队为真实墙钟），预算需容纳
  // 装配＋遮蔽＋模型流；排队段不消耗预算的断言与时限取值无关。
  const config = {
    mode: 'rules',
    reviewer: { model: 'deepseek-official/probe-model', timeoutMs: 800 },
    concurrency: { max: 1, queueMax: 4, queueTimeoutMs: 60000 },
    // 冷却阈值抬高：占位请求的审查超时只计一次 error，不得打开冷却拦截后续请求。
    breaker: { consecutiveDenials: 5, windowSize: 10, windowDenials: 5, cooldownMs: 60000 },
  };
  const listeners = [];
  let streamCalls = 0;
  let releaseStream;
  const gateOfStream = new Promise((resolvePromise) => {
    releaseStream = resolvePromise;
  });
  const makeSession = (sid, callId) => ({
    id: sid,
    header: { cwd: tmp },
    snapshotEvents: () => [
      { type: 'permission/preset', data: { preset: 'auto-approve' } },
      { type: 'tool/call', data: { callId, name: 'pwsh', arguments: JSON.stringify({ command: 'npm i' }) } },
    ],
  });
  const ctx = {
    on: (event, handler, prepend) => {
      listeners.push({ event, handler, prepend });
      return () => {};
    },
    llm: {
      listProviders: () => [{ id: 'deepseek-official' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }] } }),
      stream: async function* generate() {
        streamCalls += 1;
        await gateOfStream;
        // deny 收尾（allow 需可采纳授权依据，design §3.2.4——本测观测预算划分，结论语义无关）。
        yield { type: 'text-delta', index: 0, text: '{"outcome":"deny","risk_level":"high","user_authorization":"unknown","rationale":"ok"}' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  };
  try {
    host.apply(ctx, config);
    const answerer = listeners.find((entry) => entry.event === 'approval/request').handler;
    // 请求 1 占住唯一执行位（流挂起）：它在自己的出队回调武装 800ms 审查计时器，到点按审查超时结算。
    const first = answerer({
      agent: { session: makeSession('session-qtimer', 'call-t1'), inject: () => {} },
      callId: 'call-t1',
      toolName: 'pwsh',
      reason: 'escalate sandbox to danger-full-access: run npm i',
    }, () => new Promise(() => {}));
    // 请求 2 同会话排队：排队段不武装审查计时器，审查时限不因排队耗尽。
    const second = answerer({
      agent: { session: makeSession('session-qtimer', 'call-t2'), inject: () => {} },
      callId: 'call-t2',
      toolName: 'pwsh',
      reason: 'escalate sandbox to danger-full-access: run npm i',
    }, () => new Promise(() => {}));
    assert.equal(await first, 'rejected', '占位请求按自身审查计时器到点：超时拒绝');
    // 释放挂起的流：占位任务的迟到结论被弃置（信号已中止），执行位交还排队请求。
    releaseStream();
    // 排队请求出队：审查开始回调按剩余预算（≈时限−装配，不含排队等待）武装计时器，流已完成即结算。
    assert.equal(await second, 'rejected', '排队等待不消耗审查预算：出队后审查照常完成（deny→fallback 拒绝，非超时）');
    assert.equal(streamCalls, 2, '两个请求各发起一次模型流');
    const file = join(tmp, 'approve-for-me', 'reviews', 'qtimer.jsonl');
    const lines = await waitForSettles(file, ['call-t1', 'call-t2']);
    const settles = lines.filter((row) => row.kind === 'settle');
    const firstSettle = settles.find((row) => row.callId === 'call-t1');
    assert.equal(firstSettle.outcome, 'rejected');
    assert.equal(firstSettle.source, 'timeout', '占位请求按超时来源结算');
    assert.equal(firstSettle.stage, 'review', '环节记审查（自身计时器到点）');
    const secondSettle = settles.find((row) => row.callId === 'call-t2');
    assert.ok(secondSettle, '排队请求的结算记录在场');
    assert.equal(secondSettle.outcome, 'rejected');
    assert.equal(secondSettle.source, 'llm', '排队请求的审查真实完成（deny 结算，非排队/超时形态）');
    assert.ok(secondSettle.queueMs >= 100, `排队时长如实体现在 queueMs（实得 ${secondSettle.queueMs}，应 ≥ 占位请求的 120ms 审查期）`);
    // 结算理由不写「审查未执行」：请求真的执行了审查。
    assert.ok(!/审查未执行/u.test(secondSettle.reason ?? ''), '排队请求不是调度失败形态');
  } finally {
    releaseStream();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  }
});

test('真链：在飞审查期间配置热改采集档 full→summary，记录仍按入口快照保留详情', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const tmp = await mkdtemp(join(tmpdir(), 'afm-race2-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmp;
  const config = { mode: 'rules', reviewer: { model: 'deepseek-official/probe-model' }, ui: { trace: { capture: 'full' } } };
  const callId = 'call-race2';
  let releaseStream;
  const gateOfStream = new Promise((resolvePromise) => {
    releaseStream = resolvePromise;
  });
  const listeners = [];
  const session = {
    id: 'session-race2',
    header: { cwd: tmp },
    snapshotEvents: () => [
      { type: 'permission/preset', data: { preset: 'auto-approve' } },
      { type: 'tool/call', data: { callId, name: 'pwsh', arguments: JSON.stringify({ command: 'npm i' }) } },
    ],
  };
  const ctx = {
    on: (event, handler, prepend) => {
      listeners.push({ event, handler, prepend });
      return () => {};
    },
    llm: {
      listProviders: () => [{ id: 'deepseek-official' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }] } }),
      stream: async function* generate() {
        await gateOfStream;
        // deny 收尾（allow 需可采纳授权依据，design §3.2.4——本测观测采集档快照，结论语义无关）。
        yield { type: 'text-delta', index: 0, text: '{"outcome":"deny","risk_level":"high","user_authorization":"unknown","rationale":"probe ok"}' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  };
  try {
    host.apply(ctx, config);
    const answerer = listeners.find((entry) => entry.event === 'approval/request').handler;
    const request = {
      agent: { session, inject: () => {} },
      callId,
      toolName: 'pwsh',
      reason: 'escalate sandbox to danger-full-access: run npm i',
    };
    const settled = answerer(request, () => new Promise(() => {}));
    // 在飞期间热改采集档 full→summary（反例方向：降档不得丢掉本请求的详情）。
    config.ui = { trace: { capture: 'summary' } };
    releaseStream();
    assert.equal(await settled, 'rejected');
    const file = join(tmp, 'approve-for-me', 'reviews', 'race2.jsonl');
    const lines = await waitForLines(file, 2);
    const reviewRow = lines.find((row) => row.kind === 'review');
    assert.equal(reviewRow.capture, 'full', '采集档按请求入口快照：在飞热改 summary 不穿透');
    assert.ok(reviewRow.prompt !== undefined, '快照 full：详情全文照常落盘');
    assert.equal(reviewRow.tracePlan, undefined, '控制字段不落盘');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  }
});

// ── 取消时序（design §5.1 取消贯通）：每次模型流启动前复核信号，含工具轮之间的步进边界 ──

/**
 * 构造可控的中止时序环境：记录每次 llm.stream 调用（发起时的信号状态、是否带工具、消息序列），
 * 工具执行可挂起；审计行全部收集（includeRaw 开启——raw 行只应在尝试正常收束后写）。
 * @param {object} [options] - `turns`（每次流的块序列，函数形按流序号取，可带 `after` 钩子与
 *   自定义 `finish`）、`toolRun`（工具执行替身）、`cfgOverrides`（配置覆盖）。
 * @returns {object} `{ streams, audits, entries, review }`。
 */
function makeAbortEnv({ turns, toolRun, cfgOverrides } = {}) {
  const streams = [];
  const audits = [];
  const entries = [];
  let index = 0;
  const llm = {
    stream(args) {
      const n = streams.length + 1;
      const turn = typeof turns === 'function' ? turns(n, args) : turns[Math.min(index, turns.length - 1)];
      index += 1;
      streams.push({ n, abortedAtCall: args?.signal?.aborted === true, hadTools: args?.tools !== undefined, messageCount: args?.messages?.length });
      return (async function* generate() {
        for (const block of turn.blocks) yield { type: 'block', index: 0, block };
        if (turn.after !== undefined) await turn.after();
        yield { type: 'finish', reason: turn.finish ?? { kind: 'stop' } };
      })();
    },
  };
  const reviewer = createReviewer({
    llm,
    blocks: { BlockAssembler: FakeAssembler },
    messages,
    tools: {
      schemas: [{ type: 'function', name: 'probe_tool' }],
      run: toolRun ?? (async () => ({ text: 'ok', isError: false })),
    },
    prompt,
    audit: (fields) => audits.push(fields),
    onReview: (entry) => entries.push(entry),
  });
  const cfg = {
    reviewer: { maxTokens: 0, temperature: 0, maxToolSteps: 4, timeoutMs: 1000 },
    audit: { includeRaw: true },
    resolution: { provider: 'p1', model: 'm1', layer: 'user', effort: 'low' },
    ...cfgOverrides,
  };
  return {
    streams,
    audits,
    entries,
    review: (opts) =>
      reviewer.review(
        { toolName: 'pwsh', reason: 'escalate sandbox to danger-full-access: x' },
        { command: 'npm i', description: 'install deps', arguments: { command: 'npm i' } },
        { fields: {}, evidence: 'E' },
        cfg,
        { id: 'r1', signal: new AbortController().signal, ...opts },
      ),
  };
}

test('取消时序：入口前已中止——零次 llm.stream，请求取消按被替代形状返回、不写 raw 行', async () => {
  const controller = new AbortController();
  controller.abort(new Error('user cancelled'));
  const env = makeAbortEnv({ turns: [{ blocks: [text('{"outcome":"allow","rationale":"late"}')] }] });
  const verdict = await env.review({ signal: controller.signal });
  assert.equal(env.streams.length, 0, '入口前中止：不开任何模型流');
  assert.equal(verdict.decision, 'error');
  assert.equal(verdict.superseded, true, '请求取消按被替代形状返回（不计数，gate 竞速结算承担）');
  assert.equal(verdict.timedOut, undefined, '非超时中止不带 timedOut');
  assert.match(verdict.reason, /aborted（gate 他路先结算，非通道故障）/u);
  assert.match(verdict.reason, /user cancelled/u);
  assert.equal(env.audits.some((row) => row.phase === 'raw'), false, '中止出口不经 raw 审计行');
  assert.equal(env.entries.find((row) => row.kind === 'review').attempts, 0, '未开流：attempts 记 0');
});

test('取消时序：入口前已中止（审查计时器标记）——按超时口径返回 timedOut，两类中止互斥', async () => {
  const controller = new AbortController();
  controller.abort(new Error(REVIEW_TIMEOUT_ABORT_MESSAGE));
  const env = makeAbortEnv({ turns: [{ blocks: [text('{"outcome":"allow","rationale":"late"}')] }] });
  const verdict = await env.review({ signal: controller.signal });
  assert.equal(env.streams.length, 0);
  assert.equal(verdict.decision, 'error');
  assert.equal(verdict.timedOut, true, '审查计时器的中止与流内超时同权（计数 error 由 gate 承担）');
  assert.equal(verdict.superseded, undefined, '两类中止互斥：超时不带被替代标记');
  assert.equal(verdict.reason, 'review timeout');
});

test('取消时序：工具执行中取消——工具返回后不再开下一轮流（流恰一次）', async () => {
  const controller = new AbortController();
  let releaseTool;
  const toolGate = new Promise((resolve) => {
    releaseTool = resolve;
  });
  const env = makeAbortEnv({
    turns: [
      { blocks: [toolCall('c1', 'probe_tool', '{}')] },
      { blocks: [text('{"outcome":"allow","rationale":"late"}')] },
    ],
    toolRun: async () => {
      controller.abort(new Error('user cancelled during tool'));
      await toolGate;
      return { text: 'slow tool done', isError: false };
    },
  });
  const pending = env.review({ signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 20));
  releaseTool();
  const verdict = await pending;
  assert.equal(env.streams.length, 1, '工具执行中取消：工具返回后不再开下一轮流');
  assert.equal(env.streams[0].abortedAtCall, false, '首轮流发起时信号未中止');
  assert.equal(verdict.superseded, true);
  assert.match(verdict.reason, /user cancelled during tool/u);
  assert.equal(verdict.toolCalls, 1, '已执行的工具照常计数');
  assert.equal(env.audits.some((row) => row.phase === 'raw'), false, '步进边界中止不经 raw 审计行');
  assert.equal(env.entries.find((row) => row.kind === 'review').probes.includes('probe_tool:ok'), true, '已执行工具的取证摘要仍在');
});

test('取消时序：工具轮结束后取消——下一轮不开流（全程流恰一次，被替代结局、late 观测）', async () => {
  const controller = new AbortController();
  const env = makeAbortEnv({
    turns: (n) =>
      n === 1
        ? { blocks: [toolCall('c1', 'probe_tool', '{}')], after: () => { controller.abort(new Error('cancel after first tool round')); } }
        : { blocks: [text('{"outcome":"allow","rationale":"late"}')] },
  });
  const verdict = await env.review({ signal: controller.signal });
  assert.equal(env.streams.length, 1, '第一工具轮结束后取消：不发起下一轮 llm.stream');
  assert.equal(env.streams[0].hadTools, true, '首轮流带工具定义');
  assert.equal(env.streams[0].abortedAtCall, false, '首轮流发起时信号未中止');
  assert.equal(verdict.superseded, true, '步进边界中止按被替代形状返回');
  assert.match(verdict.reason, /cancel after first tool round/u);
  const reviewAudit = env.audits.find((row) => row.phase === 'review');
  assert.equal(reviewAudit.late, 'yes', '迟到结论观测：中止信号是权威标记');
  assert.equal(env.audits.some((row) => row.phase === 'raw'), false, '轮间中止出口不写 raw 审计行（includeRaw 也不写）');
  const entry = env.entries.find((row) => row.kind === 'review');
  assert.equal(entry.attempts, 1);
  assert.equal(entry.tools, 1, '已执行工具计入记录');
});

test('取消时序：流收尾后、重试判定前取消——可重试结局不再开重试流', async () => {
  const controller = new AbortController();
  const env = makeAbortEnv({
    turns: (n) =>
      n === 1
        ? {
          blocks: [],
          finish: { kind: 'error', failure: { code: 'PROBE_FAILURE' } },
          after: () => { controller.abort(new Error('cancel before retry')); },
        }
        : { blocks: [text('{"outcome":"allow","rationale":"late"}')] },
  });
  const verdict = await env.review({ signal: controller.signal });
  assert.equal(env.streams.length, 1, '可重试结局在重试判定前取消：不开重试流');
  assert.equal(verdict.decision, 'error');
  assert.equal(verdict.reason.includes('stream failed (error:PROBE_FAILURE)'), true, '失败码收尾按故障收敛（fail-closed，失败码保留）');
  assert.equal(env.entries.find((row) => row.kind === 'review').attempts, 1);
});

test('取消时序对照：未取消时多工具轮逐轮流正常发起；轮次用尽的追加指令流不带工具', async () => {
  const env = makeAbortEnv({
    turns: (n) => {
      if (n === 1) return { blocks: [toolCall('c1', 'probe_tool', '{}')] };
      if (n === 2) return { blocks: [toolCall('c2', 'probe_tool', '{}')] };
      return { blocks: [text('{"outcome":"deny","rationale":"done"}')] };
    },
  });
  const verdict = await env.review();
  assert.equal(verdict.decision, 'deny');
  assert.equal(env.streams.length, 3, '两轮工具 + 一轮终判：取消检查不影响正常步进');
  assert.deepEqual(env.streams.map((s) => s.hadTools), [true, true, true], '未到轮次上限的流都带工具定义');
  assert.deepEqual(env.streams.map((s) => s.messageCount), [2, 4, 6], '消息序列按 assistant+tool-result 逐轮累积');
  const raw = env.audits.find((row) => row.phase === 'raw');
  assert.ok(raw, '正常收尾照常写 raw 审计行');
  assert.equal(raw.reason, '{"outcome":"deny","rationale":"done"}', 'includeRaw 时 raw 行带最终正文');

  // 轮次用尽（maxToolSteps=1）：第二轮流不带工具、消息尾追加「轮次用尽」指令——该路径不受步进边界中止检查影响。
  const exhausted = makeAbortEnv({
    cfgOverrides: { reviewer: { maxTokens: 0, temperature: 0, maxToolSteps: 1, timeoutMs: 1000 } },
    turns: (n) => (n === 1
      ? { blocks: [toolCall('c1', 'probe_tool', '{}')] }
      : { blocks: [text('{"outcome":"deny","rationale":"budget"}')] }),
  });
  const budgetVerdict = await exhausted.review();
  assert.equal(budgetVerdict.decision, 'deny');
  assert.equal(exhausted.streams.length, 2, '轮次用尽追加一轮无工具流');
  assert.deepEqual(exhausted.streams.map((s) => s.hadTools), [true, false], '追加流不带工具定义');
  assert.deepEqual(
    exhausted.streams.map((s) => s.messageCount),
    [2, 5],
    '追加流的消息尾多一条「轮次用尽」user 指令（assistant+tool-result+追加指令）',
  );
});
