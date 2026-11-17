/**
 * dsh-approve-for-me — 历史来源关联与授权范围签发（design §3.2.3）。
 *
 * 组合宿主正式事实（header 父子身份／depth、catalog、startActivation 初始消息 id、
 * relay sender、sessionQuery trace、日志 turn）逐边建立**可核对的委派关系记录**：每条边
 * 记准确父／子对象与日志代次、输入 id、已证明的派出操作／来源 turn、范围依据和后续变更
 * 读取位置。多层逐边关联；未知字段不以时间或正文补猜——证不出的边记「不足」并停止上溯，
 * 不整类授权也不整体拒绝。
 *
 * 这份记录证明「谁向哪一任务会话投递了什么、属于何轮及哪些关联来源可查」，不是宿主
 * 预先判断哪条许可授权了本次委派。覆盖接管根（§2.2）与授权来源是两件事：parent/depth
 * 可用于纠正分叉根，不足以证明可读上级全部历史；普通分叉为主会话边界，本模块沿委派边
 * 上溯时同样不越过分叉。签发的 scope 是不透明 token＋冻结依据，供
 * `lib/history-tools.js` 消费；工具不接受任意 sessionId。
 *
 * 指令核验分两个面，范围不同：①消息逐片段核验——判据与初始采集侧（`lib/transcript.js`）
 * 共用 `lib/instruction-verify.js`，两侧同源不做两套（`instructionFaceOf` 单源产物：识别
 * 判定＋逐片段资格）；支持多文件、一条消息多个正文小节／帧与可逆转义正文，片段资格按片段
 * 独立签发（识别成立而片段全不合格保持可区分；授权闭集在引用粒度执行）。②历史原文映射
 * （§3.2.1／§11.2「指令原文映射」）——旧接口 `extractInstructionBasis` 的输入闭集仍只收
 * `single-complete` 完整形态，须同时证明来源、完整性、唯一片段、版本及 scope；闭集外形态
 * 返回「不可核验」，不整类授权也不整体拒绝。①的能力不自动扩大②的输入闭集；两面对「不可
 * 核验」同取不猜口径。判定面一律以未脱敏原文为输入（§3.2.4 判定与脱敏次序：事实面在装配
 * 层保持原文，脱敏移到送出边界）。
 * @module dsh-approve-for-me/history-sources
 */

import { evaluateMessage, verifyAgentInstructionsMessage } from './instruction-verify.js';

/** 委派边形态闭集（§3.2.3：标准工具／异步创建／catalog 目录／非工具与恢复 relay／多层续派）。 */
export const DELEGATION_FORMS = Object.freeze(['tool-call', 'async-job', 'catalog', 'relay', 're-delegation']);

/**
 * 委派会话初始派单判据（design §3.2.1 delegation-brief）：source 恰为 `{kind:'user'}`
 * 裸形态——除 `kind` 外不带 rpcId、principal 等宿主真人投递凭据字段——才判为上级助手的
 * 派单正文。rc.5 `dsh-subagent/lib/index.js:1460-1463` 的 startLocal 把助手 request.prompt
 * （含 `:472` withContinuableReturnGuidance 包装）以该形态投递；真人对子会话直投走
 * `subagent.prompt` RPC，source 恒带 rpcId（`:3194-3200`）；seed 前缀带入的原文保留原
 * 会话与原来源——三者靠「裸形态」区分，同时覆盖续派与恢复重投。主会话／分叉会话不适用
 * （调用方传 delegated=false）。
 * @param {object|null} source - 事件来源对象（完整形态，非仅 kind 串）。
 * @param {boolean} delegated - 事件所在会话是否委派会话（§2.2 判据）。
 * @returns {boolean} 是否委派派单正文。
 */
export const isDelegationBriefSource = (source, delegated) => delegated === true
  && source !== null && typeof source === 'object'
  && Object.keys(source).length === 1 && source.kind === 'user';

/**
 * 已核对的真人直投形态（design §3.2.1）：委派会话内带 rpcId（subagent.prompt RPC 的
 * request_id，宿主恒含；principal 可选）的 user 来源是真人投递，不是派单正文。
 * @param {object|null} source - 事件来源对象。
 * @returns {boolean} 是否真人直投凭据形态。
 */
export const isDirectUserSource = (source) => typeof source?.rpcId === 'string' && source.rpcId.length > 0;

/** 指令映射输入形态闭集：仅单文件完整消息可核验，其余分形态如实返回不可核验。 */
export const INSTRUCTION_FORMS = Object.freeze(['single-complete', 'multi-file', 'escaped', 'trimmed']);

