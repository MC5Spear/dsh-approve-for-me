/**
 * 回归测试：设置界面 DOM dump 留档（夹具 test/fixtures/settings-dom-dump.txt）。
 *
 * 条目判定以真实实例实测为准（requirements §6.1；实测口径 design §10.3）；
 * 可用性判据是本包详情页的页面 DOM 与计算样式（注入表命中不算）。
 * 本测试把采集的 dump 变成常驻断言：结构判据（requirements §6.1）的回归（重置按钮回潮、覆盖组丢失、
 * 保存按钮启用状态失守、卡片外壳回潮、帮助折叠回潮、失效令牌混入）与毫秒换算读数
 * （读数行丢失、生效值与控件值脱钩、样式漂移）都在这里先红。
 * 结构断言抓不到取值整片为空——字段取值逐项等于生效值的核对在此常驻
 * （decode 失败→snapshot.value 空→每个控件值不匹配→红）。
 *
 * 能失败性：①正向对照——匹配器能命中已知在场字段；②反例——表单不该出现的字段
 * （如「系统提示词」，从未是 config schema 字段）必须不命中；③变异验证——临时篡改
 * dump 文件内容（如 disabled=`true`→`false`、恰好 3 组→2 组）对应断言变红，还原后复绿。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeConfig } from '../lib/config.js';
import { checkModeHelpFacts } from './helpers/mode-copy-facts.mjs';

const DUMP_PATH = join(import.meta.dirname, 'fixtures', 'settings-dom-dump.txt');
const dump = readFileSync(DUMP_PATH, 'utf8');

/** 字段级匹配器：按行精确匹配标签行（与采集时 innerText 行结构一致）。 */
function hasLine(label) {
  return dump.split('\n').some((line) => line.trim() === label);
}

/** 取「标签行 → 已单独设置/恢复默认」的邻接读数（覆盖组紧跟标签行与说明按钮，§1 逐字文本）。 */
function hasOverrideNear(label, maxDistance = 3) {
  const lines = dump.split('\n').map((l) => l.trim());
  const idx = lines.indexOf(label);
  if (idx === -1) return false;
  return lines.slice(idx + 1, idx + 1 + maxDistance).includes('已单独设置') && lines.slice(idx + 1, idx + 1 + maxDistance).includes('恢复默认');
}

test('dump 留档存在且含页面身份与采集元数据', () => {
  assert.ok(dump.length > 1500, 'dump 过短，疑似截断或误删');
  assert.match(dump, /data-plugin-detail="dsh-approve-for-me"/u, '页面身份应为 bundle 级 data-plugin-detail');
  assert.match(dump, /CSS 收窄扫描（scoped 段，只读本包注入的 `style\[data-plugin-css="dsh-approve-for-me"\]`）并入同一脚本/u, 'CSS 收窄扫描并入主取证脚本（scoped 段）');
  assert.match(dump, /style\[data-plugin-css="dsh-approve-for-me"\]/u, '扫描口径应收窄到本包注入样式');
  // 来源可追性：夹具必须交代自己是怎么来的。采集工具链随仓发布（tools/browser-shot.mjs 驱动、
  // tools/build-dom-dump.mjs 汇编），档里点名；采集步骤脚本属开发期工件、不随仓发布。
  assert.match(dump, /采集工具链随仓发布（`tools\/browser-shot\.mjs` 驱动取证、`tools\/build-dom-dump\.mjs` 汇编成档）/u, '夹具须声明采集来源口径');
});

/** §1 的逐字页面文本（```text 围栏内）——零命中断言只针对页面本体，不扫元数据。 */
const pageText = (() => {
  // 行尾容忍：仓库里存的是 LF，检出时可能被 core.autocrlf 转成 CRLF；围栏解析两种行尾都认。
  // 这类「只在自己机器上绿」的缺陷正是干净检出验证要抓的缺陷形态。
  const match = /```text\r?\n([\s\S]*?)\r?\n```/u.exec(dump);
  return match === null ? '' : match[1].replace(/\r\n/gu, '\n');
})();

