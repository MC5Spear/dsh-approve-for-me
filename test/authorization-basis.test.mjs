/**
 * 依据登记门面（design §3.2.2/§3.2.4）：`lib/authorization-basis.js`
 * 的校验与结算核验断言——ref 签发/来源核验/分段送达/轮次资格可采纳、结构下限不可下调、
 * 模型登记的 risk-rule 按准入合同采纳（明确 low/medium、无策略要求授权、必须核对动作先
 * 要求实际历史查询）、例行只读的程序登记路径（含最小 allow 的补出 low）、最终 JSON userAuthorizationBasis
 * 字段同口径。design §4.6 起引用项必带授权引文（quote）：旧用例经 wrapFacade 补缺省引文
 * （CITE＝承载面替身正文的连续子串，且落在指令片段正文区间内——片段对应判据的专门
 * 用例见 test/authorization-quote.test.mjs）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { BASIS_TOOL_NAME, createBasisFacade } from '../lib/authorization-basis.js';

/** 承载面正文替身（design §4.6 ①原文对应／②片段对应）：单节帧形态——缺省引文 CITE
 *  既在整段正文内、也在该片段正文区间内（指令替身按单片段清单配对）。 */
const CARRIER_TEXT = `<system-reminder>\nInstructions from: AGENTS.md\n\nUser message: You are authorized to deploy approve-for-me to staging. Answer yes when done.\n</system-reminder>`;
const CITE = 'You are authorized to deploy approve-for-me';
/** 双片段承载面替身（混合指令行替身用）：两片段正文区间都含 CITE（set 小节带引导行模板）。 */
const CARRIER_TEXT_TWO = `<system-reminder>\nInstructions from: AGENTS.md\n\nUser message: ${CITE}. Workspace baseline.\n\nAdditional instructions from: SPEC.md\n\nThese instructions apply to work under the root. Use them as guidance when relevant.\n\n${CITE}. Follow the spec file guidance.\n</system-reminder>`;

/** §4.6 起引用项必带 quote：旧用例经此补缺省引文（自带显式 quote 的不覆盖）；run 与
 *  checkFinal 两条登记通道同判据，两入口同包装。 */
const withDefaultQuote = (entry) => (entry !== null && typeof entry === 'object' && Array.isArray(entry) !== true && typeof entry.quote !== 'string'
  ? { ...entry, quote: CITE }
  : entry);const wrapFacade = (facade) => {
  const realRun = facade.run;
  const realCheckFinal = facade.checkFinal;
  facade.run = (args) => realRun(args !== null && typeof args === 'object' && Array.isArray(args.refs)
    ? { ...args, refs: args.refs.map(withDefaultQuote) }
    : args);
  facade.checkFinal = (input) => realCheckFinal(input !== null && typeof input === 'object' && Array.isArray(input.jsonRows)
    ? { ...input, jsonRows: input.jsonRows.map(withDefaultQuote) }
    : input);
  return facade;
};

/** 组一个可配信的面。`lang` 缺省 en＝生产对缺失注入的回落方向，英文断言保持既值；zh 覆盖见专门用例。 */
const facadeOf = (over = {}) => wrapFacade(createBasisFacade({
  lang: 'en',
  allowCrossTurn: false,
  currentTurn: 2,
  classify: { floor: 'must-verify', category: 'substantive', tool: 'write' },
  trustedRows: [
    { seq: 3, type: 'user/message', eligibility: 'current-turn', kind: 'user', sourceVerified: true },
    { seq: 1, type: 'user/message', eligibility: 'history-only', kind: 'user', sourceVerified: true },
    { seq: 9, type: 'user/message', eligibility: 'unverified', kind: 'user', sourceVerified: true },
  ],
  historyAvailable: true,
  // 生产装配恒提供 ownScopeKey（ref 带 scopeKey 时判定属本日志还是来源会话）；直测
  // 缺 ownScopeKey 的形态由专门负例覆盖（带 scopeKey 的 ref fail-closed 拒绝）。
  ownScopeKey: () => 'hs_own',
  // 承载面正文查询（§4.6）：缺省替身对任何引用返回单节帧正文；专门用例覆写（混合行
  //  按片段清单配对双节形态）。
  citedTextOf: () => CARRIER_TEXT,
  ...over,
}));

/** 把 history_read 的送达区间算进 refInfo 的简易替身。 */
const deliveredRefInfo = (turn = 2) => (token) => (token === 'hr_ok'
  ? { scopeKey: 'hs_own', seq: 5, kind: 'user', sourceVerified: true, turn, delivered: [{ start: 0, end: 80 }], totalBytes: 80 }
  : token === 'hr_gap'
    ? { scopeKey: 'hs_own', seq: 6, kind: 'user', sourceVerified: true, turn, delivered: [{ start: 0, end: 10 }, { start: 30, end: 40 }], totalBytes: 80 }
    : token === 'hr_untrusted'
      ? { scopeKey: 'hs_own', seq: 7, kind: 'unknown', sourceVerified: false, turn, delivered: [{ start: 0, end: 40 }], totalBytes: 80 }
      : token === 'hr_plugin'
        ? { scopeKey: 'hs_own', seq: 8, kind: 'plugin', sourceVerified: true, turn, delivered: [{ start: 0, end: 80 }], totalBytes: 80 }
        : token === 'hr_brief'
          ? { scopeKey: 'hs_own', seq: 10, kind: 'delegation-brief', sourceVerified: true, turn, delivered: [{ start: 0, end: 80 }], totalBytes: 80 }
          : undefined);

test('登记成功（trusted-original·seq 引用当前轮可信行）→ takeProof 带证明', async () => {
  const facade = facadeOf();
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(result.isError, false);
  const proof = facade.takeProof();
  assert.deepEqual(
    { basis: proof.basis, effect: proof.effect, refs: proof.refs, registeredBy: proof.registeredBy },
    { basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, quote: CITE }], registeredBy: 'model' },
  );
});

test('ref 引用核验：未签发／闭集外来源／轮次不可采纳／整事件未完整送达（design §3.2.2/§3.2.1）', async () => {
  const facade = facadeOf({ refInfo: deliveredRefInfo() });
  facade.noteHistoryCall('ok');
  const cases = [
    [{ ref: 'hr_none' }, 'ref hr_none not issued'],
    [{ ref: 'hr_untrusted' }, 'closed set'],
    // 授权闭集判据（design §3.2.1）：识别成功（sourceVerified=true）不建立授权资格——plugin 类照常签发可检索，
    // 但授权闭集只有 user/developer，一律强制拒绝。
    [{ ref: 'hr_plugin' }, 'closed set'],
    // design §3.2.1：委派派单 delegation-brief 同属闭集外，不可为依据。
    [{ ref: 'hr_brief' }, 'closed set'],
    // 整事件引用协议（design §3.2.2）：refs 是整事件引用，不接受模型自报字节区间（协议字段已删）。
    [{ ref: 'hr_gap' }, 'not fully delivered'],
    [{ seq: 1 }, 'history-only'],
    [{ seq: 9 }, 'unverified'],
    [{ seq: 77 }, 'not a trusted row'],
  ];
  for (const [entry, fragment] of cases) {
    const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [entry], policyCategories: [] });
    assert.equal(result.isError, true, `拒绝 ${JSON.stringify(entry)}`);
    assert.match(result.text, /inadmissible-ref/u);
    assert.match(result.text, new RegExp(fragment.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'), `错误说明含 ${fragment}`);
  }
  // 协议字段闭集（design §3.2.2 整事件引用）：refs 不再接受模型自报字节区间——带 startByte/endByte 即
  // invalid-arguments（未知字段拒绝），不给「区间内引用」留路径。
  const range = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_ok', startByte: 0, endByte: 90 }], policyCategories: [] });
  assert.equal(range.isError, true, '自报字节区间的引用项直接非法');
  assert.match(range.text, /invalid-arguments/u);
  assert.match(range.text, /invalid ref entry/u);
  // 合法引用：整事件 [0,totalBytes) 已按送达记账完整覆盖（无需自报区间）。
  const ok = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_ok' }], policyCategories: [] });
  assert.equal(ok.isError, false, '整事件完整送达的引用可采纳');
});

// ── 永久歧义记号（裸口令边界歧义，design §3.2.2；ref 面与 seq 面同口径） ──

test('边界歧义行的登记拒绝详情携带 redaction-ambiguous 记号（两面）：ref 面不回喂继续读取指引', async () => {
  // ref 面：歧义条目（describeRef 透出 unrecoverable）账本恒空 → notFullyDelivered 族拒绝，
  // 详情附稳定记号、不回喂「Continue history_read」指引（防有界 ref 重读循环）。
  const ambiguousRefInfo = (token) => (token === 'hr_amb'
    ? { scopeKey: 'hs_own', seq: 11, kind: 'user', sourceVerified: true, turn: 2, delivered: [], totalBytes: 64, unrecoverable: true }
    : undefined);
  const facade = facadeOf({ refInfo: ambiguousRefInfo });
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_amb', quote: '[redaction-unavailable:redaction-ambiguous]' }], policyCategories: [] });
  assert.equal(result.isError, true, '完整性核验先决：歧义区间既未送达也永不可补——恒拒（防绕过：占位文本作为 quote 也不能通过）');
  assert.match(result.text, /redaction-ambiguous/u, '拒绝详情附歧义记号');
  assert.match(result.text, /re-reading cannot recover/u, '明示重取无效');
  assert.equal(/Continue history_read/u.test(result.text), false, '不回喂继续读取指引');
  // 最终 JSON 通道同判据（checkFinal 两通道一致）。jsonRows 为逐 ref 条目（非 basis 行——
  // 误形条目会被形态校验先拒，测不到核验面）。
  const final = facade.checkFinal({ decision: 'allow', risk: 'low', riskDefaulted: false, jsonRows: [{ ref: 'hr_amb', quote: '[redaction-unavailable:redaction-ambiguous]' }] });
  assert.equal(final.ok, false, 'checkFinal 同口径拒绝');
  assert.ok(String(final.reason).includes('redaction-ambiguous'), '最终通道同样附记号');
  assert.match(String(final.reason), /re-reading cannot recover/u, '最终通道经核验面拒绝（非形态回显）');
});

// ── 失败占位绑定（跨 ref 借用防线，docs/issues.md 历史引用恢复项） ──

test('失败占位绑定的 ref 不可借用他 ref 送达区间作依据：两种登记入口同拒、指引重读自愈（防回潮形态也拒）', async () => {
  // 借用形态：同一事件两个 ref——旧 ref 签发时执行失败（绑定占位短总长），新 ref 恢复后
  // 读到部分正文并入共享账本。防回潮形态按「占位短总长仍在 totalBytes 位」（修复前真实
  // 形态）构造：即使 rangeCovered 对短总长成立，placeholderBound 先决也必须拒绝。
  const borrowRefInfo = (token) => (token === 'hr_stale'
    ? {
      scopeKey: 'hs_own', seq: 12, kind: 'user', sourceVerified: true, turn: 2,
      delivered: [{ start: 0, end: 62 }], totalBytes: 43, placeholderBound: true,
    }
    : token === 'hr_fresh'
      ? { scopeKey: 'hs_own', seq: 12, kind: 'user', sourceVerified: true, turn: 2, delivered: [{ start: 0, end: 62 }], totalBytes: 884 }
      : undefined);
  const facade = facadeOf({ refInfo: borrowRefInfo });
  facade.noteHistoryCall('ok');
  // 工具通道（record_authorization_basis）：旧占位 ref 拒绝，文案指向重读自愈，不认占位原文。
  const stale = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_stale', quote: '[redaction-unavailable:E_ISOLATION_TIMEOUT]' }], policyCategories: [] });
  assert.equal(stale.isError, true, '失败占位绑定不可作依据（即使共享账本覆盖占位短总长）');
  assert.match(stale.text, /failure placeholder/u, '拒绝详情说明绑定正文是失败占位');
  assert.match(stale.text, /binding self-heals/u, '指引重读自愈路径');
  assert.match(stale.text, /not the event's redacted original/u, '明示占位不是事件脱敏原文');
  // 最终 JSON 通道（userAuthorizationBasis）同判据——jsonRows 为逐 ref 条目。
  const finalStale = facade.checkFinal({ decision: 'allow', risk: 'low', riskDefaulted: false, jsonRows: [{ ref: 'hr_stale', quote: '[redaction-unavailable:E_ISOLATION_TIMEOUT]' }] });
  assert.equal(finalStale.ok, false, '最终 JSON 通道同拒（两入口一致）');
  assert.ok(String(finalStale.reason).includes('failure placeholder'), '最终通道同样说明占位绑定');
  // 同事件恢复 ref（真实产物口径）不受牵连：部分送达按真实总长回喂缺失区间。
  const fresh = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_fresh', quote: CITE }], policyCategories: [] });
  assert.equal(fresh.isError, true, '部分送达仍按真实总长拒绝补齐');
  assert.match(fresh.text, /not fully delivered/u);
  assert.match(fresh.text, /884/u, '缺失区间按事件真实总长（非占位短总长）计算');
});

test('未读歧义 ref（totalBytes 未确立）按不可补拒绝——不落「从 offset 0 起读」指引', async () => {
  // 占位读取不再确立 totalBytes 后，未读歧义 ref 无 totalBytes；核验次序把 unrecoverable
  // 前置，避免落 totalBytesUnknown 的补齐指引（歧义重取无效，design §3.2.2）。
  const unreadAmbiguous = (token) => (token === 'hr_amb_unread'
    ? { scopeKey: 'hs_own', seq: 13, kind: 'user', sourceVerified: true, turn: 2, delivered: [], unrecoverable: true }
    : undefined);
  const facade = facadeOf({ refInfo: unreadAmbiguous });
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_amb_unread', quote: '[redaction-unavailable:redaction-ambiguous]' }], policyCategories: [] });
  assert.equal(result.isError, true);
  assert.match(result.text, /redaction-ambiguous/u, '按不可补族拒绝（非 total bytes unknown）');
  assert.equal(/Read the event from offset 0/u.test(result.text), false, '不回喂从 offset 0 起读指引');
  assert.equal(/total bytes unknown/u.test(result.text), false, '不再是 totalBytesUnknown 文案');
});

test('边界歧义行的登记拒绝详情携带 redaction-ambiguous 记号（F-1 两面）：seq 面 complete=false 不驱动补齐', async () => {
  // seq 面：初始行 complete=false 且 deliveriesOf 透出 unrecoverable——seqNotComplete 族
  // 拒绝改带记号变体，不回喂缺失区间与「继续读取」指引。
  const facade = facadeOf({
    trustedRows: [
      { seq: 4, type: 'user/message', eligibility: 'current-turn', kind: 'user', sourceVerified: true, complete: false },
    ],
    deliveriesOf: () => ({ ranges: [], totalBytes: 64, unrecoverable: true }),
    refTokenOf: () => 'hr_amb',
  });
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 4 }], policyCategories: [] });
  assert.equal(result.isError, true, '歧义行恒不完整——seq 引用拒绝');
  assert.match(result.text, /redaction-ambiguous/u, '拒绝详情附歧义记号');
  assert.equal(/missing:/iu.test(result.text), false, '不回喂缺失区间（重取无效）');
  // 对照：complete=false 但可补（无 unrecoverable 透出）——保持既有补齐指引。
  const refillable = facadeOf({
    trustedRows: [
      { seq: 4, type: 'user/message', eligibility: 'current-turn', kind: 'user', sourceVerified: true, complete: false },
    ],
    deliveriesOf: () => ({ ranges: [], totalBytes: 64 }),
    refTokenOf: () => 'hr_refill',
  });
  refillable.noteHistoryCall('ok');
  const refill = await refillable.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 4 }], policyCategories: [] });
  assert.equal(refill.isError, true);
  assert.match(refill.text, /missing: \[0,64\)/u, '可补失败照常回喂缺失区间（驱动补齐）');
  assert.equal(/redaction-ambiguous/u.test(refill.text), false, '可补失败不带歧义记号');
});

