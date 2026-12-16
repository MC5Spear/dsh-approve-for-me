import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Service } from '@deepseek-ai/cordis';
import { CommandRuntime } from '@deepseek-ai/dsh-commands';
import { apply } from '@deepseek-ai/dsh-command-goal';
import { GoalService, foldGoal } from '@deepseek-ai/dsh-goal';
import { PlanModeController } from '@deepseek-ai/dsh-plan-mode';
import { createToolResultMessage } from '@deepseek-ai/dsh-llm';
import { controlIndex } from '../lib/core/goal-plan.js';
import { assembleContext } from '../lib/core/context-assembly.js';
import { createHistoryTools } from '../lib/core/history-tools.js';
import { createSessionReader } from '../lib/core/session-read.js';

function log() {
  const events = [];
  const session = { id: 's', get seq() { return events.length; }, append(type, data, opts) {
    const e = { seq: events.length, time: events.length, type, data, ...opts };
    events.push(e);
    return e;
  } };
  return { events, session, agent: { id: 's', session } };
}
function facts(events, cut = events.length - 1) {
  const index = controlIndex(cut);
  index.add(events.toReversed());
  return [...index.resolve().values()];
}
const auth = rows => rows.filter(row => row.category === 'user-authority');

// 使用安装包的命令解析、处理、变更提交与重放；只代替会话存储和注册表。
function goalSession() {
  const { session, events, agent } = log();
  const ctx = { events: { dispatch: () => [] }, agents: { get: () => agent } };
  const goals = Object.assign(Object.create(GoalService.prototype), { ctx, runtimeStates: new WeakMap(), resolved: { defaultMaxGoalRounds: 10 },
    goalProjectionHandle: { stateOf() { const state = foldGoal(events); return { failure: null, current: state.goal ? state : null }; } } });
  const definitions = new Map();
  apply({ goals, commands: { register: definition => definitions.set(definition.name, { definition }) } });
  const runtime = Object.assign(Object.create(CommandRuntime.prototype), { commandSeq: 0, instanceToken: 'test', view: () => definitions });
  const enter = args => runtime.execute(agent, `/goal ${args}`, [], new AbortController().signal);
  return { session, events, agent, enter, goals };
}

test('/goal 正常入口：仅确认已提交版本，保留暂停、恢复、清除及完成后另建', async () => {
  const { enter, events, session, agent, goals } = goalSession();
  await enter('只读甲');
  const first = foldGoal(events).goal;
  assert.equal(auth(facts(events, 1)).length, 0);
  await enter('');
  await enter('非法重复创建');
  await enter('edit 仅限乙');
  const source = { kind: 'goal', goalId: first.id, revision: 2, round: 1 };
  session.append('agent/inbox/claimed', { source });
  session.append('user/message', { source, content: [] }, { surfaceOp: 'append' });
  await enter('pause'); await enter('resume');
  goals.complete(agent, foldGoal(events).goal);
  await enter('edit 新任务'); await enter('clear'); await enter('clear');
  goals.create(agent, { objective: '代理自建' });
  const result = facts(events);
  assert.deepEqual(auth(result).map(x => JSON.parse(x.text).args), [' 只读甲', ' edit 仅限乙', ' pause', ' resume', ' edit 新任务', ' clear']);
  assert.match(result.find(x => x.sourceKind === 'goal').note, /已进入/u);
  assert.match(result.at(-1).note, /作者未核实/u);
  assert.notEqual(foldGoal(events).goal.id, first.id);
  const overlapping = structuredClone(events.slice(0, 3));
  overlapping.splice(1, 0, { type: 'command/run', data: { ...overlapping[0].data, commandId: 'other' } });
  overlapping.forEach((e,i) => { e.seq = i; });
  assert.equal(auth(facts(overlapping)).length, 0);
});

async function planSession() {
  const { events, session, agent } = log();
  let tool, answer;
  const ctx = { systemPrompt: { section() {}, getSectionOrder: () => 0 }, sessionProjections: { register: () => ({ stateOf: () => ({ active: true }) }) },
    on() {}, effect: f => f(), inject() {}, tools: { include() {} }, agents: { list: () => [] },
    get: () => ({ ask: async ({ questions }) => { assert.equal(questions[0].intent.kind, 'plan-review'); return { answers: [answer] }; } }) };
  const controller = Object.assign(Object.create(PlanModeController.prototype), { ctx, pendingIntents: new WeakMap(), loggedActive: () => true, offerExit() {}, exitTool: { register: definition => { tool = definition; } } });
  await controller[Service.init]();
  const review = async (plan, custom) => {
    const callId = `p${events.length}`;
    const call = session.append('tool/call', { turn: 1, step: 1, callId, name: tool.name, arguments: JSON.stringify({ plan }) });
    answer = { id: 'plan-review', selected: ['Approve'], ...(custom ? { custom } : {}) };
    let content, error;
    try { content = tool.output.render({ plan }, await tool.execute({ plan }, { agent, callId })); }
    catch (err) { error = { name: err.name, code: err.code }; content = [{ type: 'text', text: `Error: ${err.message}` }]; }
    session.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({ callId, content, isError: !!error }), error }, { sourceEventSeqs: [call.seq], surfaceOp: 'append' });
  };
  await review('# 甲', '只可读取'); await review('# 乙');
  return events;
}

