/**
 * dsh-approve-for-me — 工作区指令消息的逐片段核验（design §3.2.1「工作区指令的来源核验」）。
 *
 * 宿主 `dsh-agent-instructions` 默认发现 `AGENTS.md`、`CLAUDE.md` 与两种 local 文件、也允许
 * 配置其他候选，且可把多个文件合并进同一个 producer（rc.5 `lib/index.js:17-30, 879-907,
 * 1294-1344`）。producer 只证明消息来自指令加载器，不证明内容来自需求认可的授权来源
 * （requirements §3.1：仅用户/developer 消息、AGENTS.md 与询问应答可建立授权）。本模块按
 * 事件可得的结构化信息（`source.changes` 的 action/scope/path/digest）＋正文做逐片段核验，
 * 供两侧同源消费：初始可信采集（`lib/transcript.js`）与历史通道（`lib/history-sources.js`
 * 的 `kindBySource`）——避免两套判据。
 *
 * 核验判据（design §3.2.1 L192-206；行号指 rc.5 `dsh-agent-instructions/lib/index.js`）：
 * 1. 帧切分：消息每个 text 块是一帧，按 `<system-reminder>`／`</system-reminder>` 标记行
 *    切分；基线与变更批可合并进同一消息（一个消息多个 text 块、每块一帧，compose
 *    `:1294-1344`）；小节定位在所属帧内完成，跨帧拼接候选正文不成立；intro 独占一帧
 *    （EMPTY 替换基线）＝零小节帧，该帧不产生小节也不使消息失败。
 * 2. 小节头闭集四种（行首逐字匹配）：`Instructions from: <displayPath>`（基线，`:141-143`）；
 *    `Additional instructions from: <displayPath>`（变更批 set，`:258-268,1159-1164`）；
 *    `Updated instructions from: <path>`（变更批 replace，`:284-290`）；`Instructions removed:
 *    <path>`（remove，`:283`，无 digest 无候选正文，只作切分边界）。
 * 3. 精确前缀模板（一字不差才剥；任何一行不符＝切分不唯一→未核验）：基线＝头行＋\n\n＋正文；
 *    set＝头行＋\n\n＋合并引导行＋\n\n＋正文（合并引导行由适用句与固定指导句以单个空格连成
 *    一行，全文恰两个变体，`:257-264`）；replace＝头行＋\n\n＋固定引导句＋\n\n＋正文。
 * 4. 空行语义（buildInstructionText `:324-334`）：小节之间以 \n\n 连接；非末段小节的候选
 *    正文尾部连接空行随切分剥去（末段无）；除模板内空行外不跳过任何空行——正文自身的
 *    空行原样保留在候选内。
 * 5. 可逆转义（`:138-140`）：帧正文内 `</system-reminder>` 全部被替换为
 *    `<\/system-reminder>`；还原即精确反向替换，再比对 digest（digest＝宿主对文件完整
 *    内容的 SHA-1，`:101-103`）。原文含字面 `<\/system-reminder>` 时还原必失配，按转义
 *    不可证明处理——保守拒绝，不存在还原后仍匹配的错误原文。
 * 6. changes 配对（compose `:1294-1344`）：结构化顺序的带正文变更（set/replace）与渲染序
 *    的带正文小节（基线帧先于变更帧）逐个配对；remove 项不需小节对应。
 * 7. 资格：多个片段各自独立成立资格（design §3.2.1 闭集句）；仅 path 为 `AGENTS.md` 的
 *    片段取得资格（被合格可信用户消息明确指定文件的例外不在本判定，走 ref 机制）；
 *    `CLAUDE.md`／`AGENTS.local.md`／自定义候选的小节按片段标未核验（原因 token 保留），
 *    不拖累同消息其他片段。截断（预算标记行注明）→该片段未核验；缺 digest／切分不唯一／
 *    路径或 scope 冲突→按片段保留原因 token。
 *
 * 识别判定与片段资格是两个判定面：消息级 `ok`/`sourceVerified` 只承载「确为宿主指令生产
 * 路径的 renderer 消息且正文可按帧形态解析」（design §3.2.1）；`anyQualified`＝至少一个
 * 片段合格，供事件级类别与行标签判定——授权闭集本身在引用粒度执行（引用携带片段定位且
 * 该片段合格），识别成立而片段全不合格的消息保持可区分形态。逐片段明细见返回值 `segments`
 * （序号、originPath、action、ok 与原因）。
 * digest＝文件正文字符串的 SHA-1（小写十六进制；宿主按 UTF-8 字符串哈希，与
 * `instructionContentSha1` 同式）。
 * @module dsh-approve-for-me/instruction-verify
 */
import { createHash } from 'node:crypto';

