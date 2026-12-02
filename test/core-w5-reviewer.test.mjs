import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { continueFromOf, createReviewer, investigationEntryOf, unverifiedFactsOf } from '../lib/core/reviewer.js';
import { estimateTokens, planWindow } from '../lib/core/context-assembly.js';
import { createModelLimiter } from '../lib/core/review-model.js';
import { createSessionReader } from '../lib/core/session-read.js';
import { FS_TOOL_DEFINITIONS } from '../lib/core/fs-tools.js';
import { HISTORY_TOOL_DEFINITIONS } from '../lib/core/history-tools.js';
import { ACTION_TOOL_DEFINITIONS, toolSchemaOf } from '../lib/core/review-tools.js';
import { realFs } from './helpers/core-fs.mjs';
import { withoutUncaught } from './helpers/core-ctx.mjs';
import { withBoundedWait } from './helpers/bounded-wait.mjs';

const baseReviewer = {
  model: 'p/reviewer',
  parentModelRules: [],
  byParentModel: {},
  timeoutMs: 10000,
  maxTokens: 0,
  temperature: undefined,
  interpreterHints: false,
};

function config(overrides = {}) {
  return {
    language: { agent: 'en', ...(overrides.language ?? {}) },
    reviewer: { ...baseReviewer, ...(overrides.reviewer ?? {}) },
    concurrency: { models: [], ...(overrides.concurrency ?? {}) },
    ...(overrides.ui === undefined ? {} : { ui: overrides.ui }),
    ...(overrides.audit === undefined ? {} : { audit: overrides.audit }),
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
  context: { contextWindow: 100000 },
  defaultMaxTokens: 2048,
  reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
});

function fakeLlm({ streams = [], modelInfo = info(), providers = [{ id: 'p' }], onStream } = {}) {
  const calls = [];
  let index = 0;
  return {
    calls,
    listProviders: () => providers,
    async resolveModelInfo(provider, model) {
      // `modelInfo` 可按 provider/model 给出不同目录结果（或抛错模拟目录解析失败）。
      const base = typeof modelInfo === 'function' ? await modelInfo(provider, model) : modelInfo;
      return { ...base, provider, id: model };
    },
    stream(options) {
      calls.push(options);
      onStream?.(options);
      const next = streams[index];
      index += 1;
      if (next === undefined) throw new Error('test ran out of streams');
      return typeof next === 'function' ? next(options) : chunked(next);
    },
  };
}

function services() {
  const events = [];
  return {
    sessionQuery: {
      // 投影与窗口来自同一次观察：inbox 为空表示没有待处理输入。
      observeSession: async (id, options) => ({
        header: { id },
        events: [],
        cursor: -1,
        ...(options?.projectionMode === 'all' ? { projections: { cursor: -1, values: { inbox: { 'next-turn': [], 'next-step': [] } } } } : {}),
      }),
    },
    sessionController: {
      page: async () => ({ records: events, hasMore: false }),
    },
  };
}

/** 合成 user/message（data 本身是消息体）。 */
const userEvent = (seq, text, source = { kind: 'user', rpcId: `r${seq}` }) => ({ type: 'user/message', seq, time: seq, surfaceOp: 'append', data: { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source } });
const delegateEvent = (seq, text, senderSessionId) => userEvent(seq, text, { kind: 'agent-message', senderSessionId, form: 'relay' });

/** 合成会话宿主：page 返回切点内全部事件（测试规模小，不做翻页），observe 带 inbox 投影。 */
function sessionHost({ sessions, failObserve = new Set() } = {}) {
  const log = { observe: 0, page: 0 };
  const sessionOf = (id) => sessions?.[id];
  const sessionQuery = {
    readTitleSnapshot: async (id) => ({ session: sessionOf(id)?.header ?? { id } }),
    observeSession: async (id, options) => {
      log.observe += 1;
      if (failObserve.has(id)) throw new Error(`session ${id} unreadable`);
      const session = sessionOf(id);
      if (session === undefined) throw new Error('session not found');
      const events = typeof session.events === 'function' ? session.events() : session.events;
      const projections = options?.projectionMode === 'all'
        ? {
            cursor: events.at(-1)?.seq ?? -1,
            values: {
              inbox: session.inbox ?? { 'next-turn': [], 'next-step': [] },
              ...(session.userQuestions === undefined ? {} : { userQuestions: session.userQuestions }),
            },
          }
        : undefined;
      return { header: session.header ?? { id }, events, cursor: events.at(-1)?.seq ?? -1, inheritedEventCount: 0, ...(projections === undefined ? {} : { projections }), [Symbol.dispose]: () => {} };
    },
  };
  const sessionController = {
    page: async (request) => {
      log.page += 1;
      // 委派子会话的生产地址是 durable `{kind:'subagent', childSessionId}`；按 sessionId 取会取错/取空，
      // 使“根撤销触发重判”的用例被 current 不可读污染（ISS-587 复核）。
      const address = request.address ?? {};
      const id = address.kind === 'subagent' ? address.childSessionId : address.sessionId;
      const session = sessionOf(id);
      if (session === undefined) throw new Error('session not found');
      const events = typeof session.events === 'function' ? session.events() : session.events;
      const through = Math.min(request.throughSeq ?? Number.MAX_SAFE_INTEGER, events.at(-1)?.seq ?? -1);
      const selected = events.filter((event) => event.seq <= through && (request.beforeSeq === undefined || event.seq < request.beforeSeq));
      return { records: selected.map((event) => ({ type: 'event', event })), hasMore: false };
    },
  };
  return { sessionQuery, sessionController, log };
}

const queuedMessage = (id, text, source = { kind: 'user', rpcId: 'rq' }) => ({ id, role: 'user', content: [{ type: 'text', text }], source });

const textStop = (text) => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text },
  { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
  { type: 'finish', reason: { kind: 'stop' } },
];

function makeReviewer({ llm, cfg = config(), records = [], deps = {} } = {}) {
  const reviewer = createReviewer({
    llm,
    services: services(),
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'BUNDLED POLICY TEXT', digest: 'digest1' }) },
    sessionChoiceOf: async () => undefined,
    log: { warn: () => {} },
    record: (summary) => records.push(summary),
    ...deps,
  });
  return { reviewer, records, cfg };
}

test('审查器：最小允许结论、独立调用参数与记录回调', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const { reviewer, records, cfg } = makeReviewer({ llm });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.match(verdict.reason, /risk, authorization, and rationale not provided/u);
  assert.equal(verdict.risk, undefined);
  assert.equal(llm.calls.length, 1);
  const options = llm.calls[0];
  assert.equal(options.provider, 'p');
  assert.equal(options.model, 'reviewer');
  assert.equal(options.sessionId, undefined, '审查调用不写执行会话');
  assert.equal(options.reasoningEffort, 'low', '未指定时支持 low 就用 low');
  assert.equal('temperature' in options, false, '未指定温度不传');
  assert.equal('maxTokens' in options, false, 'maxTokens=0 不传');
  assert.equal(options.tools.length, 9);
  assert.deepEqual(options.tools.map((tool) => tool.name), ['read_file', 'file_info', 'list_dir', 'search_files', 'find_files', 'process_list', 'history_search', 'history_page', 'action_arguments'], 'D4：进程只读视图计入；ISS-625 后不再向模型列出 Git 查询，动作参数读取入口仍在末位');
  assert.ok(options.system.includes('# Output contract'));
  assert.ok(options.system.includes('BUNDLED POLICY TEXT'));
  assert.ok(options.messages[0].content[0].text.includes('<action'));
  assert.ok(options.messages[0].content[0].text.includes('Get-Date'));
  assert.equal(records.length, 1);
  assert.equal(records[0].kind, 'model-allow');
  assert.equal(records[0].route.layer, 'global');
  assert.deepEqual(verdict.usage, { inputTokens: 10, outputTokens: 2, totalTokens: 12 });
  assert.equal(verdict.attempts.length, 1);
});

test('审查器经 ctx.onStage 上报真实阶段：材料装配→模型审查（装配耗时不并入审查）', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const { reviewer, cfg } = makeReviewer({ llm });
  const stages = [];
  const verdict = await reviewer.review(binding(), {
    cfg,
    signal: new AbortController().signal,
    onStage: (stage) => stages.push(stage),
  });
  assert.equal(verdict.kind, 'model-allow');
  assert.deepEqual(stages.slice(0, 2), ['assembling', 'reviewing'], '装配在取得运行位后上报，首次模型请求前才进入 reviewing');
  assert.ok(stages.every((stage) => ['assembling', 'reviewing', 'rechecking'].includes(stage)), '变化复核阶段是闭集内的真实阶段');
});

test('审查器：结论来源、上下文摘要、finish 与 capture=full 四段随结果返回', async () => {
  const stream = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'safe read-only command' },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: '{"outcome":"allow","risk_level":"low","user_authorization":"medium","rationale":"read only"}' },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
  const llm = fakeLlm({ streams: [stream] });
  const cfg = config({ ui: { trace: { capture: 'full' } }, audit: { includePrompt: true, includeRaw: true } });
  const { reviewer } = makeReviewer({ llm, cfg });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(verdict.riskSource, 'model');
  assert.equal(verdict.authorizationSource, 'model');
  assert.equal(verdict.rationaleSource, 'model');
  assert.equal(verdict.rationale, 'read only');
  assert.equal(verdict.risk, 'low');
  assert.equal(verdict.authorization, 'medium');
  assert.equal(verdict.attempts.length, 1, '逐次尝试明细仍保留');
  assert.equal(verdict.finishReason, 'stop');
  assert.equal(verdict.truncated, false);
  assert.ok(Array.isArray(verdict.contextSources), '上下文来源随结果返回');
  assert.ok(Array.isArray(verdict.contextOmissions), '上下文省略随结果返回');
  assert.equal(typeof verdict.pendingInputs, 'object');
  assert.equal(typeof verdict.investigation, 'object');
  assert.match(verdict.prompt, /# Output contract/u);
  assert.match(verdict.input, /Get-Date/u);
  assert.equal(verdict.reasoning, 'safe read-only command');
  assert.match(verdict.output, /"outcome":"allow"/u);
});

test('审查器：允许前变化复核进入 rechecking 并在剩余尝试内重建材料重判', async () => {
  const visible = [{ seq: 1, type: 'user/message', time: 1, surfaceOp: 'append', data: { message: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'initial request' }], source: { kind: 'user', rpcId: 'r1' } } } }];
  const page = async () => ({
    records: visible.map((event) => ({ type: 'event', event })),
    hasMore: false,
  });
  const changeServices = {
    sessionQuery: {
      observeSession: async () => ({ header: { id: 's1' }, events: visible, cursor: visible.at(-1).seq }),
      readTitleSnapshot: async () => ({ session: { id: 's1' } }),
    },
    sessionController: { page },
  };
  const stages = [];
  let streams = 0;
  const llm = fakeLlm({
    streams: [
      () => {
        visible.push({ seq: 2, type: 'user/message', time: 2, surfaceOp: 'append', data: { message: { id: 'm2', role: 'user', content: [{ type: 'text', text: 'revoke the action' }], source: { kind: 'user', rpcId: 'r2' } } } });
        return chunked(textStop('{"outcome":"allow","rationale":"first pass"}'));
      },
      () => chunked(textStop('{"outcome":"allow","rationale":"after recheck"}')),
    ],
    onStream: () => { streams += 1; },
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: changeServices } });
  const verdict = await reviewer.review(binding(), {
    cfg,
    signal: new AbortController().signal,
    onStage: (stage) => stages.push(stage),
  });
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(streams, 2, '变化后必须在剩余尝试内重新判断');
  assert.ok(stages.includes('rechecking'), '进入 rechecking 阶段');
  assert.equal(verdict.attempts.length, 2);
  // 撤销仍在重新装配的窗口内：窗口块注明是复核检出并受保护，不重复成块；记录并入块数。
  const second = llm.calls[1].messages[0].content[0].text;
  assert.match(second, /<user-authority session="s1" seq="2"[^>]*obtained-by="window">\n<!-- 复核检出的相关变化 -->\nrevoke the action\n<\/user-authority>/u);
  assert.equal(second.match(/seq="2"/gu)?.length, 1, '同一条撤销只出现一个块');
  assert.equal(verdict.recheck.carried, 1);
});

test('审查器：复核页游标在审查期间推进时重新读取当前切点并允许，不把竞争判成失败', async () => {
  const events = [{ seq: 1, type: 'user/message', time: 1, surfaceOp: 'append', data: { message: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'initial request' }], source: { kind: 'user', rpcId: 'r1' } } } }];
  let latest = 1;
  const page = async ({ throughSeq }) => {
    if (throughSeq !== Number.MAX_SAFE_INTEGER && throughSeq < latest) {
      throw new Error(`session page through seq ${throughSeq} is past cursor ${latest}`);
    }
    const selected = events.filter((event) => event.seq <= Math.min(throughSeq, latest));
    return { records: selected.map((event) => ({ type: 'event', event })), hasMore: false };
  };
  const changingServices = {
    sessionQuery: {
      observeSession: async () => ({ header: { id: 's1' }, events, cursor: latest }),
      readTitleSnapshot: async () => ({ session: { id: 's1' } }),
    },
    sessionController: { page },
  };
  const llm = fakeLlm({
    streams: [
      () => {
        latest = 2;
        events.push({ seq: 2, type: 'assistant/message', time: 2, surfaceOp: 'append', data: { message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'late output' }], source: { kind: 'model', provider: 'p', model: 'm' } }, stream: [], usage: { inputTokens: 1, outputTokens: 1 } } });
        return chunked(textStop('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"read-only"}'));
      },
    ],
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: changingServices } });
  const stages = [];
  const verdict = await reviewer.review(binding({ requester: { session: { id: 's1', seq: 2, header: { id: 's1' } }, inbox: { nextTurn: [], nextStep: [] } } }), {
    cfg,
    signal: new AbortController().signal,
    onStage: (stage) => stages.push(stage),
  });
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(llm.calls.length, 1, '游标竞争不增加模型尝试');
  assert.ok(stages.includes('rechecking'));
  assert.equal(verdict.recheck.incomplete, false);
  assert.equal(verdict.recheck.changed, false, '迟到的助手输出不是相关变化');
});