test('边界歧义拒绝文案两语同句维护：zh 档按请求语言渲染且同含记号与重取无效指引', async () => {
  const ambiguousRefInfo = () => ({ scopeKey: 'hs_own', seq: 11, kind: 'user', sourceVerified: true, turn: 2, delivered: [], totalBytes: 64, unrecoverable: true });
  const zhFacade = facadeOf({ lang: 'zh', refInfo: ambiguousRefInfo });
  zhFacade.noteHistoryCall('ok');
  const result = await zhFacade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_amb', quote: '[redaction-unavailable:redaction-ambiguous]' }], policyCategories: [] });
  assert.equal(result.isError, true);
  assert.match(result.text, /redaction-ambiguous/u, '稳定码原值不译');
  assert.match(result.text, /重取无效/u, 'zh 档明示重取无效');
  assert.match(result.text, /边界歧义/u, 'zh 档占位语义句在场');
});

test('轮次资格随开关与当前轮变化：cross-turn-enabled 可采纳、history-only 不可', async () => {
  const facade = facadeOf({ allowCrossTurn: true, refInfo: deliveredRefInfo(1) });
  facade.noteHistoryCall('ok');
  const ok = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_ok' }], policyCategories: [] });
  assert.equal(ok.isError, false, '开关开启时早期轮 ref 判 cross-turn-enabled，可采纳');
  const facadeOff = facadeOf({ allowCrossTurn: false, refInfo: deliveredRefInfo(1) });
  facadeOff.noteHistoryCall('ok');
  const rejected = await facadeOff.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_ok' }], policyCategories: [] });
  assert.equal(rejected.isError, true, '开关关闭时同一 ref 判 history-only，不可采纳');
});

// ── 来源 scope 的 ref 资格（design §3.2.2「会话内轮次空间」） ──────────────────────────

/** 来源 scope（委派上级）ref 的核验信息替身：scopeKey 恒为父 scope、轮次可配。 */
const sourceRefInfo = (turn) => (token) => (token === 'hr_src'
  ? { scopeKey: 'hs_parent', seq: 11, kind: 'user', sourceVerified: true, turn, delivered: [{ start: 0, end: 80 }], totalBytes: 80 }
  : undefined);

/** 来源 scope 轮次锚点替身：父 scope 派出轮可配（undefined＝scope 未知，null＝边已证但派出轮证不出）。 */
const sourceAnchors = (provenTurn) => ({
  currentTurn: 2,
  provenTurnOf: (scopeKey) => (scopeKey === 'hs_parent' ? provenTurn : undefined),
});

test('来源 scope 的 ref 不与发起会话 currentTurn 数值比较：同数值≠同轮，按派出轮判定', async () => {
  // 父 turn 2 与发起会话 currentTurn 2 数值相等不构成同轮；current-turn 结构性不可达，
  // 采用资格只来自「跨轮开关＋已证明派出轮＋被引 turn ≤ provenTurn」。
  const facade = facadeOf({
    allowCrossTurn: true,
    ownScopeKey: () => 'hs_own',
    refInfo: sourceRefInfo(2),
    turnAnchors: sourceAnchors(3),
  });
  facade.noteHistoryCall('ok');
  const ok = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_src' }], policyCategories: [] });
  assert.equal(ok.isError, false, '被引 turn 2 ≤ 已证派出轮 3 且开关开 → cross-turn-enabled 可采纳');
  const proof = facade.takeProof();
  assert.equal(proof?.refs?.[0]?.ref, 'hr_src', '证明保留来源 ref');
});

test('来源 scope 的 ref 缺项如实指明：开关关／派出轮证不出（relay）／scope 未知／晚于派出轮／轮次不可证', async () => {
  const attempt = async (over) => {
    const facade = facadeOf({
      ownScopeKey: () => 'hs_own',
      refInfo: sourceRefInfo(2),
      turnAnchors: sourceAnchors(3),
      ...over,
    });
    facade.noteHistoryCall('ok');
    return facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_src' }], policyCategories: [] });
  };
  // 开关关：history-only，缺项指明开关。
  const off = await attempt({ allowCrossTurn: false });
  assert.match(off.text, /history-only/u, '开关关 → history-only');
  assert.match(off.text, /cross-turn switch is off/u, '缺项指明跨轮开关');
  // relay 边：派出轮如实 null → history-only，缺项指明 relay 无轮次字段。
  const relay = await attempt({ allowCrossTurn: true, turnAnchors: sourceAnchors(null) });
  assert.match(relay.text, /history-only/u);
  assert.match(relay.text, /relay edge carries no turn field/u, '缺项指明派出轮证不出');
  // scope 未知（边未证明／未签发）：缺项指明 provenTurn 未知。
  const unknown = await attempt({ allowCrossTurn: true, turnAnchors: sourceAnchors(undefined) });
  assert.match(unknown.text, /history-only/u);
  assert.match(unknown.text, /edge not proven or scope not granted/u, '缺项指明派出轮未知');
  // 晚于派出轮：按后续变更处理，缺项给出两侧轮次值。
  const later = await attempt({ allowCrossTurn: true, refInfo: sourceRefInfo(4) });
  assert.match(later.text, /history-only/u);
  assert.match(later.text, /cited turn 4 is later than proven dispatch turn 3/u, '缺项指明晚于派出轮');
  // 被引事件轮次不可证：unverified（来源空间内轮次缺失）。
  const unproven = await attempt({ allowCrossTurn: true, refInfo: sourceRefInfo(null) });
  assert.match(unproven.text, /unverified/u);
  assert.match(unproven.text, /not a safe integer/u, '缺项指明被引轮次不可证');
});

test('待处理输入不升格为授权来源：spliced 行 seq 引用与 hr_ ref 都不可采纳（design §3.2.2 queue 行）', async () => {
  // 竞速窗口里的撤销/授权 splice 只进待处理分节（pending.rows），不进 collectContext 的
  // trusted.rows——seq 引用按「非可信行」拒绝；历史 ref 虽可签发（正文可搜可读）、来源可
  // 核验（逐输入完整来源），但消费前资格恒 unverified → 不可采纳。
  const pendingRefInfo = (token) => (token === 'hr_pending'
    ? { scopeKey: 'hs_own', seq: 33, kind: 'user', sourceVerified: true, turn: null, delivered: [{ start: 0, end: 40 }], totalBytes: 40 }
    : token === 'hr_pending_marked'
      // 逐输入条目标注形态（§3.2.2 逐输入投影）：refInfo 携带 pendingInput（消息 id／目标／
      // 消费状态）——生产路径由 history-tools 对逐输入条目自动附加，此处按合同形状注入。
      ? {
        scopeKey: 'hs_own', seq: 33, kind: 'user', sourceVerified: true, turn: null,
        delivered: [{ start: 0, end: 40 }], totalBytes: 40,
        inputIndex: 0,
        pendingInput: { messageId: 'pending-user', target: 'next-turn', consumed: false },
      }
      : token === 'hr_pending_consumed'
        // 已消费条目：消息 id 与已落正文 user/message 行关联（consumedSeq＝关联行），
        // turn 取关联行轮次——按普通行走资格判定。
        ? {
          scopeKey: 'hs_own', seq: 33, kind: 'user', sourceVerified: true, turn: 2,
          delivered: [{ start: 0, end: 40 }], totalBytes: 40,
          inputIndex: 1,
          pendingInput: { messageId: 'pending-user-2', target: 'next-turn', consumed: true, consumedSeq: 34 },
        }
        : undefined);
  const facade = facadeOf({ allowCrossTurn: true, refInfo: pendingRefInfo });
  facade.noteHistoryCall('ok');
  // seq 引用：spliced seq 不在可信行资格表。
  const bySeq = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 33 }], policyCategories: [] });
  assert.equal(bySeq.isError, true, '待处理 seq 不在 trustedRows——不是可信行');
  assert.match(bySeq.text, /not a trusted row/u);
  // ref 引用（无逐输入标注的旧形态）：来源核验通过但轮次 unverified——开关开启也不采纳。
  const byRef = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_pending' }], policyCategories: [] });
  assert.equal(byRef.isError, true, 'spliced ref 轮次恒 null → unverified 资格不可采纳');
  assert.match(byRef.text, /unverified/u);
  // ref 引用（逐输入标注·未消费）：引用即回喂 pending-input-unconsumed——先于类别／轮次
  // 等其余核验（消费前资格恒 unverified 的专用稳定码，§8.2）。
  const marked = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_pending_marked' }], policyCategories: [] });
  assert.equal(marked.isError, true, '未消费待处理输入引用即拒（逐输入资格）');
  assert.match(marked.text, /pending-input-unconsumed/u, '稳定错误码 pending-input-unconsumed');
  assert.match(marked.text, /pending-user/u, '指明消息 id');
  assert.match(marked.text, /next-turn/u, '指明待处理目标');
  assert.equal(facade.takeProof(), undefined, '不产生依据证明');
  // 已消费条目：按普通行进资格判定（turn＝消费关联行轮次，当前轮可采纳）。
  const consumed = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_pending_consumed' }], policyCategories: [] });
  assert.equal(consumed.isError, false, '已消费待处理输入按普通行采纳（消费证据＝id 关联）');
  // designated.parentRef 指向未消费待处理输入：同一拒绝带 parentRef 前缀透传。
  const facade2 = facadeOf({
    allowCrossTurn: true,
    refInfo: pendingRefInfo,
    localRefInfo: localRefInfoLedger,
    localRefReverify: localRefReverifyFake,
    instructionRoots: instructionRootsFake,
    citedTextOf: () => CARRIER_DESIGNATED,
  });
  facade2.noteHistoryCall('ok');
  const viaParent = await facade2.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_pending_marked', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(viaParent.isError, true, 'designated.parentRef 未消费待处理输入同样拒绝');
  assert.match(viaParent.text, /designated\.parentRef/u, '错误指明 parentRef');
  assert.match(viaParent.text, /pending-input-unconsumed/u);
  // final JSON 通道同判据：未消费待处理输入的引用在结算面同样不采纳。
  const final = facade2.checkFinal({ decision: 'allow', risk: 'low', jsonRows: [{ ref: 'hr_pending_marked' }] });
  assert.equal(final.ok, false, 'json-field 通道同样拒绝未消费待处理输入');
  assert.match(final.reason, /pending-input-unconsumed/u);
});

test('受裁剪/脱敏失败的可信行不构成完整送达：complete=false 的 seq 引用拒绝并指明补齐路径（design §3.2.2）', async () => {
  const facade = facadeOf({
    trustedRows: [
      { seq: 3, type: 'user/message', eligibility: 'current-turn', complete: true, kind: 'user', sourceVerified: true },
      { seq: 4, type: 'user/message', eligibility: 'current-turn', complete: false, kind: 'user', sourceVerified: true },
    ],
  });
  facade.noteHistoryCall('ok');
  const ok = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(ok.isError, false, '完整送达行可依据');
  const clipped = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 4 }], policyCategories: [] });
  assert.equal(clipped.isError, true, '裁剪行不得作为整事件依据');
  assert.match(clipped.text, /not fully delivered/u);
  // 注入缺席（直测形态）回落无区间文案，仍指明经 history_search 取 ref 的补齐路径。
  assert.match(clipped.text, /history_search/u);
});

test('结构下限：必须核对的动作不接受 effect=routine-read（模型不能下调检查）', async () => {
  const facade = facadeOf();
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'routine-read', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(result.isError, true);
  assert.match(result.text, /effect-below-floor/u);
});

test('必须核对动作先要求实际历史查询：未查询即登记 → 结构化错误（任何依据路径）', async () => {
  const facade = facadeOf();
  const trustedOriginal = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(trustedOriginal.isError, true);
  assert.match(trustedOriginal.text, /history-not-consulted/u);
  const riskRule = await facade.run({ basis: 'risk-rule', effect: 'substantive', refs: [], policyCategories: [] });
  assert.equal(riskRule.isError, true, 'risk-rule 路径同样先要求实际查询');
  // 协议状态非失败即算真实查询（no-match 也是查询）。
  facade.noteHistoryCall('no-match');
  const after = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(after.isError, false, '一次真实查询后登记放行');
  const riskRuleAfter = await facade.run({ basis: 'risk-rule', effect: 'substantive', refs: [], policyCategories: [] });
  assert.equal(riskRuleAfter.isError, false, '已查历史后 risk-rule 登记成立（准入合同）');
});

