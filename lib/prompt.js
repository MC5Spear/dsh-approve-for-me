/**
 * dsh-approve-for-me — 审查提示词构建（正文取自 `lib/agent-texts.js` 双语字典）。
 *
 * 系统提示改写并节选自 OpenAI Codex Guardian，含保留的上游原句；输出契约采用上游正文、仅改一处换行。
 * 固定来源、版权及改动范围见 agent-texts 头注与 NOTICE。租户策略随包：
 * `assets/tenant-policy.md`（en，现行）与 `assets/tenant-policy.zh.md`（zh，对译），按
 * `language.agent` 读入并替换 `{{ tenant_policy_config }}`。文件读不到时的回退占位行同样
 * 走字典键 `agent.tenantPolicyMissing`（design §7.5）——zh 档触发回退时不得注入英文句。
 * 证据段的结构性防注入（不可信声明、角色前缀、边界标记、`</` 转义）见 design §3.3。
 * lang 一律在每次请求现取（热生效）；按请求取词的路径不在装载期缓存语言相关字符串
 * （`SYSTEM_PROMPT_TEMPLATE`／`TOOL_BUDGET_EXHAUSTED` 两处静态常量别名除外，见下）。
 * @module dsh-approve-for-me/prompt
 */
import { createHash } from 'node:crypto';
import { agentT } from './agent-texts.js';

/** 输出契约采用 Codex 正文，不可信声明为项目拟写；来源与改动见 NOTICE，正文均由 `agent-texts` 持有。 */
export { OUTPUT_CONTRACT, UNTRUSTED_NOTICE } from './agent-texts.js';
import { UNTRUSTED_NOTICE } from './agent-texts.js';

/** 证据段边界标记；两语言共用（不变块）。可信块与执行块分开标记（design §3.3）。 */
const TRANSCRIPT_START = '>>> TRANSCRIPT START';
const TRANSCRIPT_END = '>>> TRANSCRIPT END';
const TRUSTED_CONTEXT_START = '>>> TRUSTED CONTEXT START';
const TRUSTED_CONTEXT_END = '>>> TRUSTED CONTEXT END';
/** 待处理输入分节标记（design §3.2.2 queue 行）：与可信行分节，不混淆授权身份。 */
const PENDING_INPUT_START = '>>> PENDING INPUT START';
const PENDING_INPUT_END = '>>> PENDING INPUT END';

/**
 * 省略范围的 seq 界限说明（design §3.2.3）：已知显示数值区间，未知显示范围未知；由代码合成、
 * 两语正文取字典，未附 seq 的事件不编造界限。
 */
function rangeNote(info, lang) {
  if (info === null || typeof info !== 'object') return '';
  if (info.known === true && Number.isFinite(info.oldestSeq) && Number.isFinite(info.newestSeq)) {
    return agentT(lang, 'agent.rangeKnown').replaceAll('{oldest}', String(info.oldestSeq)).replaceAll('{newest}', String(info.newestSeq));
  }
  return agentT(lang, 'agent.rangeUnknown');
}

/** en 系统提示模板（＝`agentT('en', 'agent.systemPrompt')` 的兼容导出，供既有导入）。 */
export const SYSTEM_PROMPT_TEMPLATE = agentT('en', 'agent.systemPrompt');

/** 轮次用尽指令（＝`agentT('zh', 'agent.toolBudgetExhausted')` 的兼容导出，供既有导入）。 */
export const TOOL_BUDGET_EXHAUSTED = agentT('zh', 'agent.toolBudgetExhausted');

/**
 * @param {string} lang - 语言（AGENT_LANGS 之一）。
 * @returns {string} 模板正文（含 `{{ tenant_policy_config }}` 占位）。
 */
export function systemPromptTemplate(lang) {
  return agentT(lang, 'agent.systemPrompt');
}

/**
 * @param {string} lang - 语言。
 * @returns {string} 指令文本。
 */
export function toolBudgetExhausted(lang) {
  return agentT(lang, 'agent.toolBudgetExhausted');
}

/**
 * 读入指定语言的随包租户策略；读不到时回退到字典占位行（`agent.tenantPolicyMissing`）。
 * @param {string} [lang='en'] - 语言。
 * @returns {string} 策略正文或占位行。
 */
export function tenantPolicy(lang = 'en') {
  const load = agentT(lang, 'agent.tenantPolicy');
  const text = typeof load === 'function' ? load() : load;
  return typeof text === 'string' && text !== '' ? text : agentT(lang, 'agent.tenantPolicyMissing');
}