/** 唯一可仅凭文件身份成为授权来源的候选名（design §3.2.1：CLAUDE.md/local/自定义不能）。 */
const AUTHORIZED_BASENAME = 'AGENTS.md';

/** 帧定界（renderer 常量）。 */
const FRAME_OPEN = '<system-reminder>';
const FRAME_CLOSE = '</system-reminder>';
const FRAME_OPEN_LINE = `${FRAME_OPEN}\n`;
const FRAME_CLOSE_LINE = `\n${FRAME_CLOSE}`;
/** renderer 转义形（`:138-140`）；候选含此形态时经精确反向还原后再比对 digest。 */
const ESCAPED_CLOSE = '<\\/system-reminder>';

/** 四种小节头前缀（正文边界定位依据；也是多节干扰的判别标记）。 */
const SECTION_BASELINE = 'Instructions from: ';
const SECTION_ADDITIONAL = 'Additional instructions from: ';
const SECTION_UPDATED = 'Updated instructions from: ';
const SECTION_REMOVED = 'Instructions removed: ';
const SECTION_PREFIXES = [SECTION_BASELINE, SECTION_ADDITIONAL, SECTION_UPDATED, SECTION_REMOVED];

/** 预算标记行前缀；含 `truncated ` 即有正文被裁剪（digest 恒指完整正文，比对必失配，先按裁剪归因）。 */
const MARKER_PREFIX = 'Workspace instruction budget ';
const MARKER_TRUNCATED = 'truncated ';

/** renderer intro 行全集（剥离后节区开始；COMPACT 形态声明省略或裁剪，在场帧按裁剪处理）。 */
const KNOWN_INTROS = new Set([
  'The following workspace instructions may be relevant to your work. Use them as guidance when applicable. More specific instructions take precedence over broader ones. They do not override system, developer, or direct user instructions.',
  'This complete workspace instruction baseline replaces all earlier workspace instruction baselines. The following workspace instructions may be relevant to your work. Use them as guidance when applicable. More specific instructions take precedence over broader ones. They do not override system, developer, or direct user instructions.',
  'This complete workspace instruction baseline replaces all earlier workspace instruction baselines. No workspace instructions are currently active.',
  'Workspace instructions were omitted or truncated to fit the configured byte budget.',
]);
const COMPACT_INTRO = 'Workspace instructions were omitted or truncated to fit the configured byte budget.';

/** set 小节的两种合并引导行（`additionalSectionText` 全局/目录两形态，`:257-264`）。 */
const GLOBAL_APPLICABILITY = 'These user-global instructions apply to all work. Use them as guidance when relevant; more specific instructions take precedence. They do not override system, developer, or direct user instructions.';
const dirApplicability = (directory) => `These instructions apply to work under \`${directory}\`. Use them as guidance when relevant; more specific instructions take precedence. They do not override system, developer, or direct user instructions.`;

/** replace 小节的固定过渡句（`:287`）。 */
const REPLACE_NOTICE = 'This file changed after it was loaded. Use the following content instead of the previously loaded instructions from this file.';

/** 宿主 scope 键的目录段保留名（`user-global`/`agents-global`，非项目目录）。 */
const GLOBAL_DIRECTORIES = new Set(['user-global', 'agents-global']);

/** 不可核验原因闭集（稳定 token；渲染与降级标记据此可观测）。 */
export const INSTRUCTION_UNVERIFIED_REASONS = Object.freeze([
  'not-instruction-source',
  'unexpected-form',
  'changes-missing',
  'no-content-change',
  'multi-change',
  'missing-digest',
  'digest-format',
  'path-not-agents',
  'path-out-of-semantics',
  'scope-mismatch',
  'body-missing',
  'unexpected-block',
  'frame-shape',
  'escaped',
  'trimmed',
  'multi-section',
  'section-unmatched',
  'digest-mismatch',
]);

/**
 * 结果构造：识别判定不成立（sourceVerified:false）＋稳定原因与一句可读说明；已完成的
 * 逐片段明细随附（配对失败等早退场景可能缺席）。
 * @param {string} reason - 原因 token（闭集内）。
 * @param {string} note - 可读说明（面向降级标记与审计）。
 * @param {object[]} [segments] - 已判定的片段明细（配对失败等早退场景可能缺席）。
 * @returns {{ok: false, sourceVerified: false, reason: string, note: string,
 *   producer: 'agent-instructions', segments?: object[]}} 失败结果。
 */
const unverified = (reason, note, segments) => ({
  ok: false,
  sourceVerified: false,
  reason,
  note,
  producer: 'agent-instructions',
  ...(Array.isArray(segments) ? { segments } : {}),
});