test('审查器：外层文字包裹的拒绝结论与两语理由', async () => {
  const llm = fakeLlm({
    streams: [textStop('Here is my decision:\n```json\n{"outcome":"deny","risk_level":"high","user_authorization":"low","rationale":"irreversible"}\n```')],
  });
  const { reviewer } = makeReviewer({ llm, cfg: config({ language: { agent: 'zh' } }) });
  const verdict = await reviewer.review(binding(), { cfg: config({ language: { agent: 'zh' } }), signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-deny');
  assert.equal(verdict.risk, 'high');
  assert.equal(verdict.authorization, 'low');
  assert.match(verdict.reason, /风险 high；授权 low；理由：irreversible/u);
  assert.ok(llm.calls[0].system.includes('角色与目标'));
});

test('ISS-513：发给模型的工具说明按当次审查语言选——中文审查的 tools schema 用中文描述与参数说明，没有中文说明的项回退英文；英文审查为英文原文且不外泄 descriptionZh', async () => {
  const readFile = FS_TOOL_DEFINITIONS.find((definition) => definition.name === 'read_file');
  const actionArguments = ACTION_TOOL_DEFINITIONS[0];
  const zhLlm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const zhRun = makeReviewer({ llm: zhLlm, cfg: config({ language: { agent: 'zh' } }) });
  await zhRun.reviewer.review(binding(), { cfg: config({ language: { agent: 'zh' } }), signal: new AbortController().signal });
  const zhTools = Object.fromEntries(zhLlm.calls[0].tools.map((tool) => [tool.name, tool]));
  assert.match(zhTools.read_file.description, /读取一个 UTF-8 文本文件或其中的字节窗口/u, 'read_file 描述为中文');
  assert.equal(zhTools.read_file.description, readFile.descriptionZh);
  assert.equal(zhTools.read_file.parameters.properties.offset.description, readFile.parameters.properties.offset.descriptionZh, '参数说明为中文');
  assert.equal(zhTools.read_file.parameters.properties.maxBytes.maximum, readFile.parameters.properties.maxBytes.maximum, '约束不翻译、不改变');
  assert.deepEqual(Object.keys(zhTools.read_file.parameters.properties), Object.keys(readFile.parameters.properties), '参数名与顺序不变');
  assert.equal(zhTools.action_arguments.description, actionArguments.descriptionZh, 'action_arguments 描述为中文');
  assert.equal(JSON.stringify(zhLlm.calls[0].tools).includes('descriptionZh'), false, 'schema 不外泄 descriptionZh 字段');
  // 没有中文说明的工具或参数回退英文原文：描述不丢，正式名称不变。
  const fallback = toolSchemaOf('zh', { name: 'x', description: 'en only', parameters: { type: 'object', properties: { a: { type: 'string', description: 'en param' }, b: { type: 'string', description: 'en b', descriptionZh: '中文 b' } }, required: ['a'], additionalProperties: false } });
  assert.deepEqual(fallback, { name: 'x', description: 'en only', parameters: { type: 'object', properties: { a: { type: 'string', description: 'en param' }, b: { type: 'string', description: '中文 b' } }, required: ['a'], additionalProperties: false } });
  const enLlm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const enRun = makeReviewer({ llm: enLlm });
  await enRun.reviewer.review(binding(), { cfg: enRun.cfg, signal: new AbortController().signal });
  const enTools = Object.fromEntries(enLlm.calls[0].tools.map((tool) => [tool.name, tool]));
  assert.equal(enTools.read_file.description, readFile.description, '英文审查用英文描述');
  assert.equal(enTools.read_file.parameters.properties.path.description, readFile.parameters.properties.path.description);
  assert.equal(enTools.action_arguments.description, actionArguments.description);
  assert.doesNotMatch(enTools.read_file.description + enTools.action_arguments.description, /[\u3400-\u9fff]/u, '英文审查的工具说明不含中文');
  assert.equal(JSON.stringify(enLlm.calls[0].tools).includes('descriptionZh'), false);
  assert.deepEqual(enLlm.calls[0].tools.map((tool) => tool.name), zhLlm.calls[0].tools.map((tool) => tool.name), '两种语言的工具清单相同');
});

test('ISS-513：history_search／history_page 的工具说明按当次审查语言选——中文审查用 descriptionZh（含参数说明），英文审查用英文原文，两语的结构化约束一致', async () => {
  const zhLlm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const zhRun = makeReviewer({ llm: zhLlm, cfg: config({ language: { agent: 'zh' } }) });
  await zhRun.reviewer.review(binding(), { cfg: config({ language: { agent: 'zh' } }), signal: new AbortController().signal });
  const zhTools = Object.fromEntries(zhLlm.calls[0].tools.map((tool) => [tool.name, tool]));
  const enLlm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const enRun = makeReviewer({ llm: enLlm });
  await enRun.reviewer.review(binding(), { cfg: enRun.cfg, signal: new AbortController().signal });
  const enTools = Object.fromEntries(enLlm.calls[0].tools.map((tool) => [tool.name, tool]));
  const zhText = /[\u3400-\u9fff]/u;
  // 去掉两语说明后的结构：工具名、参数名与顺序、类型、必填、enum 与数值约束都须原样送达，不随语言改变。
  const structureOf = (tool) => {
    const { description, descriptionZh, parameters, ...rest } = tool;
    const properties = Object.fromEntries(Object.entries(parameters.properties).map(([name, property]) => {
      const { description: text, descriptionZh: textZh, ...schema } = property;
      return [name, schema];
    }));
    return { ...rest, parameters: { ...parameters, properties } };
  };
  for (const definition of HISTORY_TOOL_DEFINITIONS) {
    const { name } = definition;
    const zh = zhTools[name];
    const en = enTools[name];
    assert.match(zh.description, zhText, `${name}：中文审查的工具说明为中文`);
    assert.equal(zh.description, definition.descriptionZh, `${name}：中文审查用 descriptionZh`);
    assert.equal(en.description, definition.description, `${name}：英文审查用英文原文`);
    assert.doesNotMatch(en.description, zhText, `${name}：英文审查的工具说明不含中文`);
    assert.deepEqual(Object.keys(zh.parameters.properties), Object.keys(definition.parameters.properties), `${name}：参数名与顺序不变`);
    for (const [param, property] of Object.entries(definition.parameters.properties)) {
      assert.match(zh.parameters.properties[param].description, zhText, `${name}.${param}：中文审查的参数说明为中文`);
      assert.equal(zh.parameters.properties[param].description, property.descriptionZh, `${name}.${param}：中文审查用 descriptionZh`);
      assert.equal(en.parameters.properties[param].description, property.description, `${name}.${param}：英文审查用英文原文`);
    }
    assert.deepEqual(structureOf(zh), structureOf(definition), `${name}：中文审查送达的结构化约束（必填、类型、enum、数值范围）与定义一致`);
    assert.deepEqual(structureOf(en), structureOf(definition), `${name}：英文审查送达的结构化约束与中文审查一致`);
  }
  assert.equal(JSON.stringify(zhLlm.calls[0].tools).includes('descriptionZh'), false, 'schema 不外泄 descriptionZh 字段');
  assert.equal(JSON.stringify(enLlm.calls[0].tools).includes('descriptionZh'), false);
});

test('审查器：解析失败与一致性无效不擅自增加尝试，按 parse-invalid 结束', async () => {
  const llm = fakeLlm({ streams: [textStop('not json'), textStop('{"outcome":"allow"}')] });
  const { reviewer, cfg } = makeReviewer({ llm });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'failure');
  assert.equal(verdict.failureCode, 'parse-invalid');
  assert.equal(llm.calls.length, 1, '解析失败不消耗第二次尝试');
  assert.equal(verdict.attempts.length, 1);

  const inconsistent = fakeLlm({ streams: [textStop('{"outcome":"allow","risk_level":"critical","user_authorization":"low","rationale":"bad"}')] });
  const second = makeReviewer({ llm: inconsistent });
  const failure = await second.reviewer.review(binding(), { cfg: second.cfg, signal: new AbortController().signal });
  assert.equal(failure.kind, 'failure');
  assert.equal(failure.failureCode, 'parse-invalid');
  assert.equal(inconsistent.calls.length, 1, '结论一致性无效不消耗第二次尝试');
});

test('审查器：瞬断重试使用同一路由；认证失败与截断不重试', async () => {
  const transient = fakeLlm({
    streams: [
      [{ type: 'finish', reason: { kind: 'error', failure: { code: 'NETWORK_ERROR', message: 'reset' } } }],
      textStop('{"outcome":"allow"}'),
    ],
  });
  const retried = makeReviewer({ llm: transient });
  const verdict = await retried.reviewer.review(binding(), { cfg: retried.cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(transient.calls.length, 2);
  assert.equal(transient.calls[0].provider, transient.calls[1].provider);
  assert.equal(transient.calls[0].model, transient.calls[1].model);

  const auth = fakeLlm({ streams: [[{ type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', status: 401 } } }]] });
  const authReview = makeReviewer({ llm: auth });
  const authFailure = await authReview.reviewer.review(binding(), { cfg: authReview.cfg, signal: new AbortController().signal });
  assert.equal(authFailure.kind, 'failure');
  assert.equal(authFailure.failureCode, 'login-missing');
  assert.equal(auth.calls.length, 1, '认证失败不原样重送');

  const truncated = fakeLlm({ streams: [[{ type: 'finish', reason: { kind: 'max-tokens' } }]] });
  const truncReview = makeReviewer({ llm: truncated });
  const truncFailure = await truncReview.reviewer.review(binding(), { cfg: truncReview.cfg, signal: new AbortController().signal });
  assert.equal(truncFailure.failureCode, 'truncated');
  assert.equal(truncated.calls.length, 1);
});

test('审查器：空回复一次重试；缺终止段按流失败重试', async () => {
  const empty = fakeLlm({ streams: [[{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'finish', reason: { kind: 'stop' } }], textStop('{"outcome":"allow"}')] });
  const emptyReview = makeReviewer({ llm: empty });
  const emptyVerdict = await emptyReview.reviewer.review(binding(), { cfg: emptyReview.cfg, signal: new AbortController().signal });
  assert.equal(emptyVerdict.kind, 'model-allow');
  assert.equal(empty.calls.length, 2);

  const missing = fakeLlm({ streams: [[{ type: 'text-delta', index: 0, text: '{}' }], textStop('{"outcome":"allow"}')] });
  const missingReview = makeReviewer({ llm: missing });
  const missingVerdict = await missingReview.reviewer.review(binding(), { cfg: missingReview.cfg, signal: new AbortController().signal });
  assert.equal(missingVerdict.kind, 'model-allow');
  assert.equal(missing.calls.length, 2);
});

test('审查器：timeoutMs=0 立即超时且不发起模型尝试', async () => {
  const llm = fakeLlm({ streams: [] });
  const { reviewer } = makeReviewer({ llm, cfg: config({ reviewer: { timeoutMs: 0 } }) });
  const verdict = await reviewer.review(binding(), { cfg: config({ reviewer: { timeoutMs: 0 } }), signal: new AbortController().signal });
  assert.equal(verdict.kind, 'timeout');
  assert.equal(verdict.failureCode, 'timeout');
  assert.equal(verdict.finishReason, 'timeout', '真实 reviewer 超时也带记录停止原因');
  assert.equal(llm.calls.length, 0);
});

test('审查器：外部取消不变成拒绝', async () => {
  const llm = fakeLlm({ streams: [] });
  const { reviewer, cfg } = makeReviewer({ llm });
  const controller = new AbortController();
  controller.abort();
  const verdict = await reviewer.review(binding(), { cfg, signal: controller.signal });
  assert.equal(verdict.kind, 'failure');
  assert.equal(verdict.cancelled, true);
  assert.equal(verdict.failureCode, 'cancelled');
  assert.equal(verdict.finishReason, 'cancelled', '真实 reviewer 取消也带记录停止原因');
});

test('审查器：超时中止在途流并返回 timeout', async () => {
  const llm = fakeLlm({
    streams: [async function* (options) {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
    }],
  });
  const slowCfg = config({ reviewer: { timeoutMs: 40 } });
  const { reviewer } = makeReviewer({ llm, cfg: slowCfg });
  // 产品审查时限计时器是 unref；测试体持有有界 ref 计时器等待它，结算后立即释放。
  const verdict = await withBoundedWait(
    () => reviewer.review(binding(), { cfg: slowCfg, signal: new AbortController().signal }),
  );
  assert.equal(verdict.kind, 'timeout');
  assert.equal(verdict.timedOut, true);
  assert.equal(verdict.finishReason, 'timeout');
  assert.equal(llm.calls.length, 1);
});

test('审查器：工具轮回喂结果、能力标记 supported，工具失败按状态交模型', async () => {
  const llm = fakeLlm({
    streams: [
      [
        { type: 'tool-call-delta', index: 0, id: 't1', name: 'read_file', argumentsDelta: '{"path":"C:/workspace/a.txt"}' },
        { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ],
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const { reviewer, cfg, records } = makeReviewer({ llm, deps: { now: () => 1000 } });
  const verdict = await reviewer.review(binding({ startedAt: 1000 }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 2);
  const secondMessages = llm.calls[1].messages;
  assert.equal(secondMessages.at(-1).role, 'tool');
  assert.equal(secondMessages.at(-1).toolCallId, 't1');
  assert.equal(secondMessages.at(-1).isError, true);
  assert.match(secondMessages.at(-1).content[0].text, /Local file reading is unavailable/u);
  assert.equal(secondMessages.at(-2).role, 'assistant');
  assert.equal(verdict.tools.calls, 1, '工具调用计数进入记录');
  assert.deepEqual(verdict.investigation.tools, [{ name: 'read_file', status: 'error', code: 'FS_UNAVAILABLE' }], '调查工具名、状态与稳定错误码进入记录');
  assert.equal(verdict.investigation.calls, 1);
  assert.equal(verdict.investigation.failures, 1);
  assert.equal(verdict.toolMs, 0, '固定时钟下无实际调查耗时为 0 是合法情形');
  assert.equal(records[0].toolSupport, 'supported');
  assert.equal(reviewer.toolSupport.get('p', 'reviewer'), 'supported');
});

test('审查器：调查工具耗时按实际调用累计，注入延迟时为非零', async () => {
  const llm = fakeLlm({
    streams: [
      [
        { type: 'tool-call-delta', index: 0, id: 't-delayed', name: 'read_file', argumentsDelta: '{"path":"C:/workspace/slow.txt"}' },
        { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ],
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const delayedFs = {
    resolve: async (raw) => ({ displayPath: raw }),
    stat: async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      throw Object.assign(new Error('slow disk'), { code: 'EIO' });
    },
  };
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: { ...services(), fs: delayedFs } } });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.ok(verdict.toolMs >= 20, `实际工具耗时应有下限，得到 ${verdict.toolMs}`);
  assert.ok(verdict.toolMs < 1000, `实际工具耗时应有合理上界，得到 ${verdict.toolMs}`);
  assert.equal(verdict.investigation.calls, 1);
  assert.equal(verdict.investigation.tools[0].name, 'read_file');
});

// ── ISS-602：每轮模型调用的一行时间提示（需求 §6.4.6 copy-notify、design §6.4「每轮调用」） ──

/** 从一次实际模型请求里取出材料消息首行（时间提示所在行）。 */
const firstLineOf = (call) => call.messages[0].content.map((part) => part.text ?? '').join('').split('\n')[0];
/** 整条用户材料消息里出现的时间提示行数：中英两种句式都算。 */
const hintLineCount = (call) => call.messages[0].content.map((part) => part.text ?? '').join('')
  .split('\n').filter((line) => /^(本次自动审查：已用 \d+ 秒，剩余约 \d+ 秒，总时限 \d+ 秒。|This review: \d+ s elapsed, about \d+ s remaining, \d+ s total\.)$/u.test(line)).length;
/** 一次工具调用轮：返回 `read_file` 的 tool-calls 终止段。 */
const toolCallRound = (id, path) => [
  { type: 'tool-call-delta', index: 0, id, name: 'read_file', argumentsDelta: JSON.stringify({ path }) },
  { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
  { type: 'finish', reason: { kind: 'tool-calls' } },
];
const TIME_HINT_EN = /^This review: (\d+) s elapsed, about (\d+) s remaining, (\d+) s total\.$/u;
const TIME_HINT_ZH = /^本次自动审查：已用 (\d+) 秒，剩余约 (\d+) 秒，总时限 (\d+) 秒。$/u;
const hintSeconds = (line, pattern) => {
  const match = pattern.exec(line);
  return match === null ? undefined : { elapsed: Number(match[1]), remaining: Number(match[2]), total: Number(match[3]) };
};

test('ISS-602 审查器：首次调用的材料消息首行是当时的一行时间提示，正文紧随其后，只有一行', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow","risk_level":"low"}')] });
  // t0=1000，总时限 10000：在 4000 时发出首次请求 → 剩余 7000。
  const { reviewer, cfg, records } = makeReviewer({ llm, deps: { now: () => 4000 } });
  const verdict = await reviewer.review(binding({ startedAt: 1000 }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 1);
  assert.equal(firstLineOf(llm.calls[0]), 'This review: 3 s elapsed, about 7 s remaining, 10 s total.');
  assert.equal(hintLineCount(llm.calls[0]), 1, '一次请求只带一行时间提示');
  const text = llm.calls[0].messages[0].content[0].text;
  assert.ok(text.includes('This review: 3 s elapsed, about 7 s remaining, 10 s total.\n\n'), '提示独占首行，空行后接材料正文');
  assert.ok(text.includes('<action') && text.includes('Get-Date'), '材料正文原样保留在提示之后');
  assert.equal(text.startsWith('This review:'), true, '提示在首行');
  // 中文按同一读数取需求中文原句。
  const zhLlm = fakeLlm({ streams: [textStop('{"outcome":"allow","risk_level":"low"}')] });
  const zh = makeReviewer({ llm: zhLlm, cfg: config({ language: { agent: 'zh' } }), deps: { now: () => 4000 } });
  await zh.reviewer.review(binding({ startedAt: 1000 }), { cfg: zh.cfg, signal: new AbortController().signal });
  assert.equal(firstLineOf(zhLlm.calls[0]), '本次自动审查：已用 3 秒，剩余约 7 秒，总时限 10 秒。');
  assert.equal(hintLineCount(zhLlm.calls[0]), 1);
  // 提示只进入模型输入：结论、原因与记录回调里都没有它，不会成为人工卡片上的倒计时文字。
  assert.equal(JSON.stringify(verdict).includes('This review:'), false, '结论对象不带提示');
  assert.equal(JSON.stringify(verdict).includes('本次自动审查'), false);
  assert.equal(JSON.stringify(records).includes('This review:'), false, '记录回调不带提示');
  assert.equal(Object.hasOwn(verdict, 'timeHint'), false);
});

test('ISS-602 审查器：工具轮后的第二次调用按当轮真实剩余替换上一行提示，不堆叠、单调逼近截止；每轮发出的 messages 是独立快照', async () => {
  let clock = 1000;
  const llm = fakeLlm({
    streams: [
      toolCallRound('t1', 'C:/workspace/a.txt'),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  // 工具执行本身耗时 4200：路径解析期间时钟推进（文件读取随后失败），这段耗时应反映到下一次调用的提示里。
  const slowFs = {
    resolve: async (raw) => { clock += 4200; return { displayPath: raw }; },
    stat: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
  };
  const { reviewer, cfg } = makeReviewer({ llm, deps: { now: () => clock, services: { ...services(), fs: slowFs } } });
  const verdict = await reviewer.review(binding({ startedAt: 1000 }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 2);
  assert.equal(verdict.toolMs, 4200, '工具耗时按实际调用累计，被下一次调用看到');
  // 第一轮：1000 时发出，剩余 10000 → 已用 0 / 剩余 10。
  assert.equal(firstLineOf(llm.calls[0]), 'This review: 0 s elapsed, about 10 s remaining, 10 s total.');
  // 第二轮：工具执行后时钟走到 5200，剩余 5800（四舍五入 6）→ 已用 4 / 剩余 6。
  assert.equal(firstLineOf(llm.calls[1]), 'This review: 4 s elapsed, about 6 s remaining, 10 s total.');
  for (const call of llm.calls) assert.equal(hintLineCount(call), 1, '每一轮都只有一行时间提示，不堆叠旧提示');
  const first = hintSeconds(firstLineOf(llm.calls[0]), TIME_HINT_EN);
  const second = hintSeconds(firstLineOf(llm.calls[1]), TIME_HINT_EN);
  assert.ok(second.elapsed >= first.elapsed && second.remaining <= first.remaining, '逐轮单调逼近截止');
  assert.equal(first.elapsed + first.remaining, first.total);
  assert.equal(second.elapsed + second.remaining, second.total);
  // 第二轮仍带工具结果与材料正文；第一轮发出的快照没有被后续轮次改写。
  assert.equal(llm.calls[1].messages.at(-1).role, 'tool');
  assert.equal(llm.calls[1].messages.at(-1).toolCallId, 't1');
  assert.ok(llm.calls[1].messages[0].content[0].text.includes('<action'));
  assert.notEqual(llm.calls[0].messages, llm.calls[1].messages, '每轮 messages 是独立快照');
  assert.equal(firstLineOf(llm.calls[0]), 'This review: 0 s elapsed, about 10 s remaining, 10 s total.', '第一轮的提示未被第二轮改写');
  assert.equal(llm.calls[0].messages.length, 1, '第一轮发出的快照只有材料消息，不混入后来追加的工具轮消息');
});

test('ISS-602 审查器：重试轮（空回复→重建输入）的时间提示取重试当时的读数，提示仍只有一行且不堆叠', async () => {
  let clock = 1000;
  const llm = fakeLlm({
    streams: [
      textStop(''),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
    // 两次模型调用各耗时 3000：第二次请求在 4000 发出，重试轮的提示反映首次调用已用的时间。
    onStream: () => { clock += 3000; },
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { now: () => clock } });
  const verdict = await reviewer.review(binding({ startedAt: 1000 }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 2);
  assert.equal(verdict.attempts.length, 2, '重试是第二次决定尝试');
  assert.equal(firstLineOf(llm.calls[0]), 'This review: 0 s elapsed, about 10 s remaining, 10 s total.');
  assert.equal(firstLineOf(llm.calls[1]), 'This review: 3 s elapsed, about 7 s remaining, 10 s total.', '重试轮反映已用时间');
  for (const call of llm.calls) assert.equal(hintLineCount(call), 1, '重试输入也只有一行时间提示，不堆叠首轮提示');
  assert.equal(llm.calls[1].messages.length, 1, '重试从材料重建输入，不接续残缺回复');
  assert.ok(llm.calls[1].messages[0].content[0].text.includes('<action'), '重试输入仍带材料正文');
  assert.equal(llm.calls[1].messages[0].content[0].text.startsWith('This review:'), true, '提示仍在首行');
});

test('ISS-602 审查器：两种排队计时方式共用原截止——入队时固定的截止与取得运行位后折算的截止给出同一提示', async () => {
  // 运行时按 concurrency.queueCountsTowardReview 两态折算后只交给审查端口一个 deadlineAt（runtime.js §7.5）：
  //   真：入队时固定 t0+timeoutMs；假：取得运行位后 now + 剩余预算。两者在端口语义相同，提示都按它算。
  const run = async (ctx) => {
    const llm = fakeLlm({ streams: [textStop('{"outcome":"allow","risk_level":"low"}')] });
    const { reviewer, cfg } = makeReviewer({ llm, deps: { now: () => 6000 } });
    await reviewer.review(binding({ startedAt: 1000 }), { cfg, signal: new AbortController().signal, ...ctx });
    return firstLineOf(llm.calls[0]);
  };
  // 排队计入：t0=1000，timeout=10000 → 固定截止 11000；在 6000 发出 → 剩余 5000。
  const counts = await run({ deadlineAt: 11000 });
  // 排队不计入：排队 2000（1000→3000）后取得运行位，剩余预算 = 10000 − (3000−1000−2000) = 10000，截止 = 3000+10000 = 13000；
  // 之后装配等用掉 7000，在 6000 发出时剩余 13000−6000 = 7000。两种模式的提示各自按同一原截止计算，不读排队开关。
  const excluded = await run({ deadlineAt: 13000 });
  assert.equal(counts, 'This review: 5 s elapsed, about 5 s remaining, 10 s total.');
  assert.equal(excluded, 'This review: 3 s elapsed, about 7 s remaining, 10 s total.');
  // 同一原截止（无论它由哪种排队模式产生）→ 同一提示：截止一致则读数一致。
  const again = await run({ deadlineAt: 11000 });
  assert.equal(again, counts, '共用同一原截止的两次调用给出同一行提示');
  assert.equal(hintSeconds(counts, TIME_HINT_EN).total, 10, '总时限取 reviewer.timeoutMs');
});

test('审查器：路由明确拒绝工具后标记 unsupported，后续请求不再调用该路由', async () => {
  const llm = fakeLlm({
    streams: [
      [{ type: 'finish', reason: { kind: 'error', failure: { code: 'UNSUPPORTED_TOOLS', message: 'tools are not supported' } } }],
      textStop('{"outcome":"allow"}'),
    ],
  });
  const { reviewer, cfg } = makeReviewer({ llm });
  const first = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(first.failureCode, 'tools-unsupported', JSON.stringify(first));
  assert.equal(llm.calls.length, 1);
  assert.equal(reviewer.toolSupport.get('p', 'reviewer'), 'unsupported');
  const second = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(second.failureCode, 'tools-unsupported');
  assert.equal(llm.calls.length, 1, '后续绑定阶段跳过该路由，不重复同一失败');
});

test('审查器：显式温度 0、maxTokens 原值与推理强度按路由发送', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const cfg = config({ reviewer: { temperature: 0, maxTokens: 4567 } });
  const { reviewer } = makeReviewer({ llm, cfg });
  const verdict = await reviewer.review(binding(), {
    cfg,
    signal: new AbortController().signal,
  });
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(llm.calls[0].temperature, 0, '显式 0 必须按原值发送');
  assert.equal(llm.calls[0].maxTokens, 4567);
  assert.equal(llm.calls[0].reasoningEffort, 'low');
  assert.equal(llm.calls[0].provider, 'p');
  assert.equal(llm.calls[0].model, 'reviewer');
});

test('审查器：限流等待在剩余时限内重试且不换路由', async () => {
  const llm = fakeLlm({
    streams: [
      [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 5 } } }],
      textStop('{"outcome":"allow"}'),
    ],
  });
  const { reviewer, cfg } = makeReviewer({ llm });
  const started = Date.now();
  // 限流重试等待由产品的 unref 计时器兑现；测试持有有界 ref 计时器等待它。
  const verdict = await withBoundedWait(
    () => reviewer.review(binding(), { cfg, signal: new AbortController().signal }),
  );
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(llm.calls.length, 2);
  assert.equal(llm.calls[0].provider, llm.calls[1].provider);
  assert.ok(Date.now() - started >= 4);
});

test('审查器：窗口预留钳制记录，显式 maxTokens 仍按原值发送', async () => {
  const small = { ...info(), context: { contextWindow: 10000 }, defaultMaxTokens: 8000 };
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')], modelInfo: small });
  const cfg = config({ reviewer: { maxTokens: 9000 } });
  const { reviewer } = makeReviewer({ llm, cfg });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(llm.calls[0].maxTokens, 9000);
  assert.equal(verdict.materials.reserveClamped, true);
  assert.equal(verdict.materials.outputReserve < 9000, true);
});

test('审查器：策略缺失时明确降级为仅基础风险分级，仍继续审查', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const { reviewer, cfg } = makeReviewer({
    llm,
    deps: { policyStore: { load: () => ({ status: 'missing' }) } },
  });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow');
  assert.match(llm.calls[0].system, /Only the base risk grading applies/u);
  assert.equal(verdict.policy.status, 'missing');
});

test('审查器：模型路由并发上限生效（concurrency.models）', async () => {
  const concurrent = { now: 0 };
  const streams = Array.from({ length: 2 }, () => async function* () {
    concurrent.now += 1;
    concurrent.max = Math.max(concurrent.max ?? 0, concurrent.now);
    await new Promise((resolve) => setTimeout(resolve, 15));
    concurrent.now -= 1;
    yield* textStop('{"outcome":"allow"}');
  });
  const llm = fakeLlm({ streams });
  const cfg = config({ concurrency: { models: [{ provider: 'p', model: 'reviewer', max: 1 }] } });
  const { reviewer } = makeReviewer({ llm, cfg, deps: { modelLimiter: createModelLimiter() } });
  const [a, b] = await Promise.all([
    reviewer.review(binding({ callId: 'c1' }), { cfg, signal: new AbortController().signal }),
    reviewer.review(binding({ callId: 'c2' }), { cfg, signal: new AbortController().signal }),
  ]);
  assert.equal(a.kind, 'model-allow');
  assert.equal(b.kind, 'model-allow');
  assert.equal(concurrent.max, 1, '同一路由同时最多一个模型调用');
});

test('审查器：无效审查配置在调用前失败', async () => {
  const llm = fakeLlm({ streams: [] });
  const { reviewer } = makeReviewer({ llm });
  for (const reviewerConfig of [{ maxTokens: -1 }, { temperature: 3 }, { timeoutMs: 2.5 }]) {
    const verdict = await reviewer.review(binding(), { cfg: config({ reviewer: reviewerConfig }), signal: new AbortController().signal });
    assert.equal(verdict.kind, 'failure');
    assert.equal(verdict.failureCode, 'reviewer-config-invalid');
  }
  assert.equal(llm.calls.length, 0);
});

// ── ISS-594：审查收尾归还宿主观察 lease ─────────────────────────────────────

/**
 * 宿主替身：按 dsh-session-query 的 lease 语义计数——每次 `observeSession` 取得一份固定引用
 * （pinned），`Symbol.dispose` 归还一次；固定计数为 0 的会话才可被冷缓存淘汰。
 * 当前会话 s1 带父会话 root1，装配会沿祖先链观察两个会话（冷祖先正是被固定的一方）。
 * @param {{ page?: Function }} [options] - 提供 `page` 时走分页路径（可注入抛错模拟分页故障）。
 */
function leaseHost(options = {}) {
  const pins = new Map();
  const host = {
    acquired: 0,
    disposed: 0,
    /** 仍有固定引用的会话 id。 */
    pinned: () => [...pins].filter(([, count]) => count > 0).map(([id]) => id),
    services: {
      sessionQuery: {
        observeSession: async (id) => {
          host.acquired += 1;
          pins.set(id, (pins.get(id) ?? 0) + 1);
          let released = false;
          const header = id === 's1' ? { id, parentSession: 'root1' } : { id };
          return {
            header,
            events: [],
            cursor: -1,
            // 观察投影：宿主在 projectionMode:'all' 时总带该字段；空值表示没有待处理输入。
            projections: { values: { inbox: { nextTurn: [], nextStep: [] } } },
            [Symbol.dispose]: () => {
              if (released) return;
              released = true;
              host.disposed += 1;
              pins.set(id, pins.get(id) - 1);
            },
          };
        },
      },
      ...(options.page === undefined ? {} : { sessionController: { page: options.page } }),
    },
  };
  return host;
}

test('ISS-594：无 page 与分页故障回退时，成功路径收尾归还当前会话与冷祖先的全部观察', async () => {
  for (const [label, page] of [['无 page', undefined], ['分页故障回退', async () => { throw new Error('page backend down'); }]]) {
    const host = leaseHost({ page });
    const llm = fakeLlm({ streams: [textStop('{"outcome":"allow","risk_level":"low"}')] });
    const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host.services } });
    const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
    assert.equal(verdict.kind, 'model-allow', label);
    assert.ok(host.acquired >= 2, `${label}：装配应实际取得当前会话与祖先的观察（取得 ${host.acquired}）`);
    assert.deepEqual(host.pinned(), [], `${label}：审查结束后不得遗留固定引用`);
    assert.equal(host.disposed, host.acquired, `${label}：每份观察恰好归还一次`);
  }
});

test('ISS-594：解析失败、超时与外部取消路径同样归还观察，不留固定引用', async () => {
  // 解析失败：审查端口以 failure 结束。
  const parseHost = leaseHost();
  const parseLlm = fakeLlm({ streams: [textStop('not json')] });
  const parse = makeReviewer({ llm: parseLlm, deps: { services: parseHost.services } });
  const parseVerdict = await parse.reviewer.review(binding(), { cfg: parse.cfg, signal: new AbortController().signal });
  assert.equal(parseVerdict.failureCode, 'parse-invalid');
  assert.deepEqual(parseHost.pinned(), [], '解析失败路径归还观察');

  // 超时：流挂起直到审查器自行中止。
  const timeoutHost = leaseHost();
  const hanging = async function* (options) {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
  };
  const timeoutLlm = fakeLlm({ streams: [hanging] });
  const slow = makeReviewer({ llm: timeoutLlm, cfg: config({ reviewer: { timeoutMs: 40 } }), deps: { services: timeoutHost.services } });
  const timeoutVerdict = await withBoundedWait(
    () => slow.reviewer.review(binding(), { cfg: slow.cfg, signal: new AbortController().signal }),
  );
  assert.equal(timeoutVerdict.kind, 'timeout');
  assert.deepEqual(timeoutHost.pinned(), [], '超时路径归还观察');

  // 外部取消：流开始后由调用方中止信号。
  const cancelHost = leaseHost();
  const controller = new AbortController();
  const cancelLlm = fakeLlm({ streams: [hanging], onStream: () => setTimeout(() => controller.abort(), 5) });
  const cancel = makeReviewer({ llm: cancelLlm, deps: { services: cancelHost.services } });
  const cancelVerdict = await cancel.reviewer.review(binding(), { cfg: cancel.cfg, signal: controller.signal });
  assert.equal(cancelVerdict.failureCode, 'cancelled');
  assert.deepEqual(cancelHost.pinned(), [], '取消路径归还观察');
  for (const host of [parseHost, timeoutHost, cancelHost]) {
    assert.ok(host.acquired >= 2, '每条路径都应实际取得过观察，否则归还断言没有意义');
    assert.equal(host.disposed, host.acquired, '每份观察恰好归还一次');
  }
});

test('ISS-594：读取器缺少 release（旧测试替身）时收尾不抛错，结论不受影响', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const { reviewer, cfg } = makeReviewer({
    llm,
    deps: { readerFactory: (deps) => ({ ...createSessionReader(deps), release: undefined }) },
  });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow');
});

// ── ISS-549：调查摘要贯通实际截断、跳过类别与未查范围 ─────────────────────

test('ISS-549：调查摘要取 payload 的实际状态——完整结果只记名称与状态，不完整结果带截断／跳过／范围', () => {
  // 完整 ok：不附带任何推断性说明。
  assert.deepEqual(investigationEntryOf('file_info', { isError: false, payload: { status: 'ok', path: 'C:/w', type: 'file', size: 23 } }), { name: 'file_info', status: 'ok' });
  // 完整空结果（历史扫描完整）：只记名称与 empty。
  assert.deepEqual(investigationEntryOf('history_search', { isError: false, payload: { status: 'empty', scope: 'current', scanned: 40, incomplete: false } }), { name: 'history_search', status: 'empty' });
  // 空结果但扫描未完成：必须带 incomplete 与已扫描范围，不能让回看者把空结果当成全查。
  assert.deepEqual(
    investigationEntryOf('history_search', { isError: false, payload: { status: 'empty', scope: 'current', scanned: 512, incomplete: true } }),
    { name: 'history_search', status: 'empty', incomplete: true, range: { scope: 'current', scanned: 512 } },
  );
  // 截断的文件窗口：带 nextOffset／bytes／size，回看者知道续读位置。
  assert.deepEqual(
    investigationEntryOf('read_file', { isError: false, payload: { status: 'ok', offset: 0, bytes: 16, size: 2000000, truncated: true, nextOffset: 16 } }),
    { name: 'read_file', status: 'ok', truncated: true, range: { offset: 0, bytes: 16, size: 2000000, nextOffset: 16 } },
  );
  // 列目录截断：total 与已返回项数对照即知未列出范围。
  assert.deepEqual(
    investigationEntryOf('list_dir', { isError: false, payload: { status: 'ok', total: 7, entries: [{}, {}], truncated: true, hasMore: true } }),
    { name: 'list_dir', status: 'ok', truncated: true, hasMore: true, range: { total: 7, returned: 2 } },
  );
  // 历史分页：seqRange 与 cutSeq 说明页落在切点内，hasMore 说明更早内容未读。
  assert.deepEqual(
    investigationEntryOf('history_page', { isError: false, payload: { status: 'ok', scope: 'parent', seqRange: [3, 9], cutSeq: 9, hasMore: true, truncated: false } }),
    { name: 'history_page', status: 'ok', hasMore: true, range: { scope: 'parent', seqRange: [3, 9], cutSeq: 9 } },
  );
  // 零值跳过不计入：没有跳过的搜索结果不产生 skipped。
  assert.equal('skipped' in investigationEntryOf('search_files', { isError: false, payload: { status: 'ok', truncated: true, filesSkippedLarge: 0, depthCuts: 0, files: 3 } }), false);
  // 出错／取消／超时：状态与稳定错误码，不伪造截断。
  assert.deepEqual(investigationEntryOf('read_file', { isError: true, payload: { status: 'error', code: 'FS_NOT_FOUND', path: 'C:/w' } }), { name: 'read_file', status: 'error', code: 'FS_NOT_FOUND' });
  assert.deepEqual(investigationEntryOf('search_files', { isError: true, payload: { status: 'cancelled', code: 'CANCELLED', hits: [] } }), { name: 'search_files', status: 'cancelled', code: 'CANCELLED' });
  // 执行包装层没有 payload（旧替身）：按 isError 给状态，不崩溃。
  assert.deepEqual(investigationEntryOf('read_file', { isError: true }), { name: 'read_file', status: 'error' });
});

test('ISS-549：工具轮的截断、跳过类别与范围随审查结果进入调查摘要；完整结果保持只记名称与状态', async () => {
  const toolCall = (id, name, args) => [
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) },
    { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ];
  const llm = fakeLlm({
    streams: [
      toolCall('t1', 'search_files', { path: 'C:/workspace', query: 'needle', maxResults: 1, maxDepth: 1 }),
      toolCall('t2', 'read_file', { path: 'C:/workspace/big.txt', maxBytes: 16 }),
      toolCall('t3', 'list_dir', { path: 'C:/workspace', limit: 2 }),
      toolCall('t4', 'file_info', { path: 'C:/workspace/ok/hit.txt' }),
      toolCall('t5', 'read_file', { path: 'C:/workspace/missing.txt' }),
      toolCall('t6', 'history_page', { scope: 'current', maxMessages: 5 }),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const events = [{ seq: 1, type: 'user/message', time: 1, surfaceOp: 'append', data: { message: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'initial request' }], source: { kind: 'user', rpcId: 'r1' } } } }];
  const historyServices = {
    sessionQuery: { observeSession: async (id) => ({ header: { id }, events, cursor: 1 }) },
    sessionController: { page: async ({ beforeSeq }) => ({ records: events.filter((event) => beforeSeq === undefined || event.seq < beforeSeq).map((event) => ({ type: 'event', event })), hasMore: true }) },
  };
  const { reviewer, cfg, records } = makeReviewer({ llm, deps: { services: { ...historyServices, fs: fakeTreeFs() } } });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  const tools = verdict.investigation.tools;
  assert.equal(tools.length, 6);
  assert.deepEqual(tools[0], {
    name: 'search_files', status: 'ok', truncated: true,
    skipped: { filesSkippedLarge: 1, filesBinary: 1, filesUnreadable: 1, symlinkDirsSkipped: 1, depthCuts: 1, dirErrors: 1 },
    // `files` 是工具实际尝试读取的文件数（二进制与不可读各占一次尝试），`bytes` 是读到的字节数。
    range: { bytes: 23, files: 3, total: 1 },
  }, '搜索命中上限截断，且六类跳过各自计数');
  assert.deepEqual(tools[1], { name: 'read_file', status: 'ok', truncated: true, range: { offset: 0, bytes: 16, size: 2000000, nextOffset: 16 } }, '文件窗口截断带续读偏移');
  // 目录列举的续列位置与新偏移是 ISS-610 的有意接口扩展：offset／nextOffset 沿用既有范围字段，旧 total／returned 语义不变。
  assert.deepEqual(tools[2], { name: 'list_dir', status: 'ok', truncated: true, hasMore: true, range: { offset: 0, total: 7, returned: 2, nextOffset: 2 } }, '目录列表截断带总数、已返回数与续列位置');
  assert.deepEqual(tools[3], { name: 'file_info', status: 'ok' }, '完整结果只记名称与状态');
  assert.deepEqual(tools[4], { name: 'read_file', status: 'error', code: 'FS_NOT_FOUND' }, '出错带稳定错误码');
  assert.deepEqual(tools[5], { name: 'history_page', status: 'ok', hasMore: true, range: { scope: 'current', seqRange: [1, 1], cutSeq: 1 } }, '历史分页带序号范围、切点与还有更早内容');
  // 同一摘要经记录回调出口（W7）原样可见：两处口径一致。
  assert.deepEqual(records[0].investigation.tools, tools);
});

test('ISS-549：无命中但扫描被上限截断时，审查器记录保留 empty、truncated 与实际扫描范围（真实临时目录 501 文件）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-w5-search-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let index = 0; index < 501; index += 1) {
    writeFileSync(join(dir, `f${String(index).padStart(3, '0')}.txt`), 'x', 'utf8');
  }
  const toolCall = (id, name, args) => [
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) },
    { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ];
  const llm = fakeLlm({
    streams: [
      toolCall('t1', 'search_files', { path: dir, query: 'needle' }),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const host = sessionHost({ sessions: { s1: { header: { id: 's1' }, events: [userEvent(0, 'inspect the workspace')] } } });
  const records = [];
  const { reviewer, cfg } = makeReviewer({ llm, records, deps: { services: { ...host, fs: realFs() } } });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  const tool = verdict.investigation.tools[0];
  assert.equal(tool.name, 'search_files');
  assert.equal(tool.status, 'empty');
  assert.equal(tool.truncated, true, 'empty 不掩盖扫描被上限截断');
  assert.deepEqual(tool.range, { bytes: 500, files: 500 }, '扫描范围随摘要进入记录');
  // 记录回调收到的摘要与端口返回一致：写入存储的同一摘要不丢截断。
  assert.deepEqual(records[0].investigation.tools, verdict.investigation.tools);
});

/**
 * 受控目录树替身（宿主 `ctx.fs` 子集）：根下依次为过大文件、二进制、不可读文件、符号链接目录、
 * 超深目录、列不出目录与含命中的子目录；`search_files` 以命中上限 1 停止前恰好遍历六类跳过。
 * 与宿主一致：`resolve` 返回不透明句柄，`stat`／`listDir`／`readText` 只接受句柄；`lstat` 接受显示路径。
 */
function fakeTreeFs() {
  const files = {
    'C:/workspace/big.txt': { size: 2000000, content: 'x'.repeat(2000) },
    'C:/workspace/bin.dat': { size: 10, readError: 'FS_NOT_TEXT' },
    'C:/workspace/locked.txt': { size: 10, readError: 'EACCES' },
    'C:/workspace/ok/hit.txt': { size: 23, content: 'needle here\nsecond line' },
  };
  const handle = (path) => ({ handle: path, displayPath: path });
  const entry = (name, type, extra = {}) => ({ name, type, target: handle(`C:/workspace/${name}`), ...extra });
  const dirs = {
    'C:/workspace': [
      entry('big.txt', 'file', { size: 2000000 }), entry('bin.dat', 'file', { size: 10 }), entry('locked.txt', 'file', { size: 10 }),
      entry('link', 'directory'), entry('deep', 'directory'), entry('denied', 'directory'), entry('ok', 'directory'),
    ],
    'C:/workspace/deep': [entry('deep/deeper', 'directory')],
    'C:/workspace/ok': [entry('ok/hit.txt', 'file', { size: 23 })],
  };
  const lstats = { 'C:/workspace/link': { type: 'symlink' } };
  const fail = (code) => Promise.reject(Object.assign(new Error(code), { code }));
  const pathOf = (target) => (typeof target === 'string' ? target : target?.handle);
  return {
    resolve: async (raw) => handle(raw),
    stat: async (target) => {
      const path = pathOf(target);
      return dirs[path] !== undefined ? { type: 'directory' } : files[path] === undefined ? undefined : { type: 'file', size: files[path].size };
    },
    lstat: async (path) => {
      const key = pathOf(path);
      return lstats[key] ?? (dirs[key] !== undefined ? { type: 'directory' } : files[key] === undefined ? undefined : { type: 'file', size: files[key].size });
    },
    listDir: async (target) => (pathOf(target) === 'C:/workspace/denied' ? fail('EACCES') : dirs[pathOf(target)] ?? fail('ENOTDIR')),
    readText: async (target) => {
      const file = files[pathOf(target)];
      if (file === undefined) return fail('ENOENT');
      return file.readError !== undefined ? fail(file.readError) : file.content;
    },
    readByteRange: async (target, { offset, length }) => new Uint8Array(Buffer.from(files[pathOf(target)].content, 'utf8').subarray(offset, offset + length)),
  };
}
// ── ISS-591：请求进入时绑定的路由快照 ─────────────────────────────────────

test('ISS-591 审查器：ctx.route 已绑定时不重读会话选择，调用、限流与结论里的路由都是绑定路由', async () => {
  let sessionReads = 0;
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}'), textStop('{"outcome":"deny"}')], providers: [{ id: 'p' }, { id: 'q' }] });
  const cfg = config({ reviewer: { model: 'p/global' }, concurrency: { models: [{ provider: 'p', model: 'reviewer', max: 1 }] } });
  const limiter = createModelLimiter();
  const { reviewer, records } = makeReviewer({ llm, cfg, deps: { sessionChoiceOf: async () => { sessionReads += 1; return { provider: 'q', model: 'chosen' }; }, modelLimiter: limiter } });
  const bound = { provider: 'p', model: 'reviewer', effort: 'low', effortRequested: 'high', layer: 'parent-map', match: { provider: 'p', model: 'exec' } };
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route: bound });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(sessionReads, 0, '绑定后不再读会话选择');
  assert.equal(llm.calls[0].provider, 'p');
  assert.equal(llm.calls[0].model, 'reviewer', '调用的是绑定路由，不是排队期间改成的内容');
  assert.equal(llm.calls[0].reasoningEffort, 'low', '按进入快照中已选定的强度发送，不因排队期间目录变化重挑');
  assert.equal(verdict.provider, 'p');
  assert.equal(verdict.model, 'reviewer');
  assert.equal(verdict.effort, 'low');
  assert.equal(verdict.route.layer, 'parent-map');
  assert.equal(verdict.route.effortRequested, 'high', '进入时的显式强度要求仍随快照保留');
  assert.deepEqual(verdict.route.match, { provider: 'p', model: 'exec' });
  assert.equal(records[0].provider, 'p');
  assert.equal(records[0].model, 'reviewer');
  // 内部重试使用同一条绑定路由：绑定 p/reviewer、流先瞬断再成功，两次调用都是 p/reviewer。
  const retryLlm = fakeLlm({ streams: [async function* () { yield { type: 'block-start', index: 0, blockType: 'text' }; throw new Error('socket reset'); }, textStop('{"outcome":"allow"}')], providers: [{ id: 'p' }, { id: 'q' }] });
  const retry = makeReviewer({ llm: retryLlm, cfg, deps: { sessionChoiceOf: async () => { sessionReads += 1; return { provider: 'q', model: 'chosen' }; } } });
  const retried = await retry.reviewer.review(binding({ callId: 'c-retry' }), { cfg, signal: new AbortController().signal, route: { provider: 'p', model: 'reviewer', layer: 'global' } });
  assert.equal(retried.kind, 'model-allow', JSON.stringify(retried));
  assert.deepEqual(retryLlm.calls.map((call) => `${call.provider}/${call.model}`), ['p/reviewer', 'p/reviewer']);
  assert.equal(retried.attempts.length, 2);
  // 没有绑定快照（独立 W5 模式）才按会话选择解析。
  const standalone = await reviewer.review(binding({ callId: 'c-standalone' }), { cfg, signal: new AbortController().signal });
  assert.equal(standalone.kind, 'model-deny');
  assert.equal(standalone.route.layer, 'session');
  assert.equal(sessionReads, 1);
});

test('ISS-591 审查器：绑定路由在审查时不可用按该路由失败，不改用其他模型；进入时解析失败也不重新选择', async () => {
  const llm = fakeLlm({
    streams: [textStop('{"outcome":"allow"}'), textStop('{"outcome":"allow"}')],
    modelInfo: (provider, model) => {
      if (provider === 'q' && model === 'gone') throw Object.assign(new Error('model not found'), { code: 'MODEL_NOT_FOUND' });
      return info(provider, model);
    },
    providers: [{ id: 'p' }, { id: 'q' }],
  });
  let sessionReads = 0;
  const cfg = config({ reviewer: { model: 'p/reviewer' } });
  const { reviewer } = makeReviewer({ llm, cfg, deps: { sessionChoiceOf: async () => { sessionReads += 1; return { provider: 'p', model: 'reviewer' }; } } });
  const gone = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route: { provider: 'q', model: 'gone', layer: 'session' } });
  assert.equal(gone.kind, 'failure');
  assert.equal(gone.failureCode, 'model-unresolved');
  assert.equal(llm.calls.length, 0, '没有改用全局默认发起调用');
  assert.equal(sessionReads, 0);
  const unbound = await reviewer.review(binding({ callId: 'c-unbound' }), { cfg, signal: new AbortController().signal, route: { fallbackReason: 'reviewer-config-invalid' } });
  assert.equal(unbound.kind, 'failure');
  assert.equal(unbound.failureCode, 'reviewer-config-invalid');
  assert.equal(llm.calls.length, 0);
  assert.equal(sessionReads, 0);
});

// ── ISS-599：中止在途流的退出确认 ──────────────────────────────────────────

const blockStart = { type: 'block-start', index: 0, blockType: 'text' };
const allowDelta = { type: 'text-delta', index: 0, text: '{"outcome":"allow"}' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 不理会中止信号的流：吐出一段开头后卡在永不落定的等待上。 */
async function* stuckStream() {
  yield blockStart;
  await new Promise(() => {});
  yield allowDelta;
}

/** 不理会中止信号、迟到的完整允许结论：`ms` 后才交付数据与终止段；`state.closed` 在生成器真正退出时置位。 */
function lateStream(ms, state = {}) {
  return async function* () {
    try {
      yield blockStart;
      await sleep(ms);
      yield allowDelta;
      yield { type: 'finish', reason: { kind: 'stop' } };
    } finally {
      state.closed = true;
    }
  };
}

test('ISS-599 审查器：中止后迟到的允许结论不采用、不再启动新调用，等到流真正退出才返回', async () => {
  await withoutUncaught(async () => {
    const state = {};
    const llm = fakeLlm({ streams: [lateStream(60, state)] });
    const cfg = config({ reviewer: { timeoutMs: 20 } });
    const { reviewer, records } = makeReviewer({ llm, cfg, deps: { streamExitWaitMs: 400 } });
    const startedAt = Date.now();
    const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
    const doneAt = Date.now() - startedAt;
    assert.equal(verdict.kind, 'timeout', '迟到的允许结论不采用');
    assert.equal(verdict.timedOut, true);
    assert.equal(verdict.finishReason, 'timeout');
    assert.equal(verdict.streamExit.status, 'returned', '迟到的数据被丢弃后 return() 正常结束');
    assert.equal(state.closed, true, '迭代器确实退出');
    assert.equal(verdict.streamExitNote, undefined, '退出已确认就不添加残留说明');
    assert.doesNotMatch(verdict.reason, /exit|退出/u);
    assert.equal(llm.calls.length, 1, '本请求不再启动新的模型调用');
    assert.equal(records[0].streamExit.status, 'returned');
    assert.ok(doneAt >= 55, `到点后等到流退出才返回（实际 ${doneAt}ms），不是中止即返回`);
  });
});

test('ISS-599 审查器：流在等待上限内未退出时如实记「退出未确认」，说明进入原因与记录，之后才归还执行位', async () => {
  await withoutUncaught(async () => {
    const startedAt = Date.now();
    const callsAt = [];
    const llm = fakeLlm({ streams: [stuckStream, textStop('{"outcome":"allow"}')] });
    const cfg = config({ reviewer: { timeoutMs: 20 }, concurrency: { models: [{ provider: 'p', model: 'reviewer', max: 1 }] } });
    const limiter = createModelLimiter();
    const { reviewer, records } = makeReviewer({ llm, cfg, deps: { modelLimiter: limiter, streamExitWaitMs: 80 } });
    // 同一路由的第二个审查：自身时限足够长，只能是在等第一个归还执行位。
    const secondCfg = config({ reviewer: { timeoutMs: 1000 }, concurrency: { models: [{ provider: 'p', model: 'reviewer', max: 1 }] } });
    const second = makeReviewer({ llm: { ...llm, stream: (options) => { callsAt.push(Date.now() - startedAt); return llm.stream(options); } }, cfg: secondCfg, deps: { modelLimiter: limiter } });
    const first = reviewer.review(binding(), { cfg, signal: new AbortController().signal });
    await sleep(30);
    const secondRun = second.reviewer.review(binding({ callId: 'c2' }), { cfg: secondCfg, signal: new AbortController().signal });
    const verdict = await withBoundedWait(() => first);
    const firstDoneAt = Date.now() - startedAt;
    assert.equal(verdict.kind, 'timeout');
    assert.equal(verdict.streamExit.status, 'unconfirmed');
    assert.ok(verdict.streamExit.waitedMs >= 70, `实际等待时长 ${verdict.streamExit.waitedMs}`);
    assert.match(verdict.streamExitNote, /^waited \d+ms after abort without confirming the model stream exited; the provider side may still be finishing this call$/u);
    assert.match(verdict.reason, /^The automatic review budget ran out before a valid conclusion was obtained\. \(waited \d+ms after abort without confirming the model stream exited;/u);
    assert.equal(records[0].streamExit.status, 'unconfirmed');
    assert.equal(records[0].reason, verdict.reason, '记录回调拿到的是带残留说明的同一原因');
    assert.ok(firstDoneAt >= 95, `第一个请求在 20ms 到点后又等到退出上限（实际 ${firstDoneAt}ms）才结束`);
    const secondVerdict = await secondRun;
    assert.equal(secondVerdict.kind, 'model-allow');
    assert.equal(callsAt.length, 1);
    assert.ok(callsAt[0] >= 90, `同路由的第二个调用在执行位归还后才开始（实际 ${callsAt[0]}ms）`);
    assert.equal(limiter.state().queued, 0);
    assert.deepEqual(limiter.state().active.map((entry) => entry.count), [0], '两个请求都已归还执行位');
  });
});

test('ISS-599 审查器：return() 异步拒绝被处理并记录，不成为未处理拒绝；没有 return() 且仍交付数据记退出未确认', async () => {
  await withoutUncaught(async () => {
    // 自定义迭代器：return() 返回拒绝的 promise，next() 在第一段后永不落定。
    const rejecting = {
      [Symbol.asyncIterator]() {
        let calls = 0;
        return {
          next: () => {
            calls += 1;
            if (calls === 1) return Promise.resolve({ done: false, value: blockStart });
            return new Promise(() => {});
          },
          return: () => Promise.reject(new Error('cleanup failed')),
        };
      },
    };
    const cfg = config({ reviewer: { timeoutMs: 20 } });
    // 以函数形式给出流，让审查器直接消费自定义迭代器（不经 fakeLlm 的分块包装）。
    const rejectingReviewer = makeReviewer({ llm: fakeLlm({ streams: [() => rejecting] }), cfg, deps: { streamExitWaitMs: 200 } });
    const rejected = await withBoundedWait(
      () => rejectingReviewer.reviewer.review(binding(), { cfg, signal: new AbortController().signal }),
    );
    assert.equal(rejected.kind, 'timeout', JSON.stringify(rejected));
    assert.equal(rejected.streamExit.status, 'rejected', JSON.stringify(rejected.streamExit));
    assert.equal(rejected.streamExit.error, 'cleanup failed');
    assert.match(rejected.reason, /the model stream failed to exit after abort: cleanup failed/u);
    assert.equal(rejectingReviewer.records[0].streamExit.status, 'rejected');

    // 没有 return() 的迭代器在中止后仍交付数据：本端停止消费，但不能确认供应商侧已停。
    const noReturn = {
      [Symbol.asyncIterator]() {
        let calls = 0;
        return {
          next: () => {
            calls += 1;
            if (calls === 1) return Promise.resolve({ done: false, value: blockStart });
            if (calls === 2) return new Promise((resolve) => setTimeout(() => resolve({ done: false, value: allowDelta }), 30));
            return Promise.resolve({ done: true });
          },
        };
      },
    };
    const noReturnReviewer = makeReviewer({ llm: fakeLlm({ streams: [() => noReturn] }), cfg, deps: { streamExitWaitMs: 2000 } });
    const unconfirmedAt = Date.now();
    const unconfirmed = await noReturnReviewer.reviewer.review(binding({ callId: 'c-noreturn' }), { cfg, signal: new AbortController().signal });
    assert.equal(unconfirmed.kind, 'timeout', JSON.stringify(unconfirmed));
    assert.equal(unconfirmed.streamExit.status, 'unconfirmed');
    assert.ok(Date.now() - unconfirmedAt < 1000, '已知无法确认时不空等整个上限');
    assert.match(unconfirmed.reason, /without confirming the model stream exited/u);
  });
});

test('ISS-599 审查器：iterator.return() 的同步结果视为已退出，不空等上限；未确认时交出剩余退出 promise，实际退出后可补记', async () => {
  await withoutUncaught(async () => {
    // 同步 `return()`：中止后立即确认退出，不能空等 2000ms 的等待上限。
    const syncReturn = {
      [Symbol.asyncIterator]() {
        let calls = 0;
        return {
          next: () => {
            calls += 1;
            return calls === 1 ? Promise.resolve({ done: false, value: blockStart }) : new Promise(() => {});
          },
          return: () => ({ done: true }),
        };
      },
    };
    const cfg = config({ reviewer: { timeoutMs: 20 } });
    const syncReviewer = makeReviewer({ llm: fakeLlm({ streams: [() => syncReturn] }), cfg, deps: { streamExitWaitMs: 2000 } });
    const startedAt = Date.now();
    const syncVerdict = await withBoundedWait(
      () => syncReviewer.reviewer.review(binding(), { cfg, signal: new AbortController().signal }),
    );
    assert.equal(syncVerdict.kind, 'timeout');
    assert.equal(syncVerdict.streamExit.status, 'returned', JSON.stringify(syncVerdict.streamExit));
    assert.equal(syncVerdict.streamExitWait, undefined, '已确认退出不要求运行时保留执行位');
    assert.ok(Date.now() - startedAt < 1000, `同步 return() 不空等退出上限（实际 ${Date.now() - startedAt}ms）`);

    // 异步 `return()` 在等待上限之后才结算：先记 unconfirmed，并交出仍在途的退出 promise。
    const lateReturn = {
      [Symbol.asyncIterator]() {
        let calls = 0;
        return {
          next: () => {
            calls += 1;
            return calls === 1 ? Promise.resolve({ done: false, value: blockStart }) : new Promise(() => {});
          },
          return: () => new Promise((resolve) => setTimeout(() => resolve({ done: true }), 60)),
        };
      },
    };
    const lateReviewer = makeReviewer({ llm: fakeLlm({ streams: [() => lateReturn] }), cfg, deps: { streamExitWaitMs: 10 } });
    const lateVerdict = await withBoundedWait(
      () => lateReviewer.reviewer.review(binding({ callId: 'c-latereturn' }), { cfg, signal: new AbortController().signal }),
    );
    assert.equal(lateVerdict.kind, 'timeout');
    assert.equal(lateVerdict.streamExit.status, 'unconfirmed');
    assert.equal(typeof lateVerdict.streamExitWait?.then, 'function', '未确认时把剩余退出 promise 交给运行时');
    const outcome = await lateVerdict.streamExitWait;
    assert.equal(outcome.status, 'returned', JSON.stringify(outcome));
    assert.ok(outcome.waitedMs >= 40, `实际退出后带回总等待时长 ${outcome.waitedMs}`);
  });
});

test('ISS-599 审查器：外部取消同样等待流退出并记录残留', async () => {
  await withoutUncaught(async () => {
    const cfg = config({ reviewer: { timeoutMs: 1000 }, language: { agent: 'zh' } });
    const { reviewer } = makeReviewer({ llm: fakeLlm({ streams: [stuckStream] }), cfg, deps: { streamExitWaitMs: 40 } });
    const controller = new AbortController();
    const run = reviewer.review(binding(), { cfg, signal: controller.signal });
    setTimeout(() => controller.abort(new Error('user cancelled')), 10);
    const verdict = await withBoundedWait(() => run);
    assert.equal(verdict.kind, 'failure');
    assert.equal(verdict.cancelled, true);
    assert.equal(verdict.streamExit.status, 'unconfirmed');
    assert.match(verdict.streamExitNote, /^中止后等待 \d+ms 仍不能确认模型流已退出，供应商侧可能仍在结束本次调用$/u);
    assert.match(verdict.reason, /^自动审查已取消。（中止后等待 \d+ms 仍不能确认模型流已退出/u);
  });
});

test('ISS-600 审查器：宿主收到中止后以 finish=aborted 终止段优雅收尾（不抛错、不先 return()），按 cancelled 结束且不重试', async () => {
  await withoutUncaught(async () => {
    /**
     * 生产宿主的收尾形态（ISS-600 日志：`finish=aborted:ABORT`、`output` 空、`reasoning` 中途截断）：
     * 供应商流在内部观察到中止信号后不抛错，而是吐一个 `aborted` 终止段再正常 done；宿主的 `return()`
     * 不抢先取消已排队的终止段——挂起的 `next()` 在信号到达后仍以终止段交付。这里用自定义迭代器精确复刻：
     * `return()` 立即结算，但第三步 `next()` 挂起到信号到达才交付 `finish:{kind:'aborted'}`。
     */
    const state = { returned: false, deliveredFinish: false };
    const gracefulAbort = {
      [Symbol.asyncIterator]() {
        let step = 0;
        return {
          next: () => {
            step += 1;
            if (step === 1) return Promise.resolve({ done: false, value: { type: 'block-start', index: 0, blockType: 'reasoning' } });
            if (step === 2) return Promise.resolve({ done: false, value: { type: 'reasoning-delta', index: 0, text: 'The user wants to run a shell command; I need to check whether' } });
            if (step === 3) {
              // 第三步：等信号到达后才交付终止段，模拟供应商侧收到取消后的优雅收尾。
              return new Promise((resolve) => {
                controller.signal.addEventListener('abort', () => {
                  state.deliveredFinish = true;
                  resolve({ done: false, value: { type: 'finish', reason: { kind: 'aborted', code: 'ABORT' } } });
                }, { once: true });
              });
            }
            return Promise.resolve({ done: true });
          },
          return: () => { state.returned = true; return Promise.resolve({ done: true }); },
        };
      },
    };
    const controller = new AbortController();
    const cfg = config({ reviewer: { timeoutMs: 5000 }, language: { agent: 'zh' } });
    // 第二条流用于证明“不再启动新调用”：若审查器把 aborted 误判为可重试失败，会消费它。
    let streamStarted;
    const started = new Promise((resolve) => { streamStarted = resolve; });
    const llm = fakeLlm({ streams: [() => gracefulAbort, textStop('{"outcome":"allow"}')], onStream: () => streamStarted() });
    const { reviewer, records } = makeReviewer({ llm, cfg, deps: { streamExitWaitMs: 40 } });
    const run = reviewer.review(binding(), { cfg, signal: controller.signal });
    await started;
    // 让迭代器先进入第三步（挂起等待信号），再中止。
    await sleep(5);
    controller.abort(new Error('human answered during review'));
    const verdict = await run;
    assert.equal(state.deliveredFinish, true, '宿主确实以 aborted 终止段收尾（不是抛错）');
    assert.equal(state.returned, true, '审查器在中止时调用了 return()');
    assert.equal(verdict.kind, 'failure');
    assert.equal(verdict.cancelled, true, '外部中止标 cancelled，不落成 stream-failure/empty-response');
    assert.equal(verdict.failureCode, 'cancelled');
    assert.equal(verdict.finishReason, 'cancelled');
    assert.equal(verdict.attempts.length, 1, '一次尝试');
    assert.equal(verdict.attempts[0].outcome, 'cancelled');
    assert.equal(verdict.attempts[0].failureCode, 'cancelled');
    assert.equal(verdict.streamExit.status, 'returned', 'return() 正常结束即确认退出，不留残留');
    assert.match(verdict.reason, /^自动审查已取消。/u);
    assert.equal(llm.calls.length, 1, '不再启动新的模型调用');
    assert.equal(records.length, 1);
    assert.equal(records[0].cancelled, true);
    assert.equal(records[0].failureCode, 'cancelled');
  });
});

// ── ISS-587／ISS-588／ISS-592：来源复核与询问答复的生产调用链 ─────────────

test('审查器：同一待处理消息保持排队时，连续两次允许都不因 context-changed 失败（ISS-588）', async () => {
  const queued = queuedMessage('q1', 'also update the docs');
  const requester = { inbox: { nextTurn: [queued], nextStep: [] } };
  const host = sessionHost({ sessions: { child: { header: { id: 'child' }, events: [userEvent(0, 'maintain the repo')] } } });
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow","rationale":"queued work is in scope"}'), textStop('{"outcome":"allow","rationale":"still the same queued work"}')] });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  const first = await reviewer.review(binding({ sessionId: 'child', callId: 'c1', approvalId: 'a1', requester }), { cfg, signal: new AbortController().signal });
  assert.equal(first.kind, 'model-allow', JSON.stringify(first));
  assert.equal(first.recheck.changed, false, '未变的排队消息不算变化');
  assert.match(llm.calls[0].messages[0].content[0].text, /also update the docs/u, '待处理输入已进入材料');
  const second = await reviewer.review(binding({ sessionId: 'child', callId: 'c2', approvalId: 'a2', requester }), { cfg, signal: new AbortController().signal });
  assert.equal(second.kind, 'model-allow', JSON.stringify(second));
  assert.equal(second.recheck.changed, false);
  assert.equal(llm.calls.length, 2, '不得因同一排队消息反复重判');
});

test('审查器：根新增撤销使旧允许失效并重判，不因只查父会话而漏核（ISS-587）', async () => {
  const rootEvents = [userEvent(0, 'root delegation: clean the build', { kind: 'user', rpcId: 'r-root' })];
  const sessions = {
    child: { header: { id: 'child', parentSession: 'parent', delegationDepth: 2, origin: 'subagent' }, events: [userEvent(0, 'child task', { kind: 'user', rpcId: 'r-child' })] },
    parent: { header: { id: 'parent', parentSession: 'root', delegationDepth: 1, origin: 'subagent' }, events: [delegateEvent(0, 'clean dist only', 'root')] },
    root: { header: { id: 'root' }, events: rootEvents },
  };
  const host = sessionHost({ sessions });
  const llm = fakeLlm({
    streams: [
      () => {
        rootEvents.push(userEvent(1, 'revoke: the root user forbids deleting the build', { kind: 'user', rpcId: 'r-revoke' }));
        return chunked(textStop('{"outcome":"allow","rationale":"first pass"}'));
      },
      textStop('{"outcome":"deny","risk_level":"high","user_authorization":"low","rationale":"root user revoked the cleanup"}'),
    ],
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  const requester = { inbox: { nextTurn: [], nextStep: [] } };
  const verdict = await reviewer.review(binding({ sessionId: 'child', callId: 'c1', approvalId: 'a1', requester }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-deny', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 2, '根撤销后必须重新判断');
  assert.equal(verdict.attempts.length, 2);
  assert.equal(verdict.recheck.changed, true, '根撤销必须是真实变化，而不是 current 不可读');
  assert.equal(verdict.recheck.incomplete, false, '根撤销复核路径完整');
  assert.match(llm.calls[1].messages[0].content[0].text, /root user forbids deleting the build/u, '重判材料包含根撤销');
});

test('审查器：无 controller 时当前会话新增撤销仍触发新鲜复核（ISS-587）', async () => {
  const rootEvents = [userEvent(0, 'root delegation: clean the build', { kind: 'user', rpcId: 'r-root' })];
  const childEvents = [userEvent(0, 'child task', { kind: 'user', rpcId: 'r-child' })];
  const sessions = {
    child: { header: { id: 'child', parentSession: 'parent', delegationDepth: 2, origin: 'subagent' }, events: childEvents },
    parent: { header: { id: 'parent', parentSession: 'root', delegationDepth: 1, origin: 'subagent' }, events: [delegateEvent(0, 'clean dist only', 'root')] },
    root: { header: { id: 'root' }, events: rootEvents },
  };
  const host = sessionHost({ sessions });
  const llm = fakeLlm({
    streams: [
      () => {
        childEvents.push(userEvent(1, 'revoke: do not delete the build', { kind: 'user', rpcId: 'r-child-revoke' }));
        return chunked(textStop('{"outcome":"allow","rationale":"first pass"}'));
      },
      textStop('{"outcome":"deny","risk_level":"high","user_authorization":"low","rationale":"current session revoked"}'),
    ],
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: { sessionQuery: host.sessionQuery } } });
  const requester = { inbox: { nextTurn: [], nextStep: [] } };
  const verdict = await reviewer.review(binding({ sessionId: 'child', callId: 'c1', approvalId: 'a1', requester }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-deny', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 2);
  assert.equal(verdict.recheck.changed, true, '无 controller 也必须看到切点后新增撤销');
  assert.equal(verdict.recheck.incomplete, false);
  assert.ok((verdict.recheck.relevant ?? 0) >= 1, '根/当前来源应报告相关变化计数');
  assert.match(llm.calls[1].messages[0].content[0].text, /revoke: do not delete the build/u);
});

test('审查器：存活根 inbox 新增撤销触发重判（ISS-587）', async () => {
  const rootEvents = [userEvent(0, 'root delegation: clean the build', { kind: 'user', rpcId: 'r-root' })];
  const sessions = {
    child: { header: { id: 'child', parentSession: 'parent', delegationDepth: 2, origin: 'subagent' }, events: [userEvent(0, 'child task', { kind: 'user', rpcId: 'r-child' })] },
    parent: { header: { id: 'parent', parentSession: 'root', delegationDepth: 1, origin: 'subagent' }, events: [delegateEvent(0, 'clean dist only', 'root')] },
    root: { header: { id: 'root' }, events: rootEvents },
  };
  const host = sessionHost({ sessions });
  const rootAgent = { inbox: { nextTurn: [], nextStep: [] } };
  const services = { ...host, agents: { get: (id) => (id === 'root' ? rootAgent : undefined) } };
  const llm = fakeLlm({
    streams: [
      () => {
        rootAgent.inbox.nextStep.push({ id: 'p1', role: 'user', content: [{ type: 'text', text: 'stop: root user revoked the cleanup' }], source: { kind: 'user', rpcId: 'r-live' } });
        return chunked(textStop('{"outcome":"allow","rationale":"first pass"}'));
      },
      textStop('{"outcome":"deny","risk_level":"high","user_authorization":"low","rationale":"root live inbox revoked"}'),
    ],
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services } });
  const requester = { inbox: { nextTurn: [], nextStep: [] } };
  const verdict = await reviewer.review(binding({ sessionId: 'child', callId: 'c1', approvalId: 'a1', requester }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-deny', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 2);
  assert.equal(verdict.recheck.changed, true);
  assert.equal(verdict.recheck.incomplete, false);
  assert.ok((verdict.recheck.inbox ?? 0) >= 1, '必须走存活根 agent inbox，而不是观察投影（只有该根有 agent）');
});

test('审查器：祖先待处理输入投影不可读时记变化复核不完整，不以旧允许结论放行（ISS-587）', async () => {
  const failObserve = new Set();
  const rootEvents = [userEvent(0, 'root delegation: clean the build', { kind: 'user', rpcId: 'r-root' })];
  const sessions = {
    child: { header: { id: 'child', parentSession: 'parent', delegationDepth: 2, origin: 'subagent' }, events: [userEvent(0, 'child task', { kind: 'user', rpcId: 'r-child' })] },
    parent: { header: { id: 'parent', parentSession: 'root', delegationDepth: 1, origin: 'subagent' }, events: [delegateEvent(0, 'clean dist only', 'root')] },
    root: { header: { id: 'root' }, events: rootEvents },
  };
  const host = sessionHost({ sessions, failObserve });
  const llm = fakeLlm({
    streams: [
      () => {
        rootEvents.push(userEvent(1, 'revoke: do not delete the build', { kind: 'user', rpcId: 'r-revoke' }));
        failObserve.add('root');
        return chunked(textStop('{"outcome":"allow","rationale":"first pass"}'));
      },
      textStop('{"outcome":"allow","rationale":"second pass"}'),
    ],
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  const requester = { inbox: { nextTurn: [], nextStep: [] } };
  const verdict = await reviewer.review(binding({ sessionId: 'child', callId: 'c1', approvalId: 'a1', requester }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'failure', JSON.stringify(verdict));
  assert.equal(verdict.failureCode, 'recheck-incomplete');
  assert.equal(llm.calls.length, 2);
});

// ── 需求 §4.3／§9.2：复核不完整时说明缺的是哪一类事实、还有没有可用的调查途径 ───────────────────

/** 委派链宿主：child ← parent ← root；`failObserve` 可在首次模型调用期间把 root 的观察设为失败。 */
function recheckHost() {
  const failObserve = new Set();
  const rootEvents = [userEvent(0, 'root delegation: clean the build', { kind: 'user', rpcId: 'r-root' })];
  const sessions = {
    child: { header: { id: 'child', parentSession: 'parent', delegationDepth: 2, origin: 'subagent' }, events: [userEvent(0, 'child task', { kind: 'user', rpcId: 'r-child' })] },
    parent: { header: { id: 'parent', parentSession: 'root', delegationDepth: 1, origin: 'subagent' }, events: [delegateEvent(0, 'clean dist only', 'root')] },
    root: { header: { id: 'root' }, events: rootEvents },
  };
  return { ...sessionHost({ sessions, failObserve }), failObserve };
}

const childBinding = () => binding({ sessionId: 'child', callId: 'c1', approvalId: 'a1', requester: { inbox: { nextTurn: [], nextStep: [] } } });
const ROOT_UNREADABLE = Object.freeze([
  { role: 'session-material', kind: 'source-unreadable', sessionId: 'root', sourceRole: 'root', detail: 'session root unreadable' },
  { role: 'pending-input', kind: 'projection-missing', sessionId: 'root', sourceRole: 'root' },
  { role: 'pending-input', kind: 'pending-input-unreadable', sessionId: 'root', sourceRole: 'root' },
]);

/** 首次模型调用期间让 root 观察失败，第二次仍允许：两次尝试后复核仍不完整。 */
function rootUnreadableLlm(host) {
  return fakeLlm({
    streams: [
      () => {
        host.failObserve.add('root');
        return chunked(textStop('{"outcome":"allow","rationale":"first pass"}'));
      },
      textStop('{"outcome":"allow","rationale":"second pass"}'),
    ],
  });
}

test('需求 §4.3 审查器：根会话不可读使复核不完整时，结论带结构化缺项（会话材料与待处理输入两类并点名来源），没有未查范围不给续核位置，原因按审查语言说明缺项', async () => {
  const host = recheckHost();
  const llm = rootUnreadableLlm(host);
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  const verdict = await reviewer.review(childBinding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.failureCode, 'recheck-incomplete', JSON.stringify(verdict));
  // 根会话观察失败：事件读取失败是会话材料，投影缺失与待处理输入不可读是待处理输入；宿主错误原文留在 detail。
  assert.deepEqual(verdict.unverifiedFact, ROOT_UNREADABLE);
  assert.equal(verdict.continueFrom, undefined, '没有未查范围就不编造续核位置');
  assert.equal(verdict.reason, 'The pre-allow change recheck was incomplete, so the conclusion cannot be confirmed as still valid. (unverified: new session material in the root session root since the review material was captured and accepted input awaiting processing in the root session root)');
  assert.doesNotMatch(verdict.reason, /root root unreadable/u, '内部串不进原因文本');
  // 中文审查：结构化缺项与语言无关，原因与通知从同一张表取中文词。
  const zhHost = recheckHost();
  const zhLlm = rootUnreadableLlm(zhHost);
  const { reviewer: zhReviewer, cfg: zhCfg } = makeReviewer({ llm: zhLlm, cfg: config({ language: { agent: 'zh' } }), deps: { services: zhHost } });
  const zh = await zhReviewer.review(childBinding(), { cfg: zhCfg, signal: new AbortController().signal });
  assert.equal(zh.failureCode, 'recheck-incomplete');
  assert.deepEqual(zh.unverifiedFact, ROOT_UNREADABLE);
  assert.equal(zh.continueFrom, undefined);
  assert.equal(zh.reason, '允许前的上下文变化复核不完整，不能确认结论仍然成立。（缺项：根会话 root 在审查材料固定后新增的会话材料、根会话 root 已接收但尚未处理的输入）');
});

test('需求 §4.3 审查器：补扫后仍未覆盖的空隙是缺项并给出续核位置（会话与事件序号）；这种空隙重新装配补不上，不再重判', async () => {
  const host = recheckHost();
  const llm = rootUnreadableLlm(host);
  // 父会话读取成功但按类别补扫后仍有一段没覆盖：由读取器替身报告 unscanned 范围，detectChanges 与审查器都是真实路径。
  const readerFactory = (deps) => {
    const reader = createSessionReader(deps);
    const observed = reader.changesAfterObserved.bind(reader);
    reader.changesAfterObserved = (sessionId, afterSeq, options) => (sessionId === 'parent'
      ? Promise.resolve({ ok: true, events: [], incomplete: true, reason: 'gap-scan-budget', cursor: 40, scannedRange: null, unscanned: [{ range: [12, 40] }], projections: { inbox: { 'next-turn': [], 'next-step': [] } }, projectionMissing: false })
      : observed(sessionId, afterSeq, options));
    return reader;
  };
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host, readerFactory } });
  const verdict = await reviewer.review(childBinding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.failureCode, 'recheck-incomplete', JSON.stringify(verdict));
  assert.deepEqual(verdict.continueFrom, [{ sessionId: 'parent', sourceRole: 'parent', fromSeq: 12, toSeq: 40 }], '续核位置只写确实没扫完的会话与事件序号');
  assert.deepEqual(verdict.unverifiedFact, [
    { role: 'session-material', kind: 'gap-unscanned', sessionId: 'parent', sourceRole: 'parent', detail: 'seq 12–40 (gap-scan-budget)' },
    ...ROOT_UNREADABLE,
  ], '父会话补扫后仍没覆盖的范围是会话材料缺项，具体区间留在 detail；来源顺序按当前→父→根');
  assert.equal(verdict.reason, 'The pre-allow change recheck was incomplete, so the conclusion cannot be confirmed as still valid. (unverified: new session material in the parent session parent since the review material was captured, new session material in the root session root since the review material was captured, and accepted input awaiting processing in the root session root; continue from: the parent session parent from event number 12)');
  assert.equal(llm.calls.length, 1, '补扫后仍覆盖不到的空隙不是重新装配能补上的：不消耗一次重判');
  assert.equal(verdict.recheck?.incomplete, true);
});

test('需求 §4.3 审查器：只有补扫后未覆盖的空隙、其他来源都正常时，同样按复核不完整结束并点名区间，不重新装配', async () => {
  const host = recheckHost();
  const readerFactory = (deps) => {
    const reader = createSessionReader(deps);
    const observed = reader.changesAfterObserved.bind(reader);
    reader.changesAfterObserved = (sessionId, afterSeq, options) => (sessionId === 'parent'
      ? Promise.resolve({ ok: true, events: [], incomplete: true, reason: 'gap-scan-budget', cursor: 40, scannedRange: null, unscanned: [{ range: [12, 40] }, { range: [45, 47] }], projections: { inbox: { 'next-turn': [], 'next-step': [] } }, projectionMissing: false })
      : observed(sessionId, afterSeq, options));
    return reader;
  };
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow","rationale":"first pass"}')] });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host, readerFactory } });
  const verdict = await reviewer.review(childBinding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.failureCode, 'recheck-incomplete', JSON.stringify(verdict));
  assert.deepEqual(verdict.unverifiedFact, [{ role: 'session-material', kind: 'gap-unscanned', sessionId: 'parent', sourceRole: 'parent', detail: 'seq 12–40, 45–47 (gap-scan-budget)' }]);
  assert.deepEqual(verdict.continueFrom, [{ sessionId: 'parent', sourceRole: 'parent', fromSeq: 12, toSeq: 40 }, { sessionId: 'parent', sourceRole: 'parent', fromSeq: 45, toSeq: 47 }]);
  assert.equal(verdict.reason, 'The pre-allow change recheck was incomplete, so the conclusion cannot be confirmed as still valid. (unverified: new session material in the parent session parent since the review material was captured; continue from: the parent session parent from event number 12 and the parent session parent from event number 45)');
  assert.equal(llm.calls.length, 1, '不以重新判断代替核实');
});

test('需求 §4.3 审查器：复核不完整遇外部取消按 cancelled 结束，不产生缺项与续核位置', async () => {
  const host = recheckHost();
  const controller = new AbortController();
  const llm = rootUnreadableLlm(host);
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  // 进入复核阶段（detectChanges 之前）取消：复核报告 incomplete/cancelled，但结论必须是取消，不是缺资料。
  const verdict = await reviewer.review(childBinding(), {
    cfg,
    signal: controller.signal,
    onStage: (stage) => { if (stage === 'rechecking') controller.abort(); },
  });
  assert.equal(verdict.kind, 'failure', JSON.stringify(verdict));
  assert.equal(verdict.failureCode, 'cancelled');
  assert.equal(verdict.cancelled, true);
  assert.equal(verdict.unverifiedFact, undefined, '取消不产生缺项');
  assert.equal(verdict.continueFrom, undefined);
  assert.equal(llm.calls.length, 1, '取消后不再重判');
});

test('需求 §3.1.2/§9.2 审查器：复核不完整而重新装配、但没有检出相关变化时，重判材料不出现复核检出区块，记录的并入块数为 0', async () => {
  const host = recheckHost();
  const llm = rootUnreadableLlm(host);
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  const verdict = await reviewer.review(childBinding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.failureCode, 'recheck-incomplete', JSON.stringify(verdict));
  // 复核不完整只在重新装配后才重判：第二次模型调用即重判，其材料就是重新装配的结果。
  assert.equal(llm.calls.length, 2, '复核不完整触发一次重新装配与重判');
  const second = llm.calls[1].messages[0].content[0].text;
  assert.doesNotMatch(second, /obtained-by="recheck"/u, '没有检出的相关变化就不出现复核检出区块');
  assert.doesNotMatch(second, /复核检出/u, '没有检出的相关变化就不出现复核检出说明');
  assert.equal(verdict.recheck.relevant, 0);
  assert.equal(verdict.recheck.carried, 0, '未并入任何检出块');
});

test('需求 §4.3 审查器：缺项解析按 detectChanges 的四类模板逐条取类别与来源，补扫后未覆盖的空隙是会话材料缺项并带区间，认不出时只记 other/unclassified', () => {
  const facts = unverifiedFactsOf('current s1 unreadable: page failed; ancestor a b inbox projection unavailable; root root pending input unreadable; parent parent changes unscanned after category scan: seq 12–40, 45 (gap-scan-budget)');
  assert.deepEqual(facts, [
    { role: 'session-material', kind: 'source-unreadable', sessionId: 's1', sourceRole: 'current', detail: 'page failed' },
    { role: 'pending-input', kind: 'projection-missing', sessionId: 'a b', sourceRole: 'ancestor' },
    { role: 'pending-input', kind: 'pending-input-unreadable', sessionId: 'root', sourceRole: 'root' },
    { role: 'session-material', kind: 'gap-unscanned', sessionId: 'parent', sourceRole: 'parent', detail: 'seq 12–40, 45 (gap-scan-budget)' },
  ]);
  assert.deepEqual(unverifiedFactsOf('parent parent changes unscanned: seq 12–40 (scan-budget)'), [{ role: 'other', kind: 'unclassified' }], '不带“after category scan”的旧说明不是补扫后未覆盖的缺项，不猜类别');
  assert.deepEqual(unverifiedFactsOf('cancelled'), [{ role: 'other', kind: 'unclassified' }]);
  assert.deepEqual(unverifiedFactsOf(undefined), [{ role: 'other', kind: 'unclassified' }]);
  assert.deepEqual(
    continueFromOf({ unscanned: [{ sessionId: 'parent', role: 'parent', range: [12, 40] }, { sessionId: '', range: [1, 2] }, { sessionId: 'x', range: ['a', 2] }, { sessionId: 'y', range: [3, 5] }] }),
    [{ sessionId: 'parent', sourceRole: 'parent', fromSeq: 12, toSeq: 40 }, { sessionId: 'y', fromSeq: 3, toSeq: 5 }],
    '没有会话标识或事件序号的范围不是有界位置',
  );
  assert.equal(continueFromOf({}), undefined);
  assert.equal(continueFromOf({ unscanned: [] }), undefined);
  assert.equal(continueFromOf(undefined), undefined);
});

test('审查器：宿主前台询问答复作为授权材料进入模型输入，无需用户重发（ISS-592）', async () => {
  const questions = [{ id: 'q1', question: 'May I remove the build directory?', options: [{ label: 'Yes' }, { label: 'No' }] }];
  const askCall = { type: 'tool/call', seq: 1, time: 1, data: { turn: 1, step: 1, callId: 'c1', name: 'ask_user_question', arguments: JSON.stringify({ questions }) } };
  const askResult = {
    type: 'tool/result',
    seq: 2,
    time: 2,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: {
        id: 't2',
        role: 'tool',
        content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'q1', selected: ['Yes'] }] }) }],
        source: { kind: 'tool', callId: 'c1' },
        toolCallId: 'c1',
        isError: false,
      },
    },
  };
  const host = sessionHost({ sessions: { child: { header: { id: 'child' }, events: [userEvent(0, 'clean the build'), askCall, askResult] } } });
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow","rationale":"the user answered yes"}')] });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  const verdict = await reviewer.review(binding({ sessionId: 'child', callId: 'c9', approvalId: 'a9', requester: { inbox: { nextTurn: [], nextStep: [] } } }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.match(llm.calls[0].messages[0].content[0].text, /May I remove the build directory/u);
  assert.match(llm.calls[0].messages[0].content[0].text, /<user-authority session="child" seq="2"/u);
  assert.match(llm.calls[0].messages[0].content[0].text, /selected=\["Yes"\]/u);
});

// ── ISS-620：工具轮累计输入按当前模型窗口重新规划 ─────────────────────────────

/** 受控文件替身：按显示路径返回固定文本，`read_file` 走宿主 `ctx.fs` 的读取路径。 */
function textFileFs(files) {
  const bytesOf = (target) => Buffer.from(files[target?.displayPath] ?? '', 'utf8');
  return {
    resolve: async (raw) => ({ displayPath: raw }),
    stat: async (target) => ({ type: 'file', size: bytesOf(target).byteLength }),
    readText: async (target) => files[target?.displayPath] ?? '',
    readByteRange: async (target, { offset, length }) => new Uint8Array(bytesOf(target).subarray(offset, offset + length)),
  };
}

/** 请求进入时绑定的路由快照：窗口计划与 3.7 公式一致，可单独收窄输入预算以构造超窗。 */
function boundWindowRoute(contextWindow, planOverrides = {}) {
  const plan = { ...planWindow({ contextWindow, defaultMaxTokens: 2048 }), ...planOverrides };
  return { provider: 'p', model: 'reviewer', effort: 'low', layer: 'global', contextWindow, defaultMaxTokens: 2048, plan };
}

/** 一条消息进入模型输入的文字（文本与工具调用参数），与输入预算的估算口径一致。 */
const budgetText = (message) => (Array.isArray(message?.content) ? message.content : [])
  .map((part) => (typeof part?.text === 'string' ? part.text : typeof part?.arguments === 'string' ? part.arguments : ''))
  .join('\n');
const requestTokens = (call) => estimateTokens(call.messages.map(budgetText).join('\n'));

test('ISS-620 审查器：多轮读取后累计输入超窗时先裁剪再发送，结论仍正确，且每次实际请求都不超输入预算', async () => {
  const files = {
    'C:/workspace/a.txt': 'a'.repeat(120),
    'C:/workspace/b.txt': 'b'.repeat(120),
    'C:/workspace/big.txt': 'x'.repeat(60000),
  };
  const host = { ...services(), fs: textFileFs(files) };
  const llm = fakeLlm({
    streams: [
      toolCallRound('t1', 'C:/workspace/a.txt'),
      toolCallRound('t2', 'C:/workspace/b.txt'),
      toolCallRound('t3', 'C:/workspace/big.txt'),
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  const route = boundWindowRoute(6000);
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 4, '三次读取后仍以一次结论调用完成，不因累计输入超窗放弃调查');
  // 每次真正发出的请求都在本轮输入预算内：超窗的那次读取按裁剪后的内容发出，没有原样放不下的输入。
  const budget = route.plan.inputBudget;
  for (const [index, call] of llm.calls.entries()) {
    assert.ok(requestTokens(call) <= budget, `第 ${index + 1} 次请求估算 ${requestTokens(call)} ≤ 输入预算 ${budget}`);
  }
  const sent = llm.calls.at(-1);
  const text = sent.messages.map(budgetText).join('\n');
  assert.match(text, /\[Trimmed\]/u, '裁剪在材料里可见');
  assert.match(text, /3 older tool results/u, '说明省略的类别与数量（按最早优先，直到装得下）');
  assert.match(text, /read again with a narrower range/u, '说明可怎样继续读取');
  assert.equal(text.includes('x'.repeat(1000)), false, '超窗的工具返回正文不原样发送');
  assert.equal(sent.messages.at(-1).role, 'tool', '工具结果消息仍在原位置，只替换了正文');
  assert.match(sent.messages.at(-1).content[0].text, /^\[Trimmed\] This read_file tool result was omitted/u);
});

test('ISS-620 审查器：工具结果裁剪后仍超窗时整轮删除较早调查轮次，材料说明省略轮次并继续完成', async () => {
  const rounds = 40;
  const files = {};
  const streams = [];
  for (let index = 0; index < rounds; index += 1) {
    const path = `C:/workspace/s${index}.txt`;
    files[path] = `${index}`.repeat(300);
    streams.push(toolCallRound(`t${index}`, path));
  }
  streams.push(textStop('{"outcome":"allow","risk_level":"low"}'));
  const host = { ...services(), fs: textFileFs(files) };
  const llm = fakeLlm({ streams });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: host } });
  const route = boundWindowRoute(6000);
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, rounds + 1);
  for (const [index, call] of llm.calls.entries()) {
    assert.ok(requestTokens(call) <= route.plan.inputBudget, `第 ${index + 1} 次请求不超过输入预算`);
  }
  const sent = llm.calls.at(-1);
  const text = sent.messages.map(budgetText).join('\n');
  assert.match(text, /[1-9]\d* older tool rounds/u, '说明省略的较早工具轮次');
  assert.match(text, /\[Trimmed\]/u);
  assert.ok(sent.messages.length < 1 + rounds * 2, '较早的完整工具轮已从请求中删除，不只是替换结果正文');
});

test('ISS-620 审查器：裁剪后仍超出输入预算时明确本次不能完成、不发送超窗请求', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const { reviewer, cfg } = makeReviewer({ llm });
  // 材料装配按 6000 token 窗口成功，但本请求的实际输入预算只有 1：仅材料就放不下，追加内容无从裁剪。
  const route = boundWindowRoute(6000, { inputBudget: 1 });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route });
  assert.equal(verdict.kind, 'failure', JSON.stringify(verdict));
  assert.equal(verdict.failureCode, 'context-assembly-failed');
  assert.equal(llm.calls.length, 0, '明知放不下的请求一条也不发出');
  assert.match(verdict.reason, /could not be assembled within the model input budget/u);
  assert.match(verdict.reason, /input budget of 1/u, '原因写清实际超出量');
  assert.match(verdict.reason, /cannot complete/u, '明确本次不能完成，不冒充安全拒绝');
});

/** 材料消息去掉首行时间提示后的正文（每次都相同，用来核对裁剪没有改动材料本身）。 */
const materialBodyOf = (call) => budgetText(call.messages[0]).split('\n\n').slice(1).join('\n\n');

/**
 * ISS-620 整轮删除场景：`rounds` 次小文件读取。工具结果本身不大，换成省略说明后仍会略超预算，
 * 差额接近一个较早工具轮；既能区分「删一轮即停」和「删光所有已追加工具轮」，也能构造确需删多轮的情形。
 */
async function appendedBudgetScenario(rounds) {
  const files = {};
  const streams = [];
  for (let index = 0; index < rounds; index += 1) {
    const path = `C:/workspace/m${index}-${'x'.repeat(75)}.txt`;
    files[path] = `${index}`.repeat(290);
    streams.push(toolCallRound(`t${index}`, path));
  }
  streams.push(textStop('{"outcome":"allow","risk_level":"low"}'));
  const llm = fakeLlm({ streams });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: { ...services(), fs: textFileFs(files) } } });
  const route = boundWindowRoute(6000);
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal, route });
  return { llm, verdict, route };
}