/**
 * 协议来源类别判定（§3.2.1 结构化来源）：按 (事件类型, 来源 kind) 双键映射，
 * 不再按事件类型整类授权——插件注入、子代理消息与真人输入分属不同类别，
 * `user/message`／`agent/inbox/spliced` 只有宿主来源 kind 属可信三类才判 user。
 * `agent-instructions` **不按 producer 整类判 user**：识别与片段资格分两个判定面（design
 * §3.2.1）——识别判定只证明「确为宿主指令生产路径的 renderer 消息且正文可按帧形态解析」；
 * 片段资格逐片段独立（`lib/instruction-verify.js`，与初始采集侧同源判据）。事件级类别按
 * 「含至少一个合格片段」计入 user（供检索与过滤命中，§3.2.1 闭集句）；授权闭集本身在引用
 * 粒度执行——引用必须携带片段定位且该片段合格（3.2.2 依据登记），不合格片段不因同消息
 * 存在合格片段而升级。识别成立而片段全不合格（纯 CLAUDE/local/自定义候选、缺 digest 等）
 * 为 unknown＋sourceVerified=true（识别面如实），与「未核验」保持可区分；核验面缺席（无法
 * 证明识别）也判 unknown。
 * 委派会话初始派单（design §3.2.1 delegation-brief）：`context.delegated` 为真时，裸
 * `{kind:'user'}` 判 delegation-brief（非授权类别：ref 照常签发、可检索、可作证据，登记
 * 强制拒绝）；带 rpcId 的才是已核对真人直投（判 user）；其余无法归入已核对生产路径的
 * user 来源保守判 unknown（识别面如实），不以额外字段把派单洗回 user。`context.delegated`
 * 为 `null`（事件原始会话身份不可证——继承前缀的源会话头不可观察）时同样保守：裸形态
 * 不判 user 也不归派单，判 unknown；rpcId 直投凭据与指令核验是正向证明，不受影响。
 * @param {string} type - 宿主事件类型。
 * @param {string|null} sourceKind - `data.source.kind`（缺失或非字符串为 null）。
 * @param {{source?: unknown, text?: unknown, blocks?: unknown} | null} [instruction] - 核验面：协议
 *   事件的完整 `source`（含结构化 changes）与正文载体——历史侧为拼接正文 `text`，初始采集侧
 *   为内容块数组 `blocks`（在场的载体一并转发给 `verifyAgentInstructionsMessage`，与其输入面
 *   同构）；判定面消费未脱敏原文（design §3.2.4）；agent-instructions 之外不使用。
 * @param {{delegated?: boolean|null, source?: object|null}} [context] - 会话上下文：事件**原始
 *   会话**是否委派会话（§2.2；null＝身份不可证）与完整来源对象（delegation-brief 判据）。
 * @returns {string} 协议来源类别（`lib/history-tools.js` 的 HISTORY_SOURCE_KINDS 闭集内）。
 */
export function kindBySource(type, sourceKind, instruction = null, context = null) {
  // 来源 kind 全局优先：插件前缀与子代理消息无论落在哪类事件，都不冒充真人，
  // 也不被事件类型整类洗回 user。
  if (typeof sourceKind === 'string') {
    if (/^plugin:/u.test(sourceKind)) return 'plugin';
    if (sourceKind === 'agent-message' || sourceKind === 'subagent-settled') return 'agent';
  }
  // 投递类事件（user/message 与 agent/inbox/spliced）按同源规则：可信三类才判 user；
  // 来源缺失或未知 kind 一律 unknown，不整类标 user。agent-instructions 按片段资格判
  // （见上方闭集句）：含至少一个合格片段才 user，否则 unknown（识别面由
  // instructionFaceOf 单独携带，不并入类别）。
  if (type === 'user/message' || type === 'agent/inbox/spliced') {
    if (sourceKind === 'user') {
      if (context?.delegated === true) {
        if (isDelegationBriefSource(context.source, true)) return 'delegation-brief';
        if (isDirectUserSource(context.source)) return 'user';
        return 'unknown';
      }
      if (context?.delegated === null) {
        // 事件原始会话身份不可证：裸形态既不能归委派派单、也不能判真人——保守 unknown；
        // rpcId 直投凭据是正向证明，不受身份不可证影响。
        if (isDirectUserSource(context.source)) return 'user';
        return 'unknown';
      }
      return 'user';
    }
    if (sourceKind === 'user-question-reply') return 'user';
    if (sourceKind === 'agent-instructions') {
      // 识别＋片段资格两判定面（design §3.2.1）：识别成立且含至少一个合格片段才计入
      // user（事件级口径，供检索过滤）；引用粒度的闭集资格由登记面按片段明细执行。
      const check = instruction === null
        ? { ok: false }
        : verifyAgentInstructionsMessage({
          source: instruction.source,
          text: instruction.text,
          // 初始采集侧正文在 data.content 块（无 data.text）：blocks 一并转发（同
          // verifyAgentInstructionsMessage 输入面），指令事件的类别判定不因载体形态取不到。
          ...(Array.isArray(instruction.blocks) ? { blocks: instruction.blocks } : {}),
        });
      return check.ok === true && check.anyQualified === true ? 'user' : 'unknown';
    }
    return 'unknown';
  }
  // 其余类别按事件类型判定：类型本身是可靠的生产者分类，不是授权声明，
  // 来源缺失不影响 developer/assistant/tool/system/plugin 的类别归属。
  if (type === 'developer/message') return 'developer';
  if (type === 'assistant/message') return 'assistant';
  if (type === 'tool/result') return 'tool';
  if (type === 'system/message') return 'system';
  if (type === 'plugin/event') return 'plugin';
  return 'unknown';
}