/**
 * 解析宿主 `workspaceInstructionChanges` 同形态的结构化变更（rc.5 `lib/index.js:916-931`）：
 * 只收 action∈{set,replace,remove}、scope/path 为字符串、digest 缺席或为字符串的条目。
 * @param {unknown} changes - `source.changes` 原值。
 * @returns {{action: string, scope: string, path: string, digest?: string}[]} 合法条目。
 */
const parseChanges = (changes) => {
  if (!Array.isArray(changes)) return [];
  const parsed = [];
  for (const value of changes) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    if (value.action !== 'set' && value.action !== 'replace' && value.action !== 'remove') continue;
    if (typeof value.scope !== 'string' || typeof value.path !== 'string') continue;
    if (value.digest !== undefined && typeof value.digest !== 'string') continue;
    parsed.push({ action: value.action, scope: value.scope, path: value.path, ...(value.digest !== undefined ? { digest: value.digest } : {}) });
  }
  return parsed;
};

/** 双分隔符 basename：displayPath 项目形态用平台分隔符、全局形态用 `/`，两种都认。 */
const basenameOf = (path) => {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return cut < 0 ? path : path.slice(cut + 1);
};

/** 双分隔符 dirname：根目录归一为 `.`（与宿主 `scopeForDisplayPath` 的 dirname 语义一致）。 */
const dirnameOf = (path) => {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return cut < 0 ? '.' : path.slice(0, cut);
};

/**
 * 宿主语义内的位置（design §3.2.1「准确路径」）：displayPath 只能是项目相对路径或
 * `~`/`$` 起头的用户全局显示形；绝对路径、盘符、`..` 段、空段与 NUL 一律出局。
 * @param {string} path - displayPath。
 * @returns {boolean} 是否在宿主语义内。
 */
const pathInHostSemantics = (path) => {
  if (path.length === 0 || path.includes('\0')) return false;
  if (path.startsWith('/') || path.startsWith('\\')) return false;
  if (/^[A-Za-z]:/u.test(path)) return false;
  for (const segment of path.split(/[\\/]/u)) {
    if (segment.length === 0 || segment === '.' || segment === '..') return false;
  }
  return true;
};

/**
 * scope 与路径一致性：宿主 scope 键为 `${directory}\0${candidateName}`；目录段须等于路径
 * dirname（项目形态）或为两个用户全局保留名（`~`/`$` 起头的显示形），候选名须等于 basename。
 * @param {{scope: string, path: string}} change - 结构化变更。
 * @param {string} directory - 由 scope 解出的目录段。
 * @returns {boolean} 是否一致。
 */
const scopeMatchesPath = (change, directory) => {
  const separator = change.scope.indexOf('\0');
  if (separator < 0) return false;
  const scopeDirectory = change.scope.slice(0, separator);
  const candidateName = change.scope.slice(separator + 1);
  if (candidateName !== basenameOf(change.path)) return false;
  if (GLOBAL_DIRECTORIES.has(scopeDirectory)) return true;
  return scopeDirectory === dirnameOf(change.path) && directory === scopeDirectory;
};

/**
 * 帧切分：正文为若干整帧（块拼接符 `\n` 容忍）；任一位置不符帧形即整体不可解析。
 * 基线帧与变更批帧可同现（compose `:1294-1344`），逐帧独立解析。
 * @param {string} text - 拼接后的消息正文。
 * @returns {string[] | null} 各帧 body；形态不符为 null。
 */
const parseFrames = (text) => {
  const frames = [];
  let cursor = 0;
  while (cursor < text.length) {
    while (cursor < text.length && text[cursor] === '\n') cursor += 1;
    if (cursor >= text.length) break;
    if (!text.startsWith(FRAME_OPEN_LINE, cursor)) return null;
    const bodyStart = cursor + FRAME_OPEN_LINE.length;
    const closeAt = text.indexOf(FRAME_CLOSE_LINE, bodyStart);
    if (closeAt < 0) return null;
    frames.push(text.slice(bodyStart, closeAt));
    cursor = closeAt + FRAME_CLOSE_LINE.length;
  }
  return frames;
};

/**
 * 预算标记行的截断文件清单（`markerText :317-323`：截断项形如
 * `truncated <displayPath> from <n> to <m> bytes`，以 `; ` 连接）。清单解析不出任何
 * 截断项时返回空数组，调用方按「该帧全部片段被裁剪」保守处理（displayPath 含分隔符的
 * 病态形态只会把截断误报扩大，不会缩小——截断文件的 digest 恒指完整内容，漏报方向由
 * digest 失配再拦）。
 * @param {string} markerLine - 标记行全文。
 * @returns {string[]} 声明被截断的 displayPath 清单。
 */