test('正式计划入口：保留错误中的反馈，批准只对应本次调用、计划和轮次', async () => {
  const events = await planSession();
  const result = auth(facts(events));
  assert.equal(JSON.parse(result[0].text).feedback, '只可读取');
  assert.equal(JSON.parse(result[1].text).plan, '# 乙');
  assert.equal(auth(facts(events, 2)).length, 1);
  for (const change of [e => { e[3].sourceEventSeqs = [0]; }, e => { e[3].data.turn++; }, e => { e[2].data.name = 'echo'; },
    e => { e[3].data.message.content[0].text += ' quoted'; }, e => { e[3].data.message.isError = true; }]) {
    const clone = structuredClone(events); change(clone); assert.equal(auth(facts(clone)).length, 1);
  }
  const data = { rootCallId: 'r', parentCallId: 'p', subCallId: 's', name: 'exit_plan_mode', arguments: events[2].data.arguments };
  const inner = [{ seq: 0, type: 'tool/ptc-dispatch-start', data }, { seq: 1, type: 'tool/ptc-dispatch', data: { ...data, content: events[3].data.message.content, isError: false } }];
  assert.equal(auth(facts(inner)).length, 1);
  inner[1].data.parentCallId = 'other';
  assert.equal(auth(facts(inner)).length, 0);
});

test('各级独立上界：离线历史只见消息页时补读原始记录，单条、搜索与分页一致', async () => {
  const root = goalSession(); await root.enter('限定根任务'); await root.enter('edit 申请后的编辑');
  const events = { root: root.events, leaf: await planSession() };
  const headers = { root: { id: 'root' }, leaf: { id: 'leaf', origin: 'subagent', parentSession: 'root', delegationDepth: 1 } };
  const reader = createSessionReader({ sessionQuery: {
    readTitleSnapshot: async id => ({ session: headers[id] }),
    observeSession: async id => ({ header: headers[id], source: 'offline', cursor: events[id].length - 1,
      data: { readEvents: async (from,to) => events[id].slice(from,to) }, [Symbol.dispose]() {} }),
  }, sessionController: { page: async () => ({ records: [], hasMore: false }) } });
  const binding = { sessionId: 'leaf', toolName: 'pwsh', arguments: { command: 'pwd' }, sessionInfo: { kind: 'subagent', parentSession: 'root', delegationDepth: 1 },
    intake: { throughSeq: 2, ancestors: [{ sessionId: 'root', live: false, throughSeq: 2 }] } };
  const materials = await assembleContext({ binding, cfg: {}, reader });
  const guarded = await assembleContext({ binding: { ...binding, arguments: { command: 'icacls D:\\work /grant Users:F' } }, cfg: {}, reader });
  assert.ok(guarded.permissionChanges);
  assert.equal(auth(guarded.blocks).length, 2);
  const blocks = auth(materials.blocks);
  assert.equal(blocks.length, 2);
  assert.match(blocks.find(b => b.sessionId === 'root').text, /限定根任务/u);
  assert.match(blocks.find(b => b.sessionId === 'leaf').text, /只可读取/u);
  assert.doesNotMatch(JSON.stringify(materials.blocks), /申请后的编辑|正式批准/u);
  const tools = createHistoryTools({ reader, chain: materials.chain, cutSeq: 2, cutSeqs: { root: 2 } });
  const one = await tools.execute('history_page', { scope: 'root', eventSeq: 0 });
  assert.equal(one.category, 'user-authority', JSON.stringify(one));
  const page = await tools.execute('history_page', { scope: 'root', maxMessages: 1, beforeSeq: 1 });
  assert.equal(page.events[0].category, 'user-authority');
  const search = await tools.execute('history_search', { scope: 'root', query: '限定根任务' });
  assert.equal(search.hits[0].category, 'user-authority');
  assert.equal((await tools.execute('history_search', { scope: 'root', query: '申请后的编辑' })).status, 'empty');
  assert.equal((await tools.execute('history_page', { scope: 'current', eventSeq: 1 })).category, 'user-authority');
});