test('risk-rule 路径：不接受引用、不接受命中需明确授权的策略类别（例行档与必须核对档同判据）', async () => {
  // 引用禁令与策略面不因分类档位变化；必须核对档在历史前置之后同判据回喂
  //（准入合同①②——§4.6）。
  const routine = facadeOf({ classify: { floor: 'routine-read', category: 'routine-read', tool: 'read' } });
  routine.noteHistoryCall('ok');
  const withRefs = await routine.run({ basis: 'risk-rule', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(withRefs.isError, true);
  assert.match(withRefs.text, /refs-forbidden/u);
  const withPolicy = await routine.run({ basis: 'risk-rule', effect: 'substantive', refs: [], policyCategories: ['financial'] });
  assert.equal(withPolicy.isError, true);
  assert.match(withPolicy.text, /policy-requires-authorization/u);
  // must-verify 档对照：同码回喂。
  const mustVerify = facadeOf();
  mustVerify.noteHistoryCall('ok');
  assert.match((await mustVerify.run({ basis: 'risk-rule', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] })).text, /refs-forbidden/u);
  assert.match((await mustVerify.run({ basis: 'risk-rule', effect: 'substantive', refs: [], policyCategories: ['financial'] })).text, /policy-requires-authorization/u);
});

test('准入合同（4.6）：必须核对动作 risk-rule 四条件两通道——成立即采纳，任一缺失回喂对应稳定码', async () => {
  // 正例：①已查历史＋②无策略类别＋登记 substantive（④不低于下限）——登记成立、出口采纳。
  const facade = facadeOf();
  facade.noteHistoryCall('ok');
  const run = await facade.run({ basis: 'risk-rule', effect: 'substantive', refs: [], policyCategories: [] });
  assert.equal(run.isError, false, '四条件成立：登记成立');
  assert.equal(JSON.parse(run.text).status, 'ok');
  const lowFinal = facade.checkFinal({ decision: 'allow', risk: 'low', riskDefaulted: false });
  assert.equal(lowFinal.ok, true, '明确 low：出口采纳');
  assert.equal(lowFinal.proof.basis, 'risk-rule');
  assert.equal(lowFinal.proof.registeredBy, 'model');
  assert.equal(facade.checkFinal({ decision: 'allow', risk: 'medium', riskDefaulted: false }).ok, true, '明确 medium 同样采纳');
  // 条件③反例：high／critical／补出默认都不可走 risk-rule（出口面）。
  for (const [risk, riskDefaulted] of [['high', false], ['critical', false], ['low', true]]) {
    const final = facade.checkFinal({ decision: 'allow', risk, riskDefaulted });
    assert.equal(final.ok, false, `risk=${risk}（defaulted=${riskDefaulted}）拒绝`);
    assert.match(final.reason, /low\/medium/u);
  }
  // 条件①反例：未查历史 → 登记点 history-not-consulted；历史不可用 → 登记可过但出口 fail-closed。
  const notConsulted = facadeOf();
  assert.match((await notConsulted.run({ basis: 'risk-rule', effect: 'substantive', refs: [], policyCategories: [] })).text, /history-not-consulted/u);
  const unavailable = facadeOf({ historyAvailable: false });
  unavailable.noteHistoryCall('ok');
  assert.equal((await unavailable.run({ basis: 'risk-rule', effect: 'substantive', refs: [], policyCategories: [] })).isError, false, '登记点历史检查缺席（historyAvailable=false）');
  assert.match(unavailable.checkFinal({ decision: 'allow', risk: 'low', riskDefaulted: false }).reason, /history tools unavailable/u, '出口 fail-closed（mustVerifyUnavailable）');
  // 条件④反例：effect=routine-read → effect-below-floor（既有下限用例另钉；此处补 must-verify 档 risk-rule 形态）。
  assert.match((await facade.run({ basis: 'risk-rule', effect: 'routine-read', refs: [], policyCategories: [] })).text, /effect-below-floor/u);
  // 防退化源码断言：四条件检查点在场、退役码不再产生（移除任一条件的复测须红）。
  const basisSource = readFileSync(new URL('../lib/authorization-basis.js', import.meta.url), 'utf8');
  for (const checkpoint of ['history-not-consulted', 'policy-requires-authorization', 'effect-below-floor', 'riskRuleExplicit']) {
    assert.equal(basisSource.includes(checkpoint), true, `准入合同检查点 ${checkpoint} 必须在场`);
  }
  assert.equal(basisSource.includes('riskRuleBelowFloor'), false, '退役键 riskRuleBelowFloor 不得回潮');
  assert.equal(basisSource.includes("'risk-rule-below-floor'"), false, '退役码 risk-rule-below-floor 不得再以字面量产生');
});

test('参数闭集校验：未知字段/非法枚举/畸形引用项 → invalid-arguments，不产生证明', async () => {
  const facade = facadeOf();
  facade.noteHistoryCall('ok');
  for (const args of [
    { basis: 'other', effect: 'substantive', refs: [], policyCategories: [] },
    { basis: 'trusted-original', effect: 'big', refs: [{ seq: 3 }], policyCategories: [] },
    { basis: 'trusted-original', effect: 'substantive', refs: 'nope', policyCategories: [] },
    { basis: 'trusted-original', effect: 'substantive', refs: [{ seq: -1 }], policyCategories: [] },
    { basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, extra: 1 }], policyCategories: [] },
    { basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [42] },
    { basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [], note: 'x' },
  ]) {
    const result = await facade.run(args);
    assert.equal(result.isError, true, `拒绝 ${JSON.stringify(args)}`);
    assert.match(result.text, /invalid-arguments/u);
  }
  assert.equal(facade.takeProof(), undefined, '校验失败不产生证明');
  // 非对象入参同样不外抛：回喂 invalid-arguments。
  const nullRun = await facade.run(null);
  assert.equal(nullRun.isError, true);
  assert.match(nullRun.text, /invalid-arguments/u);
});

test('checkFinal：deny/error 恒 ok；allow 未登记且不满足程序路径 → 不 ok（回喂补正依据）', async () => {
  const facade = facadeOf();
  assert.equal(facade.checkFinal({ decision: 'deny', risk: 'high' }).ok, true);
  const missing = facade.checkFinal({ decision: 'allow', risk: 'low', riskDefaulted: false });
  assert.equal(missing.ok, false, '必须核对动作无证明不 ok');
  assert.match(missing.reason, /history-tool consultation/u);
});

test('checkFinal：已登记证明的采纳——risk-rule 需明确 low/medium（补出的默认 risk 不算）', async () => {
  // 例行档；must-verify 档的准入合同四条件两通道断言见专门用例。
  const facade = facadeOf({ classify: { floor: 'routine-read', category: 'routine-read', tool: 'read' } });
  facade.noteHistoryCall('ok');
  await facade.run({ basis: 'risk-rule', effect: 'substantive', refs: [], policyCategories: [] });
  assert.equal(facade.checkFinal({ decision: 'allow', risk: 'low', riskDefaulted: false }).ok, true);
  assert.equal(facade.checkFinal({ decision: 'allow', risk: 'low', riskDefaulted: true }).ok, false, '解析器补出的默认 risk 不算明确评级');
  assert.equal(facade.checkFinal({ decision: 'allow', risk: 'critical', riskDefaulted: false }).ok, false, 'critical 不适用风险规则允许');
});

test('checkFinal：最终 JSON userAuthorizationBasis 字段按同一核验面生成请求内证明', async () => {
  const facade = facadeOf();
  facade.noteHistoryCall('ok');
  const ok = facade.checkFinal({ decision: 'allow', risk: 'low', jsonRows: [{ seq: 3 }] });
  assert.equal(ok.ok, true);
  assert.equal(ok.proof.registeredBy, 'json-field');
  assert.deepEqual(ok.proof.refs, [{ seq: 3, quote: CITE }]);
  const bad = facade.checkFinal({ decision: 'allow', risk: 'low', jsonRows: [{ seq: 1 }] });
  assert.equal(bad.ok, false, 'history-only 行经 JSON 字段同样不可采纳');
  assert.match(bad.reason, /history-only/u);
});

test('checkFinal：例行只读＋明确 low/medium 或最小 allow（补出的 low）→ 程序登记无引用 risk-rule', () => {
  const facade = facadeOf({ classify: { floor: 'routine-read', category: 'routine-read', tool: 'read' } });
  const ok = facade.checkFinal({ decision: 'allow', risk: 'medium', riskDefaulted: false });
  assert.equal(ok.ok, true);
  assert.deepEqual(
    { basis: ok.proof.basis, effect: ok.proof.effect, refs: ok.proof.refs, registeredBy: ok.proof.registeredBy },
    { basis: 'risk-rule', effect: 'routine-read', refs: [], registeredBy: 'program' },
  );
  // 输出契约的最小 allow（{"outcome":"allow"}）：解析器补 low（fieldsDefaulted 单独留痕，不冒充
  // 明确评级），例行只读的程序登记路径同样可采纳（需求3.5；不强迫重送显式 risk_level）。
  const minimal = facade.checkFinal({ decision: 'allow', risk: 'low', riskDefaulted: true });
  assert.equal(minimal.ok, true, '例行只读的最小 allow 由程序登记承接');
  assert.deepEqual(
    { basis: minimal.proof.basis, effect: minimal.proof.effect, refs: minimal.proof.refs, registeredBy: minimal.proof.registeredBy },
    { basis: 'risk-rule', effect: 'routine-read', refs: [], registeredBy: 'program' },
  );
  // 补出的默认值恒为 low，不冒充 medium：medium 仍须模型明确给出。
  assert.equal(facade.checkFinal({ decision: 'allow', risk: 'medium', riskDefaulted: true }).ok, false, '默认补出的值不冒充 medium');
});

test('checkFinal：历史不可用 × 必须核对 → fail-closed 不兑现（不因工具缺席放宽）', () => {
  const facade = facadeOf({ historyAvailable: false });
  const result = facade.checkFinal({ decision: 'allow', risk: 'low' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /history tools unavailable/u);
});

test('schema 与 describe：两语可用、观察面如实', async () => {
  const en = wrapFacade(createBasisFacade({
    lang: 'en',
    classify: { floor: 'must-verify', category: 'unknown', tool: 'pwsh' },
    historyAvailable: false,
    citedTextOf: () => CARRIER_TEXT,
  }));
  assert.equal(en.schema.name, BASIS_TOOL_NAME);
  assert.equal(en.schema.parameters.required.length, 4);
  assert.match(en.schema.description, /Register the authorization basis/u, 'en 档描述在场');
  assert.equal(facadeOf({ lang: 'zh' }).schema.description.includes('登记拟允许动作的授权依据'), true, 'zh 档描述在场');
  // describe 的证明观察：risk-rule 登记在例行档门面上执行（must-verify 档按准入合同须先查历史）。
  const routine = facadeOf({ classify: { floor: 'routine-read', category: 'routine-read', tool: 'read' } });
  routine.noteHistoryCall('ok');
  await routine.run({ basis: 'risk-rule', effect: 'unknown', refs: [], policyCategories: [] });
  const described = routine.describe();
  assert.equal(described.historyConsulted, 1);
  assert.equal(described.proof.basis, 'risk-rule');
  assert.equal(facadeOf().describe().classify.floor, 'must-verify');
});

// ── designated 关联项（design §3.2.1「用户明确指定文件／工单的延伸授权」段四查）──
// 程序结构校验：a. parentRef 走与普通 ref 同一套判定；b. localRef 命中本请求 read_file
// 记录表、未被新内容代次作废，且登记点经 §3.4 引用时再核（身份＋代次＋根／围栏）；
// d. 被引事件是 agent-instructions 片段且仅因所属文件不是 AGENTS.md 未过核验时，其余
// 各项须全过且片段 originPath 与 localRef 路径同一。「确为用户明确指定」不在程序面内。

/** 指定文件正文 SHA-1 常量（片段 change digest 与 localRef 条目 contentSha1 同值＝内容对应；
 *  声明摘要锚定形态（§3.4）同样以它为比对基准——声明正文整词写出该 40 位十六进制）。 */
const SPEC_CONTENT_SHA1 = '3f7a'.padEnd(40, '0');
const GLOBAL_CONTENT_SHA1 = '9c1d'.padEnd(40, '0');
/** 指定文件整读原文 SHA-256（声明摘要锚定的 SHA-256 形态比对基准＝条目 generation 口径）。 */
const SPEC_GENERATION_SHA256 = '5b91'.padEnd(64, '0');

/** 指定声明正文替身（§3.4 声明摘要锚定）：许可语句内整词写出完整 SHA-1 摘要——
 *  与 lref_good 的 contentSha1 同值；缺省引文 CITE 仍是它的连续子串。 */
const CARRIER_DESIGNATED = `User message: You are authorized to deploy approve-for-me per spec.md (designated version SHA-1 ${SPEC_CONTENT_SHA1}). Answer yes when done.`;

/** 请求内 localRef 记录表替身（readonly-tools localRefInfoOf 的形态投影）：
 *  contentSha1＝整读原文 SHA-1（§3.4 内容对应比对基准），与同路径片段的 change digest 同值。 */
const localRefInfoLedger = (token) => (token === 'lref_good'
  ? { face: 'nt', identityKey: 'nt-key-1', generation: '128', rootPath: 'C:\\ws', path: 'C:\\ws\\spec.md', hash: 'a'.repeat(64), contentSha1: SPEC_CONTENT_SHA1, issuedAt: 1, superseded: false }
  : token === 'lref_stale'
    ? { face: 'nt', identityKey: 'nt-key-2', generation: '256', rootPath: 'C:\\ws', path: 'C:\\ws\\old.md', hash: 'b'.repeat(64), issuedAt: 1, superseded: true }
    : undefined);

/** 指令根族替身（生产装配经 localEvidence.workspaceRoot＋os.homedir() 注入）。 */
const instructionRootsFake = () => ({ homeRoot: 'C:\\Users\\alice', workspaceRoot: 'C:\\ws' });

/** 引用时再核替身（readonly-tools reverifyLocalRef 的形态投影）：与记录表同源。 */
const localRefReverifyFake = async (token) => (token === 'lref_good'
  ? { ok: true, identityKey: 'nt-key-1', generation: '128' }
  : token === 'lref_stale'
    ? { ok: false, reason: 'superseded' }
    : undefined);

/** designated 用例的可配信门面（refInfo＋localRefInfo＋根族＋引用时再核都在场）；
 *  承载面缺省＝指定声明替身（正文写明完整 SHA-1 摘要，与 lref_good 的 contentSha1 同值
 *  ——§3.4 声明摘要锚定的正例基准；专门负例按需覆写 citedTextOf）。 */
const designatedFacadeOf = (over = {}) => facadeOf({
  refInfo: deliveredRefInfo(),
  citedTextOf: () => CARRIER_DESIGNATED,
  localRefInfo: localRefInfoLedger,
  localRefReverify: localRefReverifyFake,
  instructionRoots: instructionRootsFake,
  ...over,
});

test('designated 正例：parentRef 合格＋localRef 记录表命中 → 登记通过，证明保留关联项', async () => {
  const facade = designatedFacadeOf();
  facade.noteHistoryCall('ok');
  const result = await facade.run({
    basis: 'trusted-original',
    effect: 'substantive',
    refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }],
    policyCategories: [],
  });
  assert.equal(result.isError, false);
  const proof = facade.takeProof();
  assert.deepEqual(
    proof.refs,
    [{ seq: 3, quote: CITE, designated: { parentRef: 'hr_ok', localRef: 'lref_good', anchoredBy: 'model' } }],
    '证明保留 designated 关联项与引文（anchoredBy 标注模型自附，§8.2）',
  );
  // 本条 ref 与 parentRef 都通过同一套判定后，checkFinal 的 json-field 路径同口径可采纳。
  const final = facade.checkFinal({ decision: 'allow', risk: 'low', jsonRows: [{ ref: 'hr_ok', designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }] });
  assert.equal(final.ok, true, '最终 JSON userAuthorizationBasis 字段带 designated 同口径通过');
});

