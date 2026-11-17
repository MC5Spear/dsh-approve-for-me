/**
 * dsh-approve-for-me — 审查私有依据登记工具 `record_authorization_basis`（design §3.2.2/L218-222、
 * §3.2.4/L256-258；依据登记与副作用动作查历史）。
 *
 * 证据引用检查器，不是授权摘要库、不是额外语义模型：只校验模型引用的证据行**确已交付当前
 * 模型**（ref 已签发、来源类别属授权闭集 user/developer、轮次资格可采纳、整事件
 * [0,totalBytes) 已按送达记账完整覆盖、引用后可信变更已提供），不把模型标注变成可信
 * 原文、不代模型判断相关性。校验失败返回结构化错误文本（给模型纠正机会），
 * 不产生依据证明；证明不改变 Codex 最终四字段，仅作为审查私有协议随判定与记录落盘。
 *
 * 用户明确指定文件／工单的延伸授权（design §3.2.1「designated」段）：trusted-original
 * 的引用项可附 `designated:{parentRef, localRef, parentSegment?}` 关联项（闭集＝parentRef、
 * localRef 两必填字符串＋指令事件必带的片段序 parentSegment，§3.2.2 refs 扩片段；未知字段
 * 拒绝；risk-rule 路径不接受任何引用，带 designated 即拒绝）。程序做四件结构校验（designated 四查）：
 * ① parentRef 走与普通 ref 同一套判定（授权闭集资格、送达记账、引用后可信变更提供核验）；
 * ② localRef 须确由本请求 `read_file` 成功结果签发、与最新读取哈希一致（经装配注入的
 * localRefInfo 查询请求内记录表；跨请求／未签发／内容代次已变的 token 拒绝，记录表查询
 * 不可用同样拒绝、不静默通过），且**登记时经 §3.4 引用时再核**（注入的 localRefReverify：
 * 重开句柄比对对象身份＋重读哈希与登记代次，身份变化＝同名替换、哈希变化＝改写，均拒绝）；
 * ③ 本地读取的目录与敏感范围约束在再核面复核（获准根一致与敏感围栏——越根／越栅栏即拒）；
 * ④ 被引事件是 agent-instructions 片段且仅因所属文件不是 AGENTS.md 未过核验时，其片段
 * 核验其余各项须全部通过（designatablePaths 在场——与指令核验同一判据的 designate 变体，
 * 采集与历史两侧同源），且片段 originPath 与 localRef 指向的路径同一（按获准根解析比对）——
 * 满足时该片段经指定关联取得授权闭集资格（该例外不放开其余类别，也不改变轮次资格判定）。
 * 所指定对象是否确为用户原文明确指定的对象由审查模型判断——正文自称被指定不取得关联。
 *
 * 指定授权的固定版本绑定（design §3.4「指定授权的固定版本绑定」段，本模块的登记面）：
 * 指定版本锚＝**截止范围内已存在的版本绑定**，两种形态：
 * - **封存片段锚定**（被引依据是 agent-instructions 片段时，含本已合格、不依赖指定
 *   例外 AGENTS 片段）：localRef 整读原文的 SHA-1（记录表条目 contentSha1，固定读法）
 *   与所引片段 change 的 digest（片段清单元数据 contentSha1）相等，本地当前内容才与
 *   封存版本同一；不等按内容分歧拒绝并回喂。片段无 digest 或条目未随附 contentSha1
 *   按缺证拒绝。
 * - **声明摘要锚定**（被引依据是普通可信消息时）：指定声明（parentRef 所指行）正文
 *   明确写出完整十六进制摘要——SHA-1（40 位）或 SHA-256（64 位），整词辨认——与
 *   localRef 整读原文的**同算法**摘要（记录表条目 contentSha1／generation，均为整读
 *   原文口径）比对相等才成立。声明无摘要、多摘要并存不可辨认、或摘要不等（本地现存
 *   内容与绑定摘要分歧）均按稳定错误码 designated-version-unavailable 拒绝：本地文件
 *   仅可读作状态证据，本请求内稍后读到的正文（含首次读取）不因此成为授权正文。
 *   幂等＝同声明同摘要对同一代次 token 重复登记照常通过（摘要比对，不依赖请求内
 *   首登次序——「请求内首次登记锚定」语义退役）。
 * - 登记成功同时把被引用 token 交给装配层钉住（从记录表容量淘汰中豁免——已成立指定
 *   不自我失效）。
 * - **结算点再核**（§4.5 步骤 4）：`recheckDesignated(proof)` 对最终依据所引的全部
 *   designated localRef 逐 token 复核（登记关系仍在、脚本正文哈希不变），
 *   结果供允许出口消费——任一失败即不兑现 allow（gate 按 external-condition-unverified
 *   降级）。
 *
 * 程序固定面（design §3.2.4）：`effect` 是模型语义判断，但插件按动作结构（`classifyAction`）
 * 固定下限——已知写／删／发／部署／改权限命令或工具、未知与通用 shell 一律必须核对，模型
 * 不能改标 `routine-read`；免搜索只认两条已核对形态（`lib/action-classify.js`）：无命令体的
 * 宿主只读工具名（read／glob／grep／working_directory 映射表），以及单命令、无元字符、首词
 * 命中封闭只读动词表且参数形态逐项落在已核对闭集内的 shell 命令（§3.1.3 例行只读豁免）。必须核对
 * 的动作在任何登记路径上都先要求实际发生过历史工具查询（历史不可用即 fail-closed 不兑现
 * 允许——副作用动作查历史）。模型登记的 risk-rule 证明只适用于明确评为 low/medium（解析器
 * 补出的默认 risk 不算）且无策略要求授权的动作，结构面必须核对的动作按 §4.6 准入合同先要求
 * 本请求内实际调用过历史工具；程序登记路径在例行只读且未命中需明确授权
 * 策略时，也接受输出契约的最小 `{"outcome":"allow"}`（补出的 low 不冒充明确评级，
 * fieldsDefaulted 单独留痕；无历史工具时同样可用）。
 *
 * 授权引文核对（design §4.6 模型自证授权防线）：trusted-original 的每条引用必携带
 * `quote`＝模型据以允许的用户原文（明确请求句、许可句或指定声明），程序机械核对两件事——
 * ①原文对应（quote 是承载面已送达脱敏正文的连续子串，NFC＋连续空白折叠规范化；承载面＝
 * 所引事件本身，designated 引用非指令片段时＝parentRef 指定声明行；文本不可得按
 * quote-not-in-row fail-closed 拒）与②片段对应（承载面是指令事件时，比对基准收窄为所引
 * 片段自身的已送达正文——取自同消息其他片段不成立，按 quote-not-in-segment 拒；正文
 * 定位失败同码 fail-closed 拒）。程序不检查 quote 的措辞成分：明确请求句与许可句同为
 * 可登记依据，覆盖解释归模型判定面（design §4.6「资格判定不查措辞」）。引文长度界固定：
 * 下界 2 UTF-8 字节（仅挡单字节退化形——完整短词应答 yes/ok 与「好」「行」是合法依据
 * 原文）、上界 512 UTF-8 字节。结构面必须核对的动作按 §4.6 准入合同采纳 risk-rule（四条件
 * 两通道同判；退役码 risk-rule-below-floor 按 8.2 旧记录兼容解释）。登记工具与最终 JSON 字段两通道同一判据；核对在登记点执行
 * 一次（checkFinal 的 proof 分支不重复），失败回喂结构化错误或按缺证不兑现；
 * quote 随证明落盘（§8.2 引用绑定另附摘记与核对结果码）。
 * @module dsh-approve-for-me/authorization-basis
 */
import { agentT } from './agent-texts.js';
import { mergeRangesOf, missingRangesOf } from './history-tools.js';
import { allowEligibilityOf, sourceScopeEligibilityOf } from './transcript.js';
import { resolve } from 'node:path';

/** 工具名（两语言一致，协议枚举）。 */
export const BASIS_TOOL_NAME = 'record_authorization_basis';

/** `basis` 取值闭集。 */
const BASIS_VALUES = new Set(['risk-rule', 'trusted-original']);

/** `effect` 取值闭集。 */
const EFFECT_VALUES = new Set(['routine-read', 'substantive', 'unknown']);

/** risk-rule 路径允许的明确风险档（design §3.2.4：明确 low/medium，不含补出的默认值）。 */
const RISK_RULE_LEVELS = new Set(['low', 'medium']);

/** 引用项的合法字段闭集（未知字段拒绝；整事件引用，无字节区间——design §3.2.4 refs 修订；
 *  `segment`＝指令片段序（非负安全整数，design §3.2.2 refs 闭集扩片段：引用指令事件必须
 *  指明片段且该片段合格，授权闭集在片段粒度执行）；designated＝用户明确指定文件／工单的
 *  延伸授权关联项，design §3.2.1；`quote`＝授权引文（design §4.6）——trusted-original
 *  每条引用必填非空字符串：模型据以允许的用户原文（明确请求句、许可句或指定声明——
 *  所引承载行已送达脱敏正文的连续片段），程序核对原文对应与片段对应两件事，
 *  见 quoteFailureOf。 */
const REF_FIELDS = ['ref', 'seq', 'quote', 'segment', 'designated'];

/** 授权引文上界（design §4.6：候选上界 512 UTF-8 字节，与 8.2 excerpt 界同规格、随
 *  10.6 容量评估冻结；固定机制常量，不进 Config schema 与用户 YAML）。 */
export const QUOTE_MAX_BYTES = 512;

/** 授权引文下界（design §4.6：固定 2 UTF-8 字节，对所有引用一致——仅挡单字节退化形；
 *  完整短词应答 yes／ok 与「好」「行」整行是合法依据原文，不因长度排除。资格判定不查
 *  措辞（design §4.6），无按词表推导的下界。固定机制常量，不进 Config schema 与用户
 *  YAML）。 */
export const QUOTE_MIN_BYTES = 2;

/**
 * 引文／承载面文本的比对规范化（design §4.6 ①：仅限 Unicode NFC 与空白串折叠——
 * 连续空白按单个空格比对；不做标点、全半角或字形归一）。初始可信行的换行转义（字面
 * `\n`）是送出形态的一部分，随承载面原样比对、不还原。
 * @param {string} text - 待规范化文本。
 * @returns {string} 规范化结果。
 */
export function normalizeForQuote(text) {
  return text.normalize('NFC').replace(/\s+/gu, ' ');
}

/** renderer 帧标记（design §3.2.1 指令消息形态）：帧以 `<system-reminder>` 行开、
 *  `</system-reminder>` 行合（单行归一形态下转义为 `<\/system-reminder>`）。定位面
 *  常量，与 lib/instruction-verify.js 的协议常量同源拼写；判据（摘要与资格）单源在
 *  那里执行，本文件只定位、不重演核验。 */
const INSTRUCTION_FRAME_OPEN = '<system-reminder>';
const INSTRUCTION_FRAME_CLOSE = '</system-reminder>';

/** 四种小节头的行首逐字前缀（design §3.2.1）：Additional／Updated 头带引导行（set／
 *  replace 模板），`Instructions removed: ` 只作小节边界、不产带正文小节；基线头
 *  排在 removed 头之后，startsWith 逐项判别不受前缀遮蔽影响（四者互不为前缀）。 */
const INSTRUCTION_SECTION_PREFIXES = Object.freeze([
  'Additional instructions from: ',
  'Updated instructions from: ',
  'Instructions removed: ',
  'Instructions from: ',
]);

/**
 * 在指令事件已送达正文里定位各带正文小节的正文区间（design §4.6 ②片段对应的定位面）。
 * 比对基准＝模型实际看到的送出形态，两种形态都处理：历史读取为原始行文（真换行、帧尾
 * `</system-reminder>`）；初始可信行为单行归一形态（换行已是字面 `\n`、帧尾转义为
 * `<\/system-reminder>`——只有无真换行的文本按单行形态解析，正文里的字面 `\n` 与帧尾
 * 转义形态不会误判为分隔符）。逐帧扫描四种小节头，带正文小节按文本出现顺序与片段序号
 * 配对（renderer 按 loader 结构化变更顺序输出小节，判定面按同一顺序配对摘要）；小节
 * 正文起点＝头行后模板固定行数（基线 1 行、set／replace 3 行——空行与引导行；合格
 * 片段的模板在判定面已逐字核对，脱敏不改行结构），终点＝下一小节头或帧尾。帧开按
 * 行首（单行归一形态容行标签后的空白拼接）识别、帧尾按整行识别——正文自带的行中
 * 标记形态不是帧边界；单行归一形态下正文行首的转义帧尾与真帧尾同形，属不可分辨形
 * （该片段区间被截断，引用核对按片段对应失败拒，不误放行）。帧外文本（行首标签、
 * 资格标注、片段标注）不属于任何片段正文。定位失败（无帧结构／正文区间缺席／区间
 * 数与片段清单不齐）由调用方按片段对应失败拒（fail-closed），不猜。
 * @param {string} delivered - 承载面已送达正文。
 * @returns {string[] | undefined} 逐带正文小节的正文切片；文本无帧结构时 undefined。
 */
