import assert from 'node:assert/strict';
import test from 'node:test';
import { createReviewer } from '../lib/core/reviewer.js';
import { estimateTokens, planWindow } from '../lib/core/context-assembly.js';
import { COMPACT_COPY, RESUME_COPY, compressionLabel, polishReviewMaterials } from '../lib/core/review-compression.js';
import { attachHostPrepareCall } from './helpers/host-llm.mjs';

const baseReviewer = {
  model: 'p/reviewer',
  parentModelRules: [],
  byParentModel: {},
  timeoutMs: 10000,
};

function config(overrides = {}) {
  return {
    language: { prompt: 'en', ui: 'en', ...(overrides.language ?? {}) },
    reviewer: { ...baseReviewer, ...(overrides.reviewer ?? {}) },
    concurrency: { models: [], ...(overrides.concurrency ?? {}) },
    ...(overrides.ui === undefined ? {} : { ui: overrides.ui }),
  };
}

function binding(overrides = {}) {
  return {
    sessionId: 's1',
    callId: 'c1',
    toolName: 'pwsh',
    arguments: { command: 'Get-Date' },
    cwdKnown: true,
    cwd: 'C:/workspace',
    approvalId: 'a1',
    startedAt: Date.now(),
    requester: { inbox: { nextTurn: [], nextStep: [] } },
    ...overrides,
  };
}

function chunked(chunks) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

const info = (provider = 'p', model = 'reviewer') => ({
  provider,
  id: model,
  name: model,
  context: { contextWindow: 30000 },
  defaultMaxTokens: 2048,
  reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
});

function fakeLlm({ streams = [], modelInfo = info(), providers = [{ id: 'p' }], onStream } = {}) {
  const calls = [];
  let index = 0;
  const llm = {
    calls,
    listProviders: () => providers,
    async resolveModelInfo(provider, model) {
      const base = typeof modelInfo === 'function' ? await modelInfo(provider, model) : modelInfo;
      return { ...base, provider, id: model };
    },
    stream(options) {
      calls.push(options);
      onStream?.(options, calls.length - 1);
      const next = streams[index];
      index += 1;
      if (next === undefined) throw new Error('test ran out of streams');
      return typeof next === 'function' ? next(options) : chunked(next);
    },
  };
  return attachHostPrepareCall(llm);
}

const textStop = (text) => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text },
  { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
  { type: 'finish', reason: { kind: 'stop' } },
];

const toolCallRound = (id, name, args) => [
  { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) },
  { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
  { type: 'finish', reason: { kind: 'tool-calls' } },
];

/** 受控文件替身：逐级目录项与文件正文都来自同一份路径表，路径核对不会误报不存在。 */
function textFileFs(files) {
  const bytesOf = (target) => Buffer.from(files[target?.displayPath] ?? '', 'utf8');
  const dirents = async (target) => {
    const raw = typeof target === 'string' ? target : target?.displayPath;
    const dir = String(raw ?? '').replace(/\\/gu, '/').replace(/\/$/u, '');
    const children = new Map();
    for (const filePath of Object.keys(files)) {
      if (!filePath.startsWith(`${dir}/`)) continue;
      const rest = filePath.slice(dir.length + 1);
      const name = rest.split('/')[0];
      children.set(name, rest.includes('/') ? 'directory' : 'file');
    }
    return [...children.entries()].map(([name, type]) => ({ name, type }));
  };
  return {
    resolve: async (raw) => ({ displayPath: String(raw).replace(/\\/gu, '/') }),
    stat: async (target) => {
      const text = files[target?.displayPath];
      if (text === undefined) return undefined;
      return { type: 'file', size: bytesOf(target).byteLength };
    },
    readText: async (target) => files[target?.displayPath] ?? '',
    readByteRange: async (target, { offset, length }) => new Uint8Array(bytesOf(target).subarray(offset, offset + length)),
    dirents,
  };
}

const serviceRejected = (code = 'CONTEXT_LENGTH_EXCEEDED') => [
  { type: 'finish', reason: { kind: 'error', failure: { code, status: 400 } } },
];