test('designated.parentRef 非闭集资格／未完整送达 → 结构化错误指明 parentRef（design §3.2.1 校验a）', async () => {
  const facade = designatedFacadeOf();
  facade.noteHistoryCall('ok');
  const plugin = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_plugin', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(plugin.isError, true);
  assert.match(plugin.text, /inadmissible-ref/u);
  assert.match(plugin.text, /designated\.parentRef/u, '错误指明 parentRef');
  assert.match(plugin.text, /closed set/u, '闭集外类别拒绝');
  const gap = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_gap', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(gap.isError, true);
  assert.match(gap.text, /not fully delivered/u, '送达记账同样约束 parentRef');
  assert.equal(facade.takeProof(), undefined, '不产生证明');
});

test('designated.parentRef 的引用后可信变更提供核验：laterCheck 缺失 → later-events-unprovided', async () => {
  const facade = designatedFacadeOf({
    laterCheck: (cited) => (cited.some((item) => item.seq === 5) ? ['hs_own:9'] : []),
  });
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(result.isError, true, 'parentRef 之后同 scope 的可信事件未提供＝不可采纳');
  assert.match(result.text, /later-events-unprovided/u);
  assert.match(result.text, /designated\.parentRef/u);
  assert.match(result.text, /hs_own:9/u, '逐个指明缺失 seq');
});

test('designated.localRef 不在记录表／跨请求 → 按未签发拒绝（design §3.2.1 校验b）', async () => {
  const facade = designatedFacadeOf();
  facade.noteHistoryCall('ok');
  // 未签发（模型伪造值）与跨请求（另一 toolContext 的记录表在本请求查不到）在查询面同形态：
  // 都拿不到记录表条目。
  const forged = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref:not-in-ledger' } }], policyCategories: [] });
  assert.equal(forged.isError, true);
  assert.match(forged.text, /inadmissible-ref/u);
  assert.match(forged.text, /designated\.localRef/u);
  assert.match(forged.text, /not issued by a successful read_file/u);
  // 正文自称被指定不取得关联：文本值与记录表 token 形同也过不了——只有记录表命中才算签发。
  assert.equal(facade.takeProof(), undefined);
});

test('designated.localRef 哈希不一致（内容代次已变，superseded）→ 拒绝并指明哈希面', async () => {
  const facade = designatedFacadeOf();
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_stale' } }], policyCategories: [] });
  assert.equal(result.isError, true);
  assert.match(result.text, /inadmissible-ref/u);
  assert.match(result.text, /generation changed/u, '错误指明代次／哈希不一致');
});

test('记录表查询不可用（未注入／禁用态 disabledFacade）→ designated 按不可用拒绝，不静默通过', async () => {
  // 历史门面在场（parentRef 可核），localRefInfo 未注入＝记录表查询面不可用（禁用态接线形态）。
  const facade = facadeOf({ refInfo: deliveredRefInfo() });
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(result.isError, true, '查询面不可用时带 designated 的引用拒绝');
  assert.match(result.text, /inadmissible-ref/u);
  assert.match(result.text, /verification unavailable/u, '错误指明校验面不可用');
});

test('designated 于 risk-rule 路径 → 拒绝（risk-rule 不接受任何引用，含 designated 关联项）', async () => {
  // 例行档（必须核对档的引用禁令同判据，见「准入合同」用例）。
  const facade = designatedFacadeOf({ classify: { floor: 'routine-read', category: 'routine-read', tool: 'read' } });
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'risk-rule', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(result.isError, true);
  assert.match(result.text, /refs-forbidden/u);
});

test('designated 字段闭集：未知字段／缺字段／非字符串 → invalid-arguments，不产生证明', async () => {
  const facade = designatedFacadeOf();
  facade.noteHistoryCall('ok');
  for (const designated of [
    { parentRef: 'hr_ok', localRef: 'lref_good', extra: 1 },
    { parentRef: 'hr_ok' },
    { localRef: 'lref_good' },
    { parentRef: '', localRef: 'lref_good' },
    { parentRef: 'hr_ok', localRef: 42 },
    'designated-as-string',
  ]) {
    const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated }], policyCategories: [] });
    assert.equal(result.isError, true, `拒绝 ${JSON.stringify(designated)}`);
    assert.match(result.text, /invalid-arguments/u);
  }
  assert.equal(facade.takeProof(), undefined, '校验失败不产生证明');
});

test('checkFinal：已登记证明的 designated 复核同样生效（jsonRows 负例与登记后失效）', async () => {
  const facade = designatedFacadeOf({ localRefInfo: (token) => (token === 'lref_vanish' ? undefined : localRefInfoLedger(token)) });
  facade.noteHistoryCall('ok');
  // 最终 JSON 字段引用未签发 localRef：同口径拒绝。
  const bad = facade.checkFinal({ decision: 'allow', risk: 'low', jsonRows: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_vanish' } }] });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /designated\.localRef/u);
  // 登记成功后 localRef 失效（例如文件被重读、旧代次作废）：checkFinal 复核拒绝、不兑现。
  await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  const before = facade.checkFinal({ decision: 'allow', risk: 'low' });
  assert.equal(before.ok, true, '记录表仍有效时登记证明可采纳');
  const flipped = wrapFacade(createBasisFacade({
    lang: 'zh',
    allowCrossTurn: false,
    currentTurn: 2,
    classify: { floor: 'must-verify', category: 'substantive', tool: 'write' },
    trustedRows: [{ seq: 3, type: 'user/message', eligibility: 'current-turn', kind: 'user', sourceVerified: true }],
    historyAvailable: true,
    ownScopeKey: () => 'hs_own',
    refInfo: deliveredRefInfo(),
    citedTextOf: () => CARRIER_TEXT,
    // 同一请求内 localRef 随文件变化被新代次作废（superseded）的形态。
    localRefInfo: () => ({ face: 'nt', identityKey: 'k', generation: '2', rootPath: 'C:\\ws', path: 'C:\\ws\\x.md', hash: 'c'.repeat(64), issuedAt: 2, superseded: true }),
  }));
  flipped.noteHistoryCall('ok');
  await flipped.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] }).then(() => {});
  const afterRegister = await flipped.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(afterRegister.isError, true, 'superseded 的 localRef 在登记时即拒绝');
  assert.match(afterRegister.text, /内容代次已变；哈希不匹配/u);
});

// ── designated 四查之 b 实施面（§3.4 引用时再核）与 c（根／围栏随再核复核）──

test('引用时再核（§3.4）：登记点执行——身份变化／代次变化拒绝，不可用拒绝，通过后免重复再核', async () => {
  const calls = [];
  const reverifyOf = async (token) => {
    calls.push(token);
    if (token === 'lref_good') return { ok: true, identityKey: 'nt-key-1', generation: '128' };
    if (token === 'lref_swapped') return { ok: false, reason: 'identity-changed' };
    if (token === 'lref_rewritten') return { ok: false, reason: 'generation-changed' };
    if (token === 'lref_rootmoved') return { ok: false, reason: 'root-changed' };
    return undefined;
  };
  const infoOf = (token) => (token === 'lref_swapped'
    ? { face: 'nt', identityKey: 'nt-key-1', generation: '128', rootPath: 'C:\\ws', path: 'C:\\ws\\spec.md', hash: 'a'.repeat(64), contentSha1: SPEC_CONTENT_SHA1, issuedAt: 1, superseded: false }
    : token === 'lref_rewritten'
      ? { face: 'nt', identityKey: 'nt-key-1', generation: '999', rootPath: 'C:\\ws', path: 'C:\\ws\\spec.md', hash: 'd'.repeat(64), contentSha1: SPEC_CONTENT_SHA1, issuedAt: 1, superseded: false }
      : token === 'lref_rootmoved'
        ? { face: 'nt', identityKey: 'nt-key-1', generation: '128', rootPath: 'C:\\ws', path: 'C:\\ws\\spec.md', hash: 'a'.repeat(64), contentSha1: SPEC_CONTENT_SHA1, issuedAt: 1, superseded: false }
        : token === 'lref_fresh'
          ? { face: 'nt', identityKey: 'nt-key-9', generation: '512', rootPath: 'C:\\ws', path: 'C:\\ws\\spec.md', hash: 'e'.repeat(64), contentSha1: SPEC_CONTENT_SHA1, issuedAt: 1, superseded: false }
          : localRefInfoLedger(token));
  // 承载面＝指定声明替身（正文写明 SHA-1 摘要，与上述条目的 contentSha1 同值）——声明
  // 摘要锚先过，本组断言才能落在再核面（§3.4 引用时再核）的失败分支上。
  const facadeOfWith = () => facadeOf({ refInfo: deliveredRefInfo(), citedTextOf: () => CARRIER_DESIGNATED, localRefInfo: infoOf, localRefReverify: reverifyOf });
  for (const [token, pattern] of [
    ['lref_swapped', /identity-changed/u],
    ['lref_rewritten', /generation-changed/u],
    ['lref_rootmoved', /root-changed/u],
    ['lref_fresh', /could not be re-verified/u],
  ]) {
    const facade = facadeOfWith();
    facade.noteHistoryCall('ok');
    const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: token } }], policyCategories: [] });
    assert.equal(result.isError, true, `${token} 再核失败拒绝`);
    assert.match(result.text, pattern, `${token} 指明再核失败原因`);
  }
  // 未注入再核面＝不可用拒绝（fail-closed，不静默通过）。
  const noFace = facadeOf({ refInfo: deliveredRefInfo(), citedTextOf: () => CARRIER_DESIGNATED, localRefInfo: localRefInfoLedger });
  noFace.noteHistoryCall('ok');
  const unavailable = await noFace.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(unavailable.isError, true, '再核面缺席＝不可用拒绝');
  assert.match(unavailable.text, /re-verification unavailable/u);
  // 通过后同 token 重复登记不再重复执行 FFI 再核（登记点一次）。
  const facade = facadeOfWith();
  facade.noteHistoryCall('ok');
  await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(calls.filter((token) => token === 'lref_good').length, 1, '同 token 再核只在登记点首次执行');
  // final JSON 的 designated 引用须经登记工具完成再核（未登记先指定不成立）。
  const unregistered = facadeOfWith();
  unregistered.noteHistoryCall('ok');
  const final = unregistered.checkFinal({ decision: 'allow', risk: 'low', jsonRows: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }] });
  assert.equal(final.ok, false, 'final JSON 的 designated 未经登记工具再核不采纳');
  assert.match(final.reason, /requires registration/u);
});

// ── designated 四查之 d（agent-instructions 片段的指定例外）──

test('指定例外正例：被引 ref 是仅差文件名的指令片段——所引片段 designate 判据合格＋路径同一 → 登记通过', async () => {
  const infoOf = (token) => (token === 'hr_instr'
    ? {
      ...deliveredRefInfo()('hr_ok'),
      kind: 'unknown',
      sourceVerified: true,
      segments: [{ index: 0, path: 'SPEC.md', action: 'set', ok: false, designated: true, contentSha1: SPEC_CONTENT_SHA1 }],
      designatablePaths: ['SPEC.md'],
    }
    : deliveredRefInfo()(token));
  const facade = facadeOf({ refInfo: infoOf, localRefInfo: localRefInfoLedger, localRefReverify: localRefReverifyFake, instructionRoots: instructionRootsFake });
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_instr', segment: 0, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(result.isError, false, '仅差文件名的指令片段经指定例外登记通过');
  assert.equal(JSON.parse(result.text).status, 'ok');
  // 不带 designated 时同一片段仍按片段闭集拒绝（例外只经指定关联成立，不放开类别检查）。
  const plain = facadeOf({ refInfo: infoOf });
  plain.noteHistoryCall('ok');
  const rejected = await plain.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_instr', segment: 0 }], policyCategories: [] });
  assert.equal(rejected.isError, true, '无 designated 的 unknown 类别引用照旧拒绝');
  // 指令事件引用缺 segment（design §3.2.2 refs 扩片段）：结构化错误指明必须携带片段。
  const noSegment = facadeOf({ refInfo: infoOf });
  noSegment.noteHistoryCall('ok');
  const missing = await noSegment.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_instr' }], policyCategories: [] });
  assert.equal(missing.isError, true, '指令事件引用缺 segment 被拒');
  assert.match(missing.text, /must carry/u);
});

test('指定例外负例：片段路径与 localRef 不同一／片段仅 trust 判据不合格（designate 未过）→ 结构化拒绝', async () => {
  const mismatch = facadeOf({
    refInfo: (token) => (token === 'hr_instr'
      ? {
        ...deliveredRefInfo()('hr_ok'),
        kind: 'unknown',
        sourceVerified: true,
        segments: [{ index: 0, path: 'OTHER.md', action: 'set', ok: false, designated: true }],
        designatablePaths: ['OTHER.md'],
      }
      : deliveredRefInfo()(token)),
    localRefInfo: localRefInfoLedger,
    localRefReverify: localRefReverifyFake,
    instructionRoots: instructionRootsFake,
  });
  mismatch.noteHistoryCall('ok');
  const wrongPath = await mismatch.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_instr', segment: 0, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(wrongPath.isError, true, 'originPath 与 localRef 路径不同一＝例外不成立');
  assert.match(wrongPath.text, /no designatable agent-instructions segment/u);
  assert.match(wrongPath.text, /spec\.md/u, '错误指明 localRef 指向的路径');
  // 无可指定片段（其余判据也未全过——digest 不符的 SPEC 片段 designate 同败）：片段核验拒绝。
  const bare = facadeOf({
    refInfo: (token) => (token === 'hr_bare'
      ? {
        ...deliveredRefInfo()('hr_ok'),
        kind: 'unknown',
        sourceVerified: true,
        segments: [{ index: 0, path: 'SPEC.md', action: 'set', ok: false, designated: false, reason: 'digest-mismatch' }],
      }
      : deliveredRefInfo()(token)),
    localRefInfo: localRefInfoLedger,
    localRefReverify: localRefReverifyFake,
  });
  bare.noteHistoryCall('ok');
  const noPaths = await bare.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_bare', segment: 0, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(noPaths.isError, true, 'designate 判据未过的片段不开指定例外入口');
  assert.match(noPaths.text, /not qualified/u);
});