const truncatedPathsOfMarker = (markerLine) => {
  const colonAt = markerLine.indexOf(': ');
  if (colonAt < 0) return [];
  const paths = [];
  for (const piece of markerLine.slice(colonAt + 2).split('; ')) {
    const match = /^truncated (.+) from \d+ to \d+ bytes$/u.exec(piece);
    if (match !== null) paths.push(match[1]);
  }
  return paths;
};

/**
 * 单帧剥离到节区：去掉可选预算标记行（解析截断清单）与可选 intro 块（KNOWN_INTROS）。
 * intro 为帧内末块时同样剥去（替换基线且无文件的 EMPTY 形态——宿主 buildInstructionText
 * 过滤空块后 intro 可为唯一块），剥后节区为空是合法形态，由调用方按零小节处理；剥后仍有
 * 非小节头内容则由切分器按 section-unmatched 拒绝。
 * @param {string} body - 帧 body。
 * @returns {{sections: string, trimmedAll: boolean, truncatedPaths: string[]}} 剥离结果。
 */
const stripToSections = (body) => {
  let rest = body;
  let sawTruncatedMarker = false;
  let truncatedPaths = [];
  const firstBreak = rest.indexOf('\n\n');
  const firstSegment = firstBreak < 0 ? rest : rest.slice(0, firstBreak);
  if (firstSegment.startsWith(MARKER_PREFIX)) {
    if (firstSegment.includes(MARKER_TRUNCATED)) {
      sawTruncatedMarker = true;
      truncatedPaths = truncatedPathsOfMarker(firstSegment);
    }
    // 仅 omitted：被省略文件不进 changes，在场小节仍是完整正文，继续剥 intro。
    rest = firstBreak < 0 ? '' : rest.slice(firstBreak + 2);
  }
  let sawCompact = false;
  const introBreak = rest.indexOf('\n\n');
  const introSegment = introBreak < 0 ? rest : rest.slice(0, introBreak);
  if (KNOWN_INTROS.has(introSegment)) {
    if (introSegment === COMPACT_INTRO) sawCompact = true;
    rest = introBreak < 0 ? '' : rest.slice(introBreak + 2);
  }
  // 截断归因：COMPACT intro 声明省略或裁剪、或标记行声明截断但清单解析失败 → 该帧全部
  // 片段按裁剪处理；清单解析成功 → 仅清单内文件按裁剪归因，其余片段照常比对完整摘要。
  const trimmedAll = sawCompact || (sawTruncatedMarker && truncatedPaths.length === 0);
  return { sections: rest, trimmedAll, truncatedPaths: sawTruncatedMarker ? truncatedPaths : [] };
};

/**
 * 节区内找下一个小节边界：`\n\n` 后紧跟任一小节头前缀的位置（返回 `\n\n` 起点）。
 * 空行语义在此体现——只有紧邻小节头的连接空行是边界；正文自身空行后的普通文本不是。
 * @param {string} sections - 帧节区。
 * @param {number} from - 搜索起点。
 * @returns {number} 边界位置；无边界为 -1。
 */
const nextSectionBoundary = (sections, from) => {
  let at = sections.indexOf('\n\n', from);
  while (at >= 0) {
    for (const head of SECTION_PREFIXES) {
      if (sections.startsWith(head, at + 2)) return at;
    }
    at = sections.indexOf('\n\n', at + 1);
  }
  return -1;
};

/**
 * 帧节区切分为小节段序列：首段必须以小节头开始；段间连接空行（恰一个 `\n\n`）留在段外，
 * 非末段候选正文尾部的连接空行随切分剥去，正文自身的空行与换行原样保留在段内
 * （判据 4：除模板内空行外不跳过任何空行）。同帧内同头行重复即切分不唯一。
 * @param {string} sections - 帧节区。
 * @returns {{ok: true, parts: string[]} | {ok: false, reason: 'section-unmatched' | 'multi-section', note: string}} 切分结果。
 */
const splitFrameSections = (sections) => {
  if (sections === '') return { ok: true, parts: [] };
  if (SECTION_PREFIXES.some((head) => sections.startsWith(head)) !== true) {
    return { ok: false, reason: 'section-unmatched', note: '节区不以 renderer 小节头开始，无法定位片段' };
  }
  const parts = [];
  const headLines = new Set();
  let start = 0;
  for (;;) {
    const boundary = nextSectionBoundary(sections, start + 1);
    const part = boundary < 0 ? sections.slice(start) : sections.slice(start, boundary);
    const lineBreak = part.indexOf('\n');
    const headLine = lineBreak < 0 ? part : part.slice(0, lineBreak);
    if (headLines.has(headLine)) {
      return { ok: false, reason: 'multi-section', note: `同一帧内小节头重复（${headLine}），切分不唯一` };
    }
    headLines.add(headLine);
    parts.push(part);
    if (boundary < 0) break;
    start = boundary + 2;
  }
  return { ok: true, parts };
};