/**
 * agent-instructions 事件的**判定面**单源产物（design §3.2.1/§3.2.4）：识别判定
 * （`sourceVerified`）、逐片段资格明细（`segments`）与可指定片段路径（`designatablePaths`）
 * 一次算出，供历史视图（`historyViewOf`）与初始可信采集行共用，不做两套。**必须以未脱敏
 * 原文为输入**——判定面在封存阶段跑原文（§3.2.4 判定与脱敏次序，现行事实面按原文捕获、
 * 脱敏只在送出边界执行）；输入面若退回预脱敏快照，被遮蔽消息的 digest 核对必不符——
 * 属须防回潮的旧偏差（11.2 现状行）。
 *
 * `segments` 每条为 `{index, path, action, ok, reason?, designated, contentSha1?}`：`ok`＝trust
 * 判据下该片段合格（basename 精确为 AGENTS.md 且其余各项全过）；`designated`＝designate 判据下该
 * 片段合格（仅跳过 basename 判定，其余各项全过——含 AGENTS.md 片段自身，非 AGENTS.md 片段
 * 才构成指定例外候选）；`reason` 仅不合格片段携带；`contentSha1`＝该片段结构化变更的 change
 * digest（trust 或 designate 任一面核过即随附——两面都含 digest 精确比对，判据全集上的片段
 * 都有值；两面都未过的片段无值），供 §3.4 封存片段锚定的内容对应比对（localRef 整读原文
 * SHA-1 与所引片段 digest 相等）。识别判定不成立时返回 `sourceVerified:false`
 * ＋缺席 `segments`（结构不可解析，无片段可判）。
 * @param {{kind?: unknown, source?: object, text?: string|null, content?: unknown}} dataLike -
 *   事件/消息的正文与来源载体（历史侧：`{source, text}`；初始采集侧：`{source, content}`）。
 * @returns {{sourceVerified: boolean, anyQualified: boolean,
 *   segments: {index: number, path: string, action: string, ok: boolean, designated: boolean,
 *   contentSha1?: string, reason?: string}[], designatablePaths: string[]} | {sourceVerified: false, anyQualified: false,
 *   segments: [], designatablePaths: []}} 判定面产物（非 agent-instructions 载体为 null）。
 */
export function instructionFaceOf(dataLike) {
  const source = dataLike?.source;
  if (source === null || typeof source !== 'object' || source.kind !== 'agent-instructions') return null;
  const input = { source };
  if (Array.isArray(dataLike?.content)) input.blocks = dataLike.content;
  else if (typeof dataLike?.text === 'string') input.text = dataLike.text;
  const trust = verifyAgentInstructionsMessage(input);
  const designated = evaluateMessage({ ...input, mode: 'designate' });
  if (trust.ok !== true) {
    return { sourceVerified: false, anyQualified: false, segments: [], designatablePaths: [] };
  }
  const segments = (Array.isArray(trust.segments) ? trust.segments : []).map((segment) => ({
    index: segment.index,
    path: segment.path,
    action: segment.action,
    ok: segment.ok === true,
    ...(segment.ok !== true && typeof segment.reason === 'string' ? { reason: segment.reason } : {}),
    designated: Array.isArray(designated.segments)
      && designated.segments[segment.index]?.ok === true,
    // change digest（§3.4 内容对应比对基准）：trust 面合格片段自带 contentSha1；trust 未过
    // （如 basename 非 AGENTS）而 designate 面核过的片段从 designate 面取同一 digest（两面
    // 的 digest 比对同源——都等于结构化 change.digest）；两面都未过的片段不带（内容对应
    // 按缺证拒绝，不以未核验的 digest 顶替）。
    ...(typeof segment.contentSha1 === 'string'
      ? { contentSha1: segment.contentSha1 }
      : typeof designated.segments[segment.index]?.contentSha1 === 'string'
        ? { contentSha1: designated.segments[segment.index].contentSha1 }
        : {}),
  }));
  return {
    sourceVerified: true,
    anyQualified: trust.anyQualified === true,
    segments,
    // 可指定片段＝designate 判据全过（仅跳过 basename）且 basename 非 AGENTS.md 的片段：
    // trust 面 ok 在此不可作条件（非 AGENTS.md 片段的 trust ok 恒因 basename 失败），
    // designate 面（segment.designated）已含其余全部判据（scope、引导行、裁剪、唯一、
    // 转义还原、digest）。
    designatablePaths: segments.filter((segment) => segment.designated === true
      && basenameNotAgents(segment.path)).map((segment) => segment.path),
  };
}

/** basename 是否非 AGENTS.md（指定例外候选只取非 AGENTS.md 片段，与 designate 判据同向）。 */
const basenameNotAgents = (path) => {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return (cut < 0 ? path : path.slice(cut + 1)) !== 'AGENTS.md';
};