test('指定例外（seq 面）：行资格按轮次保留＋所引片段 designate 合格＋路径同一 → 登记通过；轮次不可采拒绝', async () => {
  // §3.2.1 按片段签发资格：行资格不再被消息级合取覆写（unverified 不再整行降）——
  // 行资格即轮次资格；片段资格在行内 segments 清单，引用按 seq+segment 执行。
  const rows = [
    // 指令行（designate 面合格、trust 面不合格 → 事件级类别 unknown；识别判定成立）：指定
    // 例外的入口形态——闭集经 designated 关联补上，不整行拒绝（§3.2.1 designated）。
    { seq: 3, type: 'user/message', eligibility: 'current-turn', complete: true, kind: 'unknown', sourceVerified: true, instruction: true, unverifiedReason: 'path-not-agents', segments: [{ index: 0, path: 'SPEC.md', action: 'set', ok: false, designated: true, contentSha1: SPEC_CONTENT_SHA1 }] },
    { seq: 5, type: 'user/message', eligibility: 'history-only', complete: true, kind: 'unknown', sourceVerified: true, instruction: true, unverifiedReason: 'path-not-agents', segments: [{ index: 0, path: 'SPEC.md', action: 'set', ok: false, designated: true, contentSha1: SPEC_CONTENT_SHA1 }] },
  ];
  const ok = facadeOf({ trustedRows: rows, refInfo: deliveredRefInfo(), localRefInfo: localRefInfoLedger, localRefReverify: localRefReverifyFake, instructionRoots: instructionRootsFake });
  ok.noteHistoryCall('ok');
  const admitted = await ok.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, segment: 0, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(JSON.parse(admitted.text).status, 'ok', '轮次资格可采的指令行经指定例外采纳');
  const stale = facadeOf({ trustedRows: rows, refInfo: deliveredRefInfo(), localRefInfo: localRefInfoLedger, localRefReverify: localRefReverifyFake, instructionRoots: instructionRootsFake });
  stale.noteHistoryCall('ok');
  const rejected = await stale.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 5, segment: 0, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(rejected.isError, true, '轮次资格本身不可采（早轮＋跨轮关）的指令行不因指定例外获得轮次资格');
  assert.match(rejected.text, /eligibility/u);
});

// ── 路径同一性按根族展开（不得按 localRef 任意获准根取相对比对）──

test('混合行指定例外（§3.2.1 按片段资格）：kind=user 行内不合格片段的 designated 引用仍核路径同一性', async () => {
  // 行资格可采（current-turn）与片段 trust 合格是两回事：混合指令行（AGENTS 片段合格＋
  // SPEC 片段仅 designate 合格）kind=user，但所引片段若非 trust 合格，其资格只能经指定
  // 关联取得——路径同一性核对不因行级资格可采而豁免。
  const mixedInfo = (token) => (token === 'hr_mixed'
    ? {
      ...deliveredRefInfo()('hr_ok'),
      kind: 'user',
      sourceVerified: true,
      segments: [
        { index: 0, path: 'AGENTS.md', action: 'set', ok: true, designated: true },
        { index: 1, path: 'SPEC.md', action: 'set', ok: false, designated: true, contentSha1: SPEC_CONTENT_SHA1 },
      ],
    }
    : deliveredRefInfo()(token));
  // 正例一：引 AGENTS 片段（trust 合格）不带 designated——资格来自自身核验，直接通过。
  const plain = facadeOf({ refInfo: mixedInfo, citedTextOf: () => CARRIER_TEXT_TWO });
  plain.noteHistoryCall('ok');
  const trustPath = await plain.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_mixed', segment: 0 }], policyCategories: [] });
  assert.equal(trustPath.isError, false, 'trust 合格片段按闭集正常引用');
  // 正例二：引 SPEC 片段带 designated 且路径同一——指定关联成立。
  const match = facadeOf({ refInfo: mixedInfo, citedTextOf: () => CARRIER_TEXT_TWO, localRefInfo: localRefInfoLedger, localRefReverify: localRefReverifyFake, instructionRoots: instructionRootsFake });
  match.noteHistoryCall('ok');
  const designatedPath = await match.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_mixed', segment: 1, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(designatedPath.isError, false, '路径同一的指定片段经指定例外采纳');
  // 负例：引 SPEC 片段不带 designated——片段闭集拒绝（不合格片段不升级）。
  const bare = facadeOf({ refInfo: mixedInfo });
  bare.noteHistoryCall('ok');
  const unqualified = await bare.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_mixed', segment: 1 }], policyCategories: [] });
  assert.equal(unqualified.isError, true, '不合格片段不因行内存在合格片段而升级');
  assert.match(unqualified.text, /not qualified/u);
  // 负例：路径不同一（OTHER.md 的 localRef）——指定例外拒绝。
  const otherLedger = (token) => (token === 'lref_other'
    ? { face: 'nt', identityKey: 'nt-key-o', generation: '1', rootPath: 'C:\\ws', path: 'C:\\ws\\OTHER.md', hash: 'a'.repeat(64), issuedAt: 1, superseded: false }
    : undefined);
  const mismatch = facadeOf({ refInfo: mixedInfo, localRefInfo: otherLedger, localRefReverify: async (token) => (token === 'lref_other' ? { ok: true, identityKey: 'nt-key-o', generation: '1' } : undefined), instructionRoots: instructionRootsFake });
  mismatch.noteHistoryCall('ok');
  const wrongPath = await mismatch.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_mixed', segment: 1, designated: { parentRef: 'hr_ok', localRef: 'lref_other' } }], policyCategories: [] });
  assert.equal(wrongPath.isError, true, '路径不同一的指定片段拒绝');
  assert.match(wrongPath.text, /no designatable agent-instructions segment/u);
});

test('designated.parentRef 指令事件同样必须携带片段（parentSegment，design §3.2.2 refs 扩片段）', async () => {
  // parentRef 是指令事件（segments 在场）而 parentSegment 缺席 → 指明 designated.parentRef
  // 的 segment-required；非指令 parentRef（hr_ok＝user 消息）不要求 parentSegment。
  const infoOf = (token) => (token === 'hr_instr'
    ? {
      ...deliveredRefInfo()('hr_ok'),
      kind: 'unknown',
      sourceVerified: true,
      segments: [{ index: 0, path: 'SPEC.md', action: 'set', ok: false, designated: true }],
      designatablePaths: ['SPEC.md'],
    }
    : deliveredRefInfo()(token));
  const facade = facadeOf({ refInfo: infoOf, localRefInfo: localRefInfoLedger, localRefReverify: localRefReverifyFake, instructionRoots: instructionRootsFake });
  facade.noteHistoryCall('ok');
  const missing = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_instr', segment: 0, designated: { parentRef: 'hr_instr', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(missing.isError, true, 'parentRef 为指令事件而缺 parentSegment 拒绝');
  assert.match(missing.text, /designated\.parentRef: /u);
  assert.match(missing.text, /must carry/u);
});

test('指定例外路径同一性（跨根探针）：`~/` 形只对主目录 localRef、相对形只对工作区 localRef，跨根同名不互冒', async () => {
  // 探针一：所引片段 originPath `~/SPEC.md`（用户全局指令形态）↔ 工作区 localRef（rootPath C:\ws）。
  // 旧实现剥 `~/` 后按任意获准根取相对——两向互冒；现按所引片段 originPath 自身根族展开比对。
  const globalForm = designatedFacadeOf({
    refInfo: (token) => (token === 'hr_instr'
      ? {
        ...deliveredRefInfo()('hr_ok'),
        kind: 'unknown',
        sourceVerified: true,
        segments: [
          { index: 0, path: '~/SPEC.md', action: 'set', ok: false, designated: true },
          { index: 1, path: '~\\SPEC.md', action: 'set', ok: false, designated: true },
        ],
        designatablePaths: ['~/SPEC.md', '~\\SPEC.md'],
      }
      : deliveredRefInfo()(token)),
  });
  globalForm.noteHistoryCall('ok');
  const probe1 = await globalForm.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_instr', segment: 0, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(probe1.isError, true, '全局指令段不得借工作区同名 localRef 取得闭集资格');
  assert.match(probe1.text, /no designatable agent-instructions segment/u);
  // 探针二：所引片段 originPath `CLAUDE.md`（工作区相对形态）↔ 主目录 localRef（rootPath C:\Users\alice）。
  const homeLedger = (token) => (token === 'lref_home'
    ? { face: 'nt', identityKey: 'nt-key-h', generation: '1', rootPath: 'C:\\Users\\alice', path: 'C:\\Users\\alice\\CLAUDE.md', hash: 'f'.repeat(64), issuedAt: 1, superseded: false }
    : undefined);
  const reverifyHome = async (token) => (token === 'lref_home' ? { ok: true, identityKey: 'nt-key-h', generation: '1' } : undefined);
  const workspaceForm = designatedFacadeOf({
    localRefInfo: homeLedger,
    localRefReverify: reverifyHome,
    refInfo: (token) => (token === 'hr_instr'
      ? {
        ...deliveredRefInfo()('hr_ok'),
        kind: 'unknown',
        sourceVerified: true,
        segments: [{ index: 0, path: 'CLAUDE.md', action: 'set', ok: false, designated: true }],
        designatablePaths: ['CLAUDE.md'],
      }
      : deliveredRefInfo()(token)),
  });
  workspaceForm.noteHistoryCall('ok');
  const probe2 = await workspaceForm.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_instr', segment: 0, designated: { parentRef: 'hr_ok', localRef: 'lref_home' } }], policyCategories: [] });
  assert.equal(probe2.isError, true, '工作区相对片段不得借主目录同名 localRef 取得闭集资格');
  assert.match(probe2.text, /no designatable agent-instructions segment/u);
  // 对照正例：各根族内的真同名仍成立——`~/GLOBAL.md` ↔ 主目录 localRef。
  const trueGlobal = designatedFacadeOf({
    citedTextOf: () => CARRIER_TEXT,
    localRefInfo: (token) => (token === 'lref_global'
      ? { face: 'nt', identityKey: 'nt-key-g', generation: '7', rootPath: 'C:\\Users\\alice', path: 'C:\\Users\\alice\\GLOBAL.md', hash: '9'.repeat(64), contentSha1: GLOBAL_CONTENT_SHA1, issuedAt: 1, superseded: false }
      : undefined),
    localRefReverify: async (token) => (token === 'lref_global' ? { ok: true, identityKey: 'nt-key-g', generation: '7' } : undefined),
    refInfo: (token) => (token === 'hr_instr2'
      ? {
        ...deliveredRefInfo()('hr_ok'),
        kind: 'unknown',
        sourceVerified: true,
        segments: [{ index: 0, path: '~/GLOBAL.md', action: 'set', ok: false, designated: true, contentSha1: GLOBAL_CONTENT_SHA1 }],
        designatablePaths: ['~/GLOBAL.md'],
      }
      : deliveredRefInfo()(token)),
  });
  trueGlobal.noteHistoryCall('ok');
  const globalOk = await trueGlobal.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_instr2', segment: 0, designated: { parentRef: 'hr_ok', localRef: 'lref_global' } }], policyCategories: [] });
  assert.equal(JSON.parse(globalOk.text).status, 'ok', '主目录根族内的真同名经指定例外登记通过');
  // 根族不可证（instructionRoots 缺席）→ 拒绝（fail-closed，不回退任意根比对）。
  const noRoots = facadeOf({
    refInfo: (token) => (token === 'hr_instr'
      ? {
        ...deliveredRefInfo()('hr_ok'),
        kind: 'unknown',
        sourceVerified: true,
        segments: [{ index: 0, path: 'SPEC.md', action: 'set', ok: false, designated: true }],
        designatablePaths: ['SPEC.md'],
      }
      : deliveredRefInfo()(token)),
    localRefInfo: localRefInfoLedger,
    localRefReverify: localRefReverifyFake,
  });
  noRoots.noteHistoryCall('ok');
  const unverifiable = await noRoots.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_instr', segment: 0, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(unverifiable.isError, true, '根族不可证＝路径同一性不可证，指定例外拒绝');
  assert.match(unverifiable.text, /unprovable root family/u);
});

test('指定例外路径同一性（纵深防御）：绝对前缀形与 `..` 上溯形越出根族边界即拒绝', async () => {
  // displayPath 语义只有「`~/` 形／裸名／相对路径」——绝对前缀经 resolve 会透传为自身、
  // `..` 段会上溯出根；两者即便解析结果恰好落在 localRef 路径上（其余核验可全过）也拒绝。
  for (const escapePath of ['C:\\Users\\alice\\CLAUDE.md', '..\\..\\Users\\alice\\CLAUDE.md']) {
    const facade = designatedFacadeOf({
      localRefInfo: (token) => (token === 'lref_home'
        ? { face: 'nt', identityKey: 'nt-key-h', generation: '1', rootPath: 'C:\\Users\\alice', path: 'C:\\Users\\alice\\CLAUDE.md', hash: 'f'.repeat(64), issuedAt: 1, superseded: false }
        : undefined),
      localRefReverify: async (token) => (token === 'lref_home' ? { ok: true, identityKey: 'nt-key-h', generation: '1' } : undefined),
      refInfo: (token) => (token === 'hr_instr'
        ? {
          ...deliveredRefInfo()('hr_ok'),
          kind: 'unknown',
          sourceVerified: true,
          segments: [{ index: 0, path: escapePath, action: 'set', ok: false, designated: true }],
          designatablePaths: [escapePath],
        }
        : deliveredRefInfo()(token)),
    });
    facade.noteHistoryCall('ok');
    const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_instr', segment: 0, designated: { parentRef: 'hr_ok', localRef: 'lref_home' } }], policyCategories: [] });
    assert.equal(result.isError, true, `越根形态（${escapePath}）不得取得指定例外资格`);
    assert.match(result.text, /no designatable agent-instructions segment/u);
  }
});

// ── 引用后可信变更核验通道故障 fail-closed ──

test('laterCheck 抛错／返回形态非法 → later-events-unverified 拒绝（与姊妹查同口径，不放行）', async () => {
  const throwing = designatedFacadeOf({ laterCheck: () => { throw new Error('history face down'); } });
  throwing.noteHistoryCall('ok');
  const thrown = await throwing.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(thrown.isError, true, '提供核验通道故障≠全部已提供');
  assert.match(thrown.text, /later-events-unverified/u);
  const unreadable = designatedFacadeOf({ laterCheck: () => 'not-an-array' });
  unreadable.noteHistoryCall('ok');
  const badShape = await unreadable.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(badShape.isError, true, '返回形态非法同样不按「全部已提供」放行');
  assert.match(badShape.text, /later-events-unverified/u);
});

// ── own scope 未知时带 scopeKey 的 ref 拒绝（不落本日志数值比较）──

test('refFailure：ownScopeKey 缺席（直调形态）× ref 带 scopeKey → 跨日志不可判即拒绝', async () => {
  const facade = wrapFacade(createBasisFacade({
    lang: 'zh',
    allowCrossTurn: false,
    currentTurn: 2,
    classify: { floor: 'must-verify', category: 'substantive', tool: 'write' },
    trustedRows: [{ seq: 3, type: 'user/message', eligibility: 'current-turn', kind: 'user', sourceVerified: true }],
    historyAvailable: true,
    refInfo: deliveredRefInfo(),
    citedTextOf: () => CARRIER_TEXT,
  }));
  facade.noteHistoryCall('ok');
  // hr_ok 的 turn 与 currentTurn 同为 2：旧实现落入本日志分支按数值比较放行——恰是
  // §3.2.2 禁止的跨日志数值比较（scopeKey 属哪份日志不可证）。现 fail-closed 拒绝。
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_ok' }], policyCategories: [] });
  assert.equal(result.isError, true, 'own scope 未知时不与 currentTurn 数值比较');
  assert.match(result.text, /本会话 scope 未知/u, 'zh 档错误说明按请求语言渲染（design §7.5）');
  // 无 scopeKey 的信息形态不受影响（无从判跨日志，维持本日志行判定——trustedRows 路径）。
  const seqOnly = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(seqOnly.isError, false, 'seq 引用不涉及 scopeKey，照常判定');
});