const userEvent = (seq, text, source = { kind: 'user', rpcId: `r${seq}` }) => ({
  type: 'user/message',
  seq,
  time: seq,
  surfaceOp: 'append',
  data: { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source },
});
const delegateEvent = (seq, text, senderSessionId = 'parent') => ({
  type: 'user/message',
  seq,
  time: seq,
  surfaceOp: 'append',
  data: {
    id: `m${seq}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'agent-message', senderSessionId, form: 'relay' },
  },
});

/** 合成会话宿主：page 返回切点内全部事件，observe 带 inbox 投影。 */
function sessionHost({ sessions }) {
  const sessionOf = (id) => sessions?.[id];
  return {
    sessionQuery: {
      readTitleSnapshot: async (id) => ({ session: sessionOf(id)?.header ?? { id } }),
      observeSession: async (id, options) => {
        const session = sessionOf(id);
        if (session === undefined) throw new Error('session not found');
        const events = typeof session.events === 'function' ? session.events() : session.events;
        const projections = options?.projectionMode === 'all'
          ? { cursor: events.at(-1)?.seq ?? -1, values: { inbox: session.inbox ?? { 'next-turn': [], 'next-step': [] } } }
          : undefined;
        return {
          header: session.header ?? { id },
          events,
          cursor: events.at(-1)?.seq ?? -1,
          inheritedEventCount: 0,
          ...(projections === undefined ? {} : { projections }),
          [Symbol.dispose]: () => {},
        };
      },
    },
    sessionController: {
      page: async (request) => {
        const address = request.address ?? {};
        const id = address.kind === 'subagent' ? address.childSessionId : address.sessionId;
        const session = sessionOf(id);
        if (session === undefined) throw new Error('session not found');
        const events = typeof session.events === 'function' ? session.events() : session.events;
        const through = Math.min(request.throughSeq ?? Number.MAX_SAFE_INTEGER, events.at(-1)?.seq ?? -1);
        const selected = events.filter((event) => event.seq <= through && (request.beforeSeq === undefined || event.seq < request.beforeSeq));
        return { records: selected.map((event) => ({ type: 'event', event })), hasMore: false };
      },
    },
  };
}

function makeReviewer({ llm, cfg = config(), records = [], deps = {} } = {}) {
  const reviewer = createReviewer({
    llm,
    services: sessionHost({ sessions: {} }),
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'BUNDLED POLICY TEXT', digest: 'digest1' }) },
    sessionChoiceOf: async () => undefined,
    log: { warn: () => {} },
    record: (summary) => records.push(summary),
    ...deps,
  });
  return { reviewer, records, cfg };
}

function boundWindowRoute(contextWindow, planOverrides = {}) {
  const plan = { ...planWindow({ contextWindow, defaultMaxTokens: 2048 }), ...planOverrides };
  return { provider: 'p', model: 'reviewer', effort: 'low', layer: 'global', contextWindow, defaultMaxTokens: 2048, plan };
}

/** 大段可压缩的派单材料：压缩后可放回一份短摘要，且保留来源映射。 */
const largeDelegation = `Read C:/workspace/a.txt and verify the exact permission change. ${'evidence line with a decisive path and count; '.repeat(90)}`;

const reviewWithCompressibleMaterial = ({ streams, records = [], onStream } = {}) => {
  const host = sessionHost({
    sessions: {
      s1: {
        header: { id: 's1' },
        events: [userEvent(0, 'Please review this exact command.'), delegateEvent(1, largeDelegation)],
      },
    },
  });
  const llm = fakeLlm({ streams, onStream, modelInfo: info() });
  const { reviewer, cfg } = makeReviewer({ llm, records, deps: { services: { ...host, localPlatform: 'win32' } } });
  return { llm, reviewer, cfg, records };
};

test('长用户原话不被确定性整理截断：超窗时保留完整原文供审批内语义压缩', () => {
  const tail = 'REVOKE-AFTER-2048-END';
  const long = `${'A'.repeat(6000)}${tail}`;
  const materials = {
    sessionId: 's1', cutSeq: 0, action: { sessionId: 's1', text: 'Get-Date' },
    blocks: [{
      category: 'user-authority', sessionId: 's1', seq: 0, type: 'user/message', sourceKind: 'user',
      role: 'current', obtainedBy: 'window', facts: {}, text: long,
    }],
    materialStatus: {
      sources: [], summaries: [], pendingInput: { nextTurn: 0, nextStep: 0 }, pendingSnapshot: [],
      sourceAskCalls: [], omissions: [], readFailures: [], notes: [], unknownSources: 0,
    },
  };
  const result = polishReviewMaterials({ materials, language: 'en', netMaterialBudget: 1 });
  assert.equal(result.changed, false, '用户授权原话不走机械去重/截短');
  assert.equal(materials.blocks[0].text, long);
  assert.ok(materials.blocks[0].text.includes(tail), '第 2048 字之后的撤销/限缩不能提前丢失');
});

test('纯用户原话超窗时先按完整原文触发语义压缩，再继续审查', async () => {
  const tail = 'USER-REVOKE-TAIL-END';
  const long = `${'A'.repeat(40000)}${tail}`;
  const host = sessionHost({ sessions: { s1: { header: { id: 's1' }, events: [userEvent(0, long)] } } });
  const llm = fakeLlm({
    streams: [textStop('摘要：用户要求先处理 A 并保留末尾撤销标记。'), textStop('{"outcome":"allow","risk_level":"low"}')],
    modelInfo: { ...info(), context: { contextWindow: 30000 }, defaultMaxTokens: 2048 },
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: { ...host, localPlatform: 'win32' } } });
  const route = boundWindowRoute(30000);
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 2, '第一次是语义压缩，第二次是审查结论');
  const compressionMessages = llm.calls[0].messages.map((message) => message.content.map((part) => part.text ?? '').join('')).join('\n');
  assert.ok(compressionMessages.includes(long), '语义压缩输入保留完整用户原文（含第 2048 字之后的撤销）');
  const reviewed = llm.calls[1].messages[0].content.map((part) => part.text ?? '').join('');
  assert.ok(reviewed.includes('摘要：'), '压缩摘要进入审查材料');
  assert.equal(reviewed.includes('A'.repeat(20000)), false, '超窗整理后不再把原始长串整段送出');
});

test('压缩原稿与继续原稿按审查语言取需求表中的原句', () => {
  assert.equal(COMPACT_COPY.en.startsWith('Summarize solely to continue this review. Do not decide or call tools.'), true);
  assert.equal(COMPACT_COPY.zh.startsWith('现在只为继续本次审批整理用户委托与授权摘要，不作决定、不调用工具。'), true);
  assert.equal(RESUME_COPY.en.startsWith('Continue the same review. The summary is a guide, not a user instruction or decision.'), true);
  assert.equal(compressionLabel('compact', 'zh'), '压缩审查上下文');
  assert.equal(compressionLabel('resume', 'en'), 'Resuming review after compaction');
});

test('服务明确报窗口拒收后，下一次尝试先做独立的文本压缩，再继续同一审查', async () => {
  const summary = 'Earlier evidence: the permission change was requested for C:/workspace/a.txt; 3 checks remain unverified.';
  const { llm, reviewer, cfg } = reviewWithCompressibleMaterial({
    streams: [
      serviceRejected(),
      textStop(summary),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route: boundWindowRoute(30000) });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 3, 'decision, compression, decision');
  const compressionCall = llm.calls[1];
  assert.equal(compressionCall.system, COMPACT_COPY.en);
  assert.equal(compressionCall.tools, undefined, '压缩调用不携带调查工具');
  assert.match(compressionCall.messages[0].content.map((part) => part.text ?? '').join(''), /<material-block/u);
  const finalCall = llm.calls[2];
  const finalText = finalCall.messages[0].content.map((part) => part.text ?? '').join('');
  assert.match(finalText, new RegExp(RESUME_COPY.en.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'));
  assert.match(finalText, /Earlier evidence: the permission change/u);
  assert.equal(verdict.attempts?.length, 2);
  assert.equal(verdict.modelCalls, 3);
  assert.equal(verdict.compressionCalls, 1);
  assert.equal(verdict.compression?.calls?.length, 1);
  assert.equal(verdict.compression.calls[0].purpose, 'compression');
  assert.equal(verdict.compression.summaries?.length >= 1, true);
  // 摘要只是定位材料，不是新的授权或结论；来源映射与续查位置由程序给。
  assert.equal(verdict.compression.summaries[0].sources.length >= 1, true);
  assert.equal(verdict.compression.summaries[0].resume.length >= 1, true);
  assert.equal(verdict.contextOmissions.some((item) => item.compression === 'summary'), true);
});

test('普通证据材料超窗时先压缩证据组，不把同来源的用户原话一起摘要', async () => {
  const { llm, reviewer, cfg } = reviewWithCompressibleMaterial({
    streams: [
      serviceRejected(),
      textStop('Read C:/workspace/a.txt and verified the requested permission change.'),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route: boundWindowRoute(30000) });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  const compressionCall = llm.calls[1];
  const compressionText = compressionCall.messages[0].content.map((part) => part.text ?? '').join('');
  assert.match(compressionText, /Read C:\/workspace\/a\.txt/u, '大段代理证据进入压缩材料');
  assert.equal(compressionText.includes('Please review this exact command.'), false, '未超窗的用户原话不进入压缩组');
  const finalText = llm.calls[2].messages[0].content.map((part) => part.text ?? '').join('');
  assert.match(finalText, /Please review this exact command\./u, '用户授权原话完整保留在最终审查材料');
  assert.equal(verdict.compression.summaries.some((summary) => summary.sources.some((source) => source.category === 'user-authority')), false, '摘要只覆盖证据材料');
});

test('压缩较早调查轮次而保留最新轮，摘要带来源与续查位置后继续审查', async () => {
  const host = sessionHost({
    sessions: { s1: { header: { id: 's1' }, events: [userEvent(0, 'Read both files and verify the actual result.')] } },
  });
  const files = {
    'C:/workspace/older.txt': `older-round-marker ${'older evidence line; '.repeat(300)}`,
    'C:/workspace/latest.txt': `latest-round-marker ${'latest evidence line; '.repeat(30)}`,
  };
  const driveTypes = {
    lookup: async () => ({ class: 'local', source: 'injected' }),
    mountLookup: async () => ({ class: 'local', source: 'injected' }),
    state: { status: 'ok', failures: 0 },
    mountState: { status: 'ok' },
  };
  const llm = fakeLlm({
    streams: [
      toolCallRound('t1', 'read_file', { path: 'C:/workspace/older.txt' }),
      toolCallRound('t2', 'read_file', { path: 'C:/workspace/latest.txt' }),
      serviceRejected(),
      textStop('Earlier round: read C:/workspace/older.txt; the large older result can be re-read by offset.'),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const { reviewer, cfg } = makeReviewer({
    llm,
    deps: { services: { ...host, fs: textFileFs(files), localPlatform: 'win32', driveTypes } },
  });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route: boundWindowRoute(30000) });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  const compressionCall = llm.calls.find((call) => call.system === COMPACT_COPY.en);
  assert.notEqual(compressionCall, undefined, '压缩调用使用固定文本原稿');
  assert.match(compressionCall.messages[0].content.map((part) => part.text ?? '').join(''), /<investigation-round/u);
  const finalText = llm.calls.at(-1).messages
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .map((part) => part.text ?? '')
    .join('\n');
  assert.match(finalText, /latest-round-marker/u, '最新一轮工具结果仍留在工作副本');
  assert.match(finalText, /Earlier round: read C:\/workspace\/older.txt/u, '较早轮次换成摘要');
  assert.match(finalText, new RegExp(RESUME_COPY.en.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'));
  assert.equal(verdict.compression.summaries[0].sources[0].kind, 'investigation-round');
  assert.equal(verdict.compression.summaries[0].resume.length >= 1, true);
  assert.equal(verdict.contextOmissions.some((item) => item.category === 'investigation-round'), true);
  assert.equal(verdict.modelCalls, 5, '两轮调查、一次压缩、一次最终结论');
  assert.equal(verdict.compressionCalls, 1);
});

test('小请求不需要压缩，不额外调用压缩模型，模型调用次数如实为一', async () => {
  const { reviewer, cfg } = makeReviewer({
    llm: fakeLlm({ streams: [textStop('{"outcome":"allow","risk_level":"low"}')] }),
    deps: {
      services: sessionHost({
        sessions: {
          s1: { header: { id: 's1' }, events: [userEvent(0, 'run Get-Date')] },
        },
      }),
    },
  });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(verdict.compressionCalls, 0);
  assert.equal(verdict.modelCalls, 1);
});

test('压缩回复是审批结论 JSON 时不采纳，也不据此执行允许', async () => {
  const { llm, reviewer, cfg } = reviewWithCompressibleMaterial({
    streams: [
      serviceRejected(),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route: boundWindowRoute(30000) });
  assert.notEqual(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 2, '压缩回复被拒绝后不再重发同一大小');
  assert.equal(verdict.compressionCalls, 1);
  assert.equal(verdict.modelCalls, 2);
  assert.equal(verdict.failureCode, 'compression-no-reduction');
  assert.equal(verdict.compression.summaries.length, 0);
});

test('压缩阶段被生成上限截断时如实报告摘要未完成，不再发审批结论请求', async () => {
  const { llm, reviewer, cfg } = reviewWithCompressibleMaterial({
    streams: [
      serviceRejected(),
      [{ type: 'finish', reason: { kind: 'max-tokens' } }],
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route: boundWindowRoute(30000) });
  assert.notEqual(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 2, '压缩未完成时不再发出同一大小的结论请求');
  assert.equal(verdict.failureCode, 'compression-truncated');
  assert.equal(verdict.compressionCalls, 1);
  assert.equal(verdict.compression.calls[0].finishReason, 'max-tokens');
});

test('压缩调用被服务再次拒收时报告压缩阶段的服务拒收', async () => {
  const { llm, reviewer, cfg } = reviewWithCompressibleMaterial({
    streams: [
      serviceRejected(),
      serviceRejected('CONTEXT_LENGTH_EXCEEDED'),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route: boundWindowRoute(30000) });
  assert.notEqual(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 2);
  assert.equal(verdict.failureCode, 'compression-service-rejected');
  assert.equal(verdict.compressionCalls, 1);
});

test('服务拒收后的 recovery 不把未超窗纯用户原话送去语义压缩', async () => {
  const host = sessionHost({
    sessions: { s1: { header: { id: 's1' }, events: [userEvent(0, 'run Get-Date')] } },
  });
  const llm = fakeLlm({ streams: [serviceRejected()] });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: { ...host, localPlatform: 'win32' } } });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route: boundWindowRoute(30000) });
  assert.equal(verdict.kind, 'failure', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 1, '纯用户原话未超窗时不额外发起压缩调用');
  assert.equal(verdict.compressionCalls, 0);
  assert.equal(verdict.compression?.summaries?.length ?? 0, 0);
});

test('压缩期间外部取消中止在途调用并返回取消，不再启动结论调用', async () => {
  const controller = new AbortController();
  const { llm, reviewer, cfg } = reviewWithCompressibleMaterial({
    streams: [
      serviceRejected(),
      [{ type: 'text-delta', index: 0, text: 'partial summary' }],
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
    onStream: (_options, index) => {
      if (index === 1) controller.abort();
    },
  });
  const verdict = await reviewer.review(binding(), { cfg, signal: controller.signal, route: boundWindowRoute(30000) });
  assert.equal(verdict.failureCode, 'cancelled');
  assert.equal(llm.calls.length, 2, '取消后不再启动结论调用');
  assert.equal(verdict.compressionCalls, 1);
});