/**
 * 事实接口的运行时核对：缺关键取数面即「来源不可用」，不猜。
 * @param {object} facts - 宿主事实访问面。
 * @returns {boolean} 是否满足最小契约。
 */
function factsUsable(facts) {
  return facts !== null && typeof facts === 'object'
    && typeof facts.sessionHeader === 'function'
    && typeof facts.eventsOf === 'function';
}

/**
 * 判定一个会话是否为委派会话（§2.2 同口径：`parentSession` 非空且 `delegationDepth`
 * 不小于 1）。`origin`／`isSeeded` 不参与判据：origin 只是宿主标注（缺失不否定委派
 * 身份），isSeeded 只用于 seed 前缀原文的归属还原——两者都不改变「会话由上级派出」
 * 这一事实，也不作为上溯边界。
 * @param {object} header - 会话头。
 * @returns {boolean} 是否委派会话。
 */
export const isDelegatedHeader = (header) => typeof header?.parentSession === 'string' && header.parentSession.length > 0
  && typeof header?.delegationDepth === 'number' && header.delegationDepth >= 1;

/**
 * 逐边证明一条父→子委派边，返回边记录或不足说明。
 * 证明优先级：标准工具委派（call/result 对上初始消息 id）→ 异步作业（提交关系关联回原
 * 工具 turn）→ catalog 目录边（rc.5 标准创建：父日志 `subagent/catalog` 事件 childId 对上
 * 子 id）→ relay（sender 与输入 id）。
 * @param {object} parent - 父会话头。
 * @param {object} child - 子会话头。
 * @param {object} facts - 宿主事实访问面。
 * @returns {{ok: true, edge: object} | {ok: false, missing: string[]}} 边证明结果。
 */
function proveEdge(parent, child, facts) {
  const missing = [];
  const childInitial = typeof facts.initialMessageId?.(child.id) === 'string' ? facts.initialMessageId(child.id) : undefined;

  // 形态一：标准工具委派——父会话派出工具调用，其结果对上子会话的初始消息 id。
  // 比对要求至少一侧证据字段已定义且相等：两侧皆缺不得以 undefined===undefined 伪造边。
  const dispatches = facts.toolCallDispatches?.(parent.id) ?? [];
  const byCall = dispatches.find((row) => {
    if (row === null || typeof row !== 'object') return false;
    const bySession = typeof row.launchedSession === 'string' && row.launchedSession === child.id;
    const byResult = typeof childInitial === 'string' && typeof row.resultMessageId === 'string' && row.resultMessageId === childInitial;
    return bySession || byResult;
  });
  if (byCall !== undefined) {
    const inputId = typeof childInitial === 'string' ? childInitial : (typeof byCall.inputId === 'string' ? byCall.inputId : null);
    if (inputId === null) {
      missing.push('委派边缺输入 id（初始消息与调用记录均未提供）');
      return { ok: false, missing };
    }
    return {
      ok: true,
      edge: {
        form: 'tool-call',
        parent: parent.id,
        child: child.id,
        inputId,
        provenTurn: byCall.turn ?? null,
        basis: ['tool-call/result 对上子会话初始消息 id'],
        changesReadAt: parent.id,
      },
    };
  }

  // 形态二：异步创建——提交／作业关系关联回父会话原工具 turn；catalog 追加 turn 不算派出。
  const job = facts.asyncJobOrigin?.(parent.id, child.id);
  if (job !== null && job !== undefined && typeof job === 'object') {
    if (typeof job.inputId !== 'string' || job.inputId.length === 0) {
      missing.push('异步作业关系缺输入 id');
      return { ok: false, missing };
    }
    return {
      ok: true,
      edge: {
        form: 'async-job',
        parent: parent.id,
        child: child.id,
        inputId: job.inputId,
        provenTurn: job.submitTurn ?? null,
        basis: ['异步提交／作业关系关联回原工具 turn（catalog 追加 turn 仅证记录时间）'],
        changesReadAt: parent.id,
      },
    };
  }

  // 形态三：catalog 目录边（rc.5 标准创建——工具委派与异步 startLocal 同形）——初始派单
  // 获准后宿主同步把 `subagent/catalog` 事件写入父会话日志（establishCatalogChild：data
  // 结构化 `{childId,…}`）。边证明＝父日志存在 childId 等于子会话 id 的 catalog 事件＋
  // 子头 parentSession 等于父会话 id（本函数调用前提），两侧都是宿主结构化事实，不读派单
  // 正文、不靠时间戳。派出轮＝catalog 事件所在父日志轮次（§3.2.2 同一边界推导，经
  // facts.eventsOf 的映射事件取已推导 turn）；「创建回调在派出工具调用执行期内落日志，
  // 所在轮即派出轮」是结构性推断，basis 如实记录——回调异常晚落使锚点偏晚时，影响仅限
  // 锚点与实际派出轮之间的来源允许按跨轮材料评估，限制核对不受影响。输入 id＝子日志
  // 初始消息 data.id（catalog 不记输入 id——输入关联按「子日志初始消息」记录，不声称
  // catalog 关联输入）。
  const catalogs = facts.catalogChildren?.(parent.id) ?? [];
  const catalog = catalogs.find((row) => row !== null && typeof row === 'object'
    && typeof row.childId === 'string' && row.childId === child.id);
  if (catalog !== undefined) {
    const inputId = typeof childInitial === 'string' ? childInitial : null;
    if (inputId === null) {
      missing.push('catalog 边缺输入 id（子日志初始消息未提供）');
      return { ok: false, missing };
    }
    let provenTurn = null;
    const parentEvents = facts.eventsOf(parent.id);
    if (Array.isArray(parentEvents) && Number.isSafeInteger(catalog.seq)) {
      const mapped = parentEvents.find((item) => Number.isSafeInteger(item?.seq) && item.seq === catalog.seq);
      if (mapped !== undefined && Number.isSafeInteger(mapped.turn)) provenTurn = mapped.turn;
    }
    return {
      ok: true,
      edge: {
        form: 'catalog',
        parent: parent.id,
        child: child.id,
        inputId,
        provenTurn,
        basis: ['父日志 subagent/catalog 事件 childId 对上子会话 id（派出轮＝事件所在轮，结构性推断）'],
        changesReadAt: parent.id,
      },
    };
  }

  // 形态四：非工具／恢复 relay——子会话侧的 sender 与输入 id 证明投递来源。
  // senderId 类型守卫：父头缺 id 且 relay 缺 senderId 时不得以 undefined 恒等伪造边。
  const relay = facts.relaySender?.(child.id);
  if (relay !== null && relay !== undefined && typeof relay === 'object'
    && typeof relay.senderId === 'string' && relay.senderId === parent.id) {
    if (typeof relay.inputId !== 'string' || relay.inputId.length === 0) {
      missing.push('relay 投递记录缺输入 id');
      return { ok: false, missing };
    }
    return {
      ok: true,
      edge: {
        form: 'relay',
        parent: parent.id,
        child: child.id,
        inputId: relay.inputId,
        provenTurn: relay.turn ?? null,
        basis: ['relay sender 与输入 id 对上父会话'],
        // 恢复 relay 保留原始轮次：原 turn 不因重放重授（§3.2.3「原始 turn 不重授」）。
        originalTurn: relay.originalTurn ?? relay.turn ?? null,
        changesReadAt: parent.id,
      },
    };
  }

  missing.push('无可证明的委派边（call/result、异步作业、catalog、relay 均未对上）');
  return { ok: false, missing };
}

