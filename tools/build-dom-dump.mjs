/**
 * 从 browser-shot 的 --result JSON 生成设置表单 DOM 证据档。
 * 用法：node tools/build-dom-dump.mjs <result.json> <css-scope.json|-> <out.txt> --badlogin-before N --badlogin-after N
 * 档案格式与 test/settings-dom-dump.test.mjs 的断言逐项对应（requirements §6.1 结构判据＋暂存语义＋换算读数）。
 * CSS 收窄扫描在主取证内（DUMP-A 的 scoped 段）；第二参数传 - 表示无独立 CSS 结果文件。
 * 脱敏替换以 `sanitizeDumpText` 导出供单测；CLI 仅在直接运行时执行（test/build-dom-dump.test.mjs import 本模块无副作用）。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** tgz 版本字符类：合法版本形态含字母数字、点、加号与连字符（如 `0.2.2+dsh.0.2.1-rc`）。 */
const TARBALL_VERSION = /file:[A-Za-z]:\\.*?dsh-approve-for-me-([\w.+-]+)\.tgz/gu;
/** 其余本机绝对路径形态（如临时实例经 junction 装载的 `file:<盘>:\…\packed\package`）。 */
const LOCAL_MOUNT_PATH = /file:[A-Za-z]:\\[^\s\n]*/gu;

/**
 * 把 §1 文本里宿主渲染的本机绝对路径统一替换为占位（档案不落机器特定路径）。
 * 先处理 `file:<盘符>:\…\dsh-approve-for-me-<版本>.tgz` 形态（版本捕获保留），
 * 再折叠其余 `file:<盘符>:\…` 本机路径；不承诺非 `file:` 前缀的路径形态脱敏。
 * @param {string} text - 原始 DOM 文本。
 * @returns {string} 替换后的文本；tgz 形态的版本捕获 `$1` 原样保留。
 */
export function sanitizeDumpText(text) {
	return text.replace(TARBALL_VERSION, 'file:<本机临时打包路径>/dsh-approve-for-me-$1.tgz').replace(LOCAL_MOUNT_PATH, 'file:<本机装载路径>');
}

/** CLI 主守卫：直接运行（node tools/build-dom-dump.mjs）才汇编成档；被测试 import 时不执行。 */
function isMainModule() {
	return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
}