/**
 * 单段按精确前缀模板剥除（判据 3，一字不差才剥；任何一行不符＝切分不唯一）。
 * removed 段（`:283`）无 digest 无候选正文，只作切分边界，后续固定说明句不参与判定；
 * baseline／set／replace 段返回候选正文（尾部连接空行已随切分剥去）。
 * @param {string} part - 小节段全文。
 * @returns {{kind: 'baseline', path: string, candidate: string} |
 *   {kind: 'set', path: string, guidance: string, candidate: string} |
 *   {kind: 'replace', path: string, candidate: string} |
 *   {kind: 'removed', path: string} | null} 模板不符为 null。
 */
const parseSectionPart = (part) => {
  const lineBreak = part.indexOf('\n');
  const headLine = lineBreak < 0 ? part : part.slice(0, lineBreak);
  const afterHead = lineBreak < 0 ? '' : part.slice(lineBreak);
  if (headLine.startsWith(SECTION_REMOVED)) {
    return { kind: 'removed', path: headLine.slice(SECTION_REMOVED.length) };
  }
  // 模板内头行后是恰一个空行；其余形态（无空行、单换行）不符。
  if (afterHead.startsWith('\n\n') !== true) return null;
  const remainder = afterHead.slice(2);
  if (headLine.startsWith(SECTION_BASELINE)) {
    return { kind: 'baseline', path: headLine.slice(SECTION_BASELINE.length), candidate: remainder };
  }
  if (headLine.startsWith(SECTION_ADDITIONAL)) {
    const guideBreak = remainder.indexOf('\n\n');
    if (guideBreak < 0) return null;
    return {
      kind: 'set',
      path: headLine.slice(SECTION_ADDITIONAL.length),
      guidance: remainder.slice(0, guideBreak),
      candidate: remainder.slice(guideBreak + 2),
    };
  }
  if (headLine.startsWith(SECTION_UPDATED)) {
    if (remainder.startsWith(`${REPLACE_NOTICE}\n\n`) !== true) return null;
    return { kind: 'replace', path: headLine.slice(SECTION_UPDATED.length), candidate: remainder.slice(REPLACE_NOTICE.length + 2) };
  }
  return null;
};

/**
 * 单个片段核验（判据 6/7：一个带正文小节与配对的结构化变更逐项核对）。
 * 检查顺序：小节头与变更的结构对应（path、头种类↔action、set 引导行逐字）→ digest 形态 →
 * 文件资格（AGENTS.md、宿主语义内位置、scope 一致）→ 裁剪归因 → 帧定界唯一性 →
 * 可逆转义还原后的 digest 精确比对。
 * 模式（design §3.2.1 designated 第四件事）：`'trust'`（缺省）＝授权资格判据，仅 basename
 * 为 `AGENTS.md` 的片段可通过；`'designate'`＝用户明确指定文件的例外判定面——**只跳过**
 * basename 这一项判定，其余各项（宿主语义内位置、scope 一致、引导行逐字、裁剪归因、帧定界
 * 唯一、可逆转义还原、digest 精确一致）逐项照常执行，全部通过的片段标 `designatedOnly`
 * （可经指定关联取得授权闭集资格的候选，路径即片段 originPath）。
 * @param {{kind: string, path: string, guidance?: string, candidate?: string, trimmedAll: boolean, truncatedPaths: string[]}} part - 小节段。
 * @param {{action: string, scope: string, path: string, digest?: string}} change - 配对变更。
 * @param {number} index - 片段序（渲染序，从 0 起）。
 * @param {'trust' | 'designate'} [mode] - 判定模式（缺省 'trust'）。
 * @returns {{ok: true, index: number, path: string, action: string, contentSha1: string,
 *   designatedOnly?: boolean} | {ok: false, index: number, path: string, action: string,
 *   reason: string, note: string}} 片段结果。
 */