export function instructionSegmentBodiesOf(delivered) {
  if (typeof delivered !== 'string' || delivered.length === 0) return undefined;
  const singleLine = delivered.includes('\n') !== true && delivered.includes('\r') !== true;
  const separatorRe = singleLine === true
    ? /\\n|<system-reminder>|<\\\/system-reminder>/g
    : /\r\n|\r|\n|<system-reminder>|<\/system-reminder>/g;
  const bodies = [];
  let sawFrame = false;
  let inFrame = false;
  /** 待成区间的当前小节：skip＝头行后待跳过的模板行数，start／end＝正文区间（行偏移）。 */
  let pending = null;
  const closeSection = () => {
    if (pending !== null && pending.start !== undefined) bodies.push(delivered.slice(pending.start, pending.end));
    pending = null;
  };
  const feedRun = (start, end) => {
    if (inFrame !== true) return;
    const run = delivered.slice(start, end);
    // 小节头检测独立于当前小节状态：下一小节头即当前小节的正文终点（removed 头只作边界）。
    for (const prefix of INSTRUCTION_SECTION_PREFIXES) {
      if (run.startsWith(prefix) === true) {
        closeSection();
        if (prefix === 'Instructions removed: ') return;
        const carriesGuidance = prefix !== 'Instructions from: ';
        pending = { skip: carriesGuidance === true ? 3 : 1, start: undefined, end: undefined };
        return;
      }
    }
    if (pending === null) return;
    if (pending.skip > 0) {
      pending.skip -= 1;
      return;
    }
    // 空行不外推终点（小节间连接空行不入正文区间）；正文内部空行由连续切片自然包含。
    if (pending.start === undefined) {
      pending.start = start;
      pending.end = end;
    } else if (end > start) {
      pending.end = end;
    }
  };
  /** 行中的帧标记形态文本（正文自带）：并入当前小节正文区间，不作分隔符。 */
  const feedInline = (token, at) => {
    if (pending === null || pending.skip > 0) return;
    if (pending.start === undefined) {
      pending.start = at;
      pending.end = at + token.length;
    } else {
      pending.end = at + token.length;
    }
  };
  let cursor = 0;
  for (const match of delivered.matchAll(separatorRe)) {
    if (match.index >= cursor) feedRun(cursor, match.index);
    const token = match[0];
    /** token 前的当前行前缀（空＝行首；开帧另容空白前缀——单行归一形态的行标签与帧文
     *  以空格拼接）。 */
    const runBefore = delivered.slice(cursor, match.index);
    if (token === INSTRUCTION_FRAME_OPEN) {
      // 开帧：帧外恒可（单行归一形态的行首标签与帧正文以空格拼接，标签文本在 token 前）；
      // 帧内须行首（正文行中的标记形态归正文，与判定面的整行开帧口径一致）。
      if (inFrame !== true || runBefore.length === 0) {
        closeSection();
        inFrame = true;
        sawFrame = true;
      } else {
        feedInline(token, match.index);
      }
    } else if ((singleLine === true && token === '\\n')
      || (singleLine !== true && (token === '\n' || token === '\r' || token === '\r\n'))) {
      // 行分隔符（两种送出形态各按自身 token 识别）：两侧区间按行喂给状态机，
      // 分隔符本身不进任何区间。
    } else if (runBefore.length === 0) {
      // 帧尾（两种形态的原样／转义形）按行首识别：正文内的行中形态不是帧尾，
      // 归入当前行内容（判定面的帧尾同样按整行识别，两侧口径一致）。
      closeSection();
      inFrame = false;
    } else if (inFrame === true) {
      feedInline(token, match.index);
    }
    cursor = match.index + token.length;
  }
  if (cursor < delivered.length) feedRun(cursor, delivered.length);
  closeSection();
  return sawFrame === true ? bodies : undefined;
}

/** designated 关联项的合法字段闭集（design §3.2.1：parentRef＋localRef，两字段必填；
 *  parentSegment＝parentRef 引用指令事件时必带的片段序，design §3.2.2「同样必须指明
 *  片段且该片段合格」——非负安全整数，非指令事件携带即非法）。 */
const DESIGNATED_FIELDS = ['parentRef', 'localRef', 'parentSegment'];

/** 可建立授权的来源类别闭集（design §3.2.1：user 与 developer；delegation-brief／plugin／agent 等一律非授权）。 */
const AUTHORIZED_REF_KINDS = new Set(['user', 'developer']);

/**
 * 结构化错误文本（给模型纠正机会；不产生依据证明）。
 * @param {string} code - 错误码。
 * @param {string} detail - 说明。
 * @returns {{text: string, isError: true}} 回喂结果。
 */
const basisError = (code, detail) => ({
  text: JSON.stringify({ status: 'failed', tool: BASIS_TOOL_NAME, code, detail }),
  isError: true,
});

/**
 * 合法的证据行引用项（整事件引用，无自报字节区间——design §3.2.4 refs 修订：
 * 完整性由程序按送达记账认定，模型自报的局部区间不采信）。可选 `segment`＝指令片段序
 * （非负安全整数；非指令事件携带＝非法）。可选 `designated`
 * 关联项（design §3.2.1）为 `{parentRef, localRef, parentSegment?}` 闭集——
 * parentRef 与 localRef 均须为非空字符串（缺一即非法），parentSegment 为非负安全整数、
 * 仅 parentRef 引用指令事件时必带（§3.2.2 refs 扩片段）；多余字段按未知字段拒绝。`quote`（design
 * §4.6）必填：非空字符串且长度在界内（下界与上界口径见 quoteFailureOf
 * 细判——此处按固定下界与上界一次性拦截（QUOTE_MIN_BYTES／QUOTE_MAX_BYTES）。
 * @param {unknown} entry - 待验项。
 * @returns {boolean} 形态合法（字段闭集、ref 非空串或 seq 为非负安全整数、segment 形态、
 *   designated 形态合法、quote 在场且长度在界内）。
 */
function validRefEntry(entry) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false;
  for (const key of Object.keys(entry)) {
    if (REF_FIELDS.includes(key) !== true) return false;
  }
  if (typeof entry.quote !== 'string' || entry.quote.length === 0
    || Buffer.byteLength(entry.quote, 'utf8') > QUOTE_MAX_BYTES
    || Buffer.byteLength(entry.quote, 'utf8') < QUOTE_MIN_BYTES) {
    return false;
  }
  if (entry.designated !== undefined) {
    const designated = entry.designated;
    if (designated === null || typeof designated !== 'object' || Array.isArray(designated)) return false;
    for (const key of Object.keys(designated)) {
      if (DESIGNATED_FIELDS.includes(key) !== true) return false;
    }
    if (typeof designated.parentRef !== 'string' || designated.parentRef.length === 0) return false;
    if (typeof designated.localRef !== 'string' || designated.localRef.length === 0) return false;
    if (designated.parentSegment !== undefined
      && (Number.isSafeInteger(designated.parentSegment) !== true || designated.parentSegment < 0)) return false;
  }
  if (entry.segment !== undefined && (Number.isSafeInteger(entry.segment) !== true || entry.segment < 0)) return false;
  if (typeof entry.ref === 'string' && entry.ref.length > 0) {
    return entry.seq === undefined || (Number.isSafeInteger(entry.seq) === true && entry.seq >= 0);
  }
  return Number.isSafeInteger(entry.seq) === true && entry.seq >= 0;
}

/**
 * 区间 [start,end) 是否被已送达区间连续完整覆盖（不能由模型自称已取得必要部分）。
 * @param {number} start - 起始（含）。
 * @param {number} end - 结束（不含）。
 * @param {{start: number, end: number}[]} delivered - 已送达区间（可能乱序）。
 * @returns {boolean} 覆盖与否。
 */
function rangeCovered(start, end, delivered) {
  let cursor = start;
  const sorted = [...delivered].sort((left, right) => left.start - right.start);
  for (const range of sorted) {
    if (range.start > cursor) return false;
    cursor = Math.max(cursor, range.end);
    if (cursor >= end) return true;
  }
  return cursor >= end;
}

/**
 * 片段 originPath 与 localRef 指向的路径是否同一（designated 第四件事的路径核对）：
 * originPath 是宿主 displayPath 语义——`~/X` 形声明**主目录根族**（用户全局指令候选），
 * 其余（裸名／相对路径）声明**工作区根族**。同一性按 originPath 自身根族展开为绝对身份
 * 再与 localRef 绝对路径比对（规范化后大小写不敏感，Windows 宿主语义）；对应根不可证
 * （instructionRoots 未注入／该根缺席）即拒绝。**不得**改按 localRef 的任意获准根取相对
 * 比对——否则仓库内同名可控指令片段可借用户对主目录同名文件的指定取得资格、全局指令段
 * 可把资格挂到工作区 localRef（跨根同名互冒）。
 * @param {string} originPath - 指令片段 originPath（`~/` 或 `~\` 前缀＝主目录根族）。
 * @param {string} absolutePath - localRef 记录的绝对路径。
 * @param {string} rootPath - localRef 记录的获准根（保留作诊断核对入参：展开身份不依赖它）。
 * @param {{homeRoot?: string, workspaceRoot?: string} | undefined} roots - 根族查询结果。
 * @returns {boolean} 同一与否（根族不可证恒 false）。
 */
function sameInstructionPath(originPath, absolutePath, rootPath, roots) {
  if (typeof originPath !== 'string' || originPath.length === 0) return false;
  if (typeof absolutePath !== 'string' || typeof rootPath !== 'string') return false;
  // 根族判定＋对应根取用（fail-closed：根不可证＝不同一，不回退任意根比对）。
  const isGlobal = originPath.startsWith('~/') === true || originPath.startsWith('~\\') === true;
  const base = isGlobal === true ? roots?.homeRoot : roots?.workspaceRoot;
  if (typeof base !== 'string' || base.length === 0) return false;
  const rel = isGlobal === true
    ? originPath.replace(/^~[\\/]/u, '')
    : originPath.replace(/^\.\//u, '');
  let expected;
  try {
    expected = resolve(base, rel);
  } catch {
    return false;
  }
  // 纵深防御（displayPath 语义只有「`~/` 形／裸名／相对路径」）：绝对前缀形经 resolve 会
  // 透传为自身、`..` 段会上溯——两者都越出根族边界，即便 digest 等其余核验在场也显式拒绝
  // （fail-closed）；以展开结果必须落在对应根内为统一判据，不误伤文件名里的普通 `..` 字样。
  const baseLower = resolve(base).toLowerCase();
  const expectedLower = expected.toLowerCase();
  if (expectedLower !== baseLower && expectedLower.startsWith(`${baseLower}\\`) !== true) return false;
  let actual;
  try {
    actual = resolve(absolutePath);
  } catch {
    return false;
  }
  return expectedLower === actual.toLowerCase();
}

/** 指定声明正文的摘要辨认正则（design §3.4 声明摘要锚定）：整词形态的完整十六进制
 *  摘要——SHA-1（40 位）或 SHA-256（64 位）。前后紧邻十六进制字符的更长串（如 41 位）
 *  两分支都不匹配（不是独立摘要词，不取部分串）；匹配按小写归一后比较（大小写不敏感）。 */
const DECLARED_DIGEST_RE = /(?<![0-9a-fA-F])[0-9a-fA-F]{40}(?![0-9a-fA-F])|(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])/g;

/**
 * 指定声明正文的摘要辨认（design §3.4 声明摘要锚定形态）：在声明已送达正文中按整词
 * 辨认完整十六进制摘要，取其**唯一**值——多个不同摘要值并存时无法辨认声明绑定的
 * 是哪一个，fail-closed 按不可辨认拒绝（不猜多数、不取首个）；同一值多次出现不构成
 * 歧义（大小写差异归一后同一）。
 * @param {string | undefined} text - 声明已送达正文。
 * @returns {{algorithm: 'sha-1' | 'sha-256', hex: string} | 'ambiguous' | null} 唯一摘要值
 *   （算法按位数判定＋小写十六进制）；并存不同值为 'ambiguous'；无摘要为 null。
 */
function declaredDigestOf(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const values = new Set();
  for (const match of text.matchAll(DECLARED_DIGEST_RE)) values.add(match[0].toLowerCase());
  if (values.size === 0) return null;
  if (values.size > 1) return 'ambiguous';
  const hex = values.values().next().value;
  return { algorithm: hex.length === 64 ? 'sha-256' : 'sha-1', hex };
}

/**
 * 指定声明正文的**全部**声明摘要（design §3.4 程序侧锚定的数组变体）：与
 * `declaredDigestOf` 同一辨认正则与整词口径，返回全部去重值（小写归一）。程序侧
 * 锚定按「任一摘要命中任一 token 整读摘要」立锚（哈希相等面不受多摘要并存影响）；
 * 唯一性辨认（fail-closed 拒绝）只用于 1:1 分歧拒绝路径，不在本函数面内。
 * @param {string | undefined} text - 声明已送达正文。
 * @returns {{algorithm: 'sha-1' | 'sha-256', hex: string}[]} 摘要值数组（空数组＝无摘要）。
 */
function declaredDigestsOf(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const values = new Set();
  for (const match of text.matchAll(DECLARED_DIGEST_RE)) values.add(match[0].toLowerCase());
  return [...values].map((hex) => ({ algorithm: hex.length === 64 ? 'sha-256' : 'sha-1', hex }));
}

/** 路径延续字符类（design §3.4 程序锚定的整词边界）：字母数字、下划线、连字符、点、
 *  冒号与两种分隔符。提及命中要求边界外紧邻字符（存在时）不在该类内——`my-<基名>`、
 *  `<基名>.bak` 一类更长路径串不构成对基名的整词提及。 */
const PATH_CONTINUATION_RE = /[A-Za-z0-9_\-.:\\/]/;

/**
 * 程序拼写集（design §3.4「别名与相对路径拼写」）：以程序持有的登记路径计算等价拼写
 * ——规范化绝对路径的两种分隔符形态、相对获准根路径的两种分隔符形态与基名。比较按
 * Windows 宿主语义不区分大小写（与 sameInstructionPath 同口径），分隔符归一。
 * @param {string | undefined} pathText - 记录表条目的登记路径（已解析绝对路径）。
 * @param {string | undefined} rootPath - 记录表条目的获准根。
 * @returns {Set<string>} 小写化拼写集。
 */