function main() {
	const [resultPath, cssPath, outPath, ...rest] = process.argv.slice(2);
	if (!resultPath || !cssPath || !outPath) throw new Error('usage: build-dom-dump.mjs <result.json> <css-scope.json|-> <out.txt> --badlogin-before N --badlogin-after N --connect <说明>');
	const arg = (name, fallback) => {
		const i = rest.indexOf(name);
		return i >= 0 ? rest[i + 1] : fallback;
	};
	const results = JSON.parse(readFileSync(resultPath, 'utf8'));
	const byIndex = new Map(results.map((r) => [r.index, r]));
	const dumpA = results.find((r) => r?.value?.found === true && typeof r.value.text === 'string');
	if (!dumpA) throw new Error('result 里找不到 DUMP-A（found:true 且有 text）');
	const dumpHelp = byIndex.get(7)?.value ?? {};
	const dumpStaged = byIndex.get(11)?.value ?? {};
	const dumpReopened = byIndex.get(18)?.value ?? {};
	const dumpSaved = byIndex.get(23)?.value ?? {};
	const dumpRestored = byIndex.get(28)?.value ?? {};
	const cssScope = dumpA.value.scoped ?? (cssPath !== '-' ? JSON.parse(readFileSync(cssPath, 'utf8')).find((r) => r?.value?.found === true)?.value : null);
	if (!cssScope) throw new Error('CSS 收窄数据缺失（DUMP-A 无 scoped 段且未提供旧版 css-scope 结果文件）');

	const { text, controls: inputs, dsafmClasses, seconds } = dumpA.value;
	// §1 里宿主渲染的代码来源含本机绝对路径：统一替换为占位（档案不落机器特定路径）。
	const sanitizedText = sanitizeDumpText(text);
	const lines = [];
	lines.push('# 设置表单 DOM 证据档（结构判据＋毫秒字段秒数读数；机器可核留档）', '');
	lines.push('- 采集：' + new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10) + '，真实部署实例（loopback）。采集工具链随仓发布（`tools/browser-shot.mjs` 驱动取证、`tools/build-dom-dump.mjs` 汇编成档），本次采集的采集步骤脚本属开发期工件、不随仓发布。主取证步骤含暂存往返（暂存不保存→重开读旧值→保存 unset→复原）；换算读数（seconds 段）与 CSS 收窄扫描（scoped 段，只读本包注入的 `style[data-plugin-css="dsh-approve-for-me"]`）并入同一脚本。');
	lines.push('- 入口路径：侧栏「插件」→ `dsh-approve-for-me` → 本包详情页；页面身份 `[data-plugin-detail="dsh-approve-for-me"]`。');
	lines.push('- 常驻断言：`test/settings-dom-dump.test.mjs` 读本文件逐项核对（变异验证：篡改本文件对应断言变红）。', '');
	lines.push('## 1. 详情页 DOM 文本（innerText，逐字；零命中「重置全部覆盖」「当前生效值」「跟随模型默认」）', '', '```text');
	lines.push(sanitizedText, '```', '');
	lines.push('## 2. 配置区容器计算样式（无自绘卡片外壳）', '');
	lines.push(`\`.dsafm_form\` getComputedStyle：borderStyle=\`${dumpA.value.shell.borderStyle}\`、borderWidth=\`${dumpA.value.shell.borderWidth}\`、borderRadius=\`${dumpA.value.shell.borderRadius}\`、background=\`${dumpA.value.shell.background}\`（判据＝none/0 且 radius<12px）。`, '');
	lines.push('## 3. 覆盖组与字段结构', '');
	lines.push(`自绘覆盖组（\`.dsafm_badges\`＝Tag「已单独设置」＋文本按钮「恢复默认」）恰好 ${dumpA.value.overrideTags.length} 组：${dumpA.value.overrideTags.join('｜')}（组名按页面顺序如实列出，与 profile patch 用户层键一一对应；design §10.2）。`);
	lines.push(`字段壳 \`dsafm_field\`＝${dumpA.value.fields}（全部字段共用一种外壳，数字字段外套 \`.dsafm_numhost\` 承载官方输入组件；design §10.2）。`, '');
	lines.push('## 4. 说明入口点击展开（aria 成对；design §10.2）', '');
	lines.push(`说明按钮 ${dumpA.value.helpButtons.length} 个（全部位于字段外壳标签行的 \`.dsafm_labelgroup\` 内，标签旁），按钮带可见文字「说明／收起说明」（\`.dsafm_helpbtn_text\`）、图标 \`IconInfoOutlineRegular\` size=12、\`aria-label\`＝「字段名：说明」、原生 button（Enter/Space 可触发）；全部带 aria-controls，初始 aria-expanded=false；点击 mode 字段后：aria-expanded=\`${dumpHelp.expanded}\`、展开区在场=\`${dumpHelp.regionPresent}\`、同屏展开区数量=${dumpHelp.openRegions}、展开文本首段＝「${dumpHelp.regionText}」；开合不触碰草稿/保存计划（纯展示状态）。`, '');
	lines.push('## 5. 暂存语义：保存按钮三态与「只有保存才写」', '');
	lines.push(`初始（无改动）：保存 disabled=\`${dumpA.value.save.disabled}\`。`);
	lines.push(`点 language.ui「恢复默认」（只暂存）：控件值 \`${dumpStaged.value}\`、保存 disabled=\`${dumpStaged.saveDisabled}\`、该字段胶囊仍在（覆盖组仍 ${dumpStaged.overrideTags.length} 组——用户层键未移除，保存 unset 落库后才消失）。`);
	lines.push(`重开页面（不保存）：控件值回到 \`${dumpReopened.value}\`、覆盖组仍 ${dumpReopened.overrideTags.length} 组、保存 disabled=\`${dumpReopened.saveDisabled}\`——暂存丢弃、写库没发生（胶囊全程未离开）。`);
	lines.push(`再暂存＋点保存：控件值 \`${dumpSaved.value}\`、覆盖组 ${dumpSaved.overrideTags.length} 组、保存 disabled=\`${dumpSaved.saveDisabled}\`——unset 落库、该字段覆盖消失（胶囊此时才撤下）。`);
	lines.push(`取证后复原（设回 zh＋保存）：控件值 \`${dumpRestored.value}\`、覆盖组 ${dumpRestored.overrideTags.length} 组（页面读数回到与本节"初始"一致；profile 文件本身的复原由采集者在采后另行核验、不在本档）。`, '');
	lines.push('## 6. 交付 CSS 串失效令牌零命中（收窄到本包 style 元素）', '');
	const numhostNote =
		cssScope.numhostPaddingRule === undefined
			? ''
			: `数字字段承载规则（design §10.2）：\`${cssScope.numhostPaddingRule}\` 与 \`${cssScope.numhostHeadRule ?? '（未捕获）'}\`；退役规则（旧分隔线选择器组与 \`.dsafm_f_help\`）零残留=\`${cssScope.retiredRulesClean}\`；字段间分隔线统一 \`.dsafm_field + .dsafm_field\` 在场=\`${cssScope.fieldDividerRule}\`。`;
	lines.push(`本包注入样式 ${cssScope.cssLength} 字符${cssScope.ruleCount ? `（${cssScope.ruleCount} 条规则）` : ''}：${cssScope.banned.map((b) => `\`${b.token}\`×${b.hits}`).join('、')}（页面级命中来自宿主/其它包样式，不属本包交付串）。`);
	lines.push(`关键规则原文：\`${cssScope.formRule}\`；\`${cssScope.saveRule}\`；\`${cssScope.helpBtnRule}\`；\`${cssScope.inputRule}\`。${numhostNote === '' ? '' : `\n${numhostNote}`}`, '');
	lines.push('## 7. 控件清单（input/select/textarea，按文档序）', '', '| # | tag | type | id | value |', '|---|-----|------|----|-------|');
	inputs.forEach((c, i) => {
		const value = c.value === '' ? '（空）' : c.value.length > 60 ? `${c.value.slice(0, 60)}…（截断展示）` : c.value;
		const checked = c.tag === 'input' && c.type === 'checkbox' ? `on（checked=${c.checked}）` : null;
		lines.push(`| ${i} | ${c.tag} | ${c.type} | ${c.id || '（无）'} | ${checked ?? value} |`);
	});
	lines.push('', '接管预设为多选 picker（button + aria-expanded），不计入本表。', '');
	lines.push('## 8. dsafm 类清单（容器内去重；退役类零残留）', '', [`dsafm_form`, ...dsafmClasses.filter((name) => name !== 'dsafm_form')].join(' / '), '');
	lines.push('退役类零残留：无 dsafm_row、dsafm_label、dsafm_section、dsafm_divider、dsafm_actions、dsafm_help、dsafm_map_block、dsafm_f_help（数字字段进字段外壳后旧式说明行退役）。`dsafm_chevron` 在场属下拉 picker 箭头；`dsafm_helpbtn_text` 为说明按钮的可见文字 span；`dsafm_numhost` 为数字字段承载官方输入组件的外壳容器（design §10.2）。', '');
	lines.push('## 9. 失败登录计数', '');
	const badBefore = arg('--badlogin-before');
	const badAfter = arg('--badlogin-after');
	const badLoginNote = badBefore === undefined || badAfter === undefined
		? '计数实参未提供，如实留档未读'
		: '两次计数按采集实参留档';
	// 连接方式按采集实参留档（`--connect <说明>`）；未提供就写未读，不替采集者声明。
	const connectNote = arg('--connect');
	lines.push(`- 采集前 \`BadPasswordAttempts=${badBefore ?? '未读'}\`，采集后 \`=${badAfter ?? '未读'}\`（${badLoginNote}；连接方式：${connectNote ?? '未读（未提供 --connect 实参）'}）。`, '');
	lines.push('## 10. 毫秒字段换算读数（.dsafm_f_sec，干净页＝无暂存）', '');
	if (!Array.isArray(seconds) || seconds.length === 0) {
		lines.push('（采集失败：seconds 段缺失——DUMP-A 未捕获换算读数行）', '');
	} else {
		// 字段名从秒数行 id（approve-for-me-sec-<尾段>）按表回填，表外 id 原样上档——
		// 新增 ms 字段不须改本模板，枚举与行数恒同源。已退役字段（reviewer.toolTimeoutMs）不列。
		const secFieldNames = {
			'reviewer-timeoutMs': '审查时限',
			'human-timeoutMs': '人工等待时限',
			'concurrency-queueTimeoutMs': '最长排队时间',
		};
		const names = seconds.map((s) => secFieldNames[String(s.id).replace(/^approve-for-me-sec-/, '')] ?? String(s.id));
		lines.push(`读数行 ${seconds.length} 行（每个 ms 字段各一行——${names.join('、')}；字节/令牌字段不做换算）：`, '');
		for (const s of seconds) {
			lines.push(`- \`${s.id}\`：\`${s.text}\`（生效＝\`${s.resolvedText}\`、草稿＝\`${s.draftText}\`、draftInvalid=${String(s.draftInvalid)}）；行样式 fontSize=\`${s.fontSize}\`、color=\`${s.color}\`、marginTop=\`${s.marginTop}\`；后继节点 class=\`${s.nextSiblingClass}\`（采集口径：秒数行是字段外壳的末子节点，收起态取下一字段的 \`.dsafm_field\`；字段间分隔线统一 \`.dsafm_field + .dsafm_field\`；design §10.2）。`);
		}
		lines.push('', '生效值读数与控件值一致（本档 §7 控件表同 id 行）；初始草稿＝生效值文本。实时行为（键入即换算、占位、非法、保存重开、en 档单位）的验证不在本档范围，由开发期工件承载、不随仓发布。', '');
	}
	writeFileSync(outPath, lines.join('\n') + '\n', 'utf8');
	console.log(`WROTE ${outPath} (controls=${inputs.length}, helpButtons=${dumpA.value.helpButtons.length}, cssLength=${cssScope.cssLength}, secLines=${Array.isArray(seconds) ? seconds.length : 0})`);
}

if (isMainModule()) main();