test('退役件零命中——重置全部覆盖、当前生效值、分区标题、旧操作区', () => {
  // 反恒真防线：围栏解析失败时 pageText 为空串，零命中断言会恒绿——先证明文本块真的取到了。
  assert.ok(pageText.includes('启用自动审批的权限预设') && pageText.includes('保存'), '§1 逐字文本块缺失或为空（围栏解析失败会让零命中断言恒真）');
  assert.equal(pageText.includes('重置全部覆盖'), false, '「重置全部覆盖」应零命中');
  assert.equal(pageText.includes('当前生效值'), false, '「当前生效值」灰字行应零命中');
  // 退役话术防回潮：页面文本零命中。
  assert.equal(pageText.includes('跟随模型默认'), false, '「跟随模型默认」应零命中（effort.default＝自动选择）');
  assert.equal(pageText.includes('已覆盖'), false, '「已覆盖」应零命中（card.override＝已单独设置）');
  assert.equal(pageText.includes('主模型'), false, '「主模型」用户可见字样应零命中（执行助手模型）');
  assert.equal(pageText.includes('档位'), false, '「档位」用户可见字样应零命中（推理强度）');
  assert.equal(pageText.includes('跳过（不接管）'), false, '旧选项文案「跳过（不接管）」应零命中');
  // 正文里不得出现独立的「触发」「高级」分区标题行（「审查模型」是映射表列头，按类清单判）；本断言防止重新引入。
  assert.equal(hasLine('触发'), false, '分区标题「触发」应退役');
  assert.equal(hasLine('高级'), false, '分区标题「高级」应退役');
  const classLine = dump.split('\n').find((l) => l.trim().startsWith('dsafm_form /'));
  assert.ok(classLine, '找不到类清单行（应以 dsafm_form / 开头）');
  const classTokens = classLine.trim().split(' / ').map((token) => token.split('.')[0]);
  for (const gone of ['dsafm_row', 'dsafm_label', 'dsafm_section', 'dsafm_divider', 'dsafm_actions', 'dsafm_help', 'dsafm_f_help']) {
    assert.equal(classTokens.includes(gone), false, `退役类残留于类清单：${gone}`);
  }
});

test('逐项等价：表单字段集与 config schema 的 UI 字段集一致（55 字段，竖排无分区）', () => {
  const fields = [
    '启用自动审批的权限预设',
    '无法识别权限预设时',
    '逐条记录预设不匹配的审批',
    '默认审查模型',
    '按执行助手的模型选择审查模型',
    '模型并发上限',
    '全局并发上限',
    '单会话并发上限',
    '排队容量',
    '排队等待上限（毫秒）',
    '排队计入审查时限',
    '会话上下文总字节预算',
    '会话上下文单条字节预算',
    '会话上下文取事件条数',
    '会话上下文并入工具结果',
    '可信上下文条数上限',
    '可信上下文字节预算',
    '历史补取分页次数上限',
    '历史补取扫描事件上限',
    '历史补取纳入条数上限',
    '允许审查使用会话历史工具',
    '允许沿用跨轮次任务授权',
    '按工作区的额外取证目录',
    '只读工具单次调用时限',
    '审查工具轮次上限',
    '解释器核对提示',
    '取证工具调用上限',
    '审查模型流次数上限',
    '捕获事件上限',
    '扫描事件上限',
    '捕获字节上限',
    '扫描字节上限',
    '遍历目录上限',
    '文件候选上限',
    '单流输出字节上限',
    '累计输出字节上限',
    '单次工具返回字节上限',
    '累计返回字节上限',
    '单流输入字节上限',
    '累计输入字节上限',
    '插件界面语言',
    '发送给模型的文本语言',
    '自动审查等待上限（毫秒）',
    '审查输出上限（token）',
    '审查期间显示人工审批卡片',
    '人工作答等待上限（毫秒）',
    '人工作答等待起算点',
    '模式',
    '可自动批准的最高权限',
    '无法识别本次操作时',
    '自动审查未允许时',
    '给执行助手的审批通知',
    '通知长度上限（字节）',
    '纳入自动审批的工具',
    '文本拒绝规则（每行一条正则表达式）',
  ];
  const missing = fields.filter((f) => !hasLine(f));
  assert.deepEqual(missing, [], '设置表单丢字段（对照 lib/config.js 的 UI 字段集）');
  assert.ok(hasLine('保存'), '唯一保存按钮缺失');
  // followParent 字段不出现在页面文本：零命中是字段集一致的一部分。
  assert.equal(pageText.includes('无可用审查模型时使用执行助手的模型'), false, 'followParent 字段标签应零命中（design §7.2 55 字段）');
  assert.equal(hasLine('作用范围'), true, '映射表头应含作用范围列（五列结构化规则表）');
  assert.match(dump, /字段壳 `dsafm_field`＝55（七类字段统一外壳，数字字段外套 `\.dsafm_numhost` 承载官方输入组件，design §7\.2\.1）/u, '字段壳应 55 个（七类统一外壳，含会话上下文四键、可信上下文五键、取证与 IO 预算十四键、历史工具与跨轮授权开关、解释器核对提示、额外目录行表）');
  // 三新键的真页在场证据：历史工具默认开、跨轮授权默认关、额外目录行表头与「添加一行」。
  assert.equal(hasLine('允许审查使用会话历史工具'), true, 'evidence.history.enabled 字段应在场');
  assert.equal(hasLine('允许沿用跨轮次任务授权'), true, 'authorization.allowCrossTurn 字段应在场');
  assert.equal(hasLine('按工作区的额外取证目录'), true, 'evidence.local.extraDirectoriesByWorkspace 字段应在场');
  // 列头事实（分段保护，不冻结拼接长子串）：额外目录行表列头在场、表达每条一个路径的
  // 输入形态、且不提分号分隔——「一目录一控件」的字面判据与反例由 client 侧字典测试
  // 承担，这里只钉真页面不回潮分号分隔形态。
  const edirHeaderLines = pageText.split('\n').filter((line) => line.includes('额外目录'));
  assert.ok(edirHeaderLines.length > 0, '额外目录行表列头应在场');
  assert.ok(edirHeaderLines.some((line) => /每条一个/u.test(line)), '列头应表达每条一个路径的输入形态');
  assert.equal(edirHeaderLines.some((line) => /[;；]|分号/u.test(line)), false, '列头不得提分号分隔（一目录一控件）');
  // 跨轮授权帮助事实（分段保护，不冻结拼接长子串）：默认关闭、每轮审批独立判定。
  const crossTurnLines = pageText.split('\n').filter((line) => line.includes('允许沿用跨轮次任务授权'));
  assert.ok(crossTurnLines.length > 0, '跨轮授权字段应在页面文本在场');
  assert.match(crossTurnLines.join('\n'), /默认关闭/u, '帮助应说明默认关闭');
  assert.match(crossTurnLines.join('\n'), /每轮审批独立判定/u, '帮助应说明每轮审批独立判定');
});