const verifySegment = (part, change, index, mode = 'trust') => {
  const fail = (reason, note) => ({ ok: false, index, path: change.path, action: change.action, reason, note: `片段 ${index + 1}（${change.path}）：${note}` });
  if (part.path !== change.path) {
    return fail('section-unmatched', `小节头路径 ${part.path} 与变更路径不一致，结构化对应不成立`);
  }
  const expectedAction = part.kind === 'replace' ? 'replace' : 'set';
  if (change.action !== expectedAction) {
    return fail('section-unmatched', `小节头种类（${part.kind}）与变更动作（${change.action}）不对应`);
  }
  if (typeof change.digest !== 'string' || change.digest.length === 0) {
    return fail('missing-digest', '携带正文变更缺 digest，无法精确比对');
  }
  if (/^[0-9a-f]{40}$/u.test(change.digest) !== true) {
    return fail('digest-format', 'digest 非 40 位小写十六进制，形态不符不猜');
  }
  if (mode !== 'designate' && basenameOf(change.path) !== AUTHORIZED_BASENAME) {
    return fail('path-not-agents', `文件身份 ${change.path} 非 AGENTS.md，不能仅凭候选身份取得资格`);
  }
  if (pathInHostSemantics(change.path) !== true) {
    return fail('path-out-of-semantics', `路径 ${change.path} 不在宿主 displayPath 语义内`);
  }
  const separator = change.scope.indexOf('\0');
  const directory = separator < 0 ? '' : change.scope.slice(0, separator);
  if (scopeMatchesPath(change, directory) !== true) {
    return fail('scope-mismatch', `scope ${change.scope} 与路径 ${change.path} 不一致`);
  }
  // set 合并引导行逐字校验（判据 3：scope 之外的适用句变体＝模板不符＝切分不唯一）。
  if (part.kind === 'set') {
    const expected = GLOBAL_DIRECTORIES.has(directory)
      ? GLOBAL_APPLICABILITY
      : dirApplicability(directory);
    if (part.guidance !== expected) {
      return fail('section-unmatched', 'set 小节合并引导行与 renderer 常量不逐字相符，切分不唯一');
    }
  }
  // 裁剪归因：该片段所在帧的标记声明其被截断（或整帧保守按裁剪处理）。
  if (part.trimmedAll || part.truncatedPaths.includes(part.path)) {
    return fail('trimmed', 'renderer 预算标记声明该文件正文被截断或省略，非完整片段');
  }
  // 唯一性：候选正文内不得出现帧定界（转义形不定界拒绝，走下方还原比对）。
  for (const probe of [FRAME_OPEN, FRAME_CLOSE]) {
    if (part.candidate.includes(probe)) {
      return fail('multi-section', `候选正文含帧定界（${JSON.stringify(probe)}），片段非唯一`);
    }
  }
  // 可逆转义（判据 5）：候选含转义形时先做精确反向替换再比对；还原后仍失配说明原文
  // 可能自带字面转义形，按转义不可证明处理（保守拒绝）。
  const escaped = part.candidate.includes(ESCAPED_CLOSE);
  const content = escaped ? part.candidate.replaceAll(ESCAPED_CLOSE, FRAME_CLOSE) : part.candidate;
  const contentSha1 = createHash('sha1').update(content).digest('hex');
  if (contentSha1 !== change.digest) {
    if (escaped) {
      return fail('escaped', '候选含 renderer 转义形，反向还原后 digest 仍不符（原文可能自带字面转义形），按不可核验处理');
    }
    return fail('digest-mismatch', '提取正文 SHA-1 与结构化 digest 不符（裁剪或正文错配）');
  }
  return {
    ok: true,
    index,
    path: change.path,
    action: change.action,
    contentSha1,
    // designate 模式下非 AGENTS.md 片段照常跑完全部其余判据：标 designatedOnly 供指定
    // 关联面（designatableSegmentPathsOf）取用；trust 模式恒不标（该模式此项判定必已通过）。
    ...(mode === 'designate' && basenameOf(change.path) !== AUTHORIZED_BASENAME ? { designatedOnly: true } : {}),
  };
};