/**
 * 本次实际加载的租户策略摘要（design §8.2 `policyTag` 的摘要段）：随包策略文件内容的
 * SHA-256 前 12 位十六进制；文件缺失、读取失败或为空时为 `missing`（对应「仅按基础
 * 风险分级执行」的降级状态）。与 `tenantPolicy` 同一读取源（`agent-texts` 的文件缓存），
 * 不读磁盘当前状态。
 * @param {string} [lang='en'] - 语言。
 * @returns {string} 12 位十六进制摘要或 `missing`。
 */
export function tenantPolicyDigest(lang = 'en') {
  const load = agentT(lang, 'agent.tenantPolicy');
  const text = typeof load === 'function' ? load() : load;
  if (typeof text !== 'string' || text === '') return 'missing';
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

/**
 * 工具清单段装配（design §3.8）：按本次实际启用的工具集拼接清单句，注入模板的
 * `{{ tools_inventory }}` 槽——只读四工具恒在；历史三工具随 `evidence.history` 启用；
 * 依据登记工具随审查私有协议在场。清单正文取字典片段，与 reviewer 实际合并的送模工具表
 * 同源（同一调用方传同一开关）。
 * @param {string} lang - 语言。
 * @param {{history?: boolean, basis?: boolean}} [enabled] - 实际启用集；缺省只含只读四工具
 *   （裸调／旧替身兼容形态）。
 * @returns {string} 清单段文本（含行首 `- `）。
 */
export function toolsInventoryOf(lang, enabled = {}) {
  // 字典按全键取值（agentT 无命名空间回退）：片段与连接词分键存放，在此拼装。
  const fragments = [agentT(lang, 'agent.tools.readonlyFragment')];
  if (enabled.history === true) fragments.push(agentT(lang, 'agent.tools.historyFragment'));
  if (enabled.basis === true) fragments.push(agentT(lang, 'agent.tools.basisFragment'));
  return `${agentT(lang, 'agent.tools.inventoryLead')}${fragments.join(agentT(lang, 'agent.tools.inventoryJoin'))}${agentT(lang, 'agent.tools.inventoryTail')}`;
}

/**
 * 工具限制段装配：注入模板的 `{{ tools_restriction }}` 槽（正文取字典，清单含义随上下文）。
 * @param {string} lang - 语言。
 * @returns {string} 限制段文本。
 */
export function toolsRestrictionOf(lang) {
  return agentT(lang, 'agent.tools.restriction');
}

/**
 * 轮次资格段装配（design §3.2.2）：按请求快照的 `authorization.allowCrossTurn` 两态注入
 * `{{ turn_eligibility }}` 槽；缺省按关闭（schema 默认）。
 * @param {string} lang - 语言。
 * @param {boolean} [allowCrossTurn] - 跨轮授权开关。
 * @returns {string} 资格段文本。
 */
export function turnEligibilityOf(lang, allowCrossTurn = false) {
  return agentT(lang, allowCrossTurn === true ? 'agent.turnEligibility.on' : 'agent.turnEligibility.off');
}

/**
 * 构建审查器系统提示：模板 + 租户策略 + 输出契约＋工具清单／限制／轮次资格槽注入，
 * 尾接取证补齐段（恒在）与解释器提醒段（条件装配，design §3.8.1/§3.8.2）。
 * @param {string} [lang='en'] - 语言；缺省 en（＝requirements §5.3 的 `language.agent` 默认值，`lib/config.js` schema default 同源）。
 * @param {string} [policy] - 租户策略正文；缺省按 lang 读随包文件（回退占位行）。
 * @param {{history?: boolean, basis?: boolean, allowCrossTurn?: boolean, interpreterHint?: 'powershell'|'cmd'|'unknown'}} [opts] -
 *   实际启用集与跨轮开关（提示的工具清单与 reviewer 送模工具表同源、资格段随开关两态）；
 *   `interpreterHint` 为解释器识别结论（`lib/interpreter-hints.js`），缺省（含 `none`／开关关闭）
 *   时解释器提醒段整段缺席，系统提示其余部分逐字不变。缺省为最小清单（只读四工具、开关关）
 *   ——生产路径由 reviewer 按请求传值。
 * @returns {string} 系统提示全文。
 */
export function buildSystem(lang = 'en', policy = tenantPolicy(lang), opts = {}) {
  const filled = systemPromptTemplate(lang)
    .replace('{{ tenant_policy_config }}', policy.trim())
    .replace('{{ tools_inventory }}', toolsInventoryOf(lang, opts))
    .replace('{{ tools_restriction }}', toolsRestrictionOf(lang))
    .replace('{{ turn_eligibility }}', turnEligibilityOf(lang, opts.allowCrossTurn));
  // 拼接顺序固定（design §3.8.1「装配点与拼接顺序」）：模板主体 → 取证补齐段（3.8.2，恒在、
  // 不受 interpreterHints 开关控制）→ 解释器提醒段（条件装配；三段互斥，至多一段）。
  const tail = [agentT(lang, 'agent.outputContract'), agentT(lang, 'agent.evidenceCompletion')];
  if (opts.interpreterHint === 'powershell' || opts.interpreterHint === 'cmd' || opts.interpreterHint === 'unknown') {
    tail.push(agentT(lang, `agent.interpreterHint.${opts.interpreterHint}`));
  }
  return `${filled}\n\n${tail.join('\n\n')}`;
}

/**
 * 渲染待审动作 JSON；`</` 转义防提前闭合（不变块，两语言共用）。
 * @param {object} action - 待审动作。
 * @returns {string} JSON 文本。
 */
export function renderAction(action) {
  const payload = {
    toolName: action?.toolName ?? null,
    command: action?.command ?? null,
    cwd: action?.cwd ?? null,
    requestedMode: action?.mode ?? null,
    justification: action?.justification ?? null,
  };
  return JSON.stringify(payload, null, 2).replace(/<\//gu, '<\\/');
}

/**
 * 把回查到的工具参数序列化为深度受限的证据文本。
 * 深度口径与规则层主体全量过检（`lib/policy.js` 的 `eachStringValue`）相同：深度 ≤4 的字符串值
 * 全量渲染（恰为规则扫描范围），容器在深度 4 不再下钻、其子树整体替换为 `"[depth-exceeded]"`。
 * 自有可枚举键全量保全：渲染容器为无原型对象，键一律写成自有数据属性——JSON 解析可产生的
 * 自有 `__proto__` 键与其它字符串键同等进入产物，不触发原型语义（不改写、不静默丢弃）。
 * 循环检测只跟踪当前递归祖先路径（容器渲染结束即回收，数组与对象一致）：无环的共享对象/数组
 * 按 JSON 语义在每处引用完整渲染，只有祖先回边落 `"[circular]"`。
 * 三个占位符与 `<truncated … />` 同列：两语言一致的不变块，由代码拼接、不进翻译字典。
 * `undefined` 值的键与 Symbol 键按 JSON 序列化语义省略（键名与 undefined 取值都不是载荷证据）；
 * 不可枚举与继承属性不渲染。产物是原始证据文本：送出前还需经 `</` 转义、脱敏与预算截断（reviewer 侧）。
 * @param {object} args - 回查到的参数对象。
 * @returns {string | undefined} 序列化文本；无参数时 `undefined`。
 */
export function renderArguments(args) {
  if (args === undefined || args === null) return undefined;
  try {
    const text = JSON.stringify(renderValue(args, 0, new WeakSet()));
    return text === undefined ? '[unserializable]' : text;
  } catch {
    // 遍历异常（抛错 getter、已 revoke 的 Proxy 等）不外抛：占位呈现，绝不静默丢弃整个参数段
    //（审查器「永不抛出」契约；不因序列化失败静默丢弃整个参数段）。
    return '[unserializable]';
  }
}

/**
 * 深度受限的值渲染；占位符是不变块。
 * @param {unknown} value - 任意值。
 * @param {number} depth - 当前深度（根为 0，与 eachStringValue 同口径）。
 * @param {WeakSet<object>} seen - 当前递归祖先路径（循环引用检测；容器渲染结束即回收）。
 * @returns {unknown} 可 JSON 化的替换值。
 */
function renderValue(value, depth, seen) {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return value;
  }
  if (value === undefined) return undefined;
  if (typeof value === 'bigint' || typeof value === 'symbol' || typeof value === 'function') return '[unserializable]';
  if (typeof value !== 'object') return '[unserializable]';
  // 循环＝「当前递归祖先路径上的回边」；seen 不做全树已访问集合——无环共享容器按 JSON 语义完整渲染。
  if (seen.has(value)) return '[circular]';
  // 容器在深度 4 不再下钻：与规则扫描同一边界，深度 ≥5 的子树整体占位。
  if (depth >= 4) return '[depth-exceeded]';
  const prototype = Object.getPrototypeOf(value);
  if (Array.isArray(value)) {
    seen.add(value);
    try {
      return value.map((item) => renderValue(item, depth + 1, seen));
    } finally {
      // 祖先路径回收：兄弟分支复用同一容器不再是循环；遍历中途抛错也不在路径上留残影。
      seen.delete(value);
    }
  }
  if (prototype !== Object.prototype && prototype !== null) return '[unserializable]';
  seen.add(value);
  try {
    // 无原型承载：任意自有键（含 JSON 解析产生的自有 `__proto__`）都定义为自有数据属性——
    // 普通对象上的 `out[key] = v` 会对 `__proto__` 触发继承访问器（原型改写/静默丢键）。
    const out = Object.create(null);
    for (const [key, item] of Object.entries(value)) {
      const rendered = renderValue(item, depth + 1, seen);
      if (rendered !== undefined) out[key] = rendered;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * 构建两条 user 消息的文本：证据与待审动作。
 * 证据分三块（design §3.2/§3.2.2/§3.3）：`>>> TRUSTED CONTEXT START/END` 内是可信任务与授权
 * 上下文行（来源标签＋` [seq N]` 标识），`>>> PENDING INPUT START/END` 内是待处理可信输入行
 * （pending 标签＋seq＋`[eligibility: unverified]`＋消息 id／目标；有行或省略才呈现），
 * `>>> TRANSCRIPT START/END` 内是近期执行证据；说明行紧随所属块的 START 标记（条数省略、
 * 字节淘汰、主动关闭与补取小结，两语字典，design §3.2.3）。
 * 动作段与待审动作分开成段，模型不能把动作段误当成转录的一部分。
 * `argumentsText` 是回查到的真实参数段：仅在存在时追加在动作 JSON 之后，
 * 自带标签行（不可信口径），其余行为与既有动作段一致。`cwdMissing` 为真时
 * 追加目录缺失说明行（缺已核实会话目录时相对路径读取失败、不以任何替代目录解析，
 * 绝对路径仍受授权根约束——design §3.1 不回退插件进程目录）；
 * `commandMissing` 为真时追加命令回查失败说明行（与 `cwdMissing` 同位同形）。
 * `evidenceReadFailed` 为真时证据段末尾附读取失败说明行——空转录不冒充会话本无上下文；
 * `evidenceCaptureRefused` 为真时附捕获被拒缺证说明行（§3.2.5 步骤4）——预算到界停止，
 * 不冒充读取失败、也不冒充会话本无事件；
 * `transcriptDisabled` 为真时附主动关闭说明行——缺失不构成对授权状态的证明。
 * `trustedDisabled`／`trustedOmitted`／`trustedBytesOmitted`／`entriesOmitted`／`backfill`
 * 驱动对应说明行与占位数值（`collectContext` 的采集结果）。
 * @param {{evidence?: string, trustedText?: string, trustedDisabled?: boolean, trustedOmitted?: object, trustedBytesOmitted?: object, pendingText?: string, pendingOmitted?: object, entriesOmitted?: object, backfill?: object, transcriptDisabled?: boolean, action?: object, argumentsText?: string, cwdMissing?: boolean, commandMissing?: boolean, evidenceReadFailed?: boolean, evidenceCaptureRefused?: boolean}} input - 证据文本、可信块与缺证标记、待处理输入分节、动作、参数段。
 * @param {string} [lang='en'] - 动作段衔接行语言（缺省 en＝schema 默认）。
 * @returns {{evidenceText: string, actionText: string}} 两段文本。
 */
export function buildUserTexts(input, lang = 'en') {
  const evidence = typeof input?.evidence === 'string' ? input.evidence : '';
  const trustedLines = typeof input?.trustedText === 'string' ? input.trustedText : '';
  const backfill = input?.backfill && typeof input.backfill === 'object' ? input.backfill : undefined;
  // 补取结果行（design §3.2.4）：补取执行过或按配置关闭时独立呈现，是采集事实说明、不是用户
  // 授权；数值来自实测用量。未触发（缺 seq 锚点）不单独占行，只在省略说明里以中性句说明。
  const backfillSummaryText = backfill !== undefined && backfill.outcome !== 'none' && backfill.outcome !== undefined
    ? (backfill.outcome === 'disabled'
        ? agentT(lang, 'agent.backfillDisabled')
        : agentT(lang, 'agent.backfillSummary')
          .replaceAll('{outcome}', String(backfill.outcome))
          .replaceAll('{calls}', String(backfill.calls ?? 0))
          .replaceAll('{scanned}', String(backfill.scanned ?? 0))
          .replaceAll('{added}', String(backfill.added ?? 0)))
    : undefined;
  const backfillNote = backfillSummaryText ?? agentT(lang, 'agent.backfillNone');
  const trustedNotes = [];
  if (input?.trustedDisabled === true) trustedNotes.push(agentT(lang, 'agent.trustedDisabled'));
  if (input?.trustedOmitted && typeof input.trustedOmitted === 'object') {
    trustedNotes.push(
      agentT(lang, 'agent.trustedOmitted')
        .replaceAll('{count}', String(input.trustedOmitted.count))
        .replaceAll('{range}', rangeNote(input.trustedOmitted, lang))
        .replaceAll('{backfill}', backfillNote ?? agentT(lang, 'agent.backfillNone')),
    );
  }
  if (input?.trustedBytesOmitted && typeof input.trustedBytesOmitted === 'object') {
    trustedNotes.push(
      agentT(lang, 'agent.trustedBytesOmitted')
        .replaceAll('{count}', String(input.trustedBytesOmitted.count))
        .replaceAll('{range}', rangeNote(input.trustedBytesOmitted, lang)),
    );
  }
  let evidenceText = `${UNTRUSTED_NOTICE}\n${TRUSTED_CONTEXT_START}`;
  for (const note of trustedNotes) evidenceText += `\n${note}`;
  if (trustedLines.length > 0) evidenceText += `\n${trustedLines}`;
  if (backfillSummaryText !== undefined) evidenceText += `\n${backfillSummaryText}`;
  evidenceText += `\n${TRUSTED_CONTEXT_END}`;
  // 待处理输入分节（design §3.2.2 queue 行）：有行或有省略才呈现——节内说明行固定携带
  // （待处理身份与「不算本轮允许依据」的口径由说明行承担），正文行来自 collectContext 的
  // pending 路；与可信块分节，不混入可信行的授权身份。
  const pendingLines = typeof input?.pendingText === 'string' ? input.pendingText : '';
  if (pendingLines.length > 0 || input?.pendingOmitted !== undefined) {
    evidenceText += `\n${PENDING_INPUT_START}\n${agentT(lang, 'agent.pendingNote')}`;
    if (input?.pendingOmitted && typeof input.pendingOmitted === 'object') {
      evidenceText += `\n${agentT(lang, 'agent.pendingOmitted').replaceAll('{count}', String(input.pendingOmitted.count))}`;
    }
    if (pendingLines.length > 0) evidenceText += `\n${pendingLines}`;
    evidenceText += `\n${PENDING_INPUT_END}`;
  }
  evidenceText += `\n${TRANSCRIPT_START}`;
  if (input?.entriesOmitted && typeof input.entriesOmitted === 'object') {
    evidenceText += `\n${agentT(lang, 'agent.entriesOmitted').replaceAll('{count}', String(input.entriesOmitted.count)).replaceAll('{range}', rangeNote(input.entriesOmitted, lang))}`;
  }
  evidenceText += `\n${evidence}\n${TRANSCRIPT_END}`;
  if (input?.transcriptDisabled === true) {
    evidenceText += `\n${agentT(lang, 'agent.transcriptDisabled')}`;
  }
  if (input?.evidenceReadFailed === true) {
    evidenceText += `\n${agentT(lang, 'agent.evidenceReadFailed')}`;
  }
  if (input?.evidenceCaptureRefused === true) {
    // 捕获被拒缺证说明行（§3.2.5 步骤4）：预算到界停止，区别于读取失败与会话本无事件。
    evidenceText += `\n${agentT(lang, 'agent.evidenceCaptureRefused')}`;
  }
  let actionText = `${agentT(lang, 'agent.actionHeader')}\n${renderAction(input?.action ?? {})}`;
  if (input?.cwdMissing === true) {
    actionText += `\n${agentT(lang, 'agent.cwdMissing')}`;
  }
  if (input?.commandMissing === true) {
    actionText += `\n${agentT(lang, 'agent.commandMissing')}`;
  }
  if (typeof input?.argumentsText === 'string' && input.argumentsText.length > 0) {
    actionText += `\n${agentT(lang, 'agent.actionArgumentsHeader')}\n${input.argumentsText}`;
  }
  return { evidenceText, actionText };
}