test('覆盖组「已单独设置＋恢复默认」与用户层键一一对应', () => {
  assert.match(dump, /恰好 4 组/u, '自绘覆盖组应恰好 4 组（reviewer.model/language.ui/language.agent/reviewer.timeoutMs）');
  // 自绘字段：标签行后 3 行内出现「说明」「已单独设置」与「恢复默认」。
  for (const label of ['默认审查模型', '插件界面语言', '发送给模型的文本语言']) {
    assert.ok(hasOverrideNear(label), `${label} 缺覆盖组`);
  }
  // 数字字段：覆盖组由字段外壳自绘（§1 文本仍逐字可见）。
  // human.timeoutMs 无用户层键（profile 的 human 为空节，300000＝默认值），
  // 覆盖组只剩 reviewer.timeoutMs 一处。
  for (const label of ['自动审查等待上限（毫秒）']) {
    assert.ok(hasOverrideNear(label, 3), `${label} 缺字段外壳自绘的覆盖组`);
  }
  // 未覆盖字段不得误报：无用户层键的字段旁不得出现覆盖组。
  assert.equal(hasOverrideNear('模式'), false, 'mode 无用户层键，不应有覆盖组');
  assert.equal(hasOverrideNear('人工作答等待起算点'), false, 'human.timeoutFrom 无用户层键，不应有覆盖组');
  assert.equal(hasOverrideNear('人工作答等待上限（毫秒）'), false, 'human.timeoutMs 无用户层键（profile 的 human 为空节，300000＝默认值），不应有覆盖组');
});

test('暂存语义：保存按钮三态与「只有保存才写」的行为差异', () => {
  assert.match(dump, /初始（无改动）：保存 disabled=`true`/u, '初始应置灰');
  assert.match(dump, /点 language\.ui「恢复默认」（只暂存）：控件值 `auto`、保存 disabled=`false`、该字段胶囊仍在（覆盖组仍 4 组——用户层键未移除/u, '暂存后应可点且胶囊不撤（拆分显隐）');
  assert.match(dump, /重开页面（不保存）：控件值回到 `zh`、覆盖组仍 4 组、保存 disabled=`true`——暂存丢弃、写库没发生（胶囊全程未离开）/u, '重开读旧值＝没写库');
  assert.match(dump, /再暂存＋点保存：控件值 `auto`、覆盖组 3 组、保存 disabled=`true`——unset 落库、该字段覆盖消失（胶囊此时才撤下）/u, '保存才落库、胶囊随 unset 撤下');
  assert.match(dump, /取证后复原（设回 zh＋保存）：控件值 `zh`、覆盖组 4 组/u, '取证后现场应复原');
});

test('配置区容器无自绘卡片外壳（计算样式）', () => {
  assert.match(dump, /borderStyle=`none`/u, 'border-style 应为 none');
  assert.match(dump, /borderWidth=`0px`/u, '边框宽度应为 0');
  assert.match(dump, /borderRadius=`0px`/u, '圆角应 <12px（实测 0）');
  assert.match(dump, /background=`rgba\(0, 0, 0, 0\)`/u, '不应有成片底色');
});