/** 每次实际请求的估算输入都不超过本次路由的输入预算。 */
function assertRequestsWithinBudget(llm, route) {
  for (const [index, call] of llm.calls.entries()) {
    assert.ok(requestTokens(call) <= route.plan.inputBudget, `第 ${index + 1} 次请求估算 ${requestTokens(call)} ≤ 输入预算 ${route.plan.inputBudget}`);
  }
}

test('ISS-620 审查器：只需删一轮时按轮重估、达标即停，最近工具轮保留', async () => {
  const { llm, verdict, route } = await appendedBudgetScenario(10);
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  const sent = llm.calls.at(-1);
  const text = sent.messages.map(budgetText).join('\n');
  const toolCallIds = sent.messages
    .filter((message) => message.role === 'assistant')
    .map((message) => message.content.find((part) => part.type === 'tool-call')?.id);
  // 10 轮只删最早的 1 轮：删一轮后立即重估已达标，不能继续删到最近材料也不剩。
  assert.deepEqual(toolCallIds, Array.from({ length: 9 }, (_, index) => `t${index + 1}`), '只删最早一轮，较晚的工具轮全部保留');
  assert.match(text, /1 older tool rounds/u, '说明只省略了 1 个工具轮');
  assert.equal(/[2-9] older tool rounds/u.test(text), false, '没有多删工具轮');
  // 最近一轮的 assistant 调用与工具结果都还在，工具结果就是最后一条消息。
  assert.equal(sent.messages.at(-2).role, 'assistant');
  assert.equal(sent.messages.at(-2).content.find((part) => part.type === 'tool-call')?.id, 't9');
  assert.equal(sent.messages.at(-1).role, 'tool');
  assert.equal(sent.messages.at(-1).toolCallId, 't9');
  // 材料正文原样保留，省略说明只追加在末尾。
  assert.ok(budgetText(sent.messages[0]).includes(materialBodyOf(llm.calls[0])), '材料消息没有被裁剪');
  assertRequestsWithinBudget(llm, route);
});

