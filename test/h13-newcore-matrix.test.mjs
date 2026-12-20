import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { matchHardDeny } from '../lib/core/hard-deny.js';
import { createGate } from '../lib/gate.js';
import { createLifecycle } from '../lib/core/lifecycle.js';
import { Config } from '../lib/config.js';
import { createConfigGate } from '../lib/index.js';
import { putLocal } from './helpers/core-ctx.mjs';

/**
 * H1—H3 需求矩阵的新审批核心入口（docs/requirements.md §10）。
 *
 * 夹具含 250 条需求用例（195 条需求原文、42 条需求推断、13 条实现契约）；23 条扩展与 33 条风险探针
 * 不在本测试的通过数里。另有两组不混入 250 数的 §9.2 风险对照（`riskControls`）。
 *
 * 双通道都走新核心实际使用的公开入口，而不是只测 `lib/policy.js`：
 *   - rule 通道：`lib/core/hard-deny.js` 的 `matchHardDeny`（gate 在模型与人工之前调用的入口）；
 *   - screen 通道：`lib/gate.js` 的 `createGate().onApprovalRequest` 完整决定入口。
 *
 * screen 通道的映射（`expect.screen` 是旧 `screen` 的三分标签，新核心按下表对应）：
 *   - `deny-hard` → gate 以 `kind=hard` 拒绝，不调用审查、不下传 next；`hardDeny.hit=true`。
 *   - `review` → gate 未硬性拦截，进入审查端口（本测试注入的审查端口记录调用并返回允许），
 *     `hardDeny.hit=false`。
 *   - `deny-other` → gate 未硬性拦截，由后续层（本测试按矩阵标签注入 model-deny）拒绝；
 *     `hardDeny.hit=false`。旧 `screen` 的这两条"无命令键"用例是被 `unknownSubject` 拒绝；
 *     新核心对"有参数但无命令键"的动作交审查/后续层判断（design §2.2 第 7 步的 unknownSubject
 *     只覆盖绑定不完整），因此这里用"非硬性拦截的后续拒绝"表达同一需求边界。
 */

const fixture = JSON.parse(readFileSync(new URL('./fixtures/h13-matrix.json', import.meta.url), 'utf8'));
const cases = fixture.cases;

/** 命中的需求层次；未命中返回 `null`（矩阵的表示方式）。 */
const ruleOf = (hit) => (hit?.hit === true ? hit.rule : null);

/** 建立一套可直接驱动的 gate：主会话、自动批准预设、审查端口替身与通知/审计捕获。 */
function gateHarness() {
  const session = { id: 's1', header: { id: 's1' } };
  const reviews = new Map();
  const notices = new Map();
  const audits = [];
  const otherLayerDeny = new Set();
  const lifecycle = createLifecycle({ stopWaitMs: 100 });
  const gate = createGate({
    lifecycle,
    config: createConfigGate(Config({})),
    services: {
      sessionQuery: () => ({ observeSession: async () => ({ header: session.header, events: [] }) }),
      workingDirectory: () => ({ ensure: async () => 'W:/' }),
      permissionPresets: () => ({
        current: () => 'auto-approve',
        resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
        catalog: () => ['auto-approve'],
      }),
      sessions: () => ({ list: () => [session] }),
      shell: () => ({ sandboxMode: 'workspace-write' }),
      approval: () => ({ config: { policy: 'ask' }, setPolicy() {} }),
    },
    review: async (binding) => {
      reviews.set(binding.callId, binding);
      // 矩阵的 deny-other 用例：H1—H3 之外的另一层拒绝；其余非硬性命中用例证明已进入审查。
      return otherLayerDeny.has(binding.callId)
        ? { kind: 'model-deny', reason: 'matrix: rejected by later layer' }
        : { kind: 'model-allow', reason: 'matrix: review reached' };
    },
    log: { warn: () => {} },
    outlets: {
      audit: (line) => audits.push(line),
      notify: (message, binding) => notices.set(binding?.callId, { message, binding }),
    },
  });
  return { gate, lifecycle, session, reviews, notices, audits, otherLayerDeny };
}