/**
 * 消息级评估共享体（`verifyAgentInstructionsMessage` 与 `designatableSegmentPathsOf` 的唯一
 * 实现；`mode` 语义见 {@link verifySegment}——`'trust'`＝授权资格面，`'designate'`＝指定
 * 例外判定面）。
 *
 * 两个判定面（design §3.2.1「识别与授权资格是两个判定」）：
 * - **识别判定**（`sourceVerified`）：证明「确为宿主指令生产路径的 renderer 消息且正文
 *   可按帧形态解析」——kind/form 正确、changes 在场、正文可切帧、每帧节区可按四种小节头
 *   唯一切分、渲染序带正文小节与结构化带正文变更多寡一致。识别不成立的形态返回
 *   `{ok:false, sourceVerified:false, reason}`；识别成立后返回 `{ok:true, sourceVerified:true}`，
 *   片段的文件身份／digest 失败不改变识别判定。
 * - **片段资格**（`segments[].ok`＋`anyQualified`）：逐片段独立判定，不再做消息级合取。
 *   trust 模式下某片段 ok＝basename 精确为 `AGENTS.md`、宿主语义内位置、scope 一致、
 *   无裁剪、候选唯一、可逆转义还原后 SHA-1 与 digest 精确一致；CLAUDE.md／local／自定义
 *   候选、缺 digest、裁剪等仅该片段不合格（`segments[].reason` 保留原因 token），不拖累
 *   同消息其他片段，也不整类丢弃正文。`anyQualified`＝至少一个片段合格（事件级类别与
 *   行标签据此判定，design §3.2.1 闭集句）；授权闭集本身在引用粒度执行——引用必须携带
 *   片段定位且该片段合格，不合格片段不因同消息存在合格片段而升级。
 * remove 项不需小节对应。
 *
 * 用户明确指定其他文件的例外不在本函数的 trust 面：该例外走「合格可信用户消息的引用
 * 取得延伸授权」机制（ref），本函数不按正文语义猜指定关系。
 * @param {object} input - 输入。
 * @param {unknown} input.source - 事件的 `data.source`（须含 `kind`；changes 从中读）。
 * @param {unknown} [input.blocks] - 消息内容块数组（初始采集侧的 `data.content`）。
 * @param {unknown} [input.text] - 已拼接正文（历史侧 textOf 产物，`\n` 连接各 text 块）；
 *   `blocks` 在场时优先。
 * @returns {{ok: boolean, sourceVerified: boolean, producer: 'agent-instructions',
 *   reason?: string, note?: string,
 *   anyQualified?: boolean, change?: {action: string, scope: string, path: string, digest?: string},
 *   contentSha1?: string,
 *   segments?: {index: number, path: string, action: string, ok: boolean, contentSha1?: string,
 *   designatedOnly?: boolean, reason?: string, note?: string}[]}} 评估结果：识别判定成立
 *   （`ok:true`）时携带逐片段明细、`anyQualified`、首片段的变更与正文哈希；不成立时携带
 *   原因 token、可读说明与已判定的片段明细。
 */
export const evaluateMessage = ({ source, blocks, text, mode = 'trust' } = {}) => {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    return unverified('not-instruction-source', '来源对象缺席，无从核验');
  }
  if (source.kind !== 'agent-instructions') {
    return unverified('not-instruction-source', '来源 kind 非 agent-instructions，不属本核验面');
  }
  if (source.form !== undefined && source.form !== 'instructions') {
    return unverified('unexpected-form', `来源 form 非 instructions（${String(source.form)}），形态未知不猜`);
  }
  const changes = parseChanges(source.changes);
  if (!Array.isArray(source.changes) || changes.length === 0) {
    return unverified('changes-missing', '缺结构化 changes，无法证明正文与文件的对应');
  }
  // 仅 remove（或合成移除）不携带可核验正文；多文件合并不再整条拒绝，逐片段配对核验。
  const contentChanges = changes.filter((change) => change.action === 'set' || change.action === 'replace');
  if (contentChanges.length === 0) {
    return unverified('no-content-change', '消息只含移除类变更，无可核验正文');
  }
  // 正文取形：blocks（初始采集侧）优先，其次 text（历史侧）；缺失即不可核验，不猜。
  let joined = null;
  if (blocks !== undefined && blocks !== null) {
    if (Array.isArray(blocks) !== true) return unverified('body-missing', '内容块非数组，正文不可得');
    const parts = [];
    for (const block of blocks) {
      if (block === null || typeof block !== 'object' || Array.isArray(block)) {
        return unverified('unexpected-block', '内容含非对象块，消息形态未知');
      }
      if (block.type !== 'text') {
        return unverified('unexpected-block', `内容含非 text 块（${String(block.type)}），消息形态未知`);
      }
      if (typeof block.text !== 'string') return unverified('body-missing', 'text 块缺字符串正文');
      if (block.text.length > 0) parts.push(block.text);
    }
    if (parts.length === 0) return unverified('body-missing', '消息无文本块，正文不可得');
    joined = parts.join('\n');
  } else if (typeof text === 'string' && text.length > 0) {
    joined = text;
  } else {
    return unverified('body-missing', '正文缺席，无从按 renderer 格式提取');
  }
  // 帧切分（判据 1）：基线帧与变更批帧可同现，逐帧独立定位小节，跨帧不拼接。
  const frames = parseFrames(joined);
  if (frames === null) return unverified('frame-shape', '正文不符 system-reminder 帧格式');
  const sectionParts = [];
  for (const body of frames) {
    const stripped = stripToSections(body);
    const split = splitFrameSections(stripped.sections);
    if (split.ok !== true) return unverified(split.reason, split.note);
    for (const part of split.parts) {
      const parsed = parseSectionPart(part);
      if (parsed === null) {
        return unverified('section-unmatched', '小节与 renderer 精确前缀模板不符（任一行不逐字相符），切分不唯一');
      }
      sectionParts.push({ ...parsed, trimmedAll: stripped.trimmedAll, truncatedPaths: stripped.truncatedPaths });
    }
  }
  // 配对（判据 6）：渲染序带正文小节 ↔ 结构化顺序带正文变更，逐个配对；remove 项不需
  // 小节对应。多寡不一致即配对不成立（正文含假小节头、变更被省略等都在此暴露）。
  const contentParts = sectionParts.filter((part) => part.kind !== 'removed');
  if (contentParts.length !== contentChanges.length) {
    return unverified('multi-change', `带正文小节 ${contentParts.length} 段与带正文变更 ${contentChanges.length} 项不一致，渲染序配对不成立`);
  }
  // 逐片段核验（判据 7）：片段各自独立判定，明细全量保留供观测；不再做消息级合取——
  // anyQualified 供事件级类别/行标签（design §3.2.1 闭集句），引用粒度资格由登记面按
  // segments 取用（不合格片段不升级、不拖累同消息合格片段）。
  const segments = [];
  for (let index = 0; index < contentParts.length; index += 1) {
    const segment = verifySegment(contentParts[index], contentChanges[index], index, mode);
    segments.push(segment);
  }
  return {
    ok: true,
    sourceVerified: true,
    producer: 'agent-instructions',
    anyQualified: segments.some((segment) => segment.ok === true),
    change: contentChanges[0],
    contentSha1: segments[0].contentSha1,
    segments,
  };
};