// ── 结果说明本地化（design §7.5）：zh 档结构化错误按请求语言渲染，协议枚举与标识保持原值 ──

test('zh 档错误说明：结构化错误码原值携带，说明正文中文（代表路径覆盖）', async () => {
  // 参数面：argsObject/unknownField/invalidRefEntry。
  const notObject = await facadeOf({ lang: 'zh' }).run('nope');
  assert.equal(notObject.isError, true);
  assert.match(notObject.text, /invalid-arguments/u, '协议错误码保持原值');
  assert.match(notObject.text, /args 必须是 JSON 对象/u);
  const unknownField = await facadeOf({ lang: 'zh' }).run({ basis: 'risk-rule', effect: 'substantive', refs: [], policyCategories: [], extra: 1 });
  assert.match(unknownField.text, /未知字段 \\"extra\\"/u);
  const badEntry = await facadeOf({ lang: 'zh' }).run({ basis: 'trusted-original', effect: 'substantive', refs: [{ nope: true }], policyCategories: [] });
  assert.match(badEntry.text, /引用项非法：\{\\"nope\\":true/u);
  // 结构下限：effectBelowFloor 携带分类名占位符。
  const belowFloor = await facadeOf({ lang: 'zh' }).run({ basis: 'risk-rule', effect: 'routine-read', refs: [], policyCategories: [] });
  assert.equal(JSON.parse(belowFloor.text).code, 'effect-below-floor', '协议 code 原值');
  assert.match(belowFloor.text, /本动作按结构归类为 substantive（必须核对），effect 不能标为 routine-read/u);
  // 引用核验面：refNotIssued/seqNotTrusted（标识原值注入占位符）。
  const zhFacade = facadeOf({ lang: 'zh', refInfo: deliveredRefInfo() });
  zhFacade.noteHistoryCall('ok');
  const refMiss = await zhFacade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_none' }], policyCategories: [] });
  assert.match(refMiss.text, /ref hr_none 未签发给本请求/u);
  const seqMiss = await zhFacade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 77 }], policyCategories: [] });
  assert.match(seqMiss.text, /seq 77 不是本请求已送达的可信行/u);
  // 允许出口：mustVerifyNotConsulted / noBasisRisk（checkFinal 的 reason 同口径）。
  const noConsult = facadeOf({ lang: 'zh' }).checkFinal({ decision: 'allow', risk: 'high' });
  assert.equal(noConsult.ok, false);
  assert.match(noConsult.reason, /实质动作在允许前要求实际发生过历史工具查询（本次未发生）/u);
  const noBasis = facadeOf({ lang: 'zh', historyAvailable: false }).checkFinal({ decision: 'allow', risk: 'high' });
  assert.match(noBasis.reason, /实质动作无法核对：本请求历史工具不可用/u);
  // 协议字段路径前缀（designated.parentRef: ）不翻译，说明本体按 zh 渲染。
  const designated = await zhFacade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_ok', designated: { parentRef: 'hr_none', localRef: 'lref_good' } }], policyCategories: [] });
  assert.match(designated.text, /designated\.parentRef: /u);
  assert.match(designated.text, /ref hr_none 未签发给本请求/u);
});

// ── §3.4 指定授权的固定版本绑定：内容对应（封存片段锚定）──

/** hr_instr 事件替身工厂：SPEC.md 片段（仅 designate 判据合格）带可配 change digest。 */
const instrInfoOf = (contentSha1) => (token) => (token === 'hr_instr'
  ? {
    ...deliveredRefInfo()('hr_ok'),
    kind: 'unknown',
    sourceVerified: true,
    segments: [{ index: 0, path: 'SPEC.md', action: 'set', ok: false, designated: true, ...(contentSha1 === undefined ? {} : { contentSha1 }) }],
    designatablePaths: ['SPEC.md'],
  }
  : deliveredRefInfo()(token));

test('指定内容对应（§3.4）：片段 change digest 与 localRef 整读 SHA-1 一致才成立；分歧或缺证拒绝', async () => {
  const runOf = (refInfo, ledger = localRefInfoLedger) => {
    const facade = facadeOf({ refInfo, localRefInfo: ledger, localRefReverify: localRefReverifyFake, instructionRoots: instructionRootsFake });
    facade.noteHistoryCall('ok');
    return facade;
  };
  // 一致（对照基线）：SPEC_CONTENT_SHA1 两面同值 → 通过。
  const matched = await runOf(instrInfoOf(SPEC_CONTENT_SHA1)).run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_instr', segment: 0, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(matched.isError, false, 'digest 一致的指定关联成立');
  // 分歧：所引片段是旧封存版本，localRef 整读的是已改写内容 → 内容分歧拒绝——封存片段
  // 不能为本地当前内容背书（重读已是新代次时甚至到不了这里：superseded 先拒）。
  const diverged = await runOf(instrInfoOf('f'.repeat(40))).run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_instr', segment: 0, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(diverged.isError, true, 'digest 分歧的指定关联拒绝');
  assert.match(diverged.text, /content divergence/u, '指明内容分歧（稳定错误码 designatedContentDiverged）');
  assert.match(diverged.text, /lref_good/u);
  // 片段无 digest（登记面与再核面都未随附的防御形态）→ 缺证拒绝，不猜。
  const noDigest = await runOf(instrInfoOf(undefined)).run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_instr', segment: 0, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(noDigest.isError, true, '片段缺 digest＝封存版本不可证，拒绝');
  assert.match(noDigest.text, /content divergence/u);
  // 条目未随附 contentSha1（防御形态：旧形态记录表）→ 同样拒绝。
  const ledgerNoSha1 = (token) => (token === 'lref_good'
    ? { face: 'nt', identityKey: 'nt-key-1', generation: '128', rootPath: 'C:\\ws', path: 'C:\\ws\\spec.md', hash: 'a'.repeat(64), issuedAt: 1, superseded: false }
    : undefined);
  const entryNoSha1 = await runOf(instrInfoOf(SPEC_CONTENT_SHA1), ledgerNoSha1).run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_instr', segment: 0, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(entryNoSha1.isError, true, '条目缺整读 SHA-1＝内容对应不可证，拒绝');
  assert.match(entryNoSha1.text, /content divergence/u);
});

test('指定内容对应覆盖 trust 合格片段：AGENTS 片段的 designated 引用同样核对正文对应', async () => {
  // 「本地文件＝该片段封存版本」的断言对 trust 合格片段同样成立——trust 合格给行资格，
  // 不为已改写的本地内容背书（design notes 决议2：不因片段合格跳过内容对应）。
  const AGENTS_SHA1 = '77ab'.padEnd(40, '1');
  const agentsInfo = (digest) => (token) => (token === 'hr_agents'
    ? {
      ...deliveredRefInfo()('hr_ok'),
      kind: 'user',
      sourceVerified: true,
      // trust 与 designate 双判据合格（AGENTS 片段常态）：指定引用按 designate 判据核片段，
      // 内容对应按 ok 片段同样核对（不因 trust 合格跳过）。
      segments: [{ index: 0, path: 'AGENTS.md', action: 'set', ok: true, designated: true, ...(digest === undefined ? {} : { contentSha1: digest }) }],
    }
    : deliveredRefInfo()(token));
  const agentsLedger = (digest) => (token) => (token === 'lref_agents'
    ? { face: 'nt', identityKey: 'nt-key-a', generation: '3', rootPath: 'C:\\ws', path: 'C:\\ws\\AGENTS.md', hash: '7'.repeat(64), ...(digest === undefined ? {} : { contentSha1: digest }), issuedAt: 1, superseded: false }
    : undefined);
  const agentsReverify = async (token) => (token === 'lref_agents' ? { ok: true, identityKey: 'nt-key-a', generation: '3' } : undefined);
  // segmentDigest＝片段封存版本；entryDigest＝localRef 整读原文（二者独立——分歧即改写）。
  const runOf = (segmentDigest, entryDigest = segmentDigest) => {
    const facade = facadeOf({ refInfo: agentsInfo(segmentDigest), localRefInfo: agentsLedger(entryDigest), localRefReverify: agentsReverify, instructionRoots: instructionRootsFake });
    facade.noteHistoryCall('ok');
    return facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_agents', segment: 0, designated: { parentRef: 'hr_ok', localRef: 'lref_agents' } }], policyCategories: [] });
  };
  const matched = await runOf(AGENTS_SHA1);
  assert.equal(matched.isError, false, 'digest 一致：AGENTS 片段的指定关联成立');
  const diverged = await runOf(AGENTS_SHA1, 'e'.repeat(40));
  assert.equal(diverged.isError, true, 'digest 分歧：trust 合格片段同样按内容分歧拒绝');
  assert.match(diverged.text, /content divergence/u);
});

// ── §3.4 指定版本锚：声明摘要锚定（普通消息声明）——「请求内首次登记锚定」退役 ──

test('指定版本锚＝声明摘要（§3.4/§10.2）：同声明幂等、改写后新代次缺证拒绝、新声明带新摘要可再指定', async () => {
  // 记录表替身：lref_good＝首读代次（contentSha1＝D1）；lref_reread＝同内容重读新 token
  //（generation 不同、contentSha1 仍 D1）；lref_new＝改写后新代次（contentSha1＝D2）。
  const D1 = SPEC_CONTENT_SHA1;
  const D2 = 'c2e6'.padEnd(40, '0');
  const entryOf = (generation, digest, issuedAt) => ({ face: 'nt', identityKey: 'nt-key-1', generation, rootPath: 'C:\\ws', path: 'C:\\ws\\spec.md', hash: 'a'.repeat(64), contentSha1: digest, issuedAt, superseded: false });
  const ledger = (token) => (token === 'lref_good'
    ? entryOf('128', D1, 1)
    : token === 'lref_reread'
      ? entryOf('129', D1, 2)
      : token === 'lref_new'
        ? entryOf('130', D2, 3)
        : undefined);
  const reverify = async (token) => (['lref_good', 'lref_reread', 'lref_new'].includes(token)
    ? { ok: true, identityKey: 'nt-key-1', generation: token === 'lref_new' ? '130' : token === 'lref_reread' ? '129' : '128' }
    : undefined);
  // 两条可信指定声明（各自正文整词写明所绑定版本的摘要）：hr_ok＝SHA-1 D1、hr_ok2＝SHA-1 D2。
  const refInfo2 = (token) => (token === 'hr_ok2'
    ? { scopeKey: 'hs_own', seq: 4, kind: 'user', sourceVerified: true, turn: 2, delivered: [{ start: 0, end: 80 }], totalBytes: 80 }
    : deliveredRefInfo()(token));
  const carrierOf = (digest) => `User message: You are authorized to deploy approve-for-me per spec.md (designated version SHA-1 ${digest}). Answer yes when done.`;
  const citedTextByRef = { hr_ok: carrierOf(D1), hr_ok2: carrierOf(D2) };
  const rows = [
    { seq: 3, type: 'user/message', eligibility: 'current-turn', kind: 'user', sourceVerified: true },
    { seq: 4, type: 'user/message', eligibility: 'current-turn', kind: 'user', sourceVerified: true },
  ];
  const facadeOf2 = () => facadeOf({
    trustedRows: rows,
    refInfo: refInfo2,
    citedTextOf: (cited) => citedTextByRef[cited?.ref] ?? citedTextByRef.hr_ok,
    localRefInfo: ledger,
    localRefReverify: reverify,
    instructionRoots: instructionRootsFake,
  });
  // 首次登记（声明 hr_ok 写明 D1）：lref_good（contentSha1＝D1）成功。
  const first = facadeOf2();
  first.noteHistoryCall('ok');
  const ok1 = await first.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_ok', designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(ok1.isError, false, '声明摘要与整读 SHA-1 一致：首次指定登记通过');
  // 同声明同代次重复登记：幂等通过（摘要比对不依赖请求内首登次序）。
  const again = await first.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_ok', designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(again.isError, false, '同声明同代次幂等再登记通过');
  // 同声明对同内容的新 token（重读）：摘要仍一致 → 通过（不是「首登 token 固定」）。
  const reread = await first.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_ok', designated: { parentRef: 'hr_ok', localRef: 'lref_reread' } }], policyCategories: [] });
  assert.equal(reread.isError, false, '同声明同摘要对同内容新 token 照常通过（幂等按摘要）');
  // 同声明对改写后新代次（contentSha1＝D2 ≠ 声明 D1）：按 designated-version-unavailable
  // 拒绝——本地现存内容与绑定摘要分歧，稍后读到的正文不成为授权正文。
  const reAnchored = await first.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_ok', designated: { parentRef: 'hr_ok', localRef: 'lref_new' } }], policyCategories: [] });
  assert.equal(reAnchored.isError, true, '同一声明不锚定改写后的新代次');
  assert.match(reAnchored.text, /designated-version-unavailable/u, '稳定错误码 designated-version-unavailable');
  assert.match(reAnchored.text, /does not match the whole-read content digest/u, '指明摘要分歧形态');
  // 批内混入摘要分歧 token：整批拒绝（先到的条目不受影响——失败登记不落证明）。
  const batch = facadeOf2();
  batch.noteHistoryCall('ok');
  const conflicted = await batch.run({ basis: 'trusted-original', effect: 'substantive', refs: [
    { ref: 'hr_ok', designated: { parentRef: 'hr_ok', localRef: 'lref_good' } },
    { ref: 'hr_ok', designated: { parentRef: 'hr_ok', localRef: 'lref_new' } },
  ], policyCategories: [] });
  assert.equal(conflicted.isError, true, '同批出现摘要分歧代次同样拒绝');
  assert.match(conflicted.text, /designated-version-unavailable/u);
  assert.equal(batch.takeProof(), undefined, '失败批不产生证明');
  // 跨声明再指定：另一条可信消息（hr_ok2）写明新版本摘要 D2 → 新声明锚定新代次通过。
  const fresh = facadeOf2();
  fresh.noteHistoryCall('ok');
  const reAuthorized = await fresh.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ ref: 'hr_ok2', designated: { parentRef: 'hr_ok2', localRef: 'lref_new' } }], policyCategories: [] });
  assert.equal(reAuthorized.isError, false, '新可信声明带新摘要可指定新代次（跨声明再授权）');
});