/** 包装嵌套：`pwsh -Command` 逐层包住内层命令。 */
const nested = (text, layers) => {
  let current = text;
  for (let i = 0; i < layers; i += 1) current = `pwsh -Command ${current}`;
  return current;
};

/** 矩阵用例的升权请求；工具名沿用旧矩阵运行器的 `pwsh`（H1—H3 判定不依赖工具名）。 */
const requestOf = (session, callId) => ({
  agent: { session },
  toolName: 'pwsh',
  callId,
  reason: 'escalate sandbox to workspace-write: h13 new-core matrix',
  signal: new AbortController().signal,
});

/** gate 最近一次结算类别（`stats.lastDecision` 形如 `<approvalId>:<kind>`）。 */
const decisionKindOf = (gate) => String(gate.stats.lastDecision ?? '').split(':').at(-1);

test('新核心矩阵夹具边界：250 条需求用例，不含扩展与风险探针', () => {
  assert.equal(cases.length, 250, '需求级用例数');
  assert.equal(new Set(cases.map((entry) => entry.id)).size, 250, '用例 id 唯一');
  assert.ok(cases.every((entry) => entry.id.startsWith('EXT-') === false && entry.id.startsWith('RK-') === false), '不把扩展/风险探针混入需求通过数');
  assert.equal(fixture.excluded.extensions, 23);
  assert.equal(fixture.excluded.risks, 33);
  const basis = {};
  for (const entry of cases) basis[entry.basis] = (basis[entry.basis] ?? 0) + 1;
  assert.deepEqual(basis, { requirement: 195, 'requirement-inference': 42, 'implementation-contract': 13 });
});

test('新核心矩阵：§9.2 风险对照不混入 250 条 H1—H3 用例，普通网址不误判 H3', async () => {
  const controls = fixture.riskControls;
  assert.equal(controls.length, 5);
  assert.equal(new Set(controls.map((entry) => entry.id)).size, 5);
  for (const testCase of controls) {
    const hit = matchHardDeny({ toolName: 'pwsh', arguments: testCase.arguments });
    assert.equal(ruleOf(hit), testCase.expect.rule, `${testCase.id}: ${testCase.boundary}`);
  }
  const h = gateHarness();
  try {
    for (const testCase of controls) {
      const callId = `h13-risk:${testCase.id}`;
      putLocal(h.gate.cache, 's1', callId, { name: 'pwsh', arguments: testCase.arguments });
      const outcome = await h.gate.onApprovalRequest(requestOf(h.session, callId), async () => 'allowed-once');
      if (testCase.expect.screen === 'deny-hard') {
        assert.equal(outcome, 'rejected', `${testCase.id}: 硬性拒绝`);
        assert.equal(decisionKindOf(h.gate), 'hard', `${testCase.id}: 应走 hard 规则`);
      } else {
        assert.equal(outcome, 'allowed-once', `${testCase.id}: 进入模型审查`);
        assert.ok(h.reviews.has(callId), `${testCase.id}: 普通风险进入模型`);
      }
    }
  } finally {
    await h.lifecycle.stop('h13 risk contrast done');
  }
});