test('说明入口（§7.2.1）：55 个按钮带可见文字，aria 成对，展开文本承载总开关关键事实', () => {
  assert.match(dump, /说明按钮 55 个（全部位于字段外壳标签行的 `\.dsafm_labelgroup` 内，标签旁）/u, '说明按钮应 55 个（全部经字段外壳标签行）');
  assert.match(dump, /按钮带可见文字「说明／收起说明」（`\.dsafm_helpbtn_text`）/u, '说明按钮应带可见文字');
  assert.match(dump, /`aria-label`＝「字段名：说明」、Enter\/Space 键盘可达/u, '无障碍名格式与键盘可达应在档');
  assert.match(dump, /点击 mode 字段后：aria-expanded=`true`、展开区在场=`true`、同屏展开区数量=1/u, '点击后应展开且仅展开一个');
  // 展开文本按关键事实验证，不逐字冻结普通帮助全文（与 mode-copy-facts 的正反例共用同一检查器）。
  // 夹具承载当前文案：首段必须整体通过事实检查（缺任一关键事实或语义反转即红）；
  // 「等同未安装」旧等价句已退役，现档零命中是当前文案在真页生效的留档证据。
  // 首段自身含内层「」（如「完全不接管」选项标签），捕获锚定结构性后缀「」；开合，不取首个 」。
  const firstPara = /展开文本首段＝「(.+)」；开合不触碰/u.exec(dump)?.[1] ?? '';
  assert.ok(firstPara.length > 0, '展开文本首段应在档（缺失＝帮助折叠回潮）');
  assert.deepEqual(checkModeHelpFacts(firstPara), [], '首段应整体通过事实检查（当前文案在真页生效）');
  assert.equal(firstPara.includes('等同未安装'), false, '退役旧等价句「等同未安装」应零命中');
  const rewordedZh = '开启后由插件接管审批：先做规则筛查，再交模型独立审查。切换为「完全不接管」后，新的升权请求不再由插件接管、按宿主原审批流程处理；已在审查或排队中的请求按开始时的规则走完；已写入委派子会话的审批策略与身份、审查记录和会话模型选择都保留。';
  const rewordedEn = 'When on, the plugin takes over approvals: a rule screen first, then an independent LLM review. Switch to off and new escalation requests are no longer handled by this plugin — they follow the host\'s original approval flow; requests already reviewing or queued finish under the rules in force when they started; approval policies and identities already written to subagent sessions, review records, and session model choices are all kept.';
  assert.deepEqual(checkModeHelpFacts(rewordedZh), [], '真正换措辞的等义中文正例应通过同一事实检查');
  assert.deepEqual(checkModeHelpFacts(rewordedEn), [], '真正换措辞的等义英文正例应通过同一事实检查');
  // 反例（能失败性）：逐项缺事实、反转关闭含义或在途／保留事实反转，任一出现即检查器必须报缺失。
  assert.ok(checkModeHelpFacts('总开关：LLM 审查＝正常接管；切换为关闭档后新的升权请求不再由插件接管、按宿主原审批流程处理，已在审查或排队中的请求按开始时的规则走完，已写入的策略与记录都保留。').includes('on-rule-check'), '缺「规则检查」事实应报缺失');
  assert.ok(checkModeHelpFacts('总开关：规则检查＝正常接管；切换为关闭档后新的升权请求不再由插件接管、按宿主原审批流程处理，已在审查或排队中的请求按开始时的规则走完，已写入的策略与记录都保留。').includes('on-llm-review'), '缺「LLM 审查」事实应报缺失');
  assert.ok(checkModeHelpFacts('总开关：规则检查＋LLM 审查＝正常接管；新的升权请求不再由插件接管、按宿主原审批流程处理，已在审查或排队中的请求按开始时的规则走完，已写入的策略与记录都保留。').includes('off-no-takeover'), '缺「关闭＝新请求不接管」事实应报缺失');
  assert.ok(checkModeHelpFacts('总开关：规则检查＋LLM 审查＝正常接管；切换为关闭档后新的升权请求不再由插件接管、按宿主原审批流程处理，已写入的策略与记录都保留。').includes('off-inflight-continues'), '缺「在途请求走完」事实应报缺失');
  assert.ok(checkModeHelpFacts('总开关：规则检查＋LLM 审查＝正常接管；切换为关闭档后新的升权请求不再由插件接管、按宿主原审批流程处理，已在审查或排队中的请求按开始时的规则走完。').includes('off-policies-persist'), '缺「已写入策略与记录保留」事实应报缺失');
  assert.ok(checkModeHelpFacts('总开关：规则检查＋LLM 审查＝正常接管；切换为关闭档后新的升权请求不再由插件接管、已在审查或排队中的请求按开始时的规则走完，已写入的策略与记录都保留。').includes('host-flow-unaffected'), '缺「宿主原审批流程」事实应报缺失');
  assert.ok(checkModeHelpFacts('关闭后插件仍正常接管审批；开启时规则检查与 LLM 审查照常进行，新的升权请求不再由插件接管，已在审查或排队中的请求按开始时的规则走完，已写入的策略与记录都保留。').includes('off-reversal'), '反转关闭含义（关闭仍接管）应报反转');
  assert.ok(checkModeHelpFacts('When off, the plugin takes over every approval; the host approval flow is affected.').includes('off-reversal'), '英文反转关闭含义应报反转');
  assert.ok(checkModeHelpFacts('总开关：规则检查＋LLM 审查＝正常接管；切换为关闭档后新的升权请求不再由插件接管、已在审查或排队中的请求立即中止，已写入的策略与记录都保留。').includes('off-inflight-reversal'), '关态中止在途请求应报反转');
  assert.ok(checkModeHelpFacts('总开关：规则检查＋LLM 审查＝正常接管；切换为关闭档后新的升权请求不再由插件接管、已在审查或排队中的请求按开始时的规则走完，已写入的审批策略被撤销。').includes('off-persist-reversal'), '关态撤销已写入策略应报反转');
  assert.match(dump, /开合不触碰草稿\/保存计划（纯展示状态）/u, '开合纯展示语义应在档');
  // §1 逐字文本：每个字段名行后紧跟「说明」按钮文字（55 处＝55 字段）。
  assert.equal((pageText.split('\n').filter((l) => l.trim() === '说明').length), 55, '§1 中「说明」按钮文字应恰 55 处');
});