/**
 * 逐片段核验一条 agent-instructions 消息（两侧共享的唯一判据；mode 'trust'——授权资格面）。
 *
 * 识别判定（`sourceVerified`）成立的条件：kind 为 `agent-instructions`（form 如在场须为
 * `instructions`）；结构化 changes 含至少一条携带正文动作（set/replace）；正文可整体切分为
 * renderer 帧形；每帧节区可按四种小节头唯一切分且各段与精确前缀模板逐字相符；渲染序带正文
 * 小节与结构化顺序带正文变更多寡一致、逐个配对成立。片段资格（`segments[].ok`）逐片段独立：
 * 该片段通过 path（basename 精确为 `AGENTS.md`、宿主语义内位置、scope 一致）、无裁剪、
 * 候选唯一、可逆转义还原后 SHA-1 与 digest 精确一致的核验才合格；`anyQualified`＝至少一个
 * 片段合格。`CLAUDE.md`、`AGENTS.local.md`、自定义候选、缺 digest、切分不唯一、裁剪、转义
 * 不可证明等形态按片段不合格处理，不整类授权也不整体丢弃正文；识别成立而片段全不合格的
 * 消息保持 `sourceVerified:true`＋事件类别 unknown 的可区分形态（design §3.2.1）。
 *
 * 用户明确指定其他文件的例外不在此判定：该例外走「合格可信用户消息的引用取得延伸授权」
 * 机制（ref），本函数不按正文语义猜指定关系。
 * @param {object} input - 输入（`source`／`blocks`／`text`，见 {@link evaluateMessage}）。
 * @returns {ReturnType<typeof evaluateMessage>} 评估结果（见 {@link evaluateMessage}）。
 */
export function verifyAgentInstructionsMessage(input) {
  return evaluateMessage(input);
}

/**
 * 可指定片段路径清单（design §3.2.1 designated 第四件事）：按 `'designate'` 模式跑同一条
 * 逐片段核验（只跳过 AGENTS.md basename 判定，其余判据逐项照常），返回通过的**非 AGENTS.md**
 * 片段 originPath——这些片段**只差文件名**，可经「合格可信用户消息明确指定文件」的
 * designated 关联取得授权闭集资格（片段 originPath 须与 localRef 指向的路径同一，
 * 由 record_authorization_basis 程序核对）。按片段独立判定：识别判定不成立（形态不符、
 * 帧不可解析、配对不成立——消息结构不可解析）＝无可指定片段，返回空数组；个别片段在
 * designate 模式下未通过（缺 digest、裁剪、digest 不符等）仅该片段不可指定，不拖累同
 * 消息其他片段，也不整条放宽。初始采集与历史通道两侧共用本面（正文按未脱敏原文判定——
 * 判定面在封存阶段消费原文，design §3.2.4；经脱敏改写的正文 digest 必不符，清单为空）。
 * @param {object} input - 输入（同 {@link verifyAgentInstructionsMessage}：`source`／`blocks`／`text`）。
 * @returns {string[]} 可指定片段的 originPath 清单（无可指定片段为空数组）。
 */
export function designatableSegmentPathsOf(input) {
  const result = evaluateMessage({ ...input, mode: 'designate' });
  if (result.ok !== true || Array.isArray(result.segments) !== true) return [];
  return result.segments
    .filter((segment) => segment.ok === true && segment.designatedOnly === true && typeof segment.path === 'string')
    .map((segment) => segment.path);
}