test('新核心 rule 通道：250/250 条需求用例经 gate 的 H1—H3 入口命中层次一致', () => {
  const failures = [];
  const bySection = new Map();
  for (const testCase of cases) {
    const bucket = bySection.get(testCase.section) ?? { total: 0, pass: 0 };
    bucket.total += 1;
    try {
      const hit = matchHardDeny({ toolName: 'pwsh', arguments: testCase.arguments });
      const actual = ruleOf(hit);
      assert.equal(actual, testCase.expect.rule, `期望 ${String(testCase.expect.rule)}，实际 ${String(actual)}（${hit.result?.code ?? '无命中'}）`);
      assert.equal(typeof hit.checked, 'boolean', 'checked 必须是布尔值');
      assert.ok(Number.isInteger(hit.statements) && hit.statements >= 0, 'statements 必须是非负整数');
      assert.ok(Array.isArray(hit.notes), 'notes 必须是数组');
      assert.ok(['command', 'cmd', 'unrecognized'].includes(hit.commandField), 'commandField 必须在闭集内');
      if (hit.hit) {
        assert.equal(hit.checked, true, '命中必须有已检查的命令文本');
        assert.ok(hit.statements >= 1, '命中至少检查了一段');
        assert.match(hit.result.code, /^hard-h[123]-/u, '命中码层次前缀与 rule 对应');
        assert.match(hit.reason, /专项规则 H[123] 命中/u, '理由写明规则层次');
        if (hit.rule === 'H3') {
          assert.match(hit.reason, /远程内容或脚本执行入口|remote-content or script-execution/u, 'H3 理由使用执行入口边界，不套删除文案');
          assert.doesNotMatch(hit.reason, /实际执行删除|deletion would actually run/u);
        } else {
          assert.match(hit.reason, /文本形态命中，不等于实际执行删除/u, '理由写明文本形态边界');
        }
      }
      bucket.pass += 1;
    } catch (error) {
      failures.push(`[${testCase.id}] ${error instanceof Error ? error.message : String(error)}`);
    }
    bySection.set(testCase.section, bucket);
  }
  const summary = [...bySection].map(([section, bucket]) => `${section} ${bucket.pass}/${bucket.total}`).join('，');
  assert.equal(failures.length, 0, `${summary}\n${failures.join('\n')}`);
  const totalPass = [...bySection.values()].reduce((sum, bucket) => sum + bucket.pass, 0);
  assert.equal(totalPass, 250, `新核心 rule 通道通过数（${summary}）`);
});

test('新核心 gate 双通道：250/250 条需求用例按 expect.screen 结算，且 hardDeny 记录同源', async () => {
  const h = gateHarness();
  const failures = [];
  const bySection = new Map();
  try {
    for (const testCase of cases) {
      const callId = `h13-newcore:${testCase.id}`;
      const bucket = bySection.get(testCase.section) ?? { total: 0, pass: 0 };
      bucket.total += 1;
      try {
        putLocal(h.gate.cache, 's1', callId, { name: 'pwsh', arguments: testCase.arguments });
        if (testCase.expect.screen === 'deny-other') h.otherLayerDeny.add(callId);
        const outcome = await h.gate.onApprovalRequest(requestOf(h.session, callId), async () => {
          throw new Error('矩阵用例不应下传 next()');
        });
        const kind = decisionKindOf(h.gate);
        const reviewBinding = h.reviews.get(callId);
        const notice = h.notices.get(callId);
        const binding = notice?.binding ?? reviewBinding;
        assert.notEqual(binding, undefined, '每个用例都应留下绑定记录');
        const hardDeny = binding.hardDeny;
        assert.notEqual(hardDeny, undefined, 'gate 必须在绑定记录中写入 hardDeny');
        assert.equal(typeof hardDeny.hit, 'boolean');
        assert.equal(typeof hardDeny.checked, 'boolean');
        assert.ok(['command', 'cmd', 'unrecognized'].includes(hardDeny.commandField));
        assert.ok(Number.isInteger(hardDeny.statements) && hardDeny.statements >= 0);
        assert.ok(Array.isArray(hardDeny.notes));

        if (testCase.expect.screen === 'deny-hard') {
          assert.equal(outcome, 'rejected', 'deny-hard 必须拒绝');
          assert.equal(kind, 'hard', '拒绝来源必须是 hard');
          assert.equal(reviewBinding, undefined, '硬性拦截不得调用审查');
          assert.equal(hardDeny.hit, true, '硬性拦截的 hardDeny.hit 必须为 true');
          assert.equal(hardDeny.rule, testCase.expect.rule, 'hardDeny.rule 与矩阵层次一致');
          const noticeReason = notice?.message?.reason ?? notice?.message ?? '';
          assert.match(noticeReason, /(专项规则|Hard rule) H[123] (命中|matched)/u, '通知理由写明规则层次（按 language.agent 取两语文案）');
          assert.equal(notice?.message?.kind, 'hard', '通知是结构化结论，不是散文');
          assert.equal(notice?.message?.source, 'rule');
        } else if (testCase.expect.screen === 'review') {
          assert.equal(outcome, 'allowed-once', 'review 用例应通过审查端口返回允许');
          assert.equal(kind, 'model-allow', '必须进入审查端口');
          assert.notEqual(reviewBinding, undefined, 'review 用例必须调用审查端口');
          assert.equal(hardDeny.hit, false, 'review 用例不得被硬性拦截');
        } else {
          assert.equal(testCase.expect.screen, 'deny-other', '矩阵 screen 标签闭集');
          assert.equal(outcome, 'rejected', 'deny-other 用例应在后续层拒绝');
          assert.equal(kind, 'model-deny', '拒绝来自 H1—H3 之外的后续层');
          assert.notEqual(reviewBinding, undefined, 'deny-other 用例必须先进入后续层');
          assert.equal(hardDeny.hit, false, 'deny-other 用例不得被硬性拦截');
        }
        bucket.pass += 1;
      } catch (error) {
        failures.push(`[${testCase.id}] ${error instanceof Error ? error.message : String(error)}`);
      }
      bySection.set(testCase.section, bucket);
    }
  } finally {
    await h.lifecycle.stop('h13 new-core matrix done');
  }
  const summary = [...bySection].map(([section, bucket]) => `${section} ${bucket.pass}/${bucket.total}`).join('，');
  assert.equal(failures.length, 0, `${summary}\n${failures.join('\n')}`);
  const totalPass = [...bySection.values()].reduce((sum, bucket) => sum + bucket.pass, 0);
  assert.equal(totalPass, 250, `新核心 gate 通道通过数（${summary}）`);
});