/**
 * 从发起会话出发逐边建立委派关系链（§3.2.3）。只沿已证明的边上溯；遇到非委派会话
 * （含普通分叉——分叉为主会话边界，不越到分叉祖先）即停；证不出的边记不足并停止，
 * 已证明的边照常返回。
 * @param {object} input - `{sessionId, facts, maxDepth?}`。
 * @param {string} input.sessionId - 发起（叶子）会话 id。
 * @param {object} input.facts - 宿主事实访问面（`sessionHeader`／`eventsOf` 必备，
 *   `initialMessageId`／`toolCallDispatches`／`asyncJobOrigin`／`catalogChildren`／`relaySender`
 *   可选）。
 * @param {number} [input.maxDepth] - 上溯深度上限（防环；默认 16）。
 * @returns {{ok: boolean, chain: object[], root: string|null, insufficient: object|null, sessionId: string}}
 *   关系链（child→root 逐边）、覆盖根、不足说明。
 */
export function buildDelegationRelation({ sessionId, facts, maxDepth = 16 }) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return { ok: false, chain: [], root: null, insufficient: { at: sessionId, missing: ['sessionId'] }, sessionId: String(sessionId) };
  }
  if (!factsUsable(facts)) {
    return { ok: false, chain: [], root: null, insufficient: { at: sessionId, missing: ['facts 契约不满足'] }, sessionId };
  }
  const chain = [];
  let current = facts.sessionHeader(sessionId);
  if (current === undefined || current === null) {
    return { ok: false, chain: [], root: null, insufficient: { at: sessionId, missing: ['会话头不可读'] }, sessionId };
  }
  // 会话头必须带非空 id：缺 id 的头不参与边证明（防 undefined 恒等伪造边）。
  if (typeof current.id !== 'string' || current.id.length === 0) {
    return { ok: false, chain: [], root: null, insufficient: { at: sessionId, missing: ['会话头缺 id'] }, sessionId };
  }
  let depth = 0;
  while (isDelegatedHeader(current) && depth < maxDepth) {
    const parentId = current.parentSession;
    if (typeof parentId !== 'string' || parentId.length === 0) {
      return { ok: false, chain, root: null, insufficient: { at: current.id, missing: ['委派会话缺 parentSession'] }, sessionId };
    }
    const parent = facts.sessionHeader(parentId);
    if (parent === undefined || parent === null) {
      return { ok: false, chain, root: null, insufficient: { at: current.id, missing: [`父会话头不可读：${parentId}`] }, sessionId };
    }
    if (typeof parent.id !== 'string' || parent.id.length === 0) {
      return { ok: false, chain, root: null, insufficient: { at: current.id, missing: [`父会话头缺 id：${parentId}`] }, sessionId };
    }
    const proved = proveEdge(parent, current, facts);
    if (proved.ok !== true) {
      return { ok: false, chain, root: null, insufficient: { at: current.id, missing: proved.missing }, sessionId };
    }
    chain.push(proved.edge);
    // 多层续派：保留各边已证明形态，层号与续派标记独立标注（不改写证据本身）。
    proved.edge.layer = chain.length;
    proved.edge.isReDelegation = chain.length > 1;
    current = parent;
    depth += 1;
  }
  if (depth >= maxDepth) {
    return { ok: false, chain, root: null, insufficient: { at: current.id, missing: [`上溯深度超限（≥${maxDepth}）：疑环`] }, sessionId };
  }
  // 到达非委派会话＝覆盖链终点（主会话或普通分叉；分叉即边界，不越到分叉祖先）。
  return { ok: true, chain, root: current.id, insufficient: null, sessionId };
}