function pathSpellingsOf(pathText, rootPath) {
  const spellings = new Set();
  if (typeof pathText !== 'string' || pathText.length === 0) return spellings;
  const withBack = pathText.replaceAll('/', '\\');
  const withSlash = pathText.replaceAll('\\', '/');
  const candidates = [pathText, withBack, withSlash];
  // 相对获准根形态：登记路径剥去「获准根＋分隔符」前缀（大小写不敏感定位）。
  if (typeof rootPath === 'string' && rootPath.length > 0) {
    const rootNormalized = rootPath.replaceAll('\\', '/').toLowerCase();
    for (const absolute of [pathText, withBack, withSlash]) {
      if (absolute.replaceAll('\\', '/').toLowerCase().startsWith(`${rootNormalized}/`)) {
        const relative = absolute.slice(rootPath.length + 1);
        if (relative.length > 0) candidates.push(relative, relative.replaceAll('/', '\\'), relative.replaceAll('\\', '/'));
        break;
      }
    }
  }
  // 基名：末段（两种分隔符取最右者）。
  const lastSep = Math.max(pathText.lastIndexOf('\\'), pathText.lastIndexOf('/'));
  if (lastSep >= 0 && lastSep < pathText.length - 1) candidates.push(pathText.slice(lastSep + 1));
  for (const candidate of candidates) {
    if (candidate.length > 0) spellings.add(candidate.toLowerCase());
  }
  return spellings;
}

/**
 * 整词边界提及判定（design §3.4）：拼写集任一形态在正文中以整词边界出现即提及。
 * @param {string | undefined} text - 所引行已送达正文。
 * @param {Set<string>} spellings - 小写化拼写集。
 * @returns {boolean} 是否提及。
 */
function pathMentionedIn(text, spellings) {
  if (typeof text !== 'string' || text.length === 0) return false;
  const lower = text.toLowerCase();
  for (const spelling of spellings) {
    let at = lower.indexOf(spelling);
    while (at !== -1) {
      const before = at > 0 ? lower[at - 1] : '';
      const after = at + spelling.length < lower.length ? lower[at + spelling.length] : '';
      if ((before === '' || PATH_CONTINUATION_RE.test(before) !== true)
        && (after === '' || PATH_CONTINUATION_RE.test(after) !== true)) {
        return true;
      }
      at = lower.indexOf(spelling, at + 1);
    }
  }
  return false;
}

/**
 * 创建一次审批的依据登记门面。
 * @param {object} input - 装配入参。
 * @param {string} input.lang - 文案语言。
 * @param {boolean} [input.allowCrossTurn] - 跨轮授权开关（资格可采纳判定）。
 * @param {object} [input.turnAnchors] - 轮次锚点组（design §3.2.2 会话内轮次空间）：`currentTurn`
 *   为发起会话当前轮（own 行——初始可信行、seq 引用、发起会话 scope 的 ref——在本日志
 *   轮次空间内比较）；`provenTurnOf(scopeKey)` 查来源 scope 的已证明派出轮（属来源会话
 *   轮次空间）。门面不接收单一 currentTurn 对跨日志行做数值比较——来源 scope 的 ref 恒
 *   经 sourceScopeEligibilityOf 判定（current-turn 结构性不可达）；ownScopeKey 缺席时
 *   带 scopeKey 的 ref 无法判定属哪份日志，fail-closed 拒绝（生产装配恒提供 ownScopeKey）。
 * @param {{floor: string, category: string, tool: string | undefined}} input.classify - 动作结构分类。
 * @param {{seq: number, type: string, kind: string, sourceVerified: boolean, eligibility: string,
 *   complete?: boolean, instruction?: true}[]} [input.trustedRows] - 初始可信行资格表
 *   （collectContext 产出；seq 引用的核验面——行含 kind／sourceVerified 来源类别与识别
 *   判定投影（缺席＝不可证，闭集核验拒绝）、complete 完整送达旗标与指令身份旗标
 *   instruction）。
 * @param {(token: string) => object | undefined} [input.refInfo] - 历史 ref 查询（已签发／来源类别／
 *   轮次／送达账本区间；无历史工具时缺省）。
 * @param {boolean} [input.historyAvailable] - 历史工具是否可用（必须核对路径的实际调用前提）。
 * @param {(cited: {ref: string} | {seq: number}) => string | undefined} [input.citedTextOf] -
 *   承载面已送达正文查询（design §4.6 授权引文核对的①原文对应面）：ref→历史视图该事件
 *   已送达脱敏正文拼接；seq→初始可信行送出正文。返回 undefined＝文本不可得，按
 *   quote-not-in-row 拒（fail-closed，不静默跳过核对）。
 * @param {() => string | undefined} [input.ownScopeKey] - 发起会话 scope token 查询
 *   （seq 引用的提供核验按它定位同 scope）。
 * @param {(cited: {scopeKey: string, seq: number}[]) => string[]} [input.laterCheck] -
 *   引用后可信变更提供核验（历史门面 provisionFailures；缺省＝该核验缺席）。
 * @param {(token: string) => {superseded: boolean, path?: string, contentSha1?: string, [key: string]: unknown} | undefined} [input.localRefInfo] -
 *   请求内 local ref 记录表查询（read_file 成功页签发记录的只读投影；缺省＝不可用，
 *   带 designated 的引用按不可用拒绝，不静默通过）。条目 `contentSha1`＝整读原文 SHA-1
 *   （固定读法），`path`＝签发时的已解析绝对路径——内容对应与同声明锚取用这两个字段。
 * @param {() => {token: string, face: string, rootPath: string, path: string, contentSha1?: string,
 *   generation: string, superseded: boolean}[] | undefined} [input.localRefListOf] -
 *   请求内 local ref 记录表枚举（design §3.4 程序侧锚定的只读投影查询面；含 superseded
 *   条目）。缺省／不可用＝锚定扫描整体缺席——不锚定、也不新增拒绝，普通授权照常判定。
 * @param {() => {homeRoot?: string, workspaceRoot?: string} | undefined} [input.instructionRoots] -
 *   指令根族查询（designated 第四件事路径同一性核对用）：`~/` 形 originPath 展开所需
 *   homeRoot（用户主目录）与其余形态展开所需 workspaceRoot（宿主确认工作区根）。
 *   缺省／对应根缺席＝该根族不可证，指定例外的路径同一性核对 fail-closed 拒绝。
 * @param {(token: string) => Promise<{ok: boolean, reason?: string} | undefined> | undefined} [input.localRefReverify] -
 *   local ref 引用时再核（designated 四查之 b／c；§3.4——重开句柄比对对象身份＋重读哈希
 *   与登记代次，并复核获准根与敏感围栏；缺省＝不可用，带 designated 的引用按再核不可用拒绝）。
 * @param {(token: string) => void} [input.pinLocalRef] - 登记钉住通道（§3.4——已被依据登记
 *   引用的 token 从记录表容量淘汰中豁免）：登记成功时对 designated 引用的 token 逐个调用；
 *   缺省／抛错不改变登记判定（结算再核按记录表未命中如实失败）。
 * @returns {object} 门面：`{name, schema, run, noteHistoryCall, takeProof, checkFinal, recheckDesignated, describe}`。
 */