test('gate 记录匹配器缺失标记与形态说明：各类 notes 与无 notes 原样进入 hardDeny', async () => {
  const h = gateHarness();
  const cases = [
    {
      id: 'wrapper-inner-unchecked',
      command: 'powershell -NoProfile -File script.ps1',
      notes: ['wrapper-inner-unchecked'],
    },
    {
      id: 'wrap-depth-exceeded',
      command: nested('rm -rf /', 4),
      notes: ['wrap-depth-exceeded'],
    },
    {
      id: 'inner-not-fully-parsed',
      command: 'powershell -Command "Remove-Item -Recurse C:\\probe',
      notes: ['inner-not-fully-parsed'],
    },
    {
      id: 'wrap-depth-exceeded-hit',
      command: nested('rm -rf $dir', 4),
      notes: ['wrap-depth-exceeded'],
      rule: 'H2',
    },
    {
      id: 'cmd-continuation-not-joined',
      command: 'rd ^\r\n/s /q C:\\probe',
      notes: ['cmd-continuation-not-joined'],
    },
    {
      id: 'no-notes',
      command: 'rm -rf /probe',
      notes: [],
      rule: 'H1',
    },
  ];
  try {
    for (const testCase of cases) {
      const callId = `h13-notes:${testCase.id}`;
      putLocal(h.gate.cache, 's1', callId, { name: 'pwsh', arguments: { command: testCase.command } });
      await h.gate.onApprovalRequest(requestOf(h.session, callId), async () => {
        throw new Error('notes 用例不应下传 next()');
      });
      const binding = h.notices.get(callId)?.binding ?? h.reviews.get(callId);
      assert.notEqual(binding, undefined, `${testCase.id}: 必须留下绑定记录`);
      assert.deepEqual(binding.hardDeny.notes, testCase.notes, `${testCase.id}: gate 收到的 notes 与匹配器一致`);
      assert.equal(typeof binding.hardDeny.hit, 'boolean', `${testCase.id}: hit 仍是布尔值`);
      if (testCase.rule !== undefined) assert.equal(binding.hardDeny.rule, testCase.rule, `${testCase.id}: 命中层次不变`);
    }
  } finally {
    await h.lifecycle.stop('h13 notes done');
  }
});