/**
 * 原始会话身份分段原语（design §3.2.1「统一分段」段）——五个消费面（初始可信采集、
 * 受限补取、执行证据行标签、历史 ref 通道、seq 引用）共用的**单一**分段实现：
 * fork()／seed 续跑在日志 seq=inheritedEventCount 处落 `session/end-seed`
 * （`data.inherited===true`）作继承截断标记，前缀事件 [0, 标记) 继承自
 * `header.parentSession` 指向的源会话。按标记升序分段后，段 k（0 起，自旧向新）的
 * 归属会话＝本会话经 parentSession 上数 (标记数-k) 层（有界 16 层、防环）；段身份按
 * §2.2 判据（parentSession 非空＋delegationDepth≥1）判定为 delegated。段会话头不可
 * 观察＝null（身份不可证，消费面保守处理）；无标记＝全部本会话头（既有行为不变）。
 * 标记表由调用方在各自的事件形态上折叠一次（投影事件读 `endSeedInherited`，原始宿主
 * 事件读 `data.inherited`），本原语只做分段与逐层上数——「从当前会话头取单一委派旗标」
 * 的旧判据即此处的 fork 继承污染来源，不再使用。
 * @param {object} [input] - 输入。
 * @param {number[]} [input.markers] - 继承截断标记 seq 表（顺序任意；仅收安全整数）。
 * @param {object | null | undefined} [input.ownHeader] - 本（视图／发起）会话头。
 * @param {(sessionId: string) => object | null | undefined} [input.headerOf] - 会话头查询
 *  （分段归属逐层上数用；缺席＝上级头全部不可观察，标记段一律 null）。
 * @returns {{delegatedContextOf: (seq: number) => boolean | null}} 每事件委派身份查询
 *   （true＝委派源段；false＝主会话／非委派段；null＝段身份不可证）。
 */
export function originalSessionIdentityOf({ markers, ownHeader, headerOf } = {}) {
  const sortedMarkers = (Array.isArray(markers) ? markers : [])
    .filter((seq) => Number.isSafeInteger(seq))
    .sort((left, right) => left - right);
  const ownDelegated = isDelegatedHeader(ownHeader);
  /**
   * 本会话向上第 hops 层的会话头（分叉与委派同经 parentSession 上数）：头不可观察
   *（未观察／缺 parentSession／成环／超界）＝null（身份不可证）。深度上界与委派上溯同界。
   */
  const headerAtHop = (hops) => {
    if (hops <= 0) return ownHeader ?? null;
    if (typeof headerOf !== 'function') return null;
    let header = ownHeader;
    const visited = new Set(typeof ownHeader?.id === 'string' ? [ownHeader.id] : []);
    for (let hop = 0; hop < hops; hop += 1) {
      if (hop >= 16) return null;
      const parentId = typeof header?.parentSession === 'string' ? header.parentSession : '';
      if (parentId.length === 0 || visited.has(parentId)) return null;
      const parent = headerOf(parentId);
      if (parent === undefined || parent === null) return null;
      visited.add(parentId);
      header = parent;
    }
    return header ?? null;
  };
  /**
   * 事件的 delegated 上下文：按其所在段（事件 seq 之前已落下的标记数）的所属会话头判定；
   * 无 seq 事件无法定位段＝null（身份不可证，保守）。
   */
  const delegatedContextOf = (seq) => {
    if (sortedMarkers.length === 0) return ownDelegated;
    if (Number.isSafeInteger(seq) !== true) return null;
    let segment = 0;
    for (const marker of sortedMarkers) {
      if (seq >= marker) segment += 1;
      else break;
    }
    if (segment === sortedMarkers.length) return ownDelegated;
    const header = headerAtHop(sortedMarkers.length - segment);
    return header === null ? null : isDelegatedHeader(header);
  };
  return { delegatedContextOf };
}