test('交付 CSS 串失效令牌零命中（收窄到本包 style 元素）；长度与规则数对账实算', () => {
  assert.match(dump, /`--dsw-alias-state-warning-primary`×0、`--dsw-alias-label-error`×0、`--dsw-alias-bg-layer-4`×0/u, '三个失效令牌应零命中');
  // 数字不自证：夹具声称的字符数与规则数必须与 client.js CSS 块实算一致——
  // 同一口径＝取 `const CSS = [...]` 数组、`join("")` 后的注入串长度与数组元素数（含 @media 整条计 1）。
  const clientSource = readFileSync(join(import.meta.dirname, '..', 'client.js'), 'utf8');
  const cssAt = clientSource.indexOf('const CSS = [');
  assert.ok(cssAt !== -1, 'client.js 应有 CSS 数组');
  const cssEnd = clientSource.indexOf('].join("")', cssAt);
  assert.ok(cssEnd !== -1, 'CSS 数组应 join 为注入串');
  const cssRules = new Function(`return ${clientSource.slice(cssAt + 'const CSS = '.length, cssEnd + 1)}`)();
  const cssLength = cssRules.join('').length;
  const claimed = new RegExp(`本包注入样式 (\\d+) 字符（(\\d+) 条规则）`).exec(dump);
  assert.ok(claimed !== null, 'fixture 应声明注入样式字符数与规则数');
  assert.equal(Number(claimed[1]), cssLength, `fixture 字符数应与实算一致（实算 ${cssLength}）`);
  assert.equal(Number(claimed[2]), cssRules.length, `fixture 规则数应与实算一致（实算 ${cssRules.length}）`);
  assert.match(dump, /\.dsafm_form\{display:flex;flex-direction:column;/u, '外壳规则应无边框/圆角/底色');
  assert.match(dump, /\.dsafm_save\{[^}]*border-radius:8px;padding:5px 14px;/u, '保存按钮应取官方规格');
  assert.match(dump, /\.dsafm_helpbtn\{[^}]*min-width:24px;min-height:24px;/u, '说明按钮应为 24×24 最小命中区（文字按钮，design §7.2.1）');
  assert.match(dump, /\.dsafm_input\{[^}]*height:34px;padding:0 12px;border:\.5px solid var\(--dsw-alias-border-l4\);border-radius:8px;/u, '输入应取官方规格');
  // 数字字段承载规则（design §7.2.1）：两条 numhost 规则原文在档，且在实算注入串中原样在场（档案↔源码双向对账）；
  // 旧分隔线选择器组与 .dsafm_f_help 规则在档与实算串双零命中；字段间分隔线统一 .dsafm_field + .dsafm_field 在场。
  assert.match(dump, /\.dsafm_numhost > div\{padding:0\}/u, 'numhost 承载规则一（归零官方根内边距）应在档');
  assert.match(dump, /\.dsafm_numhost > div > div:first-child\{display:none\}/u, 'numhost 承载规则二（收起官方空标签行）应在档');
  assert.ok(cssRules.join('').includes('.dsafm_numhost > div{padding:0}'), '承载规则一应在实算注入串中');
  assert.ok(cssRules.join('').includes('.dsafm_numhost > div > div:first-child{display:none}'), '承载规则二应在实算注入串中');
  assert.equal(cssRules.join('').includes('dsafm_f_help'), false, '退役类 dsafm_f_help 在实算注入串中应零命中');
  assert.equal(dump.includes('.dsafm_f_sec + div:not(.dsafm_field)'), false, '旧分隔线选择器一在档应零命中');
  assert.equal(dump.includes('.dsafm_f_help + div:not(.dsafm_field)'), false, '旧分隔线选择器二在档应零命中');
  assert.match(dump, /\.dsafm_field \+ \.dsafm_field\{border-top:\.5px solid var\(--dsw-alias-border-l2\)\}/u, '字段间分隔线统一为 .dsafm_field + .dsafm_field（应在档）');
  assert.ok(cssRules.join('').includes('.dsafm_field + .dsafm_field{border-top:.5px solid var(--dsw-alias-border-l2)}'), '统一分隔线规则应在实算注入串中');
});

test('控件清单：生效值就在控件里，id 挂在控件上', () => {
  for (const row of [
    '| 2 | select | select-one | approve-for-me-ctl-reviewer-model | zai/glm-5.3-flash |',
    '| 4 | input | text | approve-for-me-ctl-concurrency-max | 2 |',
    '| 5 | input | text | approve-for-me-ctl-concurrency-perSession | 1 |',
    '| 6 | input | text | approve-for-me-ctl-concurrency-queueMax | 8 |',
    '| 7 | input | text | approve-for-me-ctl-concurrency-queueTimeoutMs | 30000 |',
    '| 8 | select | select-one | approve-for-me-ctl-concurrency-queueCountsTowardReview | false |',
    // 会话上下文四键（design §3.6）：默认值经宿主设置快照进入控件——显示空串即「非 volatile 键
    // 不进快照」缺陷回潮（volatileForm 只承载 volatile 字段）。
    '| 9 | input | text | approve-for-me-ctl-context-maxTranscriptBytes | 24576 |',
    '| 10 | input | text | approve-for-me-ctl-context-maxEntryBytes | 4096 |',
    '| 11 | input | text | approve-for-me-ctl-context-maxEntries | 40 |',
    '| 12 | select | select-one | approve-for-me-ctl-context-includeToolResults | true |',
    // 可信上下文与历史补取五键（design §3.2.2）：volatile 化同一直测。
    '| 13 | input | text | approve-for-me-ctl-context-trustedMaxEntries | 20 |',
    '| 14 | input | text | approve-for-me-ctl-context-trustedMaxBytes | 8192 |',
    '| 15 | input | text | approve-for-me-ctl-context-backfillMaxCalls | 4 |',
    '| 16 | input | text | approve-for-me-ctl-context-backfillMaxScanEvents | 2000 |',
    '| 17 | input | text | approve-for-me-ctl-context-backfillMaxEntries | 40 |',
    // 历史工具默认开、跨轮授权默认关（design §6.1）：volatile 化进快照的同一直测。
    '| 18 | select | select-one | approve-for-me-ctl-evidence-history-enabled | true |',
    '| 19 | select | select-one | approve-for-me-ctl-authorization-allowCrossTurn | false |',
    // 取证与 IO 预算十四键（design §3.6）：抽样钉住首尾行，全量对账由 CTL_PATHS 逐行核。
    '| 20 | input | text | approve-for-me-ctl-evidence-maxToolCalls | 64 |',
    '| 22 | input | text | approve-for-me-ctl-evidence-maxCapturedEvents | 100000 |',
    '| 23 | input | text | approve-for-me-ctl-evidence-maxScannedEvents | 200000 |',
    '| 33 | input | text | approve-for-me-ctl-evidence-maxCumulativeModelInputBytes | 4194304 |',
    '| 34 | select | select-one | approve-for-me-ctl-language-ui | zh |',
    '| 35 | select | select-one | approve-for-me-ctl-language-agent | en |',
    '| 36 | input | text | approve-for-me-ctl-reviewer-timeoutMs | 90000 |',
    '| 38 | input | text | approve-for-me-ctl-reviewer-toolTimeoutMs | 5000 |',
    '| 39 | input | text | approve-for-me-ctl-reviewer-maxToolSteps | 6 |',
    // 解释器核对提示（design §3.8.1）：volatile 布尔经宿主设置快照进控件，缺省 true。
    '| 40 | select | select-one | approve-for-me-ctl-reviewer-interpreterHints | true |',
    '| 42 | input | text | approve-for-me-ctl-human-timeoutMs | 300000 |',
    '| 44 | select | select-one | approve-for-me-ctl-mode | rules |',
  ]) {
    assert.ok(dump.includes(row), `控件表缺行：${row}`);
  }
  assert.match(dump, /接管预设为多选 picker（button \+ aria-expanded），不计入本表/u, 'picker 不应计入 input 清单');
  assert.equal(dump.includes('reviewer-followParent'), false, 'followParent 控件行不在 55 字段清单');
  // 额外目录行表空态无输入控件：行表只在有行时生成输入，空表＝「添加一行」按钮。
  assert.match(pageText, /添加一行/u, '额外目录行表应带「添加一行」入口');
});

// ── 取值逐项等于生效值（结构断言抓不到整片为空） ─────────────────────────────
// 夹具＝真实部署的 profile patch 的 approve-for-me 用户层逐字（宿主 profile 目录下部署侧的 cordis.patch.yml）。
const REAL_PROFILE = {
  reviewer: { model: { model: 'zai/glm-5.3-flash', effort: 'high' }, timeoutMs: 90000 },
  language: { ui: 'zh', agent: 'en' },
};
/** 控件 id 尾段 → 生效值路径（与 client.js 的 ctl id 命名一一对应；followParent 字段不在 55 字段清单）。 */
const CTL_PATHS = {
  'trigger-unknown': 'trigger.unknown',
  'trigger-auditEverySkip': 'trigger.auditEverySkip',
  'reviewer-model': 'reviewer.model',
  'reviewer-interpreterHints': 'reviewer.interpreterHints',
  'concurrency-max': 'concurrency.max',
  'concurrency-perSession': 'concurrency.perSession',
  'concurrency-queueMax': 'concurrency.queueMax',
  'concurrency-queueTimeoutMs': 'concurrency.queueTimeoutMs',
  'concurrency-queueCountsTowardReview': 'concurrency.queueCountsTowardReview',
  'context-maxTranscriptBytes': 'context.maxTranscriptBytes',
  'context-maxEntryBytes': 'context.maxEntryBytes',
  'context-maxEntries': 'context.maxEntries',
  'context-includeToolResults': 'context.includeToolResults',
  'context-trustedMaxEntries': 'context.trustedMaxEntries',
  'context-trustedMaxBytes': 'context.trustedMaxBytes',
  'context-backfillMaxCalls': 'context.backfillMaxCalls',
  'context-backfillMaxScanEvents': 'context.backfillMaxScanEvents',
  'context-backfillMaxEntries': 'context.backfillMaxEntries',
  'evidence-history-enabled': 'evidence.history.enabled',
  'authorization-allowCrossTurn': 'authorization.allowCrossTurn',
  'evidence-maxToolCalls': 'evidence.maxToolCalls',
  'evidence-maxModelCalls': 'evidence.maxModelCalls',
  'evidence-maxCapturedEvents': 'evidence.maxCapturedEvents',
  'evidence-maxScannedEvents': 'evidence.maxScannedEvents',
  'evidence-maxCapturedBytes': 'evidence.maxCapturedBytes',
  'evidence-maxScannedBytes': 'evidence.maxScannedBytes',
  'evidence-maxDirectories': 'evidence.maxDirectories',
  'evidence-maxFileCandidates': 'evidence.maxFileCandidates',
  'evidence-maxModelOutputBytes': 'evidence.maxModelOutputBytes',
  'evidence-maxCumulativeModelOutputBytes': 'evidence.maxCumulativeModelOutputBytes',
  'evidence-maxResultBytes': 'evidence.maxResultBytes',
  'evidence-maxReturnedBytes': 'evidence.maxReturnedBytes',
  'evidence-maxModelInputBytes': 'evidence.maxModelInputBytes',
  'evidence-maxCumulativeModelInputBytes': 'evidence.maxCumulativeModelInputBytes',
  'language-ui': 'language.ui',
  'language-agent': 'language.agent',
  'reviewer-timeoutMs': 'reviewer.timeoutMs',
  'reviewer-maxTokens': 'reviewer.maxTokens',
  'reviewer-toolTimeoutMs': 'reviewer.toolTimeoutMs',
  'reviewer-maxToolSteps': 'reviewer.maxToolSteps',
  'ui-humanCardDuringReview': 'ui.humanCardDuringReview',
  'human-timeoutMs': 'human.timeoutMs',
  'human-timeoutFrom': 'human.timeoutFrom',
  mode: 'mode',
  allowEscalationTo: 'allowEscalationTo',
  unknownSubject: 'unknownSubject',
  fallback: 'fallback',
  'ui-inject': 'ui.inject',
  'ui-injectMaxBytes': 'ui.injectMaxBytes',
  tools: 'tools',
  denyPatterns: 'denyPatterns',
};

test('控件取值逐项等于生效值（profile 用户层＋默认合并的产物）', () => {
  const effective = normalizeConfig(REAL_PROFILE);
  const at = (path) => path.split('.').reduce((node, key) => node?.[key], effective);
  const rows = [...dump.matchAll(/^\| \d+ \| (\w+) \| [\w-]+ \| approve-for-me-ctl-([\w.-]+) \| (.+) \|$/gmu)];
  // 反恒真防线：先证明控件表真的解析到了行（恰 51 行带 id 控件＝52 控件减 1 个无 id 的 effort 子选择器，
  // followParent 字段不在 55 字段清单；丢行会让后续对账漏项，行数不等即红）。
  assert.equal(rows.length, 51, `控件表解析行数应为 51（实得 ${rows.length}），围栏或表头漂移会让后续断言漏项`);
  for (const [, tag, suffix, cell] of rows) {
    const path = CTL_PATHS[suffix];
    assert.ok(path, `未知控件 id：${suffix}（CTL_PATHS 需同步 client.js 的字段集合）`);
    let expected = at(path);
    if (/^on（checked=(true|false)）$/u.test(cell)) {
      // checkbox 档案行显示 on，实际两态由 checked 布尔承载：与生效值逐项对账，两态都核。
      assert.equal(cell.includes(`checked=${String(expected)}`), true, `${suffix} 取值应等于生效值 ${expected}`);
      continue;
    }
    if (tag === 'textarea') {
      // 名单类字段：数组按行渲染，空数组显示（空）。
      const cellText = cell === '（空）' ? '' : cell;
      assert.equal(cellText, Array.isArray(expected) ? expected.join('\n') : String(expected), `${suffix} 取值应等于生效值`);
      continue;
    }
    // select：reviewer-model 的生效值是 { model, effort } 对象，控件显示 model 串。
    if (typeof expected === 'object' && expected !== null) expected = expected.model;
    assert.equal(cell, String(expected), `${suffix}（${path}）取值应等于生效值 ${JSON.stringify(expected)}，实得 ${cell}`);
  }
});

test('失败登录计数未读时如实留档', () => {
  assert.match(dump, /采集前 `BadPasswordAttempts=未读`，采集后 `=未读`（计数实参未提供，如实留档未读；/u, '失败登录计数应留档（采集实参未提供时按未读留档，不编造数值）');
});

test('毫秒字段换算读数常驻（生效值＝控件值、样式与分隔线恢复）', () => {
  // 读数行恰四行（四个 ms 字段各一行），生效值读数＝毫秒控件值换算（queueTimeout 30000→30 秒（默认值）、
  // reviewer 90000→90 秒（用户层键）、toolTimeout 5000→5 秒（默认值）、human 300000→300 秒（默认值））。
  assert.match(dump, /读数行 4 行（每个 ms 字段各一行——排队等待上限、自动审查等待、只读工具单次调用时限、人工作答等待；字节\/令牌字段不做换算）/u, '读数行应恰 4 行');
  for (const row of [
    '`approve-for-me-sec-concurrency-queueTimeoutMs`：`生效：30 秒 · 草稿：30 秒`（生效＝`生效：30 秒`、草稿＝`草稿：30 秒`、draftInvalid=false）',
    '`approve-for-me-sec-reviewer-timeoutMs`：`生效：90 秒 · 草稿：90 秒`（生效＝`生效：90 秒`、草稿＝`草稿：90 秒`、draftInvalid=false）',
    '`approve-for-me-sec-reviewer-toolTimeoutMs`：`生效：5 秒 · 草稿：5 秒`（生效＝`生效：5 秒`、草稿＝`草稿：5 秒`、draftInvalid=false）',
    '`approve-for-me-sec-human-timeoutMs`：`生效：300 秒 · 草稿：300 秒`（生效＝`生效：300 秒`、草稿＝`草稿：300 秒`、draftInvalid=false）',
  ]) {
    assert.ok(dump.includes(row), `换算读数行缺失或漂移：${row}`);
  }
  // 行样式与官方 .hint 同规格：12px／二级色（浅色对比度 5.8，取值与依据见 design §7.2.1）；负 margin 抵 numhost 与读数行之间的外壳 gap（贴住官方校验文案行）。
  // 现行结构（design §7.2.1）：外壳 gap＝6px，负边距定值按真页实测同步（-6px）。
  assert.match(dump, /fontSize=`12px`、color=`rgb\(97, 102, 107\)`、marginTop=`-6px`/u, '读数行应为 12px 二级色＋-6px 负边距（贴住官方校验文案行）');
  // 现行结构（design §7.2.1）：数字字段进字段外壳后，收起态秒数行是字段外壳最后一个子节点（壳内无后继），
  // 采集口径按 design 语义解析「下一个有意义元素」＝下一字段的 `.dsafm_field`；字段间分隔线统一
  // .dsafm_field + .dsafm_field（规则原文在档见 §6，client.test 静态断言同锚）。本档按现行夹具
  // 实际承载的样式值逐字段精确断言。
  // 四条各锚定一个 ms 字段：行样式（12px／二级色／-6px 负边距）与「解析后继＝下一字段外壳」事实全套锁定，防整行漂移。
  for (const secId of ['concurrency-queueTimeoutMs', 'reviewer-timeoutMs', 'reviewer-toolTimeoutMs', 'human-timeoutMs']) {
    assert.match(
      dump,
      new RegExp('`approve-for-me-sec-' + secId + '`：[^\\n]*fontSize=`12px`、color=`rgb\\(97, 102, 107\\)`、marginTop=`-6px`；后继节点 class=`dsafm_field`', 'u'),
      secId + ' 秒数行样式与后继（下一字段外壳）应逐字在档（12px 二级色、-6px 负边距、壳内无后继解析到下一 .dsafm_field）',
    );
  }
  assert.match(dump, /实时行为（键入即换算、占位、非法、保存重开、en 档单位）的验证不在本档范围/u, '实时行为边界声明应在档');
});

test('反恒真对照：匹配器能命中（正向）、表单无幽灵字段（反向）', () => {
  // 正向对照：同一匹配器命中确定在场的行——证明匹配器本身没有恒真/恒假。
  assert.ok(hasLine('启用自动审批的权限预设'), '正向对照失败：匹配器连在场字段都找不到');
  // 反向：这些从未是 config 字段，出现在表单上反而说明漂移。
  assert.equal(hasLine('系统提示词'), false, '「系统提示词」不是 config 字段，表单出现即为漂移');
  assert.equal(dump.includes('Tooltip'), false, '设置界面不得出现 Tooltip（帮助走内联展开）');
});