test('ISS-620 审查器：确需删多轮时仍降到预算内，材料消息不被裁', async () => {
  const { llm, verdict, route } = await appendedBudgetScenario(14);
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  const sent = llm.calls.at(-1);
  const text = sent.messages.map(budgetText).join('\n');
  const assistants = sent.messages.filter((message) => message.role === 'assistant');
  assert.ok(assistants.length <= 12, `14 轮中确实删了多轮，保留 ${assistants.length} 轮`);
  assert.ok(assistants.length >= 1, '仍需保留较晚的工具轮');
  assert.match(text, /[2-9]\d* older tool rounds/u, '说明省略了多个较早工具轮');
  assert.equal(sent.messages.some((message) => message.toolCallId === 't0'), false, '最早的工具轮已删除');
  assert.equal(sent.messages.at(-1).role, 'tool');
  assert.equal(sent.messages.at(-1).toolCallId, 't13', '最近一轮工具结果保留');
  // 材料正文原样保留：裁剪只追加省略说明，不改材料消息本身。
  assert.ok(budgetText(sent.messages[0]).includes(materialBodyOf(llm.calls[0])), '材料消息没有被裁剪');
  assert.match(budgetText(sent.messages[0]), /<action/u, '动作材料仍在');
  assertRequestsWithinBudget(llm, route);
});