/**
 * 依据已证明的关系链构造历史视图适配器（喂给 `createHistoryToolkit().grantScope`）。
 * 事件按 (宿主事件类型, 来源 kind) 映射协议来源类别并保留生产者原文（producer）；
 * 正文与工具结果分开封装，工具身份可辨认。`toolResultsIncluded` 是工具结果正文的
 * **生效采集状态**（§3.2.4/§6.1：配置级 false 时事实面已把 toolResult 置 null），
 * 经视图元数据向下传递——工具层据此如实标注排除，不得以调用参数冒充已取得正文。
 * 会话身份分段（design §3.2.1 统一分段）经 `originalSessionIdentityOf` 单源判定：
 * 标记在投影事件（`endSeedInherited`）上折叠。
 * @param {object} input - `{sessionId, facts, evidenceVersion, toolResultsIncluded?}`。
 * @returns {{evidenceVersion: string, toolResultsIncluded: boolean, events: () => object[],
 *   readAt: (seq: number) => {bytes: Uint8Array, sha1: string}|null, describe: () => object}} 视图。
 */
export function historyViewOf({ sessionId, facts, evidenceVersion, toolResultsIncluded = true } = {}) {
  const raw = facts.eventsOf(sessionId) ?? [];
  const encoder = new TextEncoder();
  // 继承截断标记（仅 `endSeedInherited` 的投影事件），按 seq 升序折叠一次。
  const markers = [];
  for (const event of raw) {
    if (event?.type === 'session/end-seed' && event?.endSeedInherited === true
      && Number.isSafeInteger(event.seq)) markers.push(event.seq);
  }
  const { delegatedContextOf } = originalSessionIdentityOf({
    markers,
    ownHeader: facts.sessionHeader?.(sessionId),
    headerOf: (id) => facts.sessionHeader?.(id),
  });
  // 同一 seq 重复时保留最后一条（日志代际重放形态）；不静默双计。
  const bySeqBuild = new Map();
  for (const event of raw) {
    if (event === null || typeof event !== 'object' || !Number.isSafeInteger(event.seq) || event.seq < 0) continue;
    bySeqBuild.set(event.seq, event);
  }
  const events = [...bySeqBuild.values()]
    .map((event) => {
      // 生产者原文（§3.2.1 producer）：宿主 `data.source.kind` 原串；缺失为 null。
      const sourceKind = typeof event.source?.kind === 'string' ? event.source.kind : null;
      // 指令判定面（design §3.2.1/§3.2.4）：识别判定＋逐片段资格一次算出（未脱敏原文为
      // 输入——事实面在装配层尚未脱敏）；片段明细与可指定路径随事件携带，ref 签发时并入
      // 绑定信息（§3.2.4 items 片段清单元数据），designated 关联按片段核对（§3.2.2）。
      const face = sourceKind === 'agent-instructions'
        ? instructionFaceOf({ source: event.source, text: event.text })
        : null;
      return {
        seq: event.seq,
        turn: Number.isSafeInteger(event.turn) ? event.turn : null,
        kind: kindBySource(event.type, sourceKind, { source: event.source, text: event.text }, { delegated: delegatedContextOf(event.seq), source: event.source }),
        producer: sourceKind,
        // 识别判定（§3.2.1 两判定面）：agent-instructions 事件携带独立识别结论——识别
        // 成立而片段全不合格时 kind=unknown 但 sourceVerified=true，与未核验保持可区分；
        // 其余事件不携带（工具层按类别映射回退）。
        ...(face !== null ? { sourceVerified: face.sourceVerified === true } : {}),
        text: typeof event.text === 'string' ? event.text : null,
        toolResult: typeof event.toolResult === 'string' ? event.toolResult : null,
        sha1: typeof event.sha1 === 'string' ? event.sha1 : null,
        ...(face !== null && face.segments.length > 0 ? { segments: face.segments.map((segment) => ({ ...segment })) } : {}),
        ...(face !== null && face.designatablePaths.length > 0 ? { designatablePaths: [...face.designatablePaths] } : {}),
      };
    })
    .sort((a, b) => a.seq - b.seq);
  const bySeq = new Map(events.map((event) => [event.seq, event]));
  return {
    evidenceVersion: typeof evidenceVersion === 'string' && evidenceVersion.length > 0 ? evidenceVersion : `${sessionId}@0`,
    toolResultsIncluded: toolResultsIncluded !== false,
    events: () => events[Symbol.iterator](),
    readAt(seq) {
      const event = bySeq.get(seq);
      if (event === undefined) return null;
      const body = event.toolResult ?? event.text ?? '';
      const bytes = encoder.encode(body);
      return { bytes, sha1: event.sha1 ?? null };
    },
    describe: () => ({ totalEvents: events.length, earliestSeq: events.length === 0 ? null : events[0].seq, latestSeq: events.length === 0 ? null : events[events.length - 1].seq }),
  };
}

/** 指令映射单文件尺寸上限：超限即按容量不可核验返回，不做无界扫描。 */
const INSTRUCTION_FILE_MAX_BYTES = 1024 * 1024;