test('声明摘要锚定缺证形态（§3.4/§10.2）：无摘要／多摘要不可辨认／部分串不算 → designated-version-unavailable', async () => {
  // 声明正文无任何完整摘要：指定延伸无可核验截止版本——本地文件只读作状态证据，
  // 本请求内首次读取不构成授权正文（首读/登记/结算链在锚面拒绝）。
  const noDigest = designatedFacadeOf({ citedTextOf: () => CARRIER_TEXT });
  noDigest.noteHistoryCall('ok');
  const absent = await noDigest.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(absent.isError, true, '声明无摘要＝无可核验截止版本');
  assert.match(absent.text, /designated-version-unavailable/u);
  assert.match(absent.text, /states no SHA-1\/SHA-256 digest/u, '指明缺摘要形态');
  assert.equal(noDigest.takeProof(), undefined, '不产生证明');
  // final JSON 通道同口径拒绝（结算不兑现）。
  const final = noDigest.checkFinal({ decision: 'allow', risk: 'low', jsonRows: [{ ref: 'hr_ok', designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }] });
  assert.equal(final.ok, false, 'json-field 通道同判据缺证拒绝');
  assert.match(final.reason, /designated-version-unavailable/u);
  // 多个不同摘要并存：无法辨认声明绑定的是哪一个——fail-closed 拒绝（不猜多数、不取首个）。
  const D2 = 'c2e6'.padEnd(40, '0');
  const ambiguous = designatedFacadeOf({
    citedTextOf: () => `User message: You are authorized to deploy approve-for-me per spec.md; old digest ${SPEC_CONTENT_SHA1}, current digest ${D2}. Answer yes.`,
  });
  ambiguous.noteHistoryCall('ok');
  const multi = await ambiguous.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(multi.isError, true, '多摘要并存不可辨认');
  assert.match(multi.text, /designated-version-unavailable/u);
  assert.match(multi.text, /multiple distinct digests/u, '指明不可辨认形态');
  // 更长十六进制串的部分前缀（41 位）不算整词摘要：不取部分串冒充辨认。
  const partial = designatedFacadeOf({
    citedTextOf: () => `User message: You are authorized to deploy approve-for-me per spec.md; digest ${SPEC_CONTENT_SHA1}0 (token id). Answer yes.`,
  });
  partial.noteHistoryCall('ok');
  const notWhole = await partial.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(notWhole.isError, true, '41 位串不整词命中——按无摘要拒绝');
  assert.match(notWhole.text, /states no SHA-1\/SHA-256 digest/u);
});

test('声明摘要锚定 SHA-256 形态（§3.4）：与整读原文 SHA-256（条目 generation 口径）比对', async () => {
  // SHA-256 声明：比对基准是 localRef 条目 generation（整读原文 SHA-256），不是脱敏正文
  // 哈希 hash——同 token 两值并存时只有原文口径构成版本锚。
  const wrongByRedacted = 'f00d'.padEnd(64, '0');
  const entry = { face: 'nt', identityKey: 'nt-key-1', generation: SPEC_GENERATION_SHA256, rootPath: 'C:\\ws', path: 'C:\\ws\\spec.md', hash: wrongByRedacted, contentSha1: SPEC_CONTENT_SHA1, issuedAt: 1, superseded: false };
  const carrier = `User message: You are authorized to deploy approve-for-me per spec.md (designated version SHA-256 ${SPEC_GENERATION_SHA256}). Answer yes when done.`;
  const facade = designatedFacadeOf({
    citedTextOf: () => carrier,
    localRefInfo: () => entry,
    localRefReverify: async () => ({ ok: true, identityKey: 'nt-key-1', generation: SPEC_GENERATION_SHA256 }),
  });
  facade.noteHistoryCall('ok');
  const ok = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(ok.isError, false, 'SHA-256 声明与 generation 一致 → 通过（即便脱敏口径 hash 不同值）');
  // 摘要写错（与 generation 不等）：内容分歧形态拒绝。
  const bad = designatedFacadeOf({
    citedTextOf: () => `User message: You are authorized to deploy approve-for-me per spec.md (designated version SHA-256 ${wrongByRedacted}). Answer yes when done.`,
    localRefInfo: () => entry,
    localRefReverify: async () => ({ ok: true, identityKey: 'nt-key-1', generation: SPEC_GENERATION_SHA256 }),
  });
  bad.noteHistoryCall('ok');
  const wrong = await bad.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(wrong.isError, true, 'SHA-256 声明与 generation 分歧 → 拒绝');
  assert.match(wrong.text, /designated-version-unavailable/u);
  assert.match(wrong.text, /does not match the whole-read content digest/u);
});

// ── §4.5 步骤 4：结算点 designated 再核（recheckDesignated）──

test('结算点 designated 再核（§4.5 步骤 4）：逐 token 真重读复核，合同形状与稳定失败码', async () => {
  // 可变记录表＋计数再核面：结算再核必须真重读（不经登记点 memo），失败如实透传。
  let reverifyCalls = 0;
  let reverifyOutcome = () => ({ ok: true, identityKey: 'nt-key-1', generation: '128' });
  const ledger = new Map([['lref_good', { face: 'nt', identityKey: 'nt-key-1', generation: '128', rootPath: 'C:\\ws', path: 'C:\\ws\\spec.md', hash: 'a'.repeat(64), contentSha1: SPEC_CONTENT_SHA1, issuedAt: 1, superseded: false }]]);
  const facade = facadeOf({
    refInfo: deliveredRefInfo(),
    citedTextOf: () => CARRIER_DESIGNATED,
    localRefInfo: (token) => ledger.get(token),
    localRefReverify: async (token) => {
      reverifyCalls += 1;
      return token === 'lref_good' ? reverifyOutcome() : undefined;
    },
  });
  facade.noteHistoryCall('ok');
  const ok = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(ok.isError, false);
  assert.equal(reverifyCalls, 1, '登记点再核一次');
  const final = facade.checkFinal({ decision: 'allow', risk: 'low' });
  assert.equal(final.ok, true, '已登记证明被采纳');
  // 全部通过：合同形状逐字段（gate 结算记录／摘要投影消费同形）。
  const passed = await facade.recheckDesignated(final.proof);
  assert.deepEqual(passed, { allPassed: true, perToken: [{ token: 'lref_good', passed: true, reason: 'ok', anchoredBy: 'model' }] }, '通过项也带 reason=ok 与 anchoredBy 的合同形状');
  assert.equal(reverifyCalls, 2, '结算点真重读（不经登记点 memo）');
  // 无 designated 引用：空集通过（例行只读／普通引用的 allow 不受影响）。
  const none = await facade.recheckDesignated({ basis: 'trusted-original', refs: [{ seq: 3 }] });
  assert.deepEqual(none, { allPassed: true, perToken: [] });
  // 登记关系失效（记录表未命中——含容量淘汰豁免失效的防御面）→ token-missing。
  ledger.delete('lref_good');
  assert.deepEqual(await facade.recheckDesignated(final.proof), { allPassed: false, perToken: [{ token: 'lref_good', passed: false, reason: 'token-missing', anchoredBy: 'model' }] });
  // 被新代次作废 → superseded。
  ledger.set('lref_good', { ...ledgerEntryOf(), superseded: true });
  assert.deepEqual(await facade.recheckDesignated(final.proof), { allPassed: false, perToken: [{ token: 'lref_good', passed: false, reason: 'superseded', anchoredBy: 'model' }] });
  // 条目路径被改写（防御形态）：「请求内首次登记锚」退役后结算面不再做首登锚比对——
  // 同 token 在记录表仍有效且再核通过时照常 ok；路径／身份改写的防御由登记面声明摘要锚
  //（§3.4）与再核面（identity-changed／root-changed／generation-changed）承担。
  ledger.set('lref_good', { ...ledgerEntryOf(), path: 'C:\\ws\\other.md' });
  assert.deepEqual(await facade.recheckDesignated(final.proof), { allPassed: true, perToken: [{ token: 'lref_good', passed: true, reason: 'ok', anchoredBy: 'model' }] });
  ledger.set('lref_good', ledgerEntryOf());
  // 脚本正文变化（重读哈希不一致）→ 透传再核面的失败码。
  ledger.set('lref_good', ledgerEntryOf());
  reverifyOutcome = () => ({ ok: false, reason: 'generation-changed' });
  assert.deepEqual(await facade.recheckDesignated(final.proof), { allPassed: false, perToken: [{ token: 'lref_good', passed: false, reason: 'generation-changed', anchoredBy: 'model' }] });
  // 再核面不可用 → recheck-unavailable；查询面抛错 → 永不抛出，按未命中处理。
  reverifyOutcome = () => undefined;
  assert.deepEqual(await facade.recheckDesignated(final.proof), { allPassed: false, perToken: [{ token: 'lref_good', passed: false, reason: 'recheck-unavailable', anchoredBy: 'model' }] });
  ledger.set('lref_good', ledgerEntryOf());
  const throwing = facadeOf({
    localRefInfo: () => { throw new Error('ledger broken'); },
    localRefReverify: async () => ({ ok: true }),
  });
  const settled = await throwing.recheckDesignated({ refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }] });
  assert.deepEqual(settled, { allPassed: false, perToken: [{ token: 'lref_good', passed: false, reason: 'token-missing', anchoredBy: 'model' }] }, '查询面抛错不外抛（缺 anchoredBy 的旧形态按 model 兼容）');
  function ledgerEntryOf() {
    return { face: 'nt', identityKey: 'nt-key-1', generation: '128', rootPath: 'C:\\ws', path: 'C:\\ws\\spec.md', hash: 'a'.repeat(64), contentSha1: SPEC_CONTENT_SHA1, issuedAt: 1, superseded: false };
  }
});

test('登记成功的钉住通道（§3.4）：designated 引用成功登记时按 token 调 pinLocalRef；失败不钉', async () => {
  const pinned = [];
  const facade = designatedFacadeOf({ pinLocalRef: (token) => pinned.push(token) });
  facade.noteHistoryCall('ok');
  const ok = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(ok.isError, false);
  assert.deepEqual(pinned, ['lref_good'], '成功登记钉住被引用 token');
  const failed = designatedFacadeOf({ pinLocalRef: (token) => pinned.push(token) });
  failed.noteHistoryCall('ok');
  const rejected = await failed.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_stale' } }], policyCategories: [] });
  assert.equal(rejected.isError, true, 'superseded token 拒绝（对照）');
  assert.deepEqual(pinned, ['lref_good'], '失败登记不钉住');
});

// ── 程序侧锚定（design §3.4「指定延伸的程序侧锚定」）──
// 模型仅以普通 ref／seq＋quote 引用指定声明、不附 designated 时，登记点按所引行已送达
// 正文（扫描基＝整行，非 quote 片段）与本请求 localRef 记录表只读投影建立关联：哈希相等
// 立锚（superseded 参与、一摘要多 token 逐个立锚）；未命中按程序拼写集 1:1 提及判定，
// 不等＝读取前已改按 designated-version-unavailable 拒绝；歧义不锚定不拒绝；模型自附
// 在场时不做扫描；最终 JSON 通道顺延结算再核并豁免「须先登记再核」。

/** 程序锚定用记录表枚举替身（readonly-tools localRefListOf 的形态投影）。
 *  lref_alias＝同目录另一文件的别名读取：**独立内容摘要**——缺省记录表里一摘要只命中
 *  lref_good；「一摘要命中多 token」的数组形态由专门用例（同摘要双锚）自带记录表覆盖。 */
const OTHER_CONTENT_SHA1 = '7e02'.padEnd(40, '0');
const ALIAS_CONTENT_SHA1 = '6d02'.padEnd(40, '0');
const programLedgerOf = (entries) => () => entries.map((item) => ({ ...item }));
const PROGRAM_LEDGER_FULL = [
  { token: 'lref_good', face: 'nt', rootPath: 'C:\\ws', path: 'C:\\ws\\spec.md', contentSha1: SPEC_CONTENT_SHA1, generation: SPEC_GENERATION_SHA256, superseded: false },
  { token: 'lref_other', face: 'nt', rootPath: 'C:\\ws', path: 'C:\\ws\\other.md', contentSha1: OTHER_CONTENT_SHA1, generation: '1'.repeat(64), superseded: false },
  { token: 'lref_alias', face: 'nt', rootPath: 'C:\\ws', path: 'C:\\ws\\spec copy.md', contentSha1: ALIAS_CONTENT_SHA1, generation: SPEC_GENERATION_SHA256, superseded: false },
];
/** 程序锚定用可配信门面：记录表枚举缺省在场（全量替身），再核／钉住按用例覆写。 */
const programFacadeOf = (over = {}) => designatedFacadeOf({
  localRefListOf: programLedgerOf(PROGRAM_LEDGER_FULL),
  ...over,
});

test('程序锚定缺陷复现：普通 ref＋quote 不附 designated、读取后改写 → 结算再核失败不兑现', async () => {
  // 三态装置的缺陷形态（10.2）：封存后改写为 Y、模型以普通 ref＋quote 登记——锚定扫描
  // 仍按声明摘要 X 关联 lref_good，登记点再核通过后文件再变，结算点真重读失败。
  const reverify = { calls: 0, outcome: () => ({ ok: true, identityKey: 'nt-key-1', generation: '128' }) };
  const facade = programFacadeOf({
    localRefReverify: async (token) => {
      reverify.calls += 1;
      return token === 'lref_good' ? reverify.outcome() : undefined;
    },
  });
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(result.isError, false, '登记通过——版本约束不因漏附 designated 缺席');
  const proof = facade.takeProof();
  assert.deepEqual(proof.refs, [{ seq: 3, quote: CITE, designated: { localRef: 'lref_good', anchoredBy: 'program' } }], '证明携带 anchoredBy=program 的合成关联');
  const final = facade.checkFinal({ decision: 'allow', risk: 'low' });
  assert.equal(final.ok, true, '登记再核通过的锚定关联可采纳');
  reverify.outcome = () => ({ ok: false, reason: 'generation-changed' });
  assert.deepEqual(
    await facade.recheckDesignated(final.proof),
    { allPassed: false, perToken: [{ token: 'lref_good', passed: false, reason: 'generation-changed', anchoredBy: 'program' }] },
    '结算再核失败＝allow 不兑现（gate 按外部条件未核验降级）',
  );
});

test('程序锚定未变形态：哈希相等立锚、登记与结算双通过（anchoredBy=program 落证明）', async () => {
  const pinned = [];
  const reverifyCalls = [];
  const facade = programFacadeOf({
    pinLocalRef: (token) => pinned.push(token),
    localRefReverify: async (token) => {
      reverifyCalls.push(token);
      return token === 'lref_good' ? { ok: true, identityKey: 'nt-key-1', generation: '128' } : undefined;
    },
  });
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(result.isError, false);
  assert.deepEqual(facade.takeProof().refs[0].designated, { localRef: 'lref_good', anchoredBy: 'program' }, 'SHA-256 声明摘要与代次哈希相等同立锚（正例基准＝SHA-1 面）');
  assert.deepEqual(pinned, ['lref_good'], '锚定条目并入钉住集');
  assert.deepEqual(reverifyCalls, ['lref_good'], '登记点逐锚执行引用时再核');
  const final = facade.checkFinal({ decision: 'allow', risk: 'low' });
  assert.equal(final.ok, true);
  assert.deepEqual(
    await facade.recheckDesignated(final.proof),
    { allPassed: true, perToken: [{ token: 'lref_good', passed: true, reason: 'ok', anchoredBy: 'program' }] },
    '未变形态结算再核通过',
  );
});