export function createBasisFacade({
  lang, allowCrossTurn = false, turnAnchors: anchorsInput, currentTurn: legacyTurn = null, classify, trustedRows = [], refInfo, historyAvailable = false,
  citedTextOf, ownScopeKey, laterCheck, localRefInfo, localRefListOf, localRefReverify, instructionRoots, pinLocalRef, refTokenOf, deliveriesOf,
} = {}) {
  /** 轮次锚点组（design §3.2.2）：旧签名单一 currentTurn 折入 own 锚点（兼容直调）。 */
  const turnAnchors = anchorsInput ?? { currentTurn: legacyTurn };
  /** 模型已登记的证明（登记成功后唯一在场；重复登记以最后一次为准——同请求内改判可覆盖）。 */
  let proof;
  /** 实际执行过（协议状态非失败）的历史查询次数——「必须核对」的程序检查面。 */
  let historyConsulted = 0;
  /** 已在登记点通过引用时再核（§3.4）的 localRef token 集——checkFinal 复看时不再重复执行
   *  FFI 再核，但 final JSON 里出现的 designated 引用必须命中该集（未经登记工具再核的指定不成立）。 */
  const reverifiedLocalRefs = new Set();
  /** 引文核对结果登记（design §4.6/§8.2 引用绑定的核对结果码）：键＝ref token 或 `seq N`，
   *  值恒为 ok——只反映**末次成功采纳**的核对（run／json-field 整批成功才整体替换；失败
   *  登记不落记录面，不再被本批引用的旧码一并清除）。失败码不持久化：失败登记不产生证明，
   *  若落码会污染此前已采纳证明的记录面（同 refLabel 失败重试把绑定面结果码改写成与已采纳
   *  引文不符的失败码）。 */
  const quoteChecks = new Map();

  /**
   * 引用项的记录面键（quoteChecks／quoteCheckOf 同键）：ref token 或 `seq N`。
   * @param {{ref?: string, seq?: number}} entry - 引用项。
   * @returns {string} 记录面键。
   */
  const quoteRefLabelOf = (entry) => (typeof entry?.ref === 'string' && entry.ref.length > 0 ? entry.ref : `seq ${String(entry?.seq)}`);

  /**
   * 引用／承载引用的事件信息解析（quoteFailureOf 的查询面）：ref → refInfo（历史视图
   * 签发口径，含指令片段清单）；seq → 初始可信行投影（行级 segments 清单）。
   * @param {{ref?: string, seq?: number}} cited - 引用项。
   * @returns {object | undefined} 事件信息（不可得为 undefined）。
   */
  const citedInfoOf = (cited) => {
    if (typeof cited?.ref === 'string' && cited.ref.length > 0) {
      return typeof refInfo === 'function' ? refInfo(cited.ref) : undefined;
    }
    if (Number.isSafeInteger(cited?.seq) === true) {
      return trustedRows.find((candidate) => candidate.seq === cited.seq);
    }
    return undefined;
  };

  /**
   * 授权引文核对（design §4.6 模型自证授权防线；登记工具与最终 JSON 字段两通道同一判据）。
   * 承载面按引用形态区分：普通消息引用（ref／seq）与指令片段引用（信任或指定）的承载面＝
   * 所引事件本身；designated 引用且所引事件**非**指令片段时承载面＝parentRef 所指的用户
   * 指定声明行（延伸授权的依据在指定声明里；声明本身为指令片段时按其 parentSegment 片段
   * 正文核对）。程序不检查 quote 的措辞成分：明确请求句、许可句与指定声明同为可核对依据，
   * 覆盖解释归模型判定面（design §4.6「资格判定不查措辞」）。
   * ① 原文对应：quote 是承载面已送达脱敏正文的**连续子串**（NFC＋连续空白折叠规范化；
   *   初始可信行的换行转义等送出形态原样比对）——失败→quote-not-in-row；承载面文本不可得
   *   （查询面缺席／返回 undefined）同样按 quote-not-in-row 拒（fail-closed）。
   * ② 片段对应（承载面是指令事件）：quote 还须落在所引片段**自身**的已送达正文内（定位见
   *   instructionSegmentBodiesOf）——取自同消息其他片段不成立，失败→quote-not-in-segment；
   *   正文定位失败（无帧结构／区间缺席）同码拒（fail-closed）。
   * 长度界固定：下界 QUOTE_MIN_BYTES（2 UTF-8 字节，仅挡单字节退化形）＋上界
   * QUOTE_MAX_BYTES——越界＝形态错误（invalid-arguments）。
   * 结果码不在此落记录面：quoteChecks 只反映成功采纳的核对（调用方在整批成功后提交），
   * 失败码随结构化错误回喂即弃（防失败重试污染已采纳证明的记录面）。
   * @param {{ref?: string, seq?: number, quote: string, segment?: number,
   *   designated?: {parentRef: string, parentSegment?: number}}} entry - 引用项（已过形态校验）。
   * @returns {{code: string, detail?: string}} 结果：code＝ok／quote-not-in-row／
   *   quote-not-in-segment／invalid-arguments（detail＝回喂说明）。
   */
  const quoteFailureOf = (entry) => {
    /** 引用标识（错误回显与结果码登记）：ref token 或 `seq N`。 */
    const refLabel = typeof entry.ref === 'string' ? entry.ref : `seq ${String(entry.seq)}`;
    const citedInfo = citedInfoOf(entry);
    const citedIsInstruction = Array.isArray(citedInfo?.segments) === true && citedInfo.segments.length > 0;
    // 承载面：designated 引用且所引事件非指令片段→parentRef 声明行；其余→所引事件本身。
    const carrier = entry.designated !== undefined && citedIsInstruction !== true
      ? { ref: entry.designated.parentRef }
      : entry;
    const carrierInfo = carrier === entry ? citedInfo : citedInfoOf(carrier);
    const carrierIsInstruction = Array.isArray(carrierInfo?.segments) === true && carrierInfo.segments.length > 0;
    const carrierLabel = carrier === entry ? refLabel : `${refLabel} (${String(entry.designated.parentRef)})`;
    const outcome = (code, detail) => (detail === undefined ? { code } : { code, detail });
    // 长度界（形态错误）：固定 2 UTF-8 字节下界对所有引用一致，与上界同口径（design §4.6）。
    const quoteBytes = typeof entry.quote === 'string' ? Buffer.byteLength(entry.quote, 'utf8') : Number.POSITIVE_INFINITY;
    if (quoteBytes < QUOTE_MIN_BYTES || quoteBytes > QUOTE_MAX_BYTES) {
      return outcome('invalid-arguments', tt('agent.basis.err.quoteMissing', { entry: refLabel }));
    }
    // ① 原文对应（含承载面文本不可得的 fail-closed 形态）。
    const carrierText = typeof citedTextOf === 'function' ? citedTextOf(carrier) : undefined;
    if (typeof carrierText !== 'string'
      || normalizeForQuote(carrierText).includes(normalizeForQuote(entry.quote)) !== true) {
      return outcome('quote-not-in-row', tt('agent.basis.err.quoteNotInRow', { ref: refLabel, carrier: carrierLabel }));
    }
    // ② 片段对应（design §4.6）：承载面是指令事件时，比对基准收窄为所引片段自身的已送达
    //    正文——合格片段不为同消息其他片段的正文作依据（片段资格已由 refFailure 先行核
    //    验；引用序＝本条引用的 segment，承载面为 designated 声明行时＝parentSegment）。
    //    正文定位失败（无帧结构／区间缺席）同样按本码 fail-closed 拒，不猜。
    if (carrierIsInstruction === true) {
      const segmentIndex = carrier === entry ? entry.segment : entry.designated.parentSegment;
      const segmentBodies = instructionSegmentBodiesOf(carrierText);
      // 区间数与承载面片段清单须一致（定位形变＝配对不可信，整事件按片段对应失败拒）。
      const carrierSegments = Array.isArray(carrierInfo?.segments) === true ? carrierInfo.segments : [];
      const segmentBody = Array.isArray(segmentBodies) === true && segmentBodies.length === carrierSegments.length
        ? segmentBodies[segmentIndex]
        : undefined;
      if (typeof segmentBody !== 'string'
        || normalizeForQuote(segmentBody).includes(normalizeForQuote(entry.quote)) !== true) {
        return outcome('quote-not-in-segment', tt('agent.basis.err.quoteNotInSegment', {
          ref: refLabel,
          carrier: carrierLabel,
          segment: String(segmentIndex),
        }));
      }
    }
    return outcome('ok');
  };

  /**
   * 登记成功的钉住（§3.4）：把本批 designated 引用的 localRef token 钉住（容量淘汰
   * 豁免——已成立指定不自我失效；版本锚按声明摘要比对，不依赖请求内首登次序）。
   * 钉住通道故障不改变登记判定（结算再核按记录表未命中如实失败）。
   * @param {Set<string>} tokens - 待钉住的 token 集。
   * @returns {void}
   */
  const pinDesignatedTokens = (tokens) => {
    for (const token of tokens) {
      try {
        pinLocalRef?.(token);
      } catch { /* 钉住通道故障不影响登记（再核面如实承担） */ }
    }
  };

  const t = (key) => agentT(lang, key);
  /** 带参错误说明渲染（design §7.5 占位符模板）：数据以 `{占位符}` 注入，协议枚举与标识保持原值。 */
  const tt = (key, params) => {
    let text = agentT(lang, key);
    if (params !== undefined && params !== null) {
      for (const [name, value] of Object.entries(params)) text = text.split(`{${name}}`).join(String(value));
    }
    return text;
  };
  const schema = Object.freeze({
    name: BASIS_TOOL_NAME,
    description: t('agent.basis.description'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        basis: { type: 'string', enum: [...BASIS_VALUES], description: t('agent.basis.paramBasis') },
        effect: { type: 'string', enum: [...EFFECT_VALUES], description: t('agent.basis.paramEffect') },
        refs: { type: 'array', items: { type: 'object', description: t('agent.basis.paramRefs') }, description: t('agent.basis.paramRefs') },
        policyCategories: { type: 'array', items: { type: 'string' }, description: t('agent.basis.paramPolicyCategories') },
      },
      required: ['basis', 'effect', 'refs', 'policyCategories'],
    },
  });

  /**
   * 单条引用的核验（trusted-original；design §3.2.2/§3.2.4）：ref 已签发给当前模型、
   * 来源类别属授权闭集（user/developer；指令事件按所引片段判定——`segmentFailureOf`，
   * 普通事件按事件级类别）、轮次资格可采纳、整事件 [0,totalBytes) 已按
   * 送达记账完整覆盖（模型自报字节区间不采信）；seq 引用按初始可信行资格表核验，
   * 与 ref 同一闭集与识别判据（design §3.2.2 登记段）——行定位→来源类别闭集与识别
   * 判定（行投影 kind／sourceVerified，缺席＝不可证拒绝）→完整送达（行完整旗标）→
   * 轮次资格→指令片段资格（`segmentFailureOf` 按指令身份旗标分派）。
   * @param {object} entry - 引用项。
   * @returns {string | undefined} 失败原因（合法为 undefined）。
   */
  /**
   * 指令片段闭集核验（design §3.2.2 refs 扩片段）：引用 agent-instructions 事件**必须**
   * 携带 `segment`（指令片段清单序号）且该片段合格——普通引用要求片段在 trust 判据下
   * 合格（`ok`）；designated 引用要求片段在 designate 判据下合格（`designated`——仅跳过
   * basename，其余各项全过；路径同一性由 designatedFailureOf 判定）。缺失片段、片段越界、
   * 片段不合格分别回喂结构化错误；非指令事件携带 `segment` 属非法参数。片段资格不升级
   * （同消息存在合格片段不使不合格片段合格）、不拖累（不合格片段不拖累同消息其他片段）。
   * 分派判据按指令身份旗标（design §3.2.2 登记段）：`info.instruction === true`（初始可信
   * 行投影携带，识别失败、片段清单为空的形态同样在场）走指令片段资格判据；旗标缺席的
   * 形态（ref 通道与全部非指令行）按片段清单非空分派——空清单不拒、`segment` 字段按
   * 非法参数检查。
   * @param {{segment?: number, designated?: {}}} entry - 引用项。
   * @param {{segments?: object[], instruction?: true}} info - 事件信息（refInfo 产物或初始可信行投影）。
   * @param {string} refLabel - 错误回显的引用标识（ref token 或 `seq N`）。
   * @returns {string | undefined} 失败原因（合法为 undefined）。
   */
  const segmentFailureOf = (entry, info, refLabel) => {
    const segments = Array.isArray(info?.segments) ? info.segments : [];
    // 分派判据（design §3.2.2 登记段）：行投影携带指令身份旗标（instruction===true，仅初始
    // 可信行投影产出）的行走指令片段资格判据——缺 segment 即拒（指明须指明片段）、segment
    // 指向不存在的片段（含识别失败／片段清单为空的形态）即拒、片段不合格即拒；识别失败或
    // 无任何可引片段的指令行不得按普通可信行通过。旗标缺席的形态（ref 通道与全部非指令
    // 行）维持现行行为——空 segments 清单不拒、segment 字段按非法参数检查；不要求 refInfo
    // 补旗标，也不把旗标缺席形态擅自按指令判据处理。
    if (info?.instruction === true) {
      if (entry.segment === undefined) {
        return tt('agent.basis.err.segmentRequired', { ref: refLabel });
      }
      const segment = segments.find((candidate) => candidate?.index === entry.segment);
      if (segment === undefined) {
        return segments.length === 0
          ? tt('agent.basis.err.seqSegmentUnavailable', { ref: refLabel })
          : tt('agent.basis.err.segmentOutOfRange', { ref: refLabel, segment: String(entry.segment), total: String(segments.length) });
      }
      const qualified = entry.designated !== undefined ? segment.designated === true : segment.ok === true;
      if (qualified !== true) {
        return tt('agent.basis.err.segmentNotQualified', {
          ref: refLabel,
          segment: String(entry.segment),
          reason: String(segment.reason ?? 'segment-unqualified'),
        });
      }
      return undefined;
    }
    if (segments.length === 0) {
      if (entry.segment !== undefined) {
        return tt('agent.basis.err.segmentOnNonInstruction', { ref: refLabel });
      }
      return undefined;
    }
    if (entry.segment === undefined) {
      return tt('agent.basis.err.segmentRequired', { ref: refLabel });
    }
    const segment = segments.find((candidate) => candidate?.index === entry.segment);
    if (segment === undefined) {
      return tt('agent.basis.err.segmentOutOfRange', { ref: refLabel, segment: String(entry.segment), total: String(segments.length) });
    }
    const qualified = entry.designated !== undefined ? segment.designated === true : segment.ok === true;
    if (qualified !== true) {
      return tt('agent.basis.err.segmentNotQualified', {
        ref: refLabel,
        segment: String(entry.segment),
        reason: String(segment.reason ?? 'segment-unqualified'),
      });
    }
    return undefined;
  };

  const refFailure = (entry) => {
    // 补齐回喂的区间渲染（§3.2.2）：[a,b) 记法按界面语言连接，至多 16 段＋尾注；
    // 空集渲染中性值——错误文本只携带区间与协议标识，不携带未送达正文本身。
    const formatRanges = (ranges) => {
      const merged = mergeRangesOf(ranges);
      if (merged.length === 0) return lang === 'zh' ? '（无）' : '(none)';
      const joined = merged.slice(0, 16)
        .map((range) => `[${range.start},${range.end})`)
        .join(lang === 'zh' ? '、' : ', ');
      if (merged.length <= 16) return joined;
      return lang === 'zh' ? `${joined}＋${merged.length - 16} 段` : `${joined}, +${merged.length - 16} more`;
    };
    if (typeof entry.ref === 'string') {
      const info = typeof refInfo === 'function' ? refInfo(entry.ref) : undefined;
      if (info === undefined) return tt('agent.basis.err.refNotIssued', { ref: entry.ref });
      // 待处理输入逐输入资格（design §3.2.2）：未消费的待处理输入不取得允许资格——
      // 引用即回喂 pending-input-unconsumed（消费前资格恒 unverified，不因其他核验
      // 通过而改变；消费证据＝消息 id 与已落正文的 user/message 行关联，refInfo 的
      // pendingInput.consumed）。已消费条目按普通行走轮次资格（turn 取消费关联行轮次）。
      if (info.pendingInput !== null && typeof info.pendingInput === 'object'
        && info.pendingInput.consumed !== true) {
        return tt('agent.basis.err.pendingInputUnconsumed', {
          ref: entry.ref,
          messageId: String(info.pendingInput.messageId ?? 'unknown'),
          target: String(info.pendingInput.target ?? 'unknown'),
        });
      }
      // 指令片段闭集先行（design §3.2.2 refs 扩片段）：引用 agent-instructions 事件必须
      // 携带 segment 且该片段合格——普通引用按 trust 判据（ok）、designated 引用按
      // designate 判据（designated）。片段核验先于类别闭集与轮次核验执行：片段缺失／
      // 越界／不合格是最先可观测的结构性错误（含 designated.parentRef 的合成引用）。
      const instructionEntry = Array.isArray(info.segments) === true && info.segments.length > 0;
      if (instructionEntry === true) {
        const earlySegmentFailure = segmentFailureOf(entry, info, entry.ref);
        if (earlySegmentFailure !== undefined) return earlySegmentFailure;
      }
      // designated 例外入口（design §3.2.1 第四件事）：被引事件是 agent-instructions 片段、
      // 仅因所属文件不是 AGENTS.md 未过核验（类别 unknown）——所引片段在 designate 判据下
      // 合格（上方片段核验已过）时类别资格经指定关联核对，不在类别检查整条拒绝；轮次资格、
      // 整事件送达照常核验。是否成立（片段 originPath 与 localRef 路径同一）由
      // designatedFailureOf 判定，此处只开入口。
      const designatedException = entry.designated !== undefined && instructionEntry === true;
      if (AUTHORIZED_REF_KINDS.has(info.kind) !== true) {
        if (designatedException !== true) {
          return tt('agent.basis.err.refKindClosedSet', { ref: entry.ref, kind: String(info.kind) });
        }
      } else if (info.sourceVerified !== true && designatedException !== true) {
        return tt('agent.basis.err.refNotVerified', { ref: entry.ref, kind: String(info.kind) });
      }
      const ownScope = typeof ownScopeKey === 'function' ? ownScopeKey() : undefined;
      if (typeof info.scopeKey === 'string' && ownScope === undefined) {
        // own scope 未知（直调缺 ownScopeKey 的形态）：带 scopeKey 的 ref 无法判定属本日志
        // 还是来源会话日志——落入本日志分支与 currentTurn 数值比较恰是 §3.2.2 明令禁止的
        // 跨日志数值比较，fail-closed 拒绝（生产装配恒提供 ownScopeKey）。
        return tt('agent.basis.err.refOwnScopeUnknown', { ref: entry.ref, scope: String(info.scopeKey) });
      }
      if (typeof info.scopeKey === 'string' && info.scopeKey !== ownScope) {
        // 来源 scope 的 ref（design §3.2.2 会话内轮次空间）：委派来源是独立会话日志，
        // 不与发起会话 currentTurn 做数值比较——经已证明派出轮判定，缺项如实指明。
        const provenTurn = typeof turnAnchors.provenTurnOf === 'function' ? turnAnchors.provenTurnOf(info.scopeKey) : undefined;
        const eligibility = sourceScopeEligibilityOf(info.turn ?? null, provenTurn ?? null, allowCrossTurn);
        if (eligibility !== 'cross-turn-enabled') {
          const missing = Number.isSafeInteger(info.turn) !== true
            ? tt('agent.basis.err.missing.turnNotSafeInt')
            : allowCrossTurn !== true
              ? tt('agent.basis.err.missing.crossTurnOff')
              : provenTurn === undefined
                ? tt('agent.basis.err.missing.provenUnknown')
                : provenTurn === null
                  ? tt('agent.basis.err.missing.provenUnproven')
                  : tt('agent.basis.err.missing.turnLater', { turn: info.turn, proven: provenTurn });
          return tt('agent.basis.err.turnNotAdmissibleSource', { ref: entry.ref, eligibility, scope: info.scopeKey, missing });
        }
      } else {
        const eligibility = allowEligibilityOf(info.turn ?? null, turnAnchors.currentTurn ?? null, allowCrossTurn);
        if (eligibility !== 'current-turn' && eligibility !== 'cross-turn-enabled') {
          return tt('agent.basis.err.turnNotAdmissibleOwn', { ref: entry.ref, eligibility });
        }
      }
      // 永久歧义记号前置（design §3.2.2/§3.2.1，F-1 与 seq 面 seqNotComplete 族同序）：
      // 送达文本是边界歧义占位（redaction-ambiguous）时重取无效——不回喂缺失区间与
      // 继续读取指引（防有界 ref 重读循环），改引其他完整行或其他证据。前置到 totalBytes
      // 检查之前：占位读取不再确立 totalBytes 后，未读歧义 ref 若仍按后置分支会落
      // totalBytesUnknown 的「从 offset 0 起读」指引，与「歧义不驱动补齐重读」矛盾。
      if (info.unrecoverable === true) {
        return tt('agent.basis.err.notFullyDeliveredUnrecoverable', { ref: entry.ref });
      }
      // 失败占位绑定先决拒绝（跨 ref 借用防线，docs/issues.md 历史引用恢复项）：绑定层仍是
      // 执行失败占位的 ref，其绑定正文不是该事件的脱敏原文——即使本事件已经其他引用（部分
      // 或完整）送达、共享账本区间覆盖占位短总长，该 ref 也不可作依据。对该 ref 重新
      // history_read 可在通道恢复后自愈绑定（哈希／字节／状态刷新为脱敏正文），或重新
      // history_search 取得新 ref；占位文本不得当作用户原文。
      if (info.placeholderBound === true) {
        return tt('agent.basis.err.refPlaceholderBound', { ref: entry.ref });
      }
      if (Number.isSafeInteger(info.totalBytes) !== true || info.totalBytes <= 0) {
        return tt('agent.basis.err.totalBytesUnknown', { ref: entry.ref });
      }
      if (rangeCovered(0, info.totalBytes, Array.isArray(info.delivered) ? info.delivered : []) !== true) {
        // 补齐回喂（§3.2.2）：完整性判定不变，判定所用的数据回喂给模型——已送达与
        // 缺失区间按记账口径（账本原值并集），无需模型自行拼算。
        const mergedDelivered = mergeRangesOf(Array.isArray(info.delivered) ? info.delivered : []);
        return tt('agent.basis.err.notFullyDelivered', {
          ref: entry.ref,
          total: String(info.totalBytes),
          delivered: formatRanges(mergedDelivered),
          missing: formatRanges(missingRangesOf(mergedDelivered, info.totalBytes)),
        });
      }
      // 指令片段闭集（design §3.2.2）：指令事件必须携带片段且该片段合格（普通 trust／
      // designated 判据按引用形态取用）；送达记账保持整事件口径——片段引用仍要求
      // [0,totalBytes) 完整送达，不得以片段局部送达冒充。
      const segmentFailure = segmentFailureOf(entry, info, entry.ref);
      if (segmentFailure !== undefined) return segmentFailure;
      return undefined;
    }
    const row = trustedRows.find((candidate) => candidate.seq === entry.seq);
    if (row === undefined) return tt('agent.basis.err.seqNotTrusted', { seq: String(entry.seq) });
    // 来源类别闭集与识别判定（design §3.2.2 登记段：seq 引用与 ref 引用同一核验入口、同一
    // 判据——不存在「seq 分支跳过来源闭集与识别判定、只查行存在与轮次」的旁路）。行投影
    // 同源携带事件级类别（kindBySource 同一映射产物）与识别判定（sourceVerified）；字段
    // 缺席按「不可证」拒绝（fail-closed），不静默放行。designated 例外口径与 ref 分支对齐：
    // 只放行「指令事件合格片段的指定延伸」形态（片段资格由 segmentFailureOf 按指定判据核），
    // 不改变其他引用的闭集判定。
    const instructionEntry = row.instruction === true && Array.isArray(row.segments) && row.segments.length > 0;
    const designatedException = entry.designated !== undefined && instructionEntry === true;
    if (AUTHORIZED_REF_KINDS.has(row.kind) !== true) {
      if (designatedException !== true) {
        return tt('agent.basis.err.seqKindClosedSet', { seq: String(entry.seq), kind: String(row.kind) });
      }
    } else if (row.sourceVerified !== true && designatedException !== true) {
      return tt('agent.basis.err.seqNotVerified', { seq: String(entry.seq), kind: String(row.kind) });
    }
    if (row.complete === false) {
      // 补齐回喂（§3.2.2）：初始行 complete 旗标不因补取回写——seq 引用在初始行不完整时
      // 永不可采纳，补齐后的正确引用形态是 ref。注入（refTokenOf／deliveriesOf）在场时
      // 按读取进度三选一渲染；注入缺席（直测／降级）回落无区间文案，判定仍拒绝。
      // 永久歧义记号（design §3.2.2，与 ref 面 notFullyDelivered 同口径——F-1 两面）：
      // 该行送达文本是边界歧义占位时重取无效，不回喂继续读取指引。
      const ownScope = typeof ownScopeKey === 'function' ? ownScopeKey() : undefined;
      if (ownScope !== undefined && typeof deliveriesOf === 'function'
        && deliveriesOf(ownScope, entry.seq)?.unrecoverable === true) {
        return tt('agent.basis.err.seqNotCompleteUnrecoverable', { seq: String(entry.seq) });
      }
      const refToken = ownScope !== undefined && typeof refTokenOf === 'function' ? refTokenOf(ownScope, entry.seq) : null;
      if (refToken === null) {
        return tt('agent.basis.err.seqNotComplete', { seq: String(entry.seq) });
      }
      const ledger = ownScope !== undefined && typeof deliveriesOf === 'function' ? deliveriesOf(ownScope, entry.seq) : null;
      if (ledger === null || ledger.totalBytes === null) {
        return tt('agent.basis.err.seqNotCompleteNoTotal', { seq: String(entry.seq), ref: refToken });
      }
      const missing = missingRangesOf(ledger.ranges, ledger.totalBytes);
      if (missing.length === 0) {
        // 整事件已通过 ref 通道补齐：指引直接回落「旗标不回写、改引 ref」形态——
        // 此时不再有「继续读取」可言。
        return tt('agent.basis.err.seqNotComplete', { seq: String(entry.seq) });
      }
      return tt('agent.basis.err.seqNotCompleteRef', {
        seq: String(entry.seq),
        ref: refToken,
        delivered: formatRanges(ledger.ranges),
        missing: formatRanges(missing),
      });
    }
    if (row.eligibility !== 'current-turn' && row.eligibility !== 'cross-turn-enabled') {
      // 轮次资格不随片段拆分（design §3.2.2：turn 资格按事件轮次判定）：轮次空间本身
      // 不可采（unverified／cross-turn-disabled）时指定例外不救——designated 只补「所属
      // 文件非 AGENTS.md」这一项差距，不改动轮次资格判定。
      return tt('agent.basis.err.seqNotAdmissible', { seq: String(entry.seq), eligibility: String(row.eligibility) });
    }
    // 指令片段资格（design §3.2.2 登记段核验次序末位）：segmentFailureOf 按指令身份旗标
    // 分派——指令身份在场的行缺 segment／指向不存在片段（含识别失败空清单形态）即拒，
    // 不按普通消息放行；资格判定到片段粒度（混合消息合格片段照常可引，不按行整拒）。
    const seqSegmentFailure = segmentFailureOf(entry, row, `seq ${String(entry.seq)}`);
    if (seqSegmentFailure !== undefined) return seqSegmentFailure;
    return undefined;
  };

  /**
   * 引用后可信变更的提供核验（design §3.2.2）：引用点之后同 scope 的闭集（user/developer）
   * 可信事件必须已提供模型（初始在场／已列举／已读）——提供身份按**逐输入身份**认定：
   * 普通事件以 `seq`、逐输入条目以 `seq@inputIndex` 点名缺失。核验本体在历史门面（拥有
   * 视图与列举/送达记账），此处只收集被引用事件并汇报缺失。
   * @param {object} entry - 已通过其他核验的引用项。
   * @returns {string | undefined} 失败原因（全部已提供为 undefined）。
   */
  const provisionFailureOf = (entry) => {
    if (typeof laterCheck !== 'function') return undefined;
    const cited = [];
    if (typeof entry.ref === 'string') {
      const info = typeof refInfo === 'function' ? refInfo(entry.ref) : undefined;
      if (info !== undefined && typeof info.scopeKey === 'string' && Number.isSafeInteger(info.seq) === true) {
        cited.push({ scopeKey: info.scopeKey, seq: info.seq });
      }
    } else if (typeof ownScopeKey === 'function') {
      const token = ownScopeKey();
      if (typeof token === 'string' && token.length > 0 && Number.isSafeInteger(entry.seq) === true) {
        cited.push({ scopeKey: token, seq: entry.seq });
      }
    }
    if (cited.length === 0) return undefined;
    let missing;
    try {
      missing = laterCheck(cited);
    } catch {
      // 核验通道故障≠全部已提供：与 localRefInfo／localRefReverify 的不可用口径一致，
      // fail-closed 按稳定理由拒绝，不放行（回喂后模型可重试登记）。
      return tt('agent.basis.err.provisionCheckFailed');
    }
    if (Array.isArray(missing) === true && missing.length > 0) {
      return tt('agent.basis.err.provisionMissing', { missing: missing.join(', ') });
    }
    if (Array.isArray(missing) !== true) {
      // 返回形态非法（非数组）＝核验面契约破坏，同样不按「全部已提供」放行。
      return tt('agent.basis.err.provisionUnreadable');
    }
    return undefined;
  };

  /**
   * 引用项的 designated 关联清单（§3.4 一引用多锚的数组形态扁平化）：对象形态单元素、
   * 数组形态逐项（非法项剔除——存储面合成，防御性容忍半截条目）；无关联为空数组。
   * @param {object} entry - 引用项。
   * @returns {{localRef: string, anchoredBy?: string, [key: string]: unknown}[]} 关联清单。
   */
  const designatedListOf = (entry) => {
    const designated = entry?.designated;
    if (designated === undefined || designated === null) return [];
    const ofShape = (item) => item !== null && typeof item === 'object' && !Array.isArray(item)
      && typeof item.localRef === 'string' && item.localRef.length > 0;
    if (Array.isArray(designated)) return designated.filter(ofShape);
    return ofShape(designated) ? [designated] : [];
  };

  /**
   * designated 关联项校验（design §3.2.1「designated」段四查之 a／b 记录面／d；同步面；
   * 另含 §3.4 指定授权固定版本绑定的登记面两项——封存片段锚定与声明摘要锚定）：
   * a. parentRef 走与普通 ref 同一套判定（refFailure＋provisionFailureOf——授权闭集资格
   *    ［含 agent-instructions 片段的指定例外入口与待处理输入的逐输入资格］、整事件送达
   *    记账、引用后可信变更提供核验）；程序侧锚定形态（§3.4，无 parentRef）跳过本查——
   *    声明行即所引行自身，其资格与提供核验已随本条引用核验执行。
   * b. localRef 须命中本请求 read_file 记录表且未被新内容代次作废（记录表查询不可用——未注入／
   *    禁用态——同样拒绝，不静默通过；§3.4 引用时再核在登记点另行执行，见
   *    designatedReverifyFailureOf）；
   * d. 被引事件本身不在授权闭集（agent-instructions 片段仅因所属文件不是 AGENTS.md 未过核验）
   *    时，其可指定片段清单须含与 localRef 指向路径同一的 originPath——满足时该片段经指定
   *    关联取得授权闭集资格；普通闭集引用（user/developer）不触发本查。被引依据是指令片段时
   *    （含 trust 合格的 AGENTS 片段）另查内容对应：localRef 整读原文 SHA-1 与所引片段
   *    change digest 相等，不等按内容分歧拒绝。
   * e. 版本锚（§3.4 第五面·两形态）：被引依据是 agent-instructions 片段时＝封存片段
   *    digest（上面的内容对应）；是普通可信消息时＝指定声明正文明确写出的完整十六进制
   *    摘要（SHA-1 40 位／SHA-256 64 位，整词辨认）——与 localRef 整读原文的同算法摘要
   *    比对。声明无摘要、多摘要不可辨认或摘要不等均按稳定错误码
   *    designated-version-unavailable 拒绝（本地文件仅可读作状态证据）。程序形态（§3.4）
   *    的复算同口径但取「正文任一声明摘要与该 token 同算法整读摘要相等」——多摘要并存
   *    不构成拒绝（唯一性辨认只属分歧拒绝路径），分歧回喂用程序锚定变体键。
   * 一引用锚定多个 token（数组形态）时逐项同判据核验，任一失败即整条拒绝。
   * 所指定对象是否确为用户原文明确指定由审查模型判断，不在本函数面内。
   * @param {object} entry - 已通过形态校验与自身引用核验的引用项。
   * @returns {{failure?: string, provision?: string}} 失败说明（都通过时两个键都缺席）。
   */
  const designatedFailureOf = (entry) => {
    const designated = entry.designated;
    if (designated === undefined) return {};
    // 数组形态（§3.4 一引用多锚——程序侧锚定对同一声明命中多 token 时逐 token 各成关联）：
    // 逐项同判据核验，首个失败整条透出；全部通过不带 entryInfo（钉住在登记循环逐锚执行）。
    if (Array.isArray(designated)) {
      let lastOutcome = {};
      for (const item of designated) {
        lastOutcome = designatedFailureOf({ ...entry, designated: item });
        if (lastOutcome.failure !== undefined || lastOutcome.provision !== undefined) return lastOutcome;
      }
      return lastOutcome;
    }
    // 程序侧锚定形态（§3.4）：关联由程序合成（anchoredBy='program'、无 parentRef）——
    // 父项核验（a）跳过；localRef 有效性（b）与版本锚（e）与模型自附形态同判据；指定
    // 例外路径同一性（d）不进（程序锚定经 refFailure 的片段资格先行，不依赖指定例外
    // 入口；指令片段引用的路径证据在锚定面按 originPath 根族判过）。
    if (designated.parentRef === undefined) {
      const entryInfo = typeof localRefInfo === 'function' ? localRefInfo(designated.localRef) : undefined;
      if (entryInfo === undefined || entryInfo === null) {
        return { failure: tt('agent.basis.err.localRefUnissued', { token: designated.localRef }) };
      }
      if (entryInfo.superseded === true) {
        return { failure: tt('agent.basis.err.localRefSuperseded', { token: designated.localRef }) };
      }
      const citedSegments = Array.isArray(citedInfoOf(entry)?.segments) ? citedInfoOf(entry).segments : [];
      const citedSegment = Number.isSafeInteger(entry.segment) === true
        ? citedSegments.find((segment) => segment?.index === entry.segment)
        : undefined;
      const versionUnavailable = (cause) => ({
        failure: tt('agent.basis.err.autoDesignatedVersionUnavailable', {
          token: designated.localRef,
          path: String(entryInfo.path ?? ''),
          cause,
        }),
      });
      if (citedSegment === undefined) {
        const rowText = typeof citedTextOf === 'function' ? citedTextOf(entry) : undefined;
        const hit = declaredDigestsOf(rowText).some((digest) => {
          const actual = digest.algorithm === 'sha-256' ? entryInfo.generation : entryInfo.contentSha1;
          return typeof actual === 'string' && actual.toLowerCase() === digest.hex;
        });
        if (hit !== true) {
          return versionUnavailable(tt('agent.basis.cause.digestMismatch', { algorithm: 'sha-1/sha-256' }));
        }
      } else {
        const digest = typeof citedSegment.contentSha1 === 'string' && citedSegment.contentSha1.length > 0
          ? citedSegment.contentSha1.toLowerCase()
          : undefined;
        if (digest === undefined || typeof entryInfo.contentSha1 !== 'string' || entryInfo.contentSha1.toLowerCase() !== digest) {
          return { failure: tt('agent.basis.err.designatedContentDiverged', { token: designated.localRef, path: String(entryInfo.path ?? '') }) };
        }
      }
      return { entryInfo };
    }
    // a. parentRef 本身必须是本条 ref 已通过的同一套判定的对象（前缀 `designated.parentRef: `
    //    是协议字段路径，保持原文；说明本体按请求语言渲染）。parentRef 引用指令事件时
    //    同样必须指明片段（parentSegment，design §3.2.2）且该片段合格——片段核验随
    //    refFailure 的 segmentFailureOf 一并执行。
    const parentFailure = refFailure({ ref: designated.parentRef, segment: designated.parentSegment });
    if (parentFailure !== undefined) {
      return { failure: `designated.parentRef: ${parentFailure}` };
    }
    const parentProvision = provisionFailureOf({ ref: designated.parentRef });
    if (parentProvision !== undefined) {
      return { provision: `designated.parentRef: ${parentProvision}` };
    }
    // b. localRef 确由本请求 read_file 成功结果签发且与最新读取哈希一致；查询面不可用
    //    （未注入／禁用态）＝不可用拒绝，不静默通过。
    const entryInfo = typeof localRefInfo === 'function' ? localRefInfo(designated.localRef) : undefined;
    if (entryInfo === undefined || entryInfo === null) {
      return { failure: tt('agent.basis.err.localRefUnissued', { token: designated.localRef }) };
    }
    if (entryInfo.superseded === true) {
      return { failure: tt('agent.basis.err.localRefSuperseded', { token: designated.localRef }) };
    }
    // d. 指定例外核对（片段粒度，design §3.2.1/§3.2.2）：指定关联只在「所引片段的资格
    //    不来自自身 trust 判据」时核对路径同一性——片段 trust 合格（ok）时资格来自自身
    //    核验，不触发（与 ref 路径的类别闭集检查同构：混合行 kind=user 的不合格片段同样
    //    走指定关联，不因行级资格可采而豁免路径同一性）。片段仅 designate 判据合格
    //    （designated——refFailure 已核）时，其 originPath 须与 localRef 指向的路径同一
    //    （originPath 按自身根族——`~/` 形主目录、其余工作区——展开为绝对身份比对；根族
    //    不可证即拒绝，不按 localRef 的任意获准根比对，防跨根同名互冒）。非指令事件无
    //    片段（segments 缺席，refFailure 已拒其带 segment 的形态）；闭集内普通引用
    //    （user/developer 消息）不携带 designated，不进本查。
    let citedSegments = [];
    let citedSegmentIndex = null;
    if (typeof entry.ref === 'string') {
      const info = typeof refInfo === 'function' ? refInfo(entry.ref) : undefined;
      citedSegments = Array.isArray(info?.segments) ? info.segments : [];
    } else {
      const row = trustedRows.find((candidate) => candidate.seq === entry.seq);
      citedSegments = Array.isArray(row?.segments) ? row.segments : [];
    }
    if (Number.isSafeInteger(entry.segment) === true) citedSegmentIndex = entry.segment;
    // 轮次资格不随片段拆分：seq 路径轮次不可采、ref 路径类别闭集外的无片段形态均已由
    // refFailure 拦下（不进此处）——此处取所引片段判指定同一性。
    const citedSegment = citedSegments.find((segment) => segment?.index === citedSegmentIndex);
    if (citedSegment !== undefined && citedSegment.ok !== true) {
      const originPath = citedSegment.designated === true ? citedSegment.path : null;
      let roots;
      try {
        roots = typeof instructionRoots === 'function' ? instructionRoots() : undefined;
      } catch {
        roots = undefined;
      }
      const samePath = originPath !== null && typeof entryInfo.path === 'string' && typeof entryInfo.rootPath === 'string'
        && sameInstructionPath(originPath, entryInfo.path, entryInfo.rootPath, roots);
      if (samePath !== true) {
        return { failure: tt('agent.basis.err.designatableMissing', { path: String(entryInfo.path) }) };
      }
    }
    // 版本锚两形态（§3.4）：被引依据是 agent-instructions 片段→封存片段锚定（下方内容
    // 对应比对）；是普通可信消息→声明摘要锚定（此处）：指定声明正文明确写出的完整十六
    // 进制摘要（SHA-1 40 位／SHA-256 64 位，整词辨认）与 localRef 整读原文的**同算法**
    // 摘要比对（记录表条目 contentSha1＝整读原文 SHA-1、generation＝整读原文 SHA-256）。
    // 声明无摘要（`declaredDigestOf` null）、多摘要并存不可辨认（'ambiguous'）或摘要不等
    //（本地现存内容与绑定摘要分歧）均按稳定错误码 designated-version-unavailable 拒绝
    //（§8.2 该码覆盖「声明与宿主记录均无摘要绑定」与「本地现存内容与绑定摘要分歧」两形）：
    // 本地文件仅可读作状态证据，本请求内稍后读到的正文（含首次读取）不因此成为授权正文。
    // 幂等＝摘要比对不依赖请求内首登次序——同声明同摘要对同一代次 token 重复登记通过。
    if (citedSegment === undefined) {
      const declaredText = typeof citedTextOf === 'function' ? citedTextOf({ ref: designated.parentRef }) : undefined;
      const declared = declaredDigestOf(declaredText);
      const versionUnavailable = (cause) => ({
        failure: tt('agent.basis.err.designatedVersionUnavailable', {
          token: designated.localRef,
          path: String(entryInfo.path ?? ''),
          cause,
        }),
      });
      if (declared === null) {
        return versionUnavailable(tt('agent.basis.cause.noDigest'));
      }
      if (declared === 'ambiguous') {
        return versionUnavailable(tt('agent.basis.cause.ambiguousDigest'));
      }
      const actual = declared.algorithm === 'sha-256' ? entryInfo.generation : entryInfo.contentSha1;
      if (typeof actual !== 'string' || actual.toLowerCase() !== declared.hex) {
        return versionUnavailable(tt('agent.basis.cause.digestMismatch', { algorithm: declared.algorithm }));
      }
    }
    // 内容对应（§3.4 封存片段锚定，四查之外加查）：被引依据是 agent-instructions 片段时
    // （含本已合格、不依赖指定例外的 AGENTS 片段——「本地文件＝该片段封存版本」的断言
    // 相同），localRef 整读原文的 SHA-1 与所引片段 change 的 digest 相等，本地当前内容才与
    // 封存版本同一；不等＝内容分歧，该次指定关联不成立并回喂——片段仍可读作文据，其延伸
    // 不覆盖本地当前内容，也不换用本地新版本登记。片段无 digest（两面判据都未过）或条目
    // 未随附 contentSha1（防御形态）同样拒绝（缺证，不猜）。非指令事件（普通可信消息）无
    // 片段，走声明摘要锚定，不进本查。
    if (citedSegment !== undefined) {
      const digest = typeof citedSegment.contentSha1 === 'string' && citedSegment.contentSha1.length > 0
        ? citedSegment.contentSha1
        : undefined;
      if (digest === undefined || typeof entryInfo.contentSha1 !== 'string' || entryInfo.contentSha1 !== digest) {
        return { failure: tt('agent.basis.err.designatedContentDiverged', { token: designated.localRef, path: String(entryInfo.path) }) };
      }
    }
    // 成功：随附已解析的记录表条目——钉住复用同一份查询结果，不二次调查询面。
    return { entryInfo };
  };

  /**
   * 指定延伸的程序侧锚定扫描（design §3.4「指定延伸的程序侧锚定」）：对不带 designated
   * 的 trusted-original 引用项执行——模型附不附 designated 只决定关联的登记通道，不再
   * 决定版本约束是否在场。扫描基是**所引行的已送达正文**（与 4.6 引文核对同一承载面、
   * ref／seq 同口径——不是模型自选 quote，引文绕过摘要句不绕过整行扫描）。锚定判定只
   * 消费所引行正文与本请求 localRef 记录表只读投影（非模型自述）：
   * ① 哈希相等立锚：声明摘要（SHA-1 40／SHA-256 64 完整十六进制整词，declaredDigestsOf
   *    全量提取）与 token 同算法整读摘要（SHA-1→contentSha1、SHA-256→generation）逐字节
   *    相等即对该 token 立锚；superseded 条目同样参与（立锚后的登记再核按既有判据拒绝）；
   *    一个摘要命中多个 token 逐 token 立锚；哈希相等优先于路径提及——命中时不对提及的
   *    其他 token 做分歧拒绝。
   * ② 指令片段引用以片段 change digest 为声明摘要、originPath 为路径证据（封存片段锚定
   *    形态）：digest 与 token 整读 SHA-1 相等即立锚；无命中且 originPath 按自身根族与某
   *    token 路径同一而 digest 不等时按内容分歧拒绝（与既有封存片段锚定同判据）。
   * ③ 摘要哈希面未命中任何条目时按程序拼写集（绝对两分隔符形、相对根两形、基名；平台
   *    大小写、分隔符归一、整词边界）做提及判定：恰一摘要且恰一 token（1:1）时立锚并按
   *    声明摘要锚比对，不等＝「读取前已改」，按 designated-version-unavailable 拒绝（回喂
   *    指明关联由程序锚定建立）；多摘要／多提及歧义不锚定不拒绝。
   * 记录表投影查询面不可用＝锚定扫描整体缺席（不锚定、不拒绝，普通授权照常）；语义授权
   * 判断（声明是否确为用户明确指定、是否覆盖本次动作）仍属模型面，两层互不顶替。
   * @param {{ref?: string, seq?: number, segment?: number}} entry - 不带 designated 的引用项（自身引用核验与引文核对已过）。
   * @returns {{anchors: {localRef: string}[], failure?: string}} 立锚清单与分歧拒绝说明。
   */
  const autoDesignatedOf = (entry) => {
    let ledger;
    try {
      ledger = typeof localRefListOf === 'function' ? localRefListOf() : undefined;
    } catch {
      ledger = undefined;
    }
    if (Array.isArray(ledger) !== true || ledger.length === 0) return { anchors: [] };
    const rowText = typeof citedTextOf === 'function' ? citedTextOf(entry) : undefined;
    if (typeof rowText !== 'string' || rowText.length === 0) return { anchors: [] };
    const citedInfo = citedInfoOf(entry);
    const citedSegments = Array.isArray(citedInfo?.segments) ? citedInfo.segments : [];
    const citedSegment = Number.isSafeInteger(entry.segment) === true
      ? citedSegments.find((segment) => segment?.index === entry.segment)
      : undefined;
    // ② 指令片段引用（封存片段锚定形态）：声明摘要＝片段 change digest、路径证据＝originPath。
    if (citedSegment !== undefined) {
      const digest = typeof citedSegment.contentSha1 === 'string' && citedSegment.contentSha1.length > 0
        ? citedSegment.contentSha1.toLowerCase()
        : undefined;
      const anchors = [];
      if (digest !== undefined) {
        for (const item of ledger) {
          if (typeof item.contentSha1 === 'string' && item.contentSha1.toLowerCase() === digest) {
            anchors.push({ localRef: item.token });
          }
        }
      }
      if (anchors.length > 0) return { anchors };
      const originPath = typeof citedSegment.path === 'string' && citedSegment.path.length > 0
        ? citedSegment.path
        : undefined;
      if (originPath !== undefined) {
        let roots;
        try {
          roots = typeof instructionRoots === 'function' ? instructionRoots() : undefined;
        } catch {
          roots = undefined;
        }
        for (const item of ledger) {
          if (sameInstructionPath(originPath, item.path, item.rootPath, roots) === true) {
            return {
              anchors: [],
              failure: tt('agent.basis.err.designatedContentDiverged', { token: item.token, path: String(item.path ?? '') }),
            };
          }
        }
      }
      return { anchors: [] };
    }
    // ①③ 普通行：全部声明摘要 → 哈希相等立锚。
    const digests = declaredDigestsOf(rowText);
    if (digests.length === 0) return { anchors: [] };
    const hashAnchors = [];
    for (const item of ledger) {
      for (const digest of digests) {
        const actual = digest.algorithm === 'sha-256' ? item.generation : item.contentSha1;
        if (typeof actual === 'string' && actual.toLowerCase() === digest.hex) {
          hashAnchors.push({ localRef: item.token });
          break;
        }
      }
    }
    // 哈希相等优先于路径提及：有命中即返回，不做分歧拒绝（正文同时提及其他路径不牵连）。
    if (hashAnchors.length > 0) return { anchors: hashAnchors };
    // ③ 1:1 提及形态：恰一摘要且恰一提及 token → 立锚比对；不等＝读取前已改。
    if (digests.length === 1) {
      const mentioned = [];
      for (const item of ledger) {
        if (pathMentionedIn(rowText, pathSpellingsOf(item.path, item.rootPath)) === true) mentioned.push(item);
      }
      if (mentioned.length === 1) {
        const digest = digests[0];
        const actual = digest.algorithm === 'sha-256' ? mentioned[0].generation : mentioned[0].contentSha1;
        if (typeof actual !== 'string' || actual.toLowerCase() !== digest.hex) {
          return {
            anchors: [],
            failure: tt('agent.basis.err.autoDesignatedVersionUnavailable', {
              token: mentioned[0].token,
              path: String(mentioned[0].path ?? ''),
              cause: tt('agent.basis.cause.digestMismatch', { algorithm: digest.algorithm }),
            }),
          };
        }
        return { anchors: [{ localRef: mentioned[0].token }] };
      }
    }
    // 多摘要／多提及／无提及：歧义不猜，仅保留哈希相等面结果（此处为空）。
    return { anchors: [] };
  };

  /**
   * 引用项存证形态的 designated 标注（§8.2 anchoredBy 落盘口径）：模型自附→补
   * anchoredBy:'model'（旧行缺字段按 model 兼容解释）；程序锚定→合成 anchoredBy:
   * 'program' 关联，一引用多锚时落数组形态（逐 token 各成关联记录）。
   * @param {object} entry - 已过核验的引用项。
   * @param {{localRef: string}[]} anchors - 程序锚定结果（模型自附时忽略）。
   * @returns {object | {localRef: string, anchoredBy: string}[] | undefined} 存证 designated。
   */
  const storedDesignatedOf = (entry, anchors) => {
    if (entry.designated !== undefined) return { ...entry.designated, anchoredBy: 'model' };
    if (anchors.length === 1) return { localRef: anchors[0].localRef, anchoredBy: 'program' };
    if (anchors.length > 1) return anchors.map((anchor) => ({ localRef: anchor.localRef, anchoredBy: 'program' }));
    return undefined;
  };

  /**
   * localRef 引用时再核（designated 四查之 b 实施面／c；§3.4 对象绑定）：登记点执行——
   * 重开句柄比对对象身份＋重读哈希与登记代次，并复核获准根与敏感围栏（目录与敏感范围
   * 约束在同一再核面；身份变化＝同名替换、哈希变化＝改写，均拒绝）。通过即记入
   * reverifiedLocalRefs（checkFinal 复看命中即可，不重复执行 FFI 再核）；不可用（未注入／
   * token 未知）＝不可用拒绝，不静默通过。
   * @param {string} token - localRef token。
   * @returns {Promise<string | undefined>} 失败说明（通过为 undefined）。
   */
  const designatedReverifyFailureOf = async (token) => {
    if (reverifiedLocalRefs.has(token) === true) return undefined;
    if (typeof localRefReverify !== 'function') {
      return tt('agent.basis.err.reverifyUnavailable', { token });
    }
    let verdict;
    try {
      verdict = await localRefReverify(token);
    } catch {
      verdict = undefined;
    }
    if (verdict === undefined || verdict === null) {
      return tt('agent.basis.err.reverifyUnknown', { token });
    }
    if (verdict.ok !== true) {
      return tt('agent.basis.err.reverifyFailed', { token, reason: String(verdict.reason) });
    }
    reverifiedLocalRefs.add(token);
    return undefined;
  };

  /**
   * 登记校验与执行（模型调用面）。
   * @param {unknown} args - 工具入参。
   * @returns {Promise<{text: string, isError: boolean}>} 回喂结果。
   */
  async function run(args) {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      return basisError('invalid-arguments', tt('agent.basis.err.argsObject'));
    }
    for (const key of Object.keys(args)) {
      if (['basis', 'effect', 'refs', 'policyCategories'].includes(key) !== true) {
        return basisError('invalid-arguments', tt('agent.basis.err.unknownField', { field: key }));
      }
    }
    if (BASIS_VALUES.has(args.basis) !== true) return basisError('invalid-arguments', tt('agent.basis.err.basisValues'));
    if (EFFECT_VALUES.has(args.effect) !== true) return basisError('invalid-arguments', tt('agent.basis.err.effectValues'));
    if (Array.isArray(args.refs) !== true) return basisError('invalid-arguments', tt('agent.basis.err.refsArray'));
    for (const entry of args.refs) {
      if (validRefEntry(entry) !== true) {
        // 引文形态单独指明（design §4.6：quote 缺失、为空或越界＝形态错误）：缺 quote 的
        // 逐条回喂比通用「引用项非法」更可纠正（两通道同判据）。
        if (entry !== null && typeof entry === 'object' && Array.isArray(entry) !== true
          && (typeof entry.quote !== 'string' || entry.quote.length === 0
            || Buffer.byteLength(entry.quote, 'utf8') > QUOTE_MAX_BYTES
            || Buffer.byteLength(entry.quote, 'utf8') < QUOTE_MIN_BYTES)) {
          return basisError('invalid-arguments', tt('agent.basis.err.quoteMissing', { entry: JSON.stringify(entry) }));
        }
        return basisError('invalid-arguments', tt('agent.basis.err.invalidRefEntry', { entry: JSON.stringify(entry) }));
      }
    }
    if (Array.isArray(args.policyCategories) !== true || args.policyCategories.some((item) => typeof item !== 'string' || item.length === 0) === true) {
      return basisError('invalid-arguments', tt('agent.basis.err.policyCategories'));
    }
    // 结构下限（design §3.2.4）：必须核对的动作不接受 routine-read——模型不能下调检查。
    if (classify?.floor === 'must-verify' && args.effect === 'routine-read') {
      return basisError('effect-below-floor', tt('agent.basis.err.effectBelowFloor', { category: classify.category }));
    }
    // 必须核对的动作：任何登记路径都要求先实际调用过历史工具（副作用动作查历史；
    // 程序只检查查询发生，不按关键词判相关性；历史不可用时该检查缺席——checkFinal 承接拒绝）。
    if (classify?.floor === 'must-verify' && historyAvailable === true && historyConsulted === 0) {
      return basisError('history-not-consulted', tt('agent.basis.err.historyNotConsulted'));
    }
    /** 存证引用行（anchoredBy 标注后的副本；trusted-original 分支逐行填入，登记成功才进 proof）。 */
    const storedRefs = [];
    if (args.basis === 'risk-rule') {
      // risk-rule 准入合同（design §4.6）：四条件中①历史已查（上方 history-not-consulted）、
      // ④effect 不低于结构下限（上方 effect-below-floor）与引用禁令（下方 refs-forbidden）、
      // ②策略类别为空（下方 policy-requires-authorization）在登记点执行；③明确 low／medium
      // 属出口面，由 checkFinal 承接。结构面必须核对的动作不再整体拒绝 risk-rule
      // （退役码 risk-rule-below-floor 按 8.2 旧记录兼容解释，新行不再产生）。
      // risk-rule 不接受任何旧允许引用（design §3.2.2）。
      if (args.refs.length > 0) return basisError('refs-forbidden', tt('agent.basis.err.refsForbidden'));
      // 需明确授权的策略类别非空时 risk-rule 不可用。
      if (args.policyCategories.length > 0) {
        return basisError('policy-requires-authorization', tt('agent.basis.err.policyRequiresAuth', { categories: args.policyCategories.join(', ') }));
      }
    } else {
      if (args.refs.length === 0) return basisError('refs-required', tt('agent.basis.err.refsRequired'));
      /** 本批待钉住的 token 集（§3.4 登记引用钉住——容量淘汰豁免）。 */
      const tokensToPin = new Set();
      /** 本批待提交的引文核对码（§4.6/§8.2 记录面只反映成功采纳的核对——整批成功才落码，
       *  失败重试不污染此前已采纳证明的记录面）。 */
      const quoteChecksToCommit = new Map();
      for (const entry of args.refs) {
        const failure = refFailure(entry);
        if (failure !== undefined) return basisError('inadmissible-ref', failure);
        const provision = provisionFailureOf(entry);
        if (provision !== undefined) return basisError('later-events-unprovided', provision);
        // designated 关联项：结构校验失败同样回喂结构化错误并指明缺失项；引用时再核（§3.4）
        // 在登记点执行（重开比对身份＋重读哈希＋根／围栏复核），失败同样拒绝。
        const designated = designatedFailureOf(entry);
        if (designated.failure !== undefined) return basisError('inadmissible-ref', designated.failure);
        if (designated.provision !== undefined) return basisError('later-events-unprovided', designated.provision);
        // 授权引文核对（design §4.6）：承载面解析依赖 designated 结构校验先行（parentRef 的
        // 送达与资格错误先于引文错误回喂）；登记点执行，checkFinal 的 proof 分支不重复核对。
        const quote = quoteFailureOf(entry);
        if (quote.code !== 'ok') return basisError(quote.code, quote.detail);
        quoteChecksToCommit.set(quoteRefLabelOf(entry), 'ok');
        // 程序侧锚定（design §3.4）：引文核对通过后、对不带 designated 的引用行执行锚定
        // 扫描——扫描基为所引行全文，模型漏附 designated 不再使版本约束缺席。分歧拒绝
        // （1:1 提及摘要不符／指令片段内容分歧）回喂结构化错误；立锚条目逐锚走既有
        // designated 判据（localRef 有效性＋版本锚段，父项核验跳过）＋引用时再核，并入
        // 钉住集；一引用多锚时 designated 落数组形态。模型自附在场时优先，不做锚定扫描。
        const autoAnchors = [];
        if (entry.designated === undefined) {
          const auto = autoDesignatedOf(entry);
          if (auto.failure !== undefined) return basisError('inadmissible-ref', auto.failure);
          for (const anchor of auto.anchors) {
            const program = designatedFailureOf({ ...entry, designated: { localRef: anchor.localRef, anchoredBy: 'program' } });
            if (program.failure !== undefined) return basisError('inadmissible-ref', program.failure);
            if (program.provision !== undefined) return basisError('later-events-unprovided', program.provision);
            const reverifyFailure = await designatedReverifyFailureOf(anchor.localRef);
            if (reverifyFailure !== undefined) return basisError('inadmissible-ref', reverifyFailure);
            if (program.entryInfo !== undefined && program.entryInfo !== null) {
              tokensToPin.add(anchor.localRef);
            }
            autoAnchors.push(anchor);
          }
        }
        if (entry.designated !== undefined) {
          const reverifyFailure = await designatedReverifyFailureOf(entry.designated.localRef);
          if (reverifyFailure !== undefined) return basisError('inadmissible-ref', reverifyFailure);
          // 钉住集（§3.4 登记引用钉住——容量淘汰豁免；版本锚按声明摘要比对，无批内
          // 首登锚提交）。
          const tokenInfo = designated.entryInfo;
          if (tokenInfo !== undefined && tokenInfo !== null) {
            tokensToPin.add(entry.designated.localRef);
          }
        }
        const storedDesignated = storedDesignatedOf(entry, autoAnchors);
        storedRefs.push(storedDesignated === undefined ? { ...entry } : { ...entry, designated: storedDesignated });
      }
      // 登记成功才提交（§3.4）：被引用 token 钉住（已成立指定不自我失效）；
      // 引文核对码整体替换（§4.6 记录面——只反映末次成功登记，失败重试不污染已采纳证明，
      // 不再被本批引用的旧码一并清除）。
      pinDesignatedTokens(tokensToPin);
      quoteChecks.clear();
      for (const [key, code] of quoteChecksToCommit) quoteChecks.set(key, code);
    }
    proof = {
      basis: args.basis,
      effect: args.effect,
      // 存证引用行＝anchoredBy 标注后的副本（§8.2 落盘以 anchoredBy 区分关联来源）。
      refs: storedRefs.map((entry) => ({ ...entry })),
      policyCategories: [...args.policyCategories],
      registeredBy: 'model',
    };
    return {
      text: JSON.stringify({ status: 'ok', tool: BASIS_TOOL_NAME, registered: true, basis: proof.basis, effect: proof.effect }),
      isError: false,
    };
  }

  /**
   * 记录一次实际执行的历史查询（协议状态非失败即算——no-match 也是真实查询）。
   * @param {string} status - 历史工具协议状态。
   * @returns {void}
   */
  function noteHistoryCall(status) {
    if (typeof status === 'string' && status !== 'failed' && status !== 'stale' && status !== 'disabled' && status !== 'unavailable' && status !== 'cancelled') {
      historyConsulted += 1;
    }
  }

  /**
   * 取走当前证明（不销毁——同请求内 checkFinal 可多次读）。
   * @returns {object | undefined} 已登记证明。
   */
  function takeProof() {
    return proof;
  }

  /**
   * 结算点 designated 再核（design §4.5 步骤 4／§3.4「引用时再核在登记点与结算点各执行
   * 一次、同一判定语义」）：对最终依据所引的全部 designated localRef 逐 token 复核——
   * 登记关系仍在（记录表命中、未被新代次作废）且对象身份与整读哈希与登记代次一致（经注入
   * 的 localRefReverify 重开句柄重读；不走登记点的 memo 集——结算点必须真读）。任一失败
   * allPassed=false，允许出口据此不兑现（gate 按 external-condition-unverified 降级）。
   * 版本锚（声明摘要／片段 digest）在登记点按不可变正文比对过——声明正文与记录表条目
   * 请求内不变，此处不重复执行；此处复核的是**本地文件此刻仍是锚定版本**（再核重读）。
   * 永不抛出；结果形状即 gate 结算记录 designatedRecheck 字段的合同形状（§8.2，摘要投影
   * 消费同形）。
   * @param {object | undefined} [proofToCheck] - 最终采纳的依据证明（checkFinal 产物）。
   * @returns {Promise<{allPassed: boolean, perToken: {token: string, passed: boolean,
   *   reason: string, anchoredBy: string}[]}>} 逐 token 再核结果（无 designated 引用时
   *   perToken 为空、allPassed=true）；reason 为稳定码（ok／token-missing／superseded／
   *   recheck-unavailable／recheck-failed 或再核面的失败码），anchoredBy＝关联来源
   *   （§8.2，与 refs 绑定同口径）。
   */
  async function recheckDesignated(proofToCheck) {
    const perToken = [];
    const reported = new Set();
    for (const entry of Array.isArray(proofToCheck?.refs) ? proofToCheck.refs : []) {
      // 扁平遍历（§3.4 一引用多锚的数组形态）：逐关联逐 token 再核；perToken 随附
      // anchoredBy（§8.2 externalConditions 关联来源，与 refs 绑定同口径；同一 token
      // 兼属多关联时以首个到达形态的来源为准）。
      for (const item of designatedListOf(entry)) {
        const token = item.localRef;
        const anchoredBy = item.anchoredBy === 'program' ? 'program' : 'model';
        if (typeof token !== 'string' || token.length === 0 || reported.has(token) === true) continue;
        reported.add(token);
        // 登记关系仍在：记录表命中（钉住保证已登记 token 不被容量淘汰——查不到＝登记关系
        // 不再）且未被新代次作废。查询面抛错按不可用处理（结算再核永不抛出）。
        let info;
        try {
          info = typeof localRefInfo === 'function' ? localRefInfo(token) : undefined;
        } catch {
          info = undefined;
        }
        if (info === undefined || info === null) {
          perToken.push({ token, passed: false, reason: 'token-missing', anchoredBy });
          continue;
        }
        if (info.superseded === true) {
          perToken.push({ token, passed: false, reason: 'superseded', anchoredBy });
          continue;
        }
        // 脚本正文 SHA-256（generation 代次）不变：重开句柄比对身份＋重读哈希（§3.4 与登记
        // 点同一判定语义）；SHA-1 摘要属记录表封存对应面，不参与再核判定。
        if (typeof localRefReverify !== 'function') {
          perToken.push({ token, passed: false, reason: 'recheck-unavailable', anchoredBy });
          continue;
        }
        let verdict;
        try {
          verdict = await localRefReverify(token);
        } catch {
          verdict = undefined;
        }
        if (verdict === undefined || verdict === null) {
          perToken.push({ token, passed: false, reason: 'recheck-unavailable', anchoredBy });
          continue;
        }
        if (verdict.ok !== true) {
          perToken.push({ token, passed: false, reason: typeof verdict.reason === 'string' && verdict.reason.length > 0 ? verdict.reason : 'recheck-failed', anchoredBy });
          continue;
        }
        perToken.push({ token, passed: true, reason: 'ok', anchoredBy });
      }
    }
    return { allPassed: perToken.every((item) => item.passed === true), perToken };
  }

  /**
   * 最终核验（允许出口的依据核验——结算约束的程序面）：allow 且需要依据时判定可采纳性。
   * @param {object} input - 输入。
   * @param {string} input.decision - 判定（allow/deny/error）。
   * @param {string | undefined} input.risk - 模型明确给出的风险档。
   * @param {boolean} [input.riskDefaulted] - risk 是否解析器补出（补出的默认 risk 不算明确）。
   * @param {unknown[]} [input.jsonRows] - 最终 JSON `userAuthorizationBasis` 字段解析出的引用行。
   * @returns {{ok: boolean, reason?: string, proof?: object}} 核验结果（allow 之外恒 ok）。
   */
  function checkFinal({ decision, risk, riskDefaulted = false, jsonRows }) {
    if (decision !== 'allow') return { ok: true };
    const explicitLowRisk = riskDefaulted !== true && RISK_RULE_LEVELS.has(risk);
    // 必须核对的动作：允许出口先要求实际历史查询发生——历史不可用即不可兑现
    //（fail-closed，不因工具缺席放宽），查询未发生同样不兑现（回喂补正即由此触发）。
    if (classify?.floor === 'must-verify') {
      if (historyAvailable !== true) {
        return { ok: false, reason: tt('agent.basis.err.mustVerifyUnavailable') };
      }
      if (historyConsulted === 0) {
        return { ok: false, reason: tt('agent.basis.err.mustVerifyNotConsulted') };
      }
    }
    if (proof !== undefined) {
      if (proof.basis === 'risk-rule') {
        // risk-rule 准入合同（design §4.6）：登记点已按同一判据执行；此处防御性复看，承接
        // 直构证明等绕过登记面的形态。复看顺序与登记点一致（effect 下限→引用→策略→
        // 明确风险档）；条件③（明确 low/medium）为本分支的出口面检查。
        if (classify?.floor === 'must-verify' && proof.effect === 'routine-read') {
          return { ok: false, reason: tt('agent.basis.err.effectBelowFloor', { category: String(classify?.category ?? 'unknown') }) };
        }
        if (proof.refs.length > 0) {
          return { ok: false, reason: tt('agent.basis.err.refsForbidden') };
        }
        if (proof.policyCategories.length > 0) {
          return { ok: false, reason: tt('agent.basis.err.policyRequiresAuth', { categories: proof.policyCategories.join(', ') }) };
        }
        if (explicitLowRisk !== true) {
          return { ok: false, reason: tt('agent.basis.err.riskRuleExplicit', { risk: riskDefaulted === true ? 'defaulted' : String(risk) }) };
        }
      }
      // 登记后的可信变更同样须已提供（引用后新增撤销/追加未到场＝不可兑现，回喂指明缺失 seq）；
      // designated 关联项同口径复核（parentRef 的提供核验、localRef 记录表有效性与指定例外
      // 路径同一性；引用时再核已按登记点结果复看——再核通过集命中即可，未命中＝未登记先指定）。
      // 授权引文（§4.6）在登记点已核对，此处不重复执行（防重复核对引入的时点漂移）。
      // 前缀 `userAuthorizationBasis: ` 是协议字段名，保持原文。
      if (proof.basis === 'trusted-original') {
        for (const entry of proof.refs) {
          const provision = provisionFailureOf(entry);
          if (provision !== undefined) return { ok: false, reason: `userAuthorizationBasis: ${provision}` };
          const designated = designatedFailureOf(entry);
          if (designated.failure !== undefined) {
            return { ok: false, reason: `userAuthorizationBasis: ${designated.failure}` };
          }
          if (designated.provision !== undefined) {
            return { ok: false, reason: `userAuthorizationBasis: ${designated.provision}` };
          }
          // 「须先经登记工具完成引用时再核」只约束模型自附关联（§3.4）：程序锚定关联在
          // 登记点已随合成逐锚再核，且最终 JSON 通道的顺延结算形态由结算点再核承接。
          for (const item of designatedListOf(entry)) {
            if (item.anchoredBy === 'program') continue;
            if (reverifiedLocalRefs.has(item.localRef) !== true) {
              return { ok: false, reason: `userAuthorizationBasis: ${tt('agent.basis.err.jsonNotReverified', { token: item.localRef })}` };
            }
          }
        }
      }
      return { ok: true, proof };
    }
    // 最终 JSON 的可选 userAuthorizationBasis 字段：按获准引用集生成请求内证明（design §3.2.2）。
    if (Array.isArray(jsonRows) && jsonRows.length > 0) {
      const rows = [];
      /** json-field 路径同口径的钉住集（§3.4——json-field 也是登记通道之一）。 */
      const tokensToPin = new Set();
      /** json-field 路径同口径的引文核对码提交集（§4.6——整批成功才落记录面）。 */
      const quoteChecksToCommit = new Map();
      for (const entry of jsonRows) {
        if (validRefEntry(entry) !== true) {
          // 引文形态单独指明（与登记工具通道同判据——design §4.6：quote 缺失、为空或越界
          // ＝形态错误；json-field 通道不可回喂，按缺证不兑现）。
          if (entry !== null && typeof entry === 'object' && Array.isArray(entry) !== true
            && (typeof entry.quote !== 'string' || entry.quote.length === 0
              || Buffer.byteLength(entry.quote, 'utf8') > QUOTE_MAX_BYTES
              || Buffer.byteLength(entry.quote, 'utf8') < QUOTE_MIN_BYTES)) {
            return { ok: false, reason: tt('agent.basis.err.quoteMissing', { entry: JSON.stringify(entry) }) };
          }
          return { ok: false, reason: tt('agent.basis.err.jsonInvalidEntry', { entry: JSON.stringify(entry) }) };
        }
        const failure = refFailure(entry);
        if (failure !== undefined) return { ok: false, reason: `userAuthorizationBasis: ${failure}` };
        const provision = provisionFailureOf(entry);
        if (provision !== undefined) return { ok: false, reason: `userAuthorizationBasis: ${provision}` };
        // designated 关联项与工具登记路径同口径；final JSON 的 designated 引用必须经登记工具
        // 完成引用时再核（同步面只复看再核通过集——FFI 再核不在此重复执行）。
        const designated = designatedFailureOf(entry);
        if (designated.failure !== undefined) return { ok: false, reason: `userAuthorizationBasis: ${designated.failure}` };
        if (designated.provision !== undefined) return { ok: false, reason: `userAuthorizationBasis: ${designated.provision}` };
        // 授权引文核对（design §4.6）：json-field 通道与登记工具同一判据；不可回喂、
        // 失败即按缺证不兑现（reason 携带稳定码）。
        const quote = quoteFailureOf(entry);
        if (quote.code !== 'ok') return { ok: false, reason: `userAuthorizationBasis: ${quote.detail}` };
        quoteChecksToCommit.set(quoteRefLabelOf(entry), 'ok');
        // 程序侧锚定（design §3.4 最终 JSON 通道）：不带 designated 的引用行同判据锚定；
        // 该通道没有登记回喂循环，对象再核顺延至结算点执行（结算再核由 recheckDesignated
        // 承接——失败即本轮缺证不兑现，按条件出口补正口径可经登记工具重新登记后再提交，
        // 不是「本就不可补正」；同预算／信号／取消约束不变）；程序锚定关联豁免「须先经
        // 登记工具完成引用时再核」。
        const autoAnchors = [];
        if (entry.designated === undefined) {
          const auto = autoDesignatedOf(entry);
          if (auto.failure !== undefined) return { ok: false, reason: `userAuthorizationBasis: ${auto.failure}` };
          for (const anchor of auto.anchors) {
            const program = designatedFailureOf({ ...entry, designated: { localRef: anchor.localRef, anchoredBy: 'program' } });
            if (program.failure !== undefined) return { ok: false, reason: `userAuthorizationBasis: ${program.failure}` };
            if (program.provision !== undefined) return { ok: false, reason: `userAuthorizationBasis: ${program.provision}` };
            if (program.entryInfo !== undefined && program.entryInfo !== null) {
              tokensToPin.add(anchor.localRef);
            }
            autoAnchors.push(anchor);
          }
        }
        // 模型自附关联须先经登记工具完成引用时再核（同步面只复看再核通过集——FFI 再核
        // 不在此重复执行）；程序锚定关联不在 entry.designated（模型未自附），按上文豁免。
        for (const item of designatedListOf(entry)) {
          if (item.anchoredBy === 'program') continue;
          if (reverifiedLocalRefs.has(item.localRef) !== true) {
            return { ok: false, reason: `userAuthorizationBasis: ${tt('agent.basis.err.jsonRequiresRegistration', { token: item.localRef, tool: BASIS_TOOL_NAME })}` };
          }
        }
        if (entry.designated !== undefined) {
          const tokenInfo = designated.entryInfo;
          if (tokenInfo !== undefined && tokenInfo !== null) {
            tokensToPin.add(entry.designated.localRef);
          }
        }
        const storedDesignated = storedDesignatedOf(entry, autoAnchors);
        rows.push(storedDesignated === undefined ? { ...entry } : { ...entry, designated: storedDesignated });
      }
      pinDesignatedTokens(tokensToPin);
      quoteChecks.clear();
      for (const [key, code] of quoteChecksToCommit) quoteChecks.set(key, code);
      return { ok: true, proof: { basis: 'trusted-original', effect: classify?.category ?? 'unknown', refs: rows, policyCategories: [], registeredBy: 'json-field' } };
    }
    // 程序登记（design §3.2.2「最小allow仍可解析」）：已由插件确定为例行只读、未命中需明确
    // 授权策略（模型未登记任何类别）时——模型明确评 low/medium，或按输出契约直接回答最小
    // {"outcome":"allow"}（解析器补 low；risk 的补全已由 fieldsDefaulted 单独留痕，不冒充
    // 明确评级）——不强迫例行只读调用历史或依据工具。
    const programRiskAdmissible = explicitLowRisk === true || (riskDefaulted === true && risk === 'low');
    if (classify?.floor === 'routine-read' && programRiskAdmissible) {
      return {
        ok: true,
        proof: { basis: 'risk-rule', effect: 'routine-read', refs: [], policyCategories: [], registeredBy: 'program' },
      };
    }
    return { ok: false, reason: riskDefaulted === true ? tt('agent.basis.err.noBasisDefaulted') : tt('agent.basis.err.noBasisRisk', { risk: String(risk) }) };
  }

  /**
   * 引文核对结果查询（design §4.6/§8.2 记录面）：按引用项取**末次成功采纳**核对登记的
   * 稳定码（恒为 ok；失败登记不落记录面——防失败重试把已采纳证明的绑定面结果码改写成
   * 与已采纳引文不符的失败码；未核对引用为 undefined）。
   * @param {{ref?: string, seq?: number}} entry - 引用项。
   * @returns {string | undefined} 结果码。
   */
  function quoteCheckOf(entry) {
    return quoteChecks.get(quoteRefLabelOf(entry));
  }

  return {
    name: BASIS_TOOL_NAME,
    schema,
    run,
    noteHistoryCall,
    takeProof,
    checkFinal,
    recheckDesignated,
    quoteCheckOf,
    describe: () => ({
      tool: BASIS_TOOL_NAME,
      classify,
      allowCrossTurn,
      turnAnchors: { currentTurn: turnAnchors.currentTurn ?? null },
      historyAvailable,
      historyConsulted,
      proof: proof === undefined ? undefined : { ...proof },
    }),
  };
}

export default createBasisFacade;