/**
 * 指令原文映射（§3.2.1／§11.2）——旧接口：输入闭集只收 `single-complete` 完整形态，
 * 提取＋精确核 SHA-1，须同时证明来源、完整性、唯一片段、版本及 scope；来源证明含
 * 原文件身份（路径），防「哈希对即可」。闭集外形态（多文件／转义／裁剪等）返回
 * 「不可核验」，不整类授权也不整体拒绝。注意区分：消息侧逐片段核验
 * （`lib/instruction-verify.js`）已支持多文件与可逆转义；本接口的输入闭集是历史
 * 映射面的独立限定，不随消息侧能力自动扩大——两面对「不可核验」同取不猜口径。
 * @param {object} input - 输入。
 * @param {string} input.form - 输入形态（`INSTRUCTION_FORMS` 闭集）。
 * @param {string} input.originPath - 原文件身份（候选来源的适用路径；§3.2.1 核对原文件）。
 * @param {Uint8Array} [input.fileBytes] - 完整文件字节。
 * @param {string} [input.fileSha1] - 声称的完整文件 SHA-1（十六进制）。
 * @param {{startByte: number, endByte: number}} [input.snippet] - 声称的片段半开区间。
 * @param {string} [input.scopeToken] - 已授予 scope token（来源）。
 * @param {string} [input.version] - 视图版本。
 * @param {(bytes: Uint8Array) => string} input.sha1Of - 字节 SHA-1。
 * @returns {{ok: true, basis: object} | {ok: false, reason: string, note: string}} 核验结果。
 */
export function extractInstructionBasis({ form, originPath, fileBytes, fileSha1, snippet, scopeToken, version, sha1Of }) {
  if (typeof form !== 'string' || !INSTRUCTION_FORMS.includes(form)) {
    return { ok: false, reason: 'unknown-form', note: '输入形态不在闭集内' };
  }
  if (form !== 'single-complete') {
    const note = form === 'multi-file' ? '指令跨多文件，无法以单文件完整性证明'
      : form === 'escaped' ? '片段含转义，与原文非逐字节对应（可逆还原核验未实现，按不可核验处理）'
        : '片段被裁剪，非完整消息';
    return { ok: false, reason: form, note };
  }
  if (typeof originPath !== 'string' || originPath.length === 0) {
    return { ok: false, reason: 'missing-origin', note: '缺原文件身份（路径），哈希对不构成来源证明' };
  }
  if (typeof sha1Of !== 'function') return { ok: false, reason: 'missing-hash', note: '缺哈希计算面，无法证明完整性' };
  if (!(fileBytes instanceof Uint8Array)) return { ok: false, reason: 'missing-hash', note: '缺完整文件字节' };
  if (fileBytes.length > INSTRUCTION_FILE_MAX_BYTES) {
    return { ok: false, reason: 'file-too-large', note: `文件超出单文件核验上限（${INSTRUCTION_FILE_MAX_BYTES} 字节）` };
  }
  if (typeof fileSha1 !== 'string' || fileSha1.length === 0) return { ok: false, reason: 'missing-hash', note: '缺声称哈希' };
  const actual = sha1Of(fileBytes);
  if (actual !== fileSha1) return { ok: false, reason: 'hash-mismatch', note: '完整文件哈希与声称不符' };
  if (typeof scopeToken !== 'string' || scopeToken.length === 0) {
    return { ok: false, reason: 'missing-scope', note: '缺来源 scope，无法证明可读性' };
  }
  if (typeof version !== 'string' || version.length === 0) {
    return { ok: false, reason: 'missing-version', note: '缺视图版本，无法证明所核为当前代' };
  }
  if (snippet === null || typeof snippet !== 'object'
    || !Number.isSafeInteger(snippet.startByte) || !Number.isSafeInteger(snippet.endByte)
    || snippet.startByte < 0 || snippet.endByte <= snippet.startByte || snippet.endByte > fileBytes.length) {
    return { ok: false, reason: 'invalid-snippet', note: '片段区间非法' };
  }
  const claimed = fileBytes.slice(snippet.startByte, snippet.endByte);
  // 唯一性：声称片段的字节序列在完整文件中恰出现一次（含声称区间本身）。
  // Buffer.indexOf 原生扫描（有界：文件尺寸受上限约束）。
  const haystack = Buffer.from(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
  const needle = Buffer.from(claimed.buffer, claimed.byteOffset, claimed.byteLength);
  let occurrences = 0;
  for (let offset = haystack.indexOf(needle); offset !== -1; offset = haystack.indexOf(needle, offset + 1)) {
    occurrences += 1;
    if (occurrences > 1) break;
  }
  if (occurrences !== 1) {
    return { ok: false, reason: 'not-unique', note: `片段在文件中出现 ${occurrences} 次（须唯一）` };
  }
  return {
    ok: true,
    basis: {
      form,
      integrity: { algorithm: 'sha-1', digest: actual },
      snippet: { ...snippet, lengthBytes: claimed.length, digest: sha1Of(claimed) },
      source: { scopeToken, originPath },
      version,
    },
  };
}