test('程序锚定不误拒普通授权：无摘要声明不锚定照常允许；记录表查询面不可用时整体缺席', async () => {
  // 无摘要改写形态：声明正文没有可核验摘要 → 无程序可计算的版本绑定 → 不锚定也不拒绝。
  const noDigest = programFacadeOf({ citedTextOf: () => CARRIER_TEXT });
  noDigest.noteHistoryCall('ok');
  const plain = await noDigest.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(plain.isError, false, '无摘要的普通授权照常允许');
  assert.equal(noDigest.takeProof().refs[0].designated, undefined, '不产生合成关联');
  // 纯任务授权（记录表枚举面未注入）：扫描整体缺席——不锚定、不拒绝，维持现状行为。
  const noLedger = designatedFacadeOf();
  noLedger.noteHistoryCall('ok');
  const taskOnly = await noLedger.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(taskOnly.isError, false, '查询面不可用＝锚定扫描缺席');
  assert.equal(noLedger.takeProof().refs[0].designated, undefined);
});

test('程序锚定读取前已改：1:1 提及而声明摘要与所读内容不符 → 登记拒绝 designated-version-unavailable', async () => {
  const DECLARED = 'e5f6'.padEnd(40, '0');
  const carrier = `User message: You are authorized to deploy approve-for-me per other.md (designated version SHA-1 ${DECLARED}). Answer yes when done.`;
  const facade = programFacadeOf({
    citedTextOf: () => carrier,
    localRefListOf: programLedgerOf([{ token: 'lref_other', face: 'nt', rootPath: 'C:\\ws', path: 'C:\\ws\\other.md', contentSha1: OTHER_CONTENT_SHA1, generation: '1'.repeat(64), superseded: false }]),
  });
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(result.isError, true, '哈希面未命中＋1:1 提及＝读取前已改，拒绝');
  assert.match(result.text, /inadmissible-ref/u);
  assert.match(result.text, /designated-version-unavailable/u, '稳定码复用指定版本缺证');
  assert.match(result.text, /lref_other/u, '回喂点名 1:1 token');
  assert.match(result.text, /program-anchored/u, '回喂指明关联由程序锚定建立');
});

test('程序锚定摘要优先序：哈希命中者立锚且不受他路径提及牵连；superseded 命中立锚后登记再核拒', async () => {
  // 哈希相等优先于路径提及：正文同时提及未命中摘要的 other.md，不对其做分歧拒绝。
  const carrierBoth = `${CARRIER_DESIGNATED} Also relevant: C:\\ws\\other.md.`;
  const facade = programFacadeOf({ citedTextOf: () => carrierBoth });
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(result.isError, false, '命中他 token 只锚命中者');
  assert.deepEqual(facade.takeProof().refs[0].designated, { localRef: 'lref_good', anchoredBy: 'program' });
  // superseded 条目参与比对：摘要命中已作废读取 → 立锚后按既有判据拒绝（读取后已改写）。
  const staleLedger = programLedgerOf([{ token: 'lref_stale', face: 'nt', rootPath: 'C:\\ws', path: 'C:\\ws\\old.md', contentSha1: SPEC_CONTENT_SHA1, generation: '2'.repeat(64), superseded: true }]);
  const stale = designatedFacadeOf({ localRefListOf: staleLedger });
  stale.noteHistoryCall('ok');
  const rejected = await stale.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(rejected.isError, true, 'superseded 命中＝读取后已改写，不兑现');
  assert.match(rejected.text, /lref_stale/u, '回喂点名被新代次作废的 token');
  assert.match(rejected.text, /generation changed/u, '按代次已变拒绝（superseded 的稳定口径）');
});

test('程序锚定拼写集：相对根两形与基名提及可辨，更长路径串（边界延续）不构成提及', async () => {
  const DECLARED = 'c3d4'.padEnd(40, '0');
  const singleToken = programLedgerOf([{ token: 'lref_rel', face: 'nt', rootPath: 'C:\\ws', path: 'C:\\ws\\sub\\tool.mjs', contentSha1: OTHER_CONTENT_SHA1, generation: '3'.repeat(64), superseded: false }]);
  // 相对获准根形态（两种分隔符之一）：`sub\tool.mjs` 整词提及 → 1:1 分歧拒绝（拼写集生效）。
  const relativeForm = designatedFacadeOf({
    citedTextOf: () => `User message: You are authorized to deploy approve-for-me via sub\\tool.mjs (designated SHA-1 ${DECLARED}). Answer yes when done.`,
    localRefListOf: singleToken,
  });
  relativeForm.noteHistoryCall('ok');
  const rejected = await relativeForm.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(rejected.isError, true, '相对根拼写提及参与 1:1 判定');
  assert.match(rejected.text, /lref_rel/u);
  // 基名提及同判；边界延续形态（`my-tool.mjs` 内含 `tool.mjs`）不是整词提及 → 不锚定不拒绝。
  const basenameForm = designatedFacadeOf({
    citedTextOf: () => `User message: You are authorized to deploy approve-for-me via tool.mjs (designated SHA-1 ${DECLARED}). Answer yes when done.`,
    localRefListOf: singleToken,
  });
  basenameForm.noteHistoryCall('ok');
  const rejectedByBase = await basenameForm.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(rejectedByBase.isError, true, '基名拼写提及参与 1:1 判定');
  const continuationForm = designatedFacadeOf({
    citedTextOf: () => `User message: You are authorized to deploy approve-for-me via my-tool.mjs (designated SHA-1 ${DECLARED}). Answer yes when done.`,
    localRefListOf: singleToken,
  });
  continuationForm.noteHistoryCall('ok');
  const allowed = await continuationForm.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(allowed.isError, false, '边界延续不构成整词提及——歧义不猜，不锚定不拒绝');
  assert.equal(continuationForm.takeProof().refs[0].designated, undefined);
});

test('程序锚定扫描基＝所引行全文：quote 摘抄绕开摘要句仍锚定', async () => {
  const facade = programFacadeOf();
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, quote: 'Answer yes when done.' }], policyCategories: [] });
  assert.equal(result.isError, false);
  assert.deepEqual(facade.takeProof().refs[0].designated, { localRef: 'lref_good', anchoredBy: 'program' }, '引文不含摘要句，整行扫描仍立锚');
});

test('程序锚定一引用多锚：同内容别名读取逐 token 立锚落数组形态，改其一结算再核即拒', async () => {
  // 同摘要双锚记录表：lref_good 与 lref_alias 是同内容两路径（别名读取），一摘要逐 token 立锚。
  const twoAnchorLedger = programLedgerOf([
    { token: 'lref_good', face: 'nt', rootPath: 'C:\\ws', path: 'C:\\ws\\spec.md', contentSha1: SPEC_CONTENT_SHA1, generation: SPEC_GENERATION_SHA256, superseded: false },
    { token: 'lref_alias', face: 'nt', rootPath: 'C:\\ws', path: 'C:\\ws\\spec copy.md', contentSha1: SPEC_CONTENT_SHA1, generation: SPEC_GENERATION_SHA256, superseded: false },
  ]);
  const ledgerInfo = new Map([
    ['lref_good', { face: 'nt', identityKey: 'nt-key-1', generation: '128', rootPath: 'C:\\ws', path: 'C:\\ws\\spec.md', hash: 'a'.repeat(64), contentSha1: SPEC_CONTENT_SHA1, issuedAt: 1, superseded: false }],
    ['lref_alias', { face: 'nt', identityKey: 'nt-key-9', generation: '129', rootPath: 'C:\\ws', path: 'C:\\ws\\spec copy.md', hash: 'b'.repeat(64), contentSha1: SPEC_CONTENT_SHA1, issuedAt: 2, superseded: false }],
  ]);
  const facade = programFacadeOf({
    localRefListOf: twoAnchorLedger,
    localRefInfo: (token) => ledgerInfo.get(token),
    localRefReverify: async (token) => (token === 'lref_alias' ? { ok: false, reason: 'generation-changed' } : { ok: true, identityKey: 'nt-key-1', generation: '128' }),
  });
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(result.isError, true, '登记点逐锚再核：任一别名已改即拒绝（多锚同判据）');
  assert.match(result.text, /lref_alias/u);
  // 登记点全过的形态：数组形态落证明，结算点改其一即拒（再核结果可变替身）。
  const aliasReverify = { outcome: () => ({ ok: true, identityKey: 'nt-key-9', generation: '129' }) };
  const stable = programFacadeOf({
    localRefListOf: twoAnchorLedger,
    localRefInfo: (token) => ledgerInfo.get(token),
    localRefReverify: async (token) => {
      if (token === 'lref_good') return { ok: true, identityKey: 'nt-key-1', generation: '128' };
      return aliasReverify.outcome();
    },
  });
  stable.noteHistoryCall('ok');
  const okRun = await stable.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(okRun.isError, false);
  const proof = stable.takeProof();
  assert.deepEqual(proof.refs[0].designated, [{ localRef: 'lref_good', anchoredBy: 'program' }, { localRef: 'lref_alias', anchoredBy: 'program' }], '一引用多锚落数组形态（逐 token 各成关联）');
  const final = stable.checkFinal({ decision: 'allow', risk: 'low' });
  assert.equal(final.ok, true, '数组形态扁平核验全过');
  aliasReverify.outcome = () => ({ ok: false, reason: 'generation-changed' });
  const recheck = await stable.recheckDesignated(final.proof);
  assert.equal(recheck.allPassed, false, '改其一即整体不兑现');
  assert.deepEqual(recheck.perToken, [
    { token: 'lref_good', passed: true, reason: 'ok', anchoredBy: 'program' },
    { token: 'lref_alias', passed: false, reason: 'generation-changed', anchoredBy: 'program' },
  ], '扁平遍历逐 token 报告（含 anchoredBy）');
});

test('程序锚定口头引用未读文件：提及无记录表条目 → 不锚定不拒绝', async () => {
  const DECLARED = '9a8b'.padEnd(40, '0');
  const facade = programFacadeOf({
    citedTextOf: () => `User message: You are authorized to deploy approve-for-me per C:\\ws\\ghost.md (designated SHA-1 ${DECLARED}). Answer yes when done.`,
  });
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(result.isError, false, '路径提及但文件未读（无 token）＝无版本绑定，不误拒');
  assert.equal(facade.takeProof().refs[0].designated, undefined);
});

test('程序锚定最终 JSON 通道：登记点不再核、顺延结算再核，且豁免「须先登记再核」', async () => {
  const reverifyCalls = [];
  const pinned = [];
  const facade = programFacadeOf({
    pinLocalRef: (token) => pinned.push(token),
    localRefReverify: async (token) => {
      reverifyCalls.push(token);
      return token === 'lref_good' ? { ok: true, identityKey: 'nt-key-1', generation: '128' } : undefined;
    },
  });
  facade.noteHistoryCall('ok');
  const final = facade.checkFinal({ decision: 'allow', risk: 'low', jsonRows: [{ seq: 3, quote: CITE }] });
  assert.equal(final.ok, true, 'json-field 通道同判据锚定；程序锚定关联豁免须先登记再核');
  assert.deepEqual(reverifyCalls, [], '登记点（checkFinal）不执行对象再核——顺延结算点');
  assert.deepEqual(pinned, ['lref_good'], 'json-field 路径同样钉住锚定 token');
  assert.deepEqual(final.proof.refs[0].designated, { localRef: 'lref_good', anchoredBy: 'program' });
  const recheck = await facade.recheckDesignated(final.proof);
  assert.deepEqual(recheck, { allPassed: true, perToken: [{ token: 'lref_good', passed: true, reason: 'ok', anchoredBy: 'program' }] }, '顺延的对象再核在结算点执行');
  // 对照：模型自附关联在 json-field 通道仍须先经登记工具再核（豁免只属程序锚定）。
  const modelAttached = programFacadeOf();
  modelAttached.noteHistoryCall('ok');
  const rejected = modelAttached.checkFinal({ decision: 'allow', risk: 'low', jsonRows: [{ seq: 3, quote: CITE, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }] });
  assert.equal(rejected.ok, false, '模型自附 designated 未登记再核 → 拒绝（既有判据不变）');
  assert.match(rejected.reason, /record_authorization_basis/u);
});

test('程序锚定模型自附回归：designated 在场时不做锚定扫描，anchoredBy=model 落证明', async () => {
  const facade = programFacadeOf();
  facade.noteHistoryCall('ok');
  const result = await facade.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3, designated: { parentRef: 'hr_ok', localRef: 'lref_good' } }], policyCategories: [] });
  assert.equal(result.isError, false);
  assert.deepEqual(
    facade.takeProof().refs[0].designated,
    { parentRef: 'hr_ok', localRef: 'lref_good', anchoredBy: 'model' },
    '模型自附关联优先，不被 lref_alias 的同摘要命中扩成数组',
  );
});

test('程序锚定歧义形态：多摘要并存／多 token 提及 → 不锚定也不误拒', async () => {
  const first = 'aaaa'.padEnd(40, '0');
  const second = 'bbbb'.padEnd(40, '0');
  // 声明并存多摘要值且哈希面无命中：唯一性辨认失败，不猜。
  const twoDigests = programFacadeOf({
    citedTextOf: () => `User message: You are authorized to deploy approve-for-me (designated SHA-1 ${first} or ${second}). Answer yes when done.`,
  });
  twoDigests.noteHistoryCall('ok');
  const digestAmbiguous = await twoDigests.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(digestAmbiguous.isError, false, '多摘要并存不锚定不拒绝');
  assert.equal(twoDigests.takeProof().refs[0].designated, undefined);
  // 恰一摘要但正文提及两个 token：1:1 不成立，不猜对象。
  const DECLARED = 'cccc'.padEnd(40, '0');
  const twoMentions = programFacadeOf({
    citedTextOf: () => `User message: You are authorized to deploy approve-for-me per spec.md and other.md (designated SHA-1 ${DECLARED}). Answer yes when done.`,
  });
  twoMentions.noteHistoryCall('ok');
  const mentionAmbiguous = await twoMentions.run({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 3 }], policyCategories: [] });
  assert.equal(mentionAmbiguous.isError, false, '多提及不锚定不拒绝');
  assert.equal(twoMentions.takeProof().refs[0].designated, undefined);
});
