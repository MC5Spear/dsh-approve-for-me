/**
 * dsh-approve-for-me — client 半（单文件，工厂式 CJS）。
 *
 * 加载器只提供 `react` / `react/jsx-runtime` 等模块表里的包名，相对路径 `require` 会抛错，
 * 因此五个挂点（composer 的审查模型下拉、设置页卡片、输入条上方的接管审批卡、宿主审批卡片
 * body 的关联命令、会话审查记录视图）都在同一个 factory 闭包内实现。
 * 接管请求的人工应答不再经宿主审批瀑布（design §12.5 人工通道改型）：插件自持的接管审批卡
 * 挂在 `conversation.input.dock`（输入条上方），含升权申请理由、关联命令、状态行与倒计时和
 * 「拒绝」「允许一次」按钮；宿主审批卡片 body 的 `conversation.approval.detail` 只渲染关联
 * 命令，非接管预设（仍走宿主瀑布）的观感不变（design §7.1/§12.5）。
 */
window.__ModuleLoader__.load({
	id: "dsh-approve-for-me",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const react = require("react");
		const jsxRuntime = require("react/jsx-runtime");
		const primitives = require("@deepseek-ai/dsh-client-ui-primitives");

		/**
		 * 审查器未提供理由时记录里存的协议回落值。展示层据此识别并按界面语言改写，
		 * 不改协议字段本身；与 `lib/reviewer.js` 的 `DEFAULT_RATIONALE` 逐字一致，由测试锁定同步。
		 */
		const REASON_DEFAULTED = "No rationale provided by the reviewer.";

		/**
		 * 升级前由用户自设文本拒绝规则（已退役的 `denyPatterns`）拒绝的旧记录，其决定来源与专项规则
		 * 拒绝同存为 `rule`，记录里没有单独的判定类别（design §5.4）。这两类只能按当时写入的理由句区分：
		 * 理由句是插件自产的固定机器句，前缀不随用户配置、模型输出或命令内容变化。只认串首，不做子串匹配；
		 * 专项规则现行理由句、模型理由与人工文字都不以这些前缀开头，再叠加 `decisionSource === "rule"` 守卫，
		 * 模型拒绝与人工拒绝不会被误标（守卫由用例锁定：理由以旧前缀开头但来源为 model 的仍显示"审查模型"）。
		 * 前缀与历史版本写入这些句子时的串首逐字一致，由测试锁定：alpha 退役前 `lib/core/decision-texts.js`
		 * 与 `lib/core/deny-patterns.js` 的中英两句、0.2.0 `lib/policy.js` 一句。
		 */
		const LEGACY_CUSTOM_RULE_PREFIXES = Object.freeze([
			"用户拒绝规则 denyPatterns[",
			"User deny rule denyPatterns[",
			"命令命中规则强制拒绝清单：",
		]);

		/**
		 * 记录的「决定方式」枚举值：专项规则拒绝中，理由以旧自定义规则句开头的，投影为 `custom`。
		 * @param {unknown} decisionSource - 记录字段 `decisionSource`。
		 * @param {unknown} rationale - 记录字段 `rationale`。
		 * @returns {string | null} 枚举值；`decisionSource` 非字符串时返回 `null`（调用方按缺失处理）。
		 */
		const decisionSourceValueOf = (decisionSource, rationale) => {
			if (typeof decisionSource !== "string" || decisionSource.length === 0) return null;
			if (decisionSource === "rule" && typeof rationale === "string"
				&& LEGACY_CUSTOM_RULE_PREFIXES.some((prefix) => rationale.startsWith(prefix))) {
				return "custom";
			}
			return decisionSource;
		};

		/**
		 * 14px 下箭头（内联 SVG）。宿主图标名跨版本不稳定，引用不存在的导出会让
		 * `jsx(undefined)` 触发 React #130「Element type is invalid」，槽条目整条崩溃、
		 * 页面静默空白（宿主 renderer 的报错模板：`slot entry crashed in '<slotKey>'`），
		 * 因此自带内联 SVG（design §7.1）。
		 * @param {object} props - `className`。
		 * @returns {object} SVG 元素。
		 */
		const ChevronDownIcon = ({ className }) =>
			jsxRuntime.jsx("svg", {
				className,
				width: 14,
				height: 14,
				viewBox: "0 0 16 16",
				fill: "none",
				"aria-hidden": "true",
				children: jsxRuntime.jsx("path", {
					d: "M4 6.2 8 10.2 12 6.2",
					stroke: "currentColor",
					strokeWidth: 1.4,
					strokeLinecap: "round",
					strokeLinejoin: "round",
				}),
			});

		/** 设置命名空间（＝宿主行 id）。 */
		const NS = "approve-for-me";

		/**
		 * 官方警告图标（12px；design §7.2 宿主连接指示器同款）：分置醒目提示行与本地文件
		 * 取证不可用提示共用同一构造——同一宿主图标只引用一次，导出名有变时只改这一处。
		 * 渲染时按次构造，不在模块加载期调用 jsxRuntime：样式抽取等夹具以空依赖装载本文件。
		 */
		const warningIcon = () => jsxRuntime.jsx(primitives.IconWarningOutlineRegular, { size: 12 });
		/** 风险提示图标（黄色三角）；与故障的信息图标、错误的红色圆形叉图标区分，不只靠颜色。 */
		const riskIcon = () => jsxRuntime.jsx(primitives.IconWarningTriangleOutlineRegular, { size: 12 });
		/** 故障提示图标（中性信息）；说明受影响的功能，不按输入错误渲染。 */
		const faultIcon = () => jsxRuntime.jsx(primitives.IconInfoOutlineRegular, { size: 12 });
		/** 阻止保存的错误图标（红色圆形叉）。 */
		const errorIcon = () => jsxRuntime.jsx(primitives.IconCloseCircleFillRegular, { size: 12 });
		/** 包名；Plugins 页 keyed 槽的键＝包名（design §7.1；行级槽才是 `<包名>#<行id>`）。 */
		const PACKAGE_NAME = "dsh-approve-for-me";
		/** RPC 端点前缀；全部 RPC 共用同一份 TYPERT 清单（design §7.1）。 */
		const RPC_CHANNEL = "/api";
		/**
		 * `pendingSessions` 单批会话上限：服务端要求 1..64 个会话 id，整批超限即拒绝；
		 * 侧栏跟踪的会话到期后按此上限切批查询。
		 */
		const PENDING_SESSIONS_BATCH = 64;

		/**
		 * 把数组切成固定大小的批。
		 * @param {T[]} items - 元素。
		 * @param {number} size - 批大小（≥1）。
		 * @returns {T[][]} 批列表。
		 * @template T
		 */
		function chunkOf(items, size) {
			const batches = [];
			for (let index = 0; index < items.length; index += size) batches.push(items.slice(index, index + size));
			return batches;
		}
		// `approveForMe/setSessionModel` 失败返回 → 字典键（design §7.5）：桥接层给稳定错误码，
		// 界面按当前语言解释。两个已知旧版中文整句精确映射到同一解释（旧后端配新客户端不落回中文）。
		// 用 Map 精确匹配：表外返回值（含 "constructor"/"toString" 等原型名）按原文字符串显示。
		const SESSION_MODEL_ERROR_KEYS = new Map([
			["invalid-model-ref", "composer.error.invalidModelRef"],
			["session-store-unwritable", "composer.error.storeUnwritable"],
			["session-store-capacity-full", "composer.error.storeCapacityFull"],
			["session-store-backup-failed", "composer.error.storeBackupFailed"],
			["模型引用不合法，应形如 provider/model", "composer.error.invalidModelRef"],
			["会话级选择写入失败：本地存储不可写。", "composer.error.storeUnwritable"],
		]);

		const zh = {
			"card.unset": "默认（跟随当前执行模型）",
			"card.map.parent": "执行助手模型",
			"card.map.add": "添加一行",
			"card.map.remove": "删除",
			"card.map.col.scope": "作用范围",
			"card.map.col.parent": "执行助手模型",
			"card.map.col.reviewer": "审查模型",
			"card.map.col.effort": "推理强度",
			"card.map.col.action": "操作",
			"card.map.custom": "自定义…",
			"card.map.placeholder.parent": "执行助手模型 ID",
			"card.map.placeholder.provider": "供应商 ID",
			"card.map.duplicate": "每种供应商和执行助手模型组合只能有一条规则。",
			"card.map.incomplete": "此行没有执行助手模型，保存时不会保留。",
			"card.map.targetIncomplete": "此行没有完整的审查模型，保存时不会保留。",
			"card.map.backToList": "返回列表选择",
			"option.scope.any": "任意供应商",
			"option.scope.named": "指定供应商",
			"warn.modelIssue.global": "默认审查模型不可用：{reason}。",
			"warn.modelIssue.rule": "规则所选模型不可用：{reason}。",
			"warn.modelIssue.session": "本会话所选的 {model} 不可用：{reason}。",
			"warn.modelIssue.root": "根会话所选的 {model} 不可用：{reason}。",
			"warn.modelIssue.effortUnsupported": "此模型不支持 {effort}，插件不会发送这项强度设置。",
			"warn.modelIssue.fallback": "改用 {model}（{source}）。",
			"warn.modelIssue.noFallback": "没有其他可用的审查模型。",
			"warn.modelIssue.globalUnset": "默认审查模型未设置。若用到这一设置，插件会用执行助手当前的模型发起独立审查，不在执行助手的会话里作判断。",
			"warn.modelIssue.followFailed": "无法用执行助手当前的模型发起独立审查。",
			"warn.modelIssue.globalSuspended": "默认审查模型不可用，本次没有其他可用模型。",
			"warn.modelIssue.suspendedReason": "仍有 {n} 个模型调用未确认退出，已暂停发起审查",
			"warn.modelIssue.recovery": "未确认的模型调用减少到低于 {threshold} 个后自动恢复原选择；若一直未减少到该数量，需重启 DSH。",
			"health.unconfirmedTotal": "仍有 {n} 个模型调用未确认退出。",
			"health.limitExceeded": "供应商实际处理的请求数可能暂时超过你设置的上限。",
			"health.routeSuspended": "{provider}/{model}：已暂停发起审查（仍有 {n} 个模型调用未确认退出）",
			"health.recovery": "未确认的模型调用减少到低于 {threshold} 个后自动恢复；若一直未减少到该数量，需重启 DSH。",
			"health.reservedTotal": "仍有 {n} 个停用前开始的审查尚未结束，占用着并发名额。",
			"health.reservedRecovery": "尚未确认后台工作已结束。确认结束后会自动释放名额。若长时间没有变化，请联系 DSH 管理员核实。",
			"a11y.rowField": "第 {row} 行：{field}",
			"a11y.removeRow": "删除第 {row} 行",
			"a11y.expandGroup": "展开{group}",
			"a11y.collapseGroup": "收起{group}",
			"a11y.viewField": "查看{field}",
			"composer.ruleNext": "此会话按规则使用 {model}。",
			"card.field.defaultModel": "默认审查模型",
			"card.field.parentModelRules": "按执行模型匹配审查模型",
			"card.field.concurrencyModels": "按模型单独限速",
			"card.cmap.unset": "未选择",
			"card.cmap.col.model": "审查模型",
			"card.cmap.col.max": "并发上限",
			"card.cmap.placeholder": "供应商/模型 ID",
			"card.cmap.duplicate": "同一供应商和模型只能设置一个并发上限。",
			"card.cmap.badRoute": "请填写完整的供应商和模型 ID。",
			"card.cmap.badMax": "请输入不小于 1 的整数作为并发上限。",
			"card.cmap.incomplete": "此行未选模型，保存时不会保留。",
			"card.effort.unsupported": "不支持",
			"effort.default": "自动（模型默认）",
			"effort.autoShort": "自动",
			"card.override": "已单独设置",
			"group.core": "核心设置",
			"group.core.hint": "启用自动审批，选择默认审查模型与推理强度，设置未允许时的处置和单次审查时限。",
			"group.safety": "安全边界与外观",
			"group.safety.hint": "设置删除类规则的严格度、共享盘读取、审查中的卡片样式和子代理申请的接管。",
			"group.concurrency": "并发与模型规则",
			"group.concurrency.hint": "限制同时审查的申请数，按执行模型选择审查模型，按模型单独限速。",
			"group.records": "记录、语言与通知",
			"group.records.hint": "选择界面与理由语言、通知执行助手的结果、记录采集档与保留数量。",
			"summary.on": "开启",
			"summary.off": "关闭",
			"summary.core": "自动审批：{on} · 模型：{model} · 时限：{limit}",
			"summary.core.modelFollow": "跟随执行模型",
			"summary.core.limit": "{n} 秒",
			"summary.safety": "H2：{h2} · 共享盘：{share} · 卡片：{card} · 子代理：{subagent}",
			"summary.safety.h2Strict": "严格字面",
			"summary.safety.h2Recurse": "递归与自动变量",
			"summary.safety.cardCompact": "简洁状态条",
			"summary.safety.cardExpanded": "直接展开",
			"summary.safety.subagentReview": "审查",
			"summary.safety.subagentSkip": "不审查",
			"summary.concurrency": "全局上限：{max} · 同任务：{task} · 规则 {rules} 条 · 限速 {limits} 条",
			"summary.concurrency.serial": "串行",
			"summary.concurrency.parallel": "并发 {n}",
			"summary.records": "界面：{lang} · 记录：{capture} · 保留：{keep}",
			"summary.records.langAuto": "跟随 DSH",
			"summary.records.langZh": "中文",
			"summary.records.langEn": "英文",
			"summary.records.captureOff": "关闭",
			"summary.records.captureSummary": "摘要",
			"summary.records.captureFull": "全文",
			"summary.enabled.off": "自动审批已在配置文件中关闭（enabled=false），需改配置文件并重启 DSH 才能开启。",
			"summary.autoInList": "名单含官方 auto",
			"configError.title": "插件配置无效，暂由 DSH 审批。以下字段需要修正后重新加载：",
			"configError.other": "字段 {path} 的取值无效。请在配置文件里改为合法值，或删除该键。",
			"configFix.concurrency.max": "在配置文件里把 concurrency.max 改为不小于 1 的整数，或删除该键。",
			"configFix.concurrency.models.max": "在配置文件里把该行的 max 补为不小于 1 的整数，或删除该行。",
			"summary.takeover.blocked": "插件配置无效，暂由 DSH 审批。",
			"summary.takeover.scope": "查看接管范围",
			"card.resetField": "恢复默认",
			"card.resetField.aria": "{field}：恢复默认",
			"card.clearUnlimited": "清空设为「不限」",
			"card.save": "保存设置",
			"card.saving": "保存中…",
			"card.failed": "未能保存。修改内容已保留，可以重试。",
			"card.unsaved": "有未保存的修改。",
			"card.leaveWarning": "离开此页会丢失未保存的修改。",
			"save.status.rereadFailed": "未能读取设置。",
			"save.status.noResponse": "设置服务没有响应。请先重新读取，确认是否已保存。",
			"save.status.rereadLoading": "正在重新读取…",
			"save.status.saved": "设置已保存。",
			"save.status.unconfirmed": "保存请求已提交，尚未确认生效。请重新读取设置。",
			"save.status.mismatch": "读回的设置与修改不符：{field}。草稿已保留。",
			"save.status.effectiveMismatch": "{field} 已写入配置，但尚未生效。请重新读取。",
			"save.status.unreset": "{field} 仍有单独设置，尚未恢复继承。",
			"save.status.unresetNext": "请通过 DSH 配置移除此字段的覆盖。其他字段不需要改动。",
			"save.reread": "重新读取",
			"card.readonly": "此页面只读。请在运行 DSH 的设备上打开插件设置。",
			"help.expand": "说明",
			"help.collapse": "收起说明",
			"help.trigger.presets": "官方自动审查（auto）不由本插件接管。空清单不匹配任何已知预设。读不到预设时，使用「无法识别权限预设时」的设置。",
			"help.reviewer.parentModelRules": "先匹配指定供应商和模型，再匹配任意供应商下的同名模型。每个条件只能有一条规则。",
			"help.reviewer.model": "插件先看本会话的选择。委派子代理未单独选择时，再看根会话的选择。之后才查执行模型规则。选定的模型不可用时，直接尝试全局默认。",
			"help.effort": "默认强度不一定是低档，耗时和费用可能不同。需要低档时，请在支持的模型上选择 low。",
			"help.reviewer.timeoutMs": "单次审查共用的总时限，包括准备材料、调查、压缩与重试；重试不会重新计时。建议填不小于 10 秒的正整数。",
			"help.mode": "关闭后由 DSH 处理新申请。更改模式不会撤回已作出的决定，也不会删除记录或会话的模型选择。",
			"help.allowEscalationTo": "权限在上限以内时，插件仍会检查规则并审查本次操作。",
			"option.rules.h2Mode.strict": "严格字面路径（默认：递归或强制删除含变量一律拦截）",
			"option.rules.h2Mode.recurse-and-autovar": "递归与自动变量（实验：仅拦递归变量与 `$HOME` 等只读自动变量，单文件 `-Force $tmp` 交模型判）",
			"field.rules.h2Mode": "H2 静态规则严格度",
			"hint.rules.h2Mode": "控制删除类命令（H2 规则）拦得多严。实验档更宽松，可能放行更多带变量的删除。",
			"help.rules.h2Mode": "严格档：递归或强制删除的目标路径含变量时一律拦截。实验档：只拦递归变量删除与 `$HOME` 等只读自动变量，单文件 `-Force $tmp` 交给审查模型判断。",
			"field.ui.cardStyleDuringReview": "自动审查进行时的卡片样式",
			"option.ui.cardStyleDuringReview.compact": "简洁状态条",
			"option.ui.cardStyleDuringReview.expanded": "直接展开人工按钮",
			"hint.ui.cardStyleDuringReview": "简洁状态条只显示状态与命令摘要，点「查看 / 人工接管」才展开按钮。",
			"help.ui.cardStyleDuringReview": "无论选哪种，真正需要你决定时卡片都会切换为黄色警示卡并置顶。",
			"field.concurrency.perTask": "允许同一任务并发审批",
			"field.concurrency.perTaskCount": "单个任务最多同时审查",
			"hint.concurrency.perTask": "默认同一任务串行审查。开启后可设 2 或更多；请留意下方风险提醒。",
			"help.concurrency.perTask": "同一任务的申请默认一条审完再审下一条，避免并发重复执行。开启后同一任务的多条申请可同时审查。",
			"risk.taskConcurrency.title": "风险提醒（并发竞态风险）",
			"risk.taskConcurrency.order": "执行顺序与前提错乱：两条操作同一目录或文件的命令并发审过后，实际执行顺序可能颠倒，或一条改掉了另一条审查时依赖的前提（例如一条刚写入目录，另一条并行把该目录删掉）。",
			"risk.taskConcurrency.duplicate": "一次性授权被重复消费：遇到“只做一次”的不可逆操作，两条并发申请各自审查时都以为尚未执行，可能各自放行一次。",
			"option.safety.advanced": "接管预设与最高权限",
			"option.concurrency.modelRules": "按执行模型匹配审查模型",
			"option.concurrency.rateLimits": "按模型单独限速",
			"tag.experimental": "实验性",
			"tag.subagent": "子代理",
			"option.unlimited": "不限",
			"option.blankUnlimited": "留空表示不限",
			"hint.timeoutZero": "0 秒＝立即超时。",
			"help.fallback": "分叉会话可像主会话一样转给人工。这两类会话能否在审查结束前作答，由「审查期间显示人工审批卡片」另行设置。",
			"help.ui.inject": "通知会说明决定、关键理由和适用的下一步。可以不通知允许结果，也可以关闭通知。审查记录另行设置。",
			"composer.label": "审查模型",
			"composer.openSettings": "打开插件设置",
			"composer.officialAuto": "当前使用官方自动审查（auto），本插件不生效。",
			"composer.title": "为本会话选择审查模型。根会话的选择也适用于没有单独选择的委派子代理。",
			"composer.rootChoice": "根会话选择：{model}",
			"composer.actualModel": "实际使用：{model}",
			"composer.actualUnknown": "尚不能确定实际模型。",
			"composer.source": "来源：{source}",
			"composer.currentSource": "当前：{source}",
			"composer.unspecified": "未指定",
			"composer.empty": "没有可选模型",
			"composer.catalogFailed": "未能读取模型目录。请检查模型服务后重试。",
			"composer.failed": "未能更改本会话的审查模型。",
			"composer.error.invalidModelRef": "请填写供应商和完整的模型 ID。",
			"composer.error.storeUnwritable": "无法写入本地模型选择，原设置未变。",
			"composer.error.storeCapacityFull": "已达到存储上限。本次选择没有保存，已有选择未变。",
			"composer.error.storeBackupFailed": "未能备份损坏的选择文件，原文件未被覆盖。请检查本地存储后重试。",
			"composer.storeReadFailed": "未能读取会话的审查模型选择。请检查本地存储。",
			"composer.storeCorrupt": "会话模型选择文件已损坏。下次保存会先备份该文件；原有选择需要重新设置。",
			"composer.storeDamaged": "部分会话的审查模型选择已损坏。下次保存前，插件会先备份原文件。",
			"composer.storeReselect": "请重新选择本会话的审查模型。",
			"composer.storeRecovered": "原文件已备份到 {file}。本次选择已保存，其余会话的选择需要重新设置。",
			"composer.storeRecoveredDamaged": "原文件已备份到 {file}。本次选择已保存。",
			"composer.fallbackBadge": "已回退",
			"composer.pendingSession": "会话开始后将使用此设置。",
			"composer.restoreDefault": "恢复默认（跟随当前执行模型）",
			"composer.restoreDefaultOnly": "恢复默认",
			"composer.restoreDefaultGlobal": "恢复默认（全局默认 {model}）",
			"composer.restoreDefaultRoot": "恢复默认（根会话选择 {model}）",
			"composer.restoreDefaultRule": "恢复默认（按执行模型匹配 {model}）",
			"composer.effortDefaultNote": "模型默认 {id}",
			"composer.takeoverNext": "插件将独立调用 {model} 审查下一次申请。",
			"card.presets.label": "接管预设",
			"card.presets.empty": "未选择预设",
			"card.presets.count": "已选 {n} 个",
			"card.presets.default": "默认",
			"card.presets.none": "没有已知预设会使用自动审批。",
			"card.presets.missing": "当前目录没有这个已配置的预设：{preset}。请检查它是否仍在 DSH 中启用。",
			"card.presets.unavailable": "未能读取权限预设目录。请检查 DSH 的权限预设服务后重试。",
			"presetRepair.missing": "权限菜单里没有「自动审批」，暂时无法选择。",
			"presetRepair.oldTable": "DSH 使用了以前保存的权限列表，里面没有插件新增的选项。",
			"presetRepair.catalogUnreadable": "未能读取权限列表，暂时无法确认是否缺少「自动审批」。",
			"presetRepair.add": "添加「自动审批」预设",
			"presetRepair.confirm": "确认添加",
			"presetRepair.cancel": "取消",
			"presetRepair.recheck": "重新检查权限列表",
			"presetRepair.confirmNeed": "DSH 将在当前配置「{profile}」中增加「自动审批」。它使用工作区写入沙箱，需要更高权限时仍须申请。",
			"presetRepair.confirmPreserve": "原有选项和默认权限不变。添加不会切换会话的权限，也不会改变插件接管哪些预设。",
			"presetRepair.confirmUninstall": "DSH 会保存这个选项。卸载插件后，选项可能仍在，但插件不会再处理审批。",
			"presetRepair.sessionRead": "为了避免改变已有会话的权限，DSH 可能需要在本机读取会话来核对权限状态。插件不会为此向模型发送会话内容。",
			"presetRepair.reload": "添加时，DSH 会重新加载权限服务。请先保存工作，操作完成前不要开始新任务或更改权限设置。",
			"presetRepair.notWritable": "请在运行 DSH 的设备上，用有权修改该配置的账号打开本机设置。",
			"presetRepair.notReady": "DSH 的配置或权限服务尚未就绪，请稍后重新检查。",
			"presetRepair.cannotConfirm": "无法确认只会修改当前配置，未添加。",
			"presetRepair.shared": "共享配置或启动设置控制着权限列表。请联系管理员检查这些设置。",
			"presetRepair.sameName": "已有同名预设，但设置不同。插件不会替换它。",
			"presetRepair.wouldChange": "无法保证原有权限设置和会话保持不变，未添加。请联系管理员核对。",
			"presetRepair.unsafeNow": "现在重新加载权限服务可能打断会话。请先完成正在进行的工作和待处理的审批，再重新检查。",
			"presetRepair.dirty": "请先保存或放弃未保存的设置。",
			"presetRepair.restart": "请先保存工作。确认可以安全重启 DSH 后，重启并先打开插件设置，再开始任务。",
			"restartRequired.service": "插件刚从停用状态重新启用，需要重启 DSH 后生效。请先保存工作，再重启 DSH 并重新打开插件设置。",
			"restartRequired.short": "需重启 DSH",
			"restartRequired.pending": "另有 {n} 条待审批，重启前不能作答；请重启 DSH 后再打开插件设置。",
			"presetRepair.stale": "配置或会话状态已变化。请重新检查后再决定是否添加。",
			"presetRepair.already": "「自动审批」已在权限列表中，无需添加。",
			"presetRepair.checking": "正在检查权限设置和会话状态…",
			"presetRepair.submitting": "正在添加「自动审批」…",
			"presetRepair.added": "已添加「自动审批」，没有切换任何会话。需要使用时，请在会话的权限菜单中选择它。",
			"presetRepair.menuHint": "如果菜单里还看不到新选项，请先保存草稿，再刷新页面查看。",
			"presetRepair.notAdded": "未能添加，已确认原设置不变。",
			"presetRepair.writtenNotEffective": "已写入配置，但权限列表还没有这个选项。",
			"presetRepair.unknown": "暂时无法确认是否已添加。请先重新检查，不要重复提交。",
			"presetRepair.recoveryFailed": "DSH 未能恢复原设置。请暂停使用自动审批，联系管理员检查配置。",
			"presetRepair.guidance": "请核对权限菜单、默认权限和插件接管范围。",
			"preset.builtin.auto-approve.label": "自动审批",
			"preset.builtin.auto-approve.description": "默认使用与 `workspace-write` 相同的沙箱和审批策略。符合接管条件的升权请求先由插件审查。",
			// 官方自动审查（auto）在多选里的标记（design §10.2）：不作为可新增选项，已在名单中时可见。
			"preset.officialAuto.label": "官方自动审查（auto）",
			"preset.officialAuto.tag": "本插件不接管",
			"card.valueUnset": "未设置",
			"unit.bytes": "字节",
			"card.bool.on": "开启",
			"card.bool.off": "关闭",
			"card.value.unset": "未设置，沿用默认值",
			"option.mode.rules": "开启",
			"option.mode.off": "关闭（交回 DSH 原生审批）",
			"option.allowEscalationTo.workspace-write": "工作区内修改",
			"option.allowEscalationTo.danger-full-access": "完全访问",
			"option.fallback.reject": "直接拒绝",
			"option.fallback.ask": "交给人工决定",
			"option.ui.inject.all": "允许、拒绝、超时和故障",
			"option.ui.inject.reject": "仅拒绝、超时和故障",
			"option.ui.inject.off": "不发送",
			// 发送确认两相的状态行：等待相标题用 6.4.3 批准原文并说明接管卡不可答（应答入口在
			// 发送确认卡）；恢复相用 6.4.3 的「已同意发送」原文（原文尚未交给传输层）。
			"cardstate.waiting.deny": "模型未允许这项操作。理由：{reason}。",
			"cardstate.waiting.denyNoReason": "模型未允许这项操作，但没有说明原因。",
			"cardstate.waiting.timeout": "自动审查超时，未取得结论。",
			"cardstate.waiting.queueTimeout": "排队时间已到，模型尚未开始审查。",
			"cardstate.waiting.queueFull": "队列已满，本次申请未进入模型审查。",
			"cardstate.waiting.queueDisabled": "申请不能立即开始，当前设置不允许排队。",
			"cardstate.waiting.assembleTimeout": "准备材料超时，模型尚未开始审查。",
			"cardstate.waiting.risk": "模型指出风险：{reason}",
			"cardstate.waiting.authorization": "授权没有覆盖：{scope}",
			// 结构化模型结论分行（requirements §6.4.4 第 542 行按 cause 分别说明风险与授权；
			// 标签取 §6.4.5 第 571 行「风险等级／授权程度」，等级值取第 570 行）。
			"conclusion.riskLevel": "风险等级",
			"conclusion.authorizationLevel": "授权程度",
			"conclusion.line": "{label}：{value}",
			// 缺事实与续核位置（requirements §6.4.4 第 542 行「仍需核对：{fact}」、
			// §6.4.7 第 611 行「可从{source}继续核对。」及服务端同源角色词）。
			"conclusion.unverifiedFact": "仍需核对：{fact}",
			"conclusion.permissionTarget": "已有授权是否覆盖本次权限变更",
			"conclusion.continueFrom": "可从{source}继续核对。",
			"conclusion.continueFrom.source": "{source} 事件序号 {from} 起",
			"conclusion.unverified.session-material": "{source} 在审查材料固定后新增的会话材料",
			"conclusion.unverified.pending-input": "{source} 已接收但尚未处理的输入",
			"conclusion.unverified.other": "复核本次结论所需的审查材料",
			"conclusion.source.current": "当前会话",
			"conclusion.source.parent": "父会话",
			"conclusion.source.root": "根会话",
			"conclusion.source.ancestor": "祖先会话",
			"conclusion.source.generic": "会话",
			"level.risk.low": "低",
			"level.risk.medium": "中",
			"level.risk.high": "高",
			"level.risk.critical": "严重",
			"level.risk.unknown": "未知",
			"level.authorization.unknown": "未知",
			"level.authorization.low": "低",
			"level.authorization.medium": "中",
			"level.authorization.high": "高",
			"cardstate.waiting.error": "自动审查未能完成。这不是操作危险的判定。",
			"cardstate.waiting.providerRateLimited": "模型接口触发并发限流，短退避重试后仍不可用，本次未自动放行。请稍后重试，或降低该模型的并发上限。",
			"dock.title": "等待审批",
			"dock.reasonFallback": "{tool} 申请使用更高权限。",
			"dock.command": "关联命令",
			"dock.action.program": "程序内容",
			"dock.action.arguments": "操作参数",
			"dock.action.reason": "申请理由",
			// 卡片动作文本（requirements §6.4.4／design §10.4）：长文本只有预览时标「命令预览」，
			// 全文加载中、无文本、读取失败、暂不可取、已确证结束分别成句；取不到全文不推断结束。
			"dock.commandPreview": "命令预览",
			"dock.commandLoading": "正在读取全文…",
			"dock.commandMissing": "此操作没有可显示的命令文本。",
			"dock.commandReadFailed": "未能读取全文，当前显示的是预览。",
			"dock.commandUnavailable": "暂时无法取得这次申请的全文。",
			"dock.commandEnded": "这次审批已结束，全文已不可用。",
			"dock.reloadFull": "重新读取全文",
			"dock.expand": "展开",
			"dock.collapse": "收起",
			"dock.reject": "拒绝",
			"dock.allowOnce": "允许一次",
			"dock.aria.card": "{action}：等待审批",
			"dock.aria.expand": "展开{action}的全文",
			"dock.aria.collapse": "收起{action}的全文",
			"dock.aria.reject": "拒绝{action}",
			"dock.aria.allowOnce": "仅本次允许{action}",
			// 终态、状态未知与失效答复分句（requirements §6.4.4）：未证结束不写结束，已证结束不
			// 接受应答；可恢复的提交失败保留重试。
			"dock.ended": "这次审批已结束。",
			"dock.statusUnknown": "未能确认审批状态。",
			"dock.answerInvalid": "这次申请已不能作答。",
			"dock.answerFailed": "答复未能提交。请先确认申请仍待答，再重试。",
			// 发送确认挑战面板（发送确认暂停恢复浏览器接线，design §7.1/§4.1）：面板只呈现服务端
			// 投影（类别/安全位置/区间/用途/接收方），无正文；「发送」不等于操作授权——人工
			// 批准仍走上方应答按钮（若随后进入等待人工相）。标题、说明句（含风险）、主次
			// 按钮与取证原因均取 requirements 6.4.3 的批准原文。
			// 送审保护来源措辞：「同意发送」与「已发出」不同——确认只代表同意，发出不可从本卡观测。
			// 用词与需求批准的记录侧文案一致（同意发送／已发出／尚未发送），不写「送达供应商」。
			// 恢复等位说明与同一状态行的 cardstate.resumingEvidence 同口径（已同意发送／等待
			// 继续／原文尚未发送），不另造「已选择发送、等待续审」一套说法。
			// 发送阶段的安全理由（原文态出口遮蔽）：只用挑战投影的封闭用途枚举生成「为什么需要发送」，
			// 不读升权理由或命令（无法证明与本卡所问材料独立时省略）；投影不可用时明说。
			"dock.initialReadFailed": "暂时无法读取审批状态。正在重新读取。",
			"pending.runtimeUnavailable": "审批服务尚未就绪，暂时无法显示待答申请。",
			"pending.reason": "原因：{v}",
			"cardline.reviewing": "自动审批审查中 · {model} · 还剩 {s} 秒",
			"cardline.reviewing.noModel": "自动审批审查中 · 还剩 {s} 秒",
			"cardline.reviewing.noTime": "自动审批审查中 · {model}",
			"cardline.reviewing.noTimeNoModel": "自动审批审查中",
			"cardline.reviewing.prefix": "自动审批审查中",
			"cardline.reviewing.remaining": "还剩 {s} 秒",
			"cardline.queued": "自动审批排队中（前面还有 {n} 条）",
			"cardline.queued.noCount": "自动审批排队中",
			"cardline.handoff": "需要你决定 · 自动审批未放行",
			"cardline.handoffRemaining": "剩余 {n} 秒",
			"cardline.handoffReasonTitle": "AI 审查未放行原因（{model}）",
			"cardline.handoffReasonTitle.noModel": "AI 审查未放行原因",
			"cardline.handoffTimeout": "超时未答将自动拒绝",
			"cardline.effortSuffix": "· {effort}",
			"dock.takeover": "查看 / 人工接管",
			"dock.takeoverCollapse": "收起",
			"dock.takeoverHint": "不想等 AI？可直接抢答",
			"dock.submitting": "正在提交…",
			"dock.commandSummary": "命令摘要",
			"dock.executionDir": "执行目录",
			// 故障定位事实与原位操作（requirements §6.4.4「故障处」「原位操作」两行）：接管卡与记录详情共用。
			"limit.field": "本次限制：{field}",
			"limit.fieldRow": "（{row}）",
			"limit.value": "当时生效的上限：{limit}",
			"limit.usage": "本次用量：{usage}",
			"limit.source": "上限来源：{source}",
			"limit.source.plugin-default": "插件默认值",
			"limit.source.host-config": "DSH 配置",
			"limit.source.user-setting": "用户设置",
			"limit.source.session-setting": "本会话设置",
			"limit.source.unknown": "来源未知",
			"limit.valueMissing": "未记录当时的上限。",
			"limit.usageMissing": "本次用量未知。",
			"limit.sourceUnknown": "上限来源未知。",
			"limit.unit.ms": "毫秒",
			"limit.unit.tokens": "token",
			"limit.actionLocate": "查看「{field}」设置",
			"limit.actionReadonly": "设置可查看，但此处不能修改。",
			"limit.actionNone": "当前无法打开插件设置。",
			"limit.actionService": "此限制由模型服务决定，不能在插件中修改。",
			"limit.unit.s": "秒",
			"limit.fieldName.reviewer.timeoutMs": "单次审查时限",
			"limit.fieldName.human.timeoutMs": "人工审批等待时限",
			"limit.fieldName.concurrency.max": "全局同时审查上限",
			"limit.fieldName.concurrency.models": "模型并发上限",
			"limit.fieldName.concurrency.perTask": "同任务并发审查数",
			"limit.fieldName.reviewer.model": "默认审查模型",
			"limit.fieldName.reviewer.allowShareReads": "允许读取共享盘",
			"limit.fieldName.trigger.presets": "接管预设",
			"dock.refreshFailed": "未能刷新审批状态。当前显示的是上次读取的内容，暂不能在此作答。",
			// 待答卡只显示实际动作、理由、当前阶段、需要用户决定的事与适用按钮（requirements
			// §6.4.4）：材料规则与操作说明不常驻；停止步骤复用「说明／收起说明」入口，且只向
			// 实际持有该操作的用户显示——可拒绝时给拒绝步骤，否则给宿主取消步骤。删除旧「后发
			// 消息不改变判断」一类断言，不以同义句复活；排队或插话发送不是急停。
			"dock.stop.reject": "要阻止这次操作，请在审批结束前选择「拒绝」。",
			"dock.stop.host": "要取消原申请，请使用 DSH 的取消操作并确认结果。发送消息不会取消申请。",
			"view.review": "审查记录",
			"view.needSession": "请先打开一个会话。",
			"view.empty": "当前没有可显示的审查记录。",
			"view.loading": "正在读取…",
			// 列表刷新失败但已有上次成功内容：旧结果保留且必须明确标旧（requirements §7.3），
			// 与详情侧的 view.staleDetail 同口径；失败原因由 view.readFailedEmpty 同行保留。
			"view.staleList": "未能刷新。当前显示的是上次读取的内容。",
			"view.readFailedEmpty": "未能读取审查记录。",
			"view.detailLoadFailed": "未能读取这条记录的详情。",
			"view.detailMissing": "未找到这条记录。",
			"view.partial": "只读到了部分内容。",
			// 读取完整度三态（requirements §6.4 总表第 402／406 行、§6.4.5 第 592 行）：
			// partial 另标只读到部分内容，有损坏行或末行不全时按原句说明；unreadable 不显示损坏行数。
			"view.damagedLines": "部分记录行已损坏，其余可读内容仍可查看。",
			"view.tornLastLine": "最后一条记录不完整。",
			"view.staleDetail": "未能刷新。当前显示的是上次读取的内容。",
			"view.noOutcomeUnknown": "无法确认最终审批结果。",
			// 审查流在请求结束后的退出状态（requirements §6.4.5 第 584 行）：按 status／waitedMs／error 选句。
			"view.streamExit.unconfirmed.waited": "已等待 {ms} 毫秒，仍未确认模型调用已结束。",
			"view.streamExit.unconfirmed": "尚未确认模型调用已结束。",
			"view.streamExit.error": "模型调用在退出时出错：{reason}。",
			"view.streamExit.exited-late": "请求结束后，模型调用才确认退出。",
			"view.reload": "重新读取",
			"view.retry": "重试",
			"view.count": "共 {n} 条",
			"view.count.one": "共 {n} 条",
			"view.count.loaded": "已加载 {n} 条",
			"view.count.loaded.one": "已加载 {n} 条",
			"view.loadEarlier": "加载更早记录",
			"view.loadingEarlier": "正在读取更早的记录…",
			"view.loadEarlierFailed": "未能读取更早的记录。已显示的记录仍可查看。",
			"view.retryLoadEarlier": "重新读取更早的记录",
			"view.earliest": "已到最早的记录。",
			"view.refresh": "刷新",
			"view.filter.all": "全部",
			"view.filter.denied": "仅拒绝与故障",
			"view.filter.human": "仅人工",
			"view.filterEmpty": "当前筛选条件下没有审查记录。",
			"view.filterLabel": "筛选审查记录",
			"view.calls": "{n} 次调用",
			"view.disabled": "此会话的审查记录视图已关闭。",
			"view.unpersistedBanner": "部分记录尚未写入磁盘。插件停止后，这些内容可能丢失。",
			"view.recordUnpersisted": "这条记录含尚未写入磁盘的内容。",
			"view.unpersistedTag": "未保存到磁盘",
			"view.noOutcome": "本次未记录最终审批结果。",
			"view.reasonDefaulted": "模型未提供判断理由。",
			"decision.allow": "建议允许",
			"decision.allowed-once": "允许一次",
			"decision.deny": "建议拒绝",
			"decision.rejected": "已拒绝",
			"badge.allow": "允许",
			"badge.modelDeny": "模型拒绝",
			"badge.rule": "规则拦截",
			"badge.failed": "审查故障",
			"badge.humanAllow": "人工允许",
			"badge.humanDeny": "人工拒绝",
			"badge.cancelled": "已取消",
			"badge.unsettled": "未结算",
			"badge.unknown": "未知",
			"badge.modelDenyNote": "模型曾拒绝",
			"note.handoff.timeout": "审查超时后转人工",
			"note.handoff.failure": "审查故障后转人工",
			"note.humanTimeout": "人工等待超时，已自动拒绝",
			"note.ruleKind": "{kind}",
			"detail.unavailable": "审批不可用",
			"enum.ruleKind.hard": "硬性危险拦截",
			"enum.ruleKind.guard": "保护性拦截",
			"decision.timed-out": "已超时",
			"decision.error": "失败",
			"decision.cancelled": "已取消",
			"decision.unavailable": "不可用",
			// 耗时对照原文（requirements §6.4.5 第 576 行）：实测与差值估算分开标注；
			// 不能关联、负差或未知时只列已知项并明说执行时长无法确认，不用 0 补齐。
			"time.total": "工具总耗时：{duration}",
			"time.approvalOnly": "审批耗时：{duration}",
			"time.execEstimated": "业务工具执行（估算）：{duration}",
			"time.execUnknown": "无法确认业务工具的执行时长。",
			"time.unit.s": "s",
			"time.queue": "排队：{n}",
			"time.review": "模型审查：{n}",
			"time.human": "等待人工：{n}",
			"persisted.saved": "已保存",
			"persisted.unsaved": "未保存",
			"persisted.unknown": "未知",
			"time.prepare": "准备材料：{duration}",
			"time.investigation": "调查工具：{duration}",
			"time.exec": "业务工具执行：{duration}",
			"detail.outcome": "最终审批结果",
			"detail.decision": "模型结论",
			"detail.decisionSource": "决定方式",
			"detail.decisionRule": "规则原因",
			"detail.manualNote": "人工备注",
			"detail.noModelCall": "本次没有调用审查模型。",
			"detail.unknownModelCall": "无法确认是否调用了审查模型。",
			"detail.actualModel": "实际调用的模型",
			"detail.requestedModel": "请求的模型",
			"detail.effort": "推理强度",
			"detail.modelSource": "模型选择来源",
			"detail.fallbackReason": "回退原因",
			"detail.fallbackRecovery": "恢复条件",
			"detail.actualNone": "无",
			"detail.fallbackRecoveryText": "未确认的模型调用减少到低于 {threshold} 个后自动恢复原选择；若一直未减少到该数量，需重启 DSH。",
			"detail.rationaleTruncated": "仅保存了部分判断理由。",
			"detail.programCheckScope": "程序内容未经过 H1–H3 命令专项检查。",
			"detail.checkScope": "检查范围",
			"detail.attempts": "尝试次数",
			"detail.usage": "实际用量",
			"detail.estimatedInput": "估算输入",
			"detail.providerWaitMs": "等待供应商",
			"detail.risk": "风险等级",
			"detail.riskSource": "风险等级来源",
			"detail.authorization": "授权程度",
			"detail.authorizationSource": "授权判断来源",
			"detail.rationale": "判断理由",
			"detail.rationaleSource": "理由来源",
			// 专项规则拒绝的判断理由（design §8.4「专项规则命中事实」、§10.5）：三句逐字取自需求 §6.4.6
			// 「规则命中」「H1/H2 文本命中／H3 文本命中／合规重送」行与第 731 行的形态名称，按界面语言选用。
			"hard.rule.sentence1": "专项规则 {rule} 阻止了本次操作：{form}。位置：{location}。",
			"hard.rule.sentence2Delete": "命令文字符合删除拦截规则。本次操作没有执行。",
			"hard.rule.sentence2Remote": "命令文字符合加载远程内容的拦截规则。本次操作没有执行。",
			"hard.rule.sentence3": "请改用实质更安全的操作。若只命中了无关的说明文字，可移除这段说明后重新申请。",
			"hard.form.posixRmRecursiveForce": "强制递归删除",
			"hard.form.psDeleteRecurse": "PowerShell 递归删除",
			"hard.form.cmdDelForce": "CMD 强制删除文件",
			"hard.form.cmdRdSubdirsQuiet": "CMD 静默删除目录及子目录",
			"hard.form.deleteTargetNotLiteral": "删除目标需要运行时求值",
			"hard.form.deleteReadonlyAutovar": "删除目标或参数引用只读自动变量（如 $HOME）",
			"hard.form.mshtaLoadUrl": "mshta 加载网址",
			"hard.form.rundll32FileprotocolhandlerLoadUrl": "rundll32 通过 FileProtocolHandler 加载网址",
			"detail.investigation": "调查摘要",
			"detail.contextSources": "已查范围",
			"detail.contextGaps": "材料缺口",
			"gaps.note.agents-file-skipped-share-off": "当前目录的 AGENTS.md 没有补读：执行目录位于共享盘或其盘符类型无法确认，而共享盘读取已关闭，没有访问该路径。",
			"gaps.note.agents-file-skipped-unverified": "当前目录的 AGENTS.md 没有补读：到该文件的路径经过符号链接、目录联结点或无法核实的路径段，没有访问该路径。",
			"gaps.note.agents-file-missing": "当前目录没有 AGENTS.md，没有补读。",
			"gaps.note.agents-file-empty": "当前目录的 AGENTS.md 是空文件，没有可补读的内容。",
			"gaps.note.agents-file-read-failed": "当前目录的 AGENTS.md 读取失败，没有取得内容。",
			"gaps.agentsFileReadFailureReason": "读取失败原因：{reason}",
			"gaps.otherReadFailures": "另有 {n} 项材料未能读取。",
			"gaps.otherReadFailuresReason": "另有 {n} 项材料未能读取；首项原因：{reason}。",
			"detail.finishReason": "停止原因",
			"detail.streamExit": "审查流退出状态",
			"detail.failureCategory": "未能完成的原因",
			"detail.failureStage": "发生问题的阶段",
			// 转人工前自动阶段的故障/超时（design §10.5）：与最终结果的故障分列，两处原因都要看得到。
			"detail.reviewFailureCategory": "自动审查未能完成的原因",
			"detail.reviewFailureStage": "自动审查发生问题的阶段",
			"detail.reviewFailureLimit": "自动审查未能完成时的限制",
			"detail.degraded": "缺失或异常情况",
			"detail.preset": "接管预设",
			"detail.origin": "会话类型",
			"detail.escalation": "申请的权限",
			"detail.capture": "记录内容",
			"detail.persisted": "是否已存盘",
			"detail.writeError": "写入失败原因",
			"detail.recordedAt": "记录时间",
			"detail.schemaVersion": "记录格式版本",
			"detail.toolArgsSummary": "参数摘要",
			"detail.toolArgsTruncated": "完整参数超过记录上限，已截断；当前只显示已保存的部分。",
			"detail.toolArgsRedactionFailed": "参数脱敏处理失败，无法显示原文。",
			"detail.requestReason": "申请理由",
			"detail.cwd": "工作目录",
			"detail.cwdUnknown": "工作目录未知",
			// 共享盘读取设置在单条详情里的标签与三种取值（显示规则：design §10.5；字段：design §8.4；开关：需求 §3.2.2）：
			// 显示这条记录保存的当次设置，不读当前开关；「是」只表示当时允许查，不表示审查器实际读过；
			// 没有这个值显示「未记录」，不推断为关闭。
			"detail.shareReads": "本次审查允许读取共享盘",
			"shareReads.allowed": "是",
			"shareReads.disallowed": "否",
			"shareReads.notRecorded": "未记录",
			"detail.callId": "调用标识",
			"detail.reviewId": "记录标识",
			// 记录详情与子代理来源沿用 §6.4 原文的标签（design §10.5 历史读取范围；§15.1 第 26 项 (f)）：句在别行有标签时沿用同一句。
			"detail.sourceLine": "来源：{source}",
			"detail.detailsLine": "详情：{detail}",
			"contextSource.events": "已取事件数：{events}",
			"contextSource.seqRange": "本页事件序号范围：{seqRange}",
			"contextSource.cutSeq": "本次可读取的最大事件序号：{cutSeq}",
			"contextSource.unscanned": "未查范围：{range}",
			"contextSource.reason": "原因：{reason}",
			"detail.prompt": "提示词",
			"detail.input": "模型输入",
			"detail.reasoning": "模型返回的推理文本",
			"detail.output": "模型输出",
			// 调查摘要（design §8.4）：逐工具的状态、错误码、截断、未查完、跳过类别与范围。
			"invest.calls": "调查次数：{n}",
			"invest.failures": "失败次数：{n}",
			"invest.code": "错误码",
			"invest.truncated": "返回内容已截短",
			"invest.incomplete": "没有查完",
			"invest.hasMore": "还有更早的内容未读",
			"invest.skipped": "跳过的项目",
			"invest.skip.filesSkippedLarge": "文件过大",
			"invest.skip.filesBinary": "二进制或非文本文件",
			"invest.skip.filesUnreadable": "文件不可读",
			// 链接跳过的标签：新记录只带合并计数 symlinksSkipped，不探查被跳过的目标（design §4.3）。
			// 后两个键只为 alpha.6 及更早版本写下的旧记录保留，显示原有的目录／文件分类，不并入合并项。
			"invest.skip.symlinksSkipped": "跳过的链接（未检查目标）",
			"invest.skip.symlinkDirsSkipped": "未跟随的链接目录",
			"invest.skip.symlinkFilesSkipped": "未跟随的链接文件",
			// POSIX 上因挂载类别跳过的子项（design §4.3、§4.4）；两语原文待需求负责人定稿（15.1 第 10 项）。
			"invest.skip.mountsSkipped": "位于网络挂载或无法确认挂载类型的挂载上、已跳过的子项",
			"invest.skip.depthCuts": "超出搜索深度的目录",
			"invest.skip.dirErrors": "无法列举的目录",
			"invest.range": "已查范围",
			"invest.range.scope": "会话范围",
			"invest.scope.current": "当前会话",
			"invest.scope.parent": "父会话",
			"invest.scope.root": "根会话",
			"invest.range.offset": "起始字节位置",
			"invest.range.bytes": "读取字节数",
			"invest.range.size": "总大小（字节）",
			"invest.range.nextOffset": "下次读取的字节位置",
			"invest.range.total": "目录项总数",
			"invest.range.matchesFound": "已找到的匹配项数",
			"invest.range.returned": "已返回项数",
			"invest.range.scanned": "已扫描事件数",
			"invest.range.files": "尝试读取的文件数",
			"invest.range.entriesSeen": "已遍历项数",
			"invest.range.seqRange": "本页事件序号范围",
			"invest.range.cutSeq": "本次可读取的最大事件序号",
			"invest.status.ok": "调用成功",
			"invest.status.empty": "没有匹配项",
			"invest.status.error": "调用出错",
			"invest.status.cancelled": "已取消",
			"invest.status.timeout": "已超时",
			"invest.status.unavailable": "不可用",
			"invest.partialEmpty": "只查了部分范围，已查部分没有匹配项。",
			"invest.partialMatches": "只查了部分范围，已返回其中的匹配项。",
			"absent.noContext": "未读取会话上下文。",
			"absent.noProbes": "本次没有调用调查工具。",
			"absent.modelNotProvided": "模型未提供",
			"absent.notFullCapture": "本次未开启全文采集。",
			// 缺段与字段状态原文（requirements §6.4.5 第 564 行）：确认未记与读取不到分开；
			// 省略号表示字段只显示了一部分，不是生成截断。
			"absent.unknown": "本次未记录此项。",
			"absent.unreadable": "未能读取此项。",
			"detail.partialText": "仅显示部分内容。",
			"detail.showSaved": "展开已保存的内容",
			"detail.showMore": "继续查看",
			"detail.collapse": "收起",
			"detail.showSaved.field": "展开「{field}」已保存的内容",
			"detail.showMore.field": "继续查看「{field}」",
			"detail.collapse.field": "收起「{field}」",
			"drawer.label": "调试与审计",
			"drawer.reasoning": "推理过程",
			"drawer.input": "模型输入",
			"drawer.prompt": "系统提示词",
			"drawer.output": "原始输出 JSON",
			"drawer.tech": "技术与审计标识",
			"action.copy": "复制",
			"action.copied": "已复制",
			"action.copyFailed": "复制失败",
			"action.expandAll": "展开全部",
			"reason.title": "判断理由",
			"reason.manualNote": "人工备注",
			"reason.modelRationale": "模型判断理由",
			"reason.cwd": "工作目录",
			"reason.requestReason": "申请理由",
			"reason.command": "待审命令",
			"reason.requestedPermission": "申请权限",
			"reason.inferred": "（推断）",
			"reason.sourceNote": "（{source}）",
			"reason.rationaleSource": "理由来源：{source}",
			"detail.delegationDepth": "委派深度：{n}",
			"detail.failureCode": "故障码：{code}",
			"detail.ruleHit": "命中规则：{rule} / {form} / {key}",
			"detail.residualId": "残留标识：{id}",
			"detail.readState": "读取状态：{state}",
			"detail.damagedLinesCount": "损坏行数：{n}",
			"detail.missingParts": "缺失部分：{parts}",
			"detail.degradedCodes": "读取降级：{codes}",
			"detail.loadingMore": "正在读取后续内容…",
			"detail.moreFailed": "没能读取后续内容。已显示的部分仍可查看。",
			"detail.retryMore": "重新读取后续内容",
			"detail.allShown": "已显示这项记录中可读取的全部内容。",
			"detail.savedPart": "当时只保存了部分内容。",
			"detail.removed": "这部分记录已清理。",
			"detail.noPermission": "当前没有权限读取这部分记录。",
			"detail.unknownComplete": "无法确认当时是否保存了完整内容。",
			// 生成截断的独立说明（requirements §6.4.5 第 591 行「确定达到生成上限」）：
			// 只说明本次模型输出被截断，不给任何一段全文贴「已截断」。
			"detail.generationTruncated": "模型达到生成上限，未能给出完整结论。",
			"layer.session": "本会话选择",
			"layer.root": "继承根会话选择",
			"layer.parent-map": "执行助手模型规则",
			"layer.global": "全局默认",
			"layer.follow-parent": "跟随执行助手的模型",
			"layer.unavailable": "没有可用的审查模型",
			// 评分/理由/授权的取值来源注记（design §8.4）：模型实报、未提供、非法值与
			// 插件补写可区分；补写值不冒充模型实际报告。
			"score.note.model": "模型提供",
			"score.note.pluginDefault": "模型未提供；旧版插件补写",
			"score.note.missing": "模型未提供",
			"score.note.invalid": "模型给出的值无效",
			"score.value": "{v}（{note}）",
			"usage.inputTokens": "输入：{n} token",
			"usage.outputTokens": "输出：{n} token",
			"usage.totalTokens": "合计：{n} token",
			"usage.cacheReadTokens": "缓存读取：{n} token",
			"usage.cacheWriteTokens": "缓存写入：{n} token",
			"usage.reasoningTokens": "推理：{n} token",
			"metric.title.model": "审查模型",
			"metric.title.decision": "决定来源",
			"metric.title.timing": "耗时拆解",
			"metric.title.usage": "Token 用量",
			"metric.calls.total": "共调用 {n} 次",
			"metric.calls.attempts": "尝试 {a}",
			"metric.calls.formatRepairs": "格式修复 {b}",
			"metric.calls.rateLimitRetries": "限流退避 {c}",
			"metric.reviewFailure": "转人工前：{text}",
			"metric.usage.input": "输入 {v}",
			"metric.usage.output": "输出 {v}",
			"metric.usage.cacheRead": "（缓存命中 {v}）",
			"metric.usage.none": "未记录用量",
			"metric.timing.total": "审批总计 {v}",
			"metric.timing.queue": "排队 {v}",
			"metric.timing.assemble": "准备材料 {v}",
			"metric.timing.review": "模型审查 {v}",
			"metric.timing.human": "等待人工 {v}",
			"metric.timing.investigation": "调查 {v}",
			"metric.timing.execEstimated": "业务工具执行（估算）{v}",
			"metric.timing.execUnknown": "无法确认业务工具的执行时长",
			"metric.timing.totalTrajectory": "工具行总时长 {v}",
			"metric.originalChoice": "原选 {requested}，{reason}",
			"metric.denialKind": "拒绝类型：{kind}",
			"metric.sourceLine": "来源：{source}",
			"source.model": "审查模型",
			"source.failure": "审批故障",
			"source.unknown": "未知",
			"finishReason.stop": "已正常结束",
			"finishReason.tool-calls": "模型请求调用工具",
			"finishReason.length": "达到生成上限",
			"finishReason.max-tokens": "达到生成上限",
			"finishReason.error": "模型响应出错",
			"finishReason.aborted": "模型响应已中止",
			"finishReason.unknown": "未记录停止原因",
			"capture.off": "不采详情",
			"capture.summary": "摘要",
			"capture.full": "全文",
			"degraded.command": "无法辨认本次操作。",
			"degraded.cwd": "工作目录未知。",
			"degraded.session-cwd": "工作目录未知。",
			"degraded.transcript": "未能读取会话材料。",
			"degraded.transcript-read-failed": "未能读取会话材料。",
			"degraded.transcript-truncated": "只读到了部分会话材料。",
			"degraded.entry": "这条材料只保留了一部分。",
			"degraded.redaction-failed": "旧版未能遮蔽这段内容。",
			"degraded.redaction-ambiguous": "旧版无法确定这段内容的遮蔽范围。",
			"degraded.all": "模型没有给出结论。",
			"degraded.output-truncated": "未能收全模型回复。",
			"degraded.output-empty": "模型没有给出结论。",
			"degraded.superseded": "这次申请已有最终决定。",
			"degraded.queue-overflow": "队列已满（queue-overflow）",
			"degraded.queue-timeout": "排队超时（queue-timeout）",
			"degraded.queue-full": "队列已满（queue-full）",
			"degraded.read-failed": "未能读取记录。",
			"degraded.record-dropped": "容量不足，部分记录未能保存。",
			"degraded.corrupt-lines": "部分记录行已损坏，其余可读内容仍可查看。",
			"degraded.torn-line": "最后一条记录不完整。",
			"degraded.file-store-failed": "记录未能写入磁盘。",
			"degraded.multi-writer": "另一个实例正在写入这个记录目录。请为每个实例使用独立目录。",
			"degraded.dir-unavailable": "记录目录不可用。",
			"degraded.runtime-unavailable": "审批运行时未接入（runtime-unavailable）",
			"degraded.inject-fail": "通知未送达执行助手。",
			"degraded.entries-omitted": "旧记录省略了部分{item}。",
			"degraded.transcript-disabled": "旧版按当时的设置关闭了这项读取。",
			"degraded.trusted-entries-omitted": "旧记录省略了部分{item}。",
			"degraded.trusted-entry": "这条材料只保留了一部分。",
			"degraded.trusted-bytes-truncated": "旧记录省略了部分{item}。",
			"degraded.trusted-disabled": "旧版按当时的设置关闭了这项读取。",
			"degraded.backfill-failed": "旧版补读历史失败。",
			"degraded.legacy-history-disabled": "旧版按当时的设置关闭了这项读取。",
			// §8.2/§8.5 状态词——专用历史工具与旧补取迁移（§6.1）：旧键零值迁移为历史关闭、
			// 事实面不可用、旧返回事件上限到界与共享账本到界（budget-exhausted:〈项〉前缀族）。
			"degraded.ref-bindings-omitted": "旧记录省略了部分{item}。",
			"degraded.evidence-queries-omitted": "旧记录省略了部分{item}。",
			"degraded.budget-exhausted": "旧版达到当时的用量上限：{item}。",
			// 待处理输入投影（§3.2.2 queue 行）：条数省略与单条截断标记（同 entry/trusted-entry 前缀族）。
			"degraded.pending-entries-omitted": "旧记录省略了部分{item}。",
			"degraded.pending-entry": "这条材料只保留了一部分。",
			// §8.2 登记的其余稳定状态码（本地取证根、历史范围、版本与依据缺口）：逐码双语含义，
			// 括号保留原码；未知回落只用于真正未登记的值（design §7.5 生产码集反例核对）。
			"degraded.source-unverified": "无法确认这条材料的来源。",
			"degraded.turn-unverified": "无法确认这条材料属于哪一轮。",
			"degraded.workspace-unavailable": "发起会话无已确认工作目录，本地取证无获准根（workspace-unavailable）",
			"degraded.root-changed": "获准根身份改变或句柄失效，同名替换不当作新授权（root-changed）",
			"degraded.root-rejected": "获准根命中敏感围栏，该根不可用（root-rejected）",
			"degraded.delegation-brief": "委派会话的上级派单来源，可检索但不是授权来源（delegation-brief）",
			"degraded.fixed-version-unavailable": "该段正文不可用。",
			"degraded.pending-unavailable": "已接受待处理输入无法核验，旧宿主形态兼容（pending-unavailable）",
			"degraded.history-partial": "无法读取本次任务的相关历史。",
			"degraded.history-unavailable": "无法读取本次任务的相关历史。",
			"degraded.history-exhausted": "旧版达到当时的用量上限：{item}。",
			"degraded.breaker-open": "旧版处于冷却期，本次没有启动审查。",
			"degraded.material-scope-incomplete": "旧版未能固定所需的材料范围。",
			"degraded.external-condition-unverified": "未能核对影响本次决定的外部条件。",
			"degraded.authorization-basis-missing": "旧版未取得可采用的授权依据。",
			"degraded.context-changed": "用户在审查期间更改了与本次操作有关的要求。",
			"degraded.recheck-incomplete": "要求已改变，原结论不再适用；本次未能完成重新审查。",
			"degraded.recheck-failed": "未能核实一项可能改变决定的信息：{fact}。",
			"degraded.item.entries": "执行记录",
			"degraded.item.trustedEntries": "授权材料",
			"degraded.item.pendingEntries": "待处理输入",
			"degraded.item.evidenceQueries": "历史查询结果",
			"degraded.item.refBindings": "引文关联",
			"degraded.item.trustedBytes": "已取正文（字节）",
			"backfill.none": "旧版没有启动历史补读。",
			"backfill.ok": "旧版已补读历史。",
			"backfill.no-match": "旧版在已查范围内没有找到可信消息。",
			"backfill.failed": "旧版补读历史失败。",
			"backfill.exhausted": "旧版达到当时的用量上限：{item}。",
			"backfill.disabled": "旧版按当时的设置关闭了这项读取。",
			"backfill.omittedNone": "未省略。",
			"backfill.rangeKnown": "省略的事件序号：{range}",
			"backfill.rangeUnknown": "无法确认省略了哪一段。",
			// 可复盘最小集的格式片段（design §8.2）：资格四值、依据形态、登记方与预算计量项
			// 按含义优先显示（括号保留协议枚举原码），未知值保留原串并声明含义未知。
			"authzMode.crossOn": "跨轮授权开启（{name}）",
			"authzMode.crossOff": "跨轮授权关闭（{name}）",
			"eligibility.current-turn": "本轮可信（current-turn）×{n}",
			"eligibility.cross-turn-enabled": "跨轮可采用（cross-turn-enabled）×{n}",
			"eligibility.history-only": "仅历史参考（history-only）×{n}",
			"eligibility.unverified": "未核验（unverified）×{n}",
			// §8.2 引用身份绑定／取证查询／覆盖／材料范围／结算检查的格式片段：协议值（ref
			// token、seq、版本串、稳定码）按原文呈现，枚举含义按界面语言本地化（括号保留原码）；
			// 旧记录的 refs 计数形态走 legacy 行，不冒充绑定清单。
			"absent.unrecordedUnknown": "本次未记录该项，原因未知",
			// 四种已知委派边形态（lib/history-sources.js proveEdge 的闭集；origin 生成处
			// lib/review-arguments.js）：含义先给出、原码随括号保留；未登记来源仍走 unknownEnumText。
			// 授权引文（design §4.6）：摘记与核对结果码；新格式记录无 quote 字段按「未保存、原因未知」说明，
			// 不据缺席断言记录版本（design §7.4）。
			// quote-not-in-segment：§8.2 前瞻枚举成员——当前该失败不落记录面，未来落盘按本键
			// 成词，不走 unknownEnumText 原值回显；quote-no-granting-wording 已退役（仅旧记录兼容）。
			// 跳过分族逐类别两语标签（协议码不改名）：超长行按行计、其余按文件计；
			// 未知码保留原值并说明未知（旧记录缺字段不补造，只是不显示该段）。
			// 截断覆盖（候选／命中／遍历）与跳过分族分别呈现；正常完整结果不带该段。
			// citationsComplete 缺席（绑定被防御上限裁剪时不落全称汇总）时的如实口径：
			// 承认未汇总/未知，不把可见子集全完整当全称结论，也不表述为失败。
			// 结算再核失败原因逐码解释（design §4.5 步骤 4）：稳定码含义分键、原码随行；
			// 闭集外的值显示「含义未知」并保留原值（design §7.5 不冒充可解）。
			"budgetItem.toolRounds": "工具轮（toolRounds，审批内累计）＝{n} 轮",
			"budgetItem.toolCalls": "取证工具调用（toolCalls，审批内累计）＝{n} 次",
			"budgetItem.modelCalls": "模型流（modelCalls，含重试与复核）＝{n} 次",
			"budgetItem.capturedEvents": "捕获事件（capturedEvents，含重复扫描）＝{n} 条",
			"budgetItem.scannedEvents": "扫描事件（scannedEvents，审批内累计）＝{n} 条",
			"budgetItem.capturedBytes": "捕获正文（capturedBytes，脱敏前原文）＝{n} 字节",
			"budgetItem.scannedBytes": "扫描字节（scannedBytes，历史与本地累计）＝{n} 字节",
			"budgetItem.directories": "目录（directories，审批内累计）＝{n} 个",
			"budgetItem.fileCandidates": "文件候选（fileCandidates，审批内累计）＝{n} 个",
			"budgetItem.modelOutputBytes": "单流模型输出（modelOutputBytes，单次上限）＝{n} 字节",
			"budgetItem.cumulativeModelOutputBytes": "模型输出（cumulativeModelOutputBytes，累计）＝{n} 字节",
			"budgetItem.resultBytes": "单次返回（resultBytes，单次上限）＝{n} 字节",
			"budgetItem.returnedBytes": "返回字节（returnedBytes，累计）＝{n} 字节",
			"budgetItem.modelInputBytes": "单次模型输入（modelInputBytes，单次上限）＝{n} 字节",
			"budgetItem.cumulativeModelInputBytes": "模型输入（cumulativeModelInputBytes，累计）＝{n} 字节",
			"enum.unknown": "{v}（含义未知）",
			"readState.complete": "完整",
			"readState.partial": "部分（有损坏或未写完的行）",
			"readState.unreadable": "无法读取",
			"level.risk.low": "低",
			"level.risk.medium": "中",
			"level.risk.high": "高",
			"level.risk.critical": "严重",
			"level.risk.unknown": "未知",
			"level.auth.unknown": "未知",
			"level.auth.low": "低",
			"level.auth.medium": "中",
			"level.auth.high": "高",
			"source.rule": "专项规则",
			// 已有模型允许建议、规则核对未通过时按「规则判断」显示（requirements §6.4.5 第 622 行）；
			// H1—H3 仍是「专项规则」，两者不能混标。
			"source.ruleCheck": "规则判断",
			// 「自定义规则」只用于升级前被用户自设文本拒绝规则拒绝的旧记录（requirements §6.4.5、§3.4；
			// design §5.4）：记录只存 decisionSource=rule，由 LEGACY_CUSTOM_RULE_PREFIXES 按当时的理由句识别。
			"source.custom": "自定义规则",
			"source.hard": "专项规则",
			"source.llm": "审查模型",
			"source.human": "人工作答",
			"source.timeout": "超时",
			"source.gateway": "人工通道已关闭",
			"source.signal": "原请求已取消",
			"source.error": "审批故障",
			"stage.intake": "收到申请",
			"stage.passthrough": "由 DSH 处理",
			"stage.screened": "检查接管条件和规则",
			"stage.queued": "排队",
			"stage.assembling": "准备材料",
			"stage.reviewing": "模型审查",
			"stage.rechecking": "核对变化",
			"stage.waiting-human": "等待人工作答",
			"stage.settled": "审批结束",
			"stage.error": "发生错误",
			"failureCategory.queue-timeout": "排队超时",
			"failureCategory.queue-full": "队列已满",
			"failureCategory.review-budget": "总审查时限已到",
			"failureCategory.assemble-failed": "材料准备失败",
			"failureCategory.assemble-timeout": "材料准备超时",
			"failureCategory.review-timeout": "模型审查超时",
			"failureCategory.review-failed": "自动审查失败",
			"failureCategory.human-timeout": "人工等待超时",
			"failureCategory.human-unavailable": "人工审批不可用",
			"failureCategory.plugin-stopped": "插件已停止",
			"failureCategory.format-invalid": "模型回复不含有效的审批结论。",
			"failureCategory.invalid-verdict": "结论无效",
			"failureCategory.internal-error": "插件内部错误",
			"failureCategory.unknown": "原因未知",
			"origin.main": "主会话",
			"origin.fork": "分叉会话",
			"origin.subagent": "委派子代理",
			"origin.ambiguous": "无法确认会话类型",
			"legacy.row": "自动审批 · {tool} · {outcome} · {duration}",
			"legacy.outcome.allowed-once": "允许一次",
			"legacy.outcome.rejected": "已拒绝",
			"legacy.outcome.cancelled": "已取消",
			"legacy.outcome.unavailable": "不可用",
			"field.reviewer.allowShareReads": "允许审查器读取共享盘",
			"field.reviewer.timeoutMs": "单次审查时限（秒）",
			"field.ui.trace.ownView": "显示审查记录页",
			"help.ui.trace.ownView": "关闭后隐藏记录视图，不再为该视图读取历史列表。新审批仍按「记录内容」保存，旧记录不会因此删除。",
			"hint.ui.trace.ownView": "打开记录页时按需读取历史记录。",
			"field.ui.trace.capture": "审查记录采集",
			"help.ui.trace.capture": "不采详情时仍保留基本结果；全文另保存实际取得的提示、输入和模型回复。减少采集不会删除旧记录。",
			"hint.ui.trace.capture": "默认保存摘要。选择全文可能在本机保存私人资料。",
			// 三项热生效记录设置（design B §3）：磁盘保留按会话数与总字节两个维度，保存热生效；
			// 读取不再受旧条数或单字段字节上限限制，按需分页与长内容分段属记录页后续工作。
			"field.ui.trace.diskKeepSessions": "保留已结束会话数",
			"help.ui.trace.diskKeepSessions": "设正整数后，超过数量的最久未写已结束会话记录会被清理。留空不自动删除。",
			"hint.ui.trace.diskKeepSessions": "留空表示不自动删除。",
			"validate.min": "{label} 需要不小于 {min} 的整数。",
			"validate.positiveInt": "请输入不小于 {min} 的整数。",
			"validate.seconds": "请输入不小于 1 的秒数（建议不小于 10 秒）。",
			"validate.unlimited": "留空表示不限。",
			"validate.rowMaxRequired": "每行须填不小于 1 的上限，清空即删除该行。",
			"option.ui.trace.capture.off": "不采集详情",
			"option.ui.trace.capture.summary": "仅摘要",
			"option.ui.trace.capture.full": "全文",
			"field.mode": "启用自动审批",
			"field.allowEscalationTo": "最高可批权限",
			"field.fallback": "自动审查未允许时",
			"field.ui.inject": "给执行助手的审批通知",
			"field.concurrency.max": "全局同时审查上限",
			"field.language.ui": "界面与理由语言",
			"validate.number": "{label} 需要非负整数。",
			"validate.option": "请选择 {label} 支持的选项。",
			"validate.duplicate": "{label} 中有重复项：{item}。",
			"validate.limit": "{label} 超过允许的上限（{limit}）。",
			"validate.ruleRow": "第 {row} 条规则无效：{reason}。尚未保存。",
			"option.language.ui.auto": "跟随 DSH",
			"option.language.ui.zh": "中文",
			"option.language.ui.en": "英文",
			"help.language.ui": "选择跟随 DSH 时，插件随宿主界面切换。已有记录中的原始命令和模型回复保持原样。",
			"hint.trigger.presets": "只有使用所选预设的会话才交给插件审查。",
			"field.trigger.subagents": "自动审批子代理的提权申请",
			"option.trigger.subagents.review": "开启",
			"option.trigger.subagents.skip": "关闭",
			"hint.trigger.subagents": "开启后，只要主会话处于「自动审批」模式，它派出的子代理发起提权也会一并自动审查。你可以在子代理自己的子会话里单独切换它的审查模型；若审查未通过，子代理无法弹出人工确认卡，会直接拒绝。",
			"help.trigger.subagents": "插件不会扩大子代理的沙箱。插件接管的子代理申请不能转人工；关闭时由 DSH 处理。",
			"hint.reviewer.model": "没有适用的会话选择或匹配规则时使用。",
			"hint.effort": "选择「自动（模型默认）」时，沿用 DSH 或模型服务的默认强度。",
			"hint.reviewer.parentModelRules": "本会话和委派根会话都没选审查模型时，才按当前执行助手的模型匹配。",
			"hint.language.ui": "选择插件设置、审批卡和记录使用的语言。",
			"hint.reviewer.timeoutMs": "准备材料、调查和模型判断共用这段时间，排队不占用。建议不小于 10 秒。",
			"hint.reviewer.allowShareReads": "关闭时自动跳过 UNC（`\\\\server\\share`）、映射网络盘与符号链接；开启后仅在本次判断需要时只读查看，不扩大执行助手权限。",
			// 共享盘读取开关的展开说明（design §10.2）：不重复常驻短句，解释关闭开关对已有资料和执行助手权限的影响。
			"help.reviewer.allowShareReads": "关闭后，审查器不再主动读取共享盘。已进入会话的资料仍可能用于审查，已发送的内容也不会收回。此开关不改变执行助手的权限或哪些操作需要审批。",
			// 非 Windows 上开关不限制主动读取（requirements 第 441—442 行）：仍须说明已有会话资料、已发送内容与权限范围；
			// 只删掉“关闭后不再主动查询共享盘”这一句，平台限制与仍为真的后果同处可见。
			"help.reviewer.allowShareReads.platform": "此平台无法识别已挂载的网络目录。即使关闭共享盘读取，审查器也可能读取其中的文件并将有关内容发给所选模型。已进入会话的资料仍可能用于审查，已发送的内容也不会收回。此开关不改变执行助手的权限或哪些操作需要审批。",
			"shareReads.platformLimit": "此平台无法识别已挂载的网络目录。即使关闭共享盘读取，审查器也可能读取其中的文件并将有关内容发给所选模型。",
			// 盘符类型查询持续不可用时的就地提示（requirements §6.4 第 443—444 行、design §10.2）：用平常话说明原因、影响和处理办法，不显示错误码。
			"hint.mode": "开启后，符合条件的升权申请由插件先审查，通过后直接执行；关闭则全部交回 DSH 原生审批。",
			"hint.allowEscalationTo": "超过此权限的申请会被直接拒绝。",
			"hint.fallback": "有些请求会直接拒绝，例如命中拒绝规则。这些请求不会转给人工。由插件接管的委派子代理请求也不会转给人工。",
			"hint.ui.inject": "选择哪些结果要通知发起操作的助手。",
			"hint.concurrency.models": "每行填完整的供应商/模型与不小于 1 的并发上限；清空上限即删除该行。",
			"hint.concurrency.max": "留空表示不限。提高上限会立即唤醒排队的申请；降低不中断正在进行的审查。",
			// 「补取」内嵌 \u2060 词连接符：中文逐字换行不把术语拆成
			// 「补／取」孤字（可信上下文与补取各说明句在窄栏下实测发生过句末拆词）。
			// 证据预算 14 键的常驻说明（design §3.6/§7.2）：单位、生效缺省与 0 值语义。
			"help.concurrency.models": "按模型单独限制同时进行的审查数，与全局上限同时生效。",
			"help.concurrency.max": "同一时刻最多同时进行的审查数。按模型的单独限速在下方另行设置。",
			// 预算、时限与轮次的展开帮助（design §3.6/§7.2）：生效值来源（未显式设置＝生效缺省）、
			// 单位、合法区间（非负整数；毫秒键上界 2147483647）、0 值语义与到界后果；
			// 帮助只陈述当前生效缺省、显式覆盖、恢复默认与下一请求生效（design §7.2）。
			"auth.risk": "开启后，由审查模型核对旧授权是否仍适用于本次操作。如果模型判断错误，可能允许不该执行的操作。只有在模型能可靠核对时才开启。",
			// 四类风险双分支（design B 风险表）：当前生效句与「本次保存将开启或扩大」句各自按适用
			// 事实出现，共同风险句两分支同时适用时不重复。
			// 风险两分支（requirements §6.4.2 第 588—589 行）：当前生效与「保存后」分别按适用事实出现；
			// 状态短语与共同后果分行显示，不用旧线风险句代替原文。
			"risk.takeover.configBlocked": "插件配置无效，暂由 DSH 审批。请检查 DSH 启动日志，修正配置后再试。",
			// 名单含官方 auto（requirements §6.4 第 609 行、§6.1 第 396 行）：该项无效，提供定位与移除办法。
			"risk.autoInList": "接管名单里有官方自动审查（auto）。本插件不会接管该预设。请从名单中移除 auto 并保存。",
			"risk.autoInList.remove": "移除该项",
			"risk.takeover.expanded": "保存后，更多升权申请将交给插件审查。",
			"risk.capture.current": "正在保存全文记录",
			"risk.capture.full": "保存后将开始保存全文记录。",
			"risk.capture.risk": "本机记录可能包含私人对话、命令和模型回复。",
			"risk.records.view": "查看记录设置",
			"risk.locate": "检查「{field}」",
			// 送审内容分组（requirements §6.4.3「选择发给审查模型的内容」原文；语义按 design §7.2 送审内容分组）。
			"native.missing": "缺少 {component}，暂时不能读取本地文件来审查。请联系 DSH 管理员核对安装。",
			"native.unsupportedVersion": "暂时不能读取本地文件来审查。当前组件版本为 {installedVersion}，需要 {supportedVersions}。请检查 DSH 是否需要更新或修复。",
			"native.loadFailed": "本地文件取证组件未能加载。请查看加载错误，并请 DSH 管理员检查安装。",
			"native.unknown": "暂时不能读取本地文件来审查。原因未确认，请联系 DSH 管理员排查。",
			"native.impact": "目前不能用本地文件取证。如果其他证据足以核实本次操作，审查仍可继续；确实缺少必要证据时，不会自动允许。",
			"datause.title": "审查会使用哪些资料",
			"datause.recommend": "建议选用能读懂长对话与脚本的模型（如 DeepSeek V4.1 Flash、GLM-5.4）。",
			"datause.body": "送审时会把判断所需的命令、相关对话和文件内容发给所选模型服务，启用前请确认所选服务适合处理这些资料。",
			// 安装状态与本地文件服务不可用的说明（requirements §6.4 第 607–608 行）：来源是 getState.install；
			// 0.3.0 线已退役迁移/数据发送接受机制（requirements §5.3.1），不再有逐项清单与效果句。
			"install.loading": "正在读取安装状态…",
			"install.incomplete": "安装尚未完成。",
			"install.failed": "插件未能加载。",
			"install.unknown": "无法确认安装状态。",
			"install.fileServiceUnavailable": "DSH 暂时不能为审查读取本地文件。请联系管理员检查文件服务。",
			"install.detail": "详情：{detail}",
			"card.clearStagedNote": "保存后取消此处的单独设置。",
			// 设置页每个字段的来源行（design §10.2 来源行；§6.4.2 「来源：{source}」与五项取值）。
			"card.source": "来源：{source}",
			"value.off": "关闭",
		};
		const en = {
			"card.unset": "Default (follow acting model)",
			"card.map.parent": "Assistant model",
			"card.map.add": "Add row",
			"card.map.remove": "Remove",
			"card.map.col.scope": "Scope",
			"card.map.col.parent": "Assistant model",
			"card.map.col.reviewer": "Review model",
			"card.map.col.effort": "Reasoning effort",
			"card.map.col.action": "Actions",
			"card.map.custom": "Custom…",
			"card.map.placeholder.parent": "Assistant model ID",
			"card.map.placeholder.provider": "Provider ID",
			"card.map.duplicate": "Each provider and assistant model combination can have only one rule.",
			"card.map.incomplete": "This row has no assistant model and will not be saved.",
			"card.map.targetIncomplete": "This row has no complete review model and will not be saved.",
			"card.map.backToList": "Choose from list",
			"option.scope.any": "Any provider",
			"option.scope.named": "Specific provider",
			"warn.modelIssue.global": "The default review model is unavailable: {reason}.",
			"warn.modelIssue.rule": "The model selected by this rule is unavailable: {reason}.",
			"warn.modelIssue.session": "The model selected for this session, {model}, is unavailable: {reason}.",
			"warn.modelIssue.root": "The model selected in the root session, {model}, is unavailable: {reason}.",
			"warn.modelIssue.effortUnsupported": "This model does not support {effort}. The plugin will omit the effort setting.",
			"warn.modelIssue.fallback": "Using {model} instead ({source}).",
			"warn.modelIssue.noFallback": "No other review model is available.",
			"warn.modelIssue.globalUnset": "No default review model is set. When review falls back to this setting, the plugin makes a separate call to the assistant’s current model, outside the assistant’s session.",
			"warn.modelIssue.followFailed": "A separate review call could not be made with the assistant’s current model.",
			"warn.modelIssue.globalSuspended": "The default review model is unavailable and no other model can be used for this request.",
			"warn.modelIssue.suspendedReason": "There are still {n} model calls with unconfirmed exit; sending reviews on this route is paused.",
			"warn.modelIssue.recovery": "Your original choice is restored automatically once fewer than {threshold} unconfirmed model calls remain; if the count never drops below that, restart DSH.",
			"health.unconfirmedTotal": "There are still {n} model calls with unconfirmed exit.",
			"health.limitExceeded": "Requests actually handled by the provider may temporarily exceed the limit you set.",
			"health.routeSuspended": "{provider}/{model}: reviewing paused (still {n} model calls with unconfirmed exit).",
			"health.recovery": "Restores automatically once fewer than {threshold} unconfirmed model calls remain; if the count never drops below that, restart DSH.",
			"health.reservedTotal": "{n} reviews started before the plugin was stopped have not yet finished and still occupy concurrency slots.",
			"health.reservedRecovery": "The background work has not been confirmed to have ended. Its slots will be released once it ends. If this persists, ask your DSH administrator to check.",
			"a11y.rowField": "Row {row}: {field}",
			"a11y.removeRow": "Remove row {row}",
			"a11y.expandGroup": "Expand {group}",
			"a11y.collapseGroup": "Collapse {group}",
			"a11y.viewField": "View {field}",
			"composer.ruleNext": "This session uses {model} according to its matching rule.",
			"card.field.defaultModel": "Default review model",
			"card.field.parentModelRules": "Match review model by acting model",
			"card.field.concurrencyModels": "Rate-limit individual models",
			"card.cmap.unset": "Not selected",
			"card.cmap.col.model": "Review model",
			"card.cmap.col.max": "Concurrency limit",
			"card.cmap.placeholder": "Provider/model ID",
			"card.cmap.duplicate": "Each provider and model can have only one concurrency limit.",
			"card.cmap.badRoute": "Enter both the provider and the model ID.",
			"card.cmap.badMax": "Enter a whole number of at least 1 as the limit.",
			"card.cmap.incomplete": "This row has no model and will not be saved.",
			"card.effort.unsupported": "Unsupported",
			"effort.default": "Auto (model default)",
			"effort.autoShort": "Auto",
			"card.override": "Custom setting",
			"group.core": "Core settings",
			"group.core.hint": "Turn on auto approval, choose the default review model and reasoning effort, and set what happens when a request is not approved and how long a review may take.",
			"group.safety": "Safety & appearance",
			"group.safety.hint": "Set how strictly delete rules are blocked, network share access, the card shown during review, and whether delegated agent escalations are reviewed.",
			"group.concurrency": "Concurrency & model rules",
			"group.concurrency.hint": "Limit how many reviews run at once, pick review models by acting model, and rate-limit individual models.",
			"group.records": "Records, language & notices",
			"group.records.hint": "Choose the UI and rationale language, which results are announced to the assistant, what is recorded, and how many finished sessions are kept.",
			"summary.on": "On",
			"summary.off": "Off",
			"summary.core": "Auto approval: {on} · Model: {model} · Limit: {limit}",
			"summary.core.modelFollow": "follow acting model",
			"summary.core.limit": "{n} s",
			"summary.safety": "H2: {h2} · Shares: {share} · Card: {card} · Subagents: {subagent}",
			"summary.safety.h2Strict": "strict literal",
			"summary.safety.h2Recurse": "recursive & auto-vars",
			"summary.safety.cardCompact": "compact bar",
			"summary.safety.cardExpanded": "expanded",
			"summary.safety.subagentReview": "review",
			"summary.safety.subagentSkip": "skip",
			"summary.concurrency": "Global limit: {max} · Per task: {task} · {rules} rule(s) · {limits} rate limit(s)",
			"summary.concurrency.serial": "serial",
			"summary.concurrency.parallel": "{n} at once",
			"summary.records": "UI: {lang} · Records: {capture} · Keep: {keep}",
			"summary.records.langAuto": "follow DSH",
			"summary.records.langZh": "Chinese",
			"summary.records.langEn": "English",
			"summary.records.captureOff": "off",
			"summary.records.captureSummary": "summary",
			"summary.records.captureFull": "full",
			"summary.enabled.off": "Auto approval is turned off in the config file (enabled=false). Edit the config file and restart DSH to turn it on.",
			"summary.autoInList": "Official auto listed",
			"configError.title": "The plugin configuration is invalid, so DSH is handling approvals. Fix these fields and reload:",
			"configError.other": "The value of {path} is invalid. Correct it in the config file or remove the key.",
			"configFix.concurrency.max": "In the config file, set concurrency.max to an integer of at least 1, or remove the key.",
			"configFix.concurrency.models.max": "In the config file, set that row's max to an integer of at least 1, or remove the row.",
			"summary.takeover.blocked": "The plugin configuration is invalid. DSH is handling approvals.",
			"summary.takeover.scope": "View approval scope",
			"card.resetField": "Restore default",
			"card.resetField.aria": "Restore the default for {field}",
			"card.clearUnlimited": "Clear to unlimited",
			"card.save": "Save settings",
			"card.saving": "Saving…",
			"card.failed": "Could not save. Your edits are still here. Try again.",
			"card.unsaved": "You have unsaved changes.",
			"card.leaveWarning": "If you leave this page, you’ll lose your unsaved changes.",
			"save.status.rereadFailed": "Could not load settings.",
			"save.status.noResponse": "The settings service did not respond. Reload settings to check whether the change was saved.",
			"save.status.rereadLoading": "Reloading…",
			"save.status.saved": "Settings saved.",
			"save.status.unconfirmed": "The save request was submitted, but the change has not been confirmed. Reload settings.",
			"save.status.mismatch": "The saved value differs from your edit: {field}. Your draft has been kept.",
			"save.status.effectiveMismatch": "{field} was saved but is not yet in effect. Reload settings.",
			"save.status.unreset": "{field} still has a custom setting and is not inheriting its value.",
			"save.status.unresetNext": "Remove this field’s override in DSH configuration. Leave other fields unchanged.",
			"save.reread": "Reload",
			"card.readonly": "This page is read-only. Open plugin settings on the device running DSH.",
			"help.expand": "Help",
			"help.collapse": "Hide help",
			"help.trigger.presets": "The plugin never handles the official Auto preset (auto). An empty list matches no known preset. When a preset cannot be read, the “When the permission preset is unknown” setting applies.",
			"help.reviewer.parentModelRules": "The plugin first matches the exact provider and model, then the same model from any provider. Each condition can have only one rule.",
			"help.reviewer.model": "The plugin checks this session first. For a delegated agent with no choice, it checks the root session next. It then checks the rules for the acting model. If the selected model is unavailable, it tries the global default directly.",
			"help.effort": "The default may not be low. Time and cost can vary. If you want low effort, select low on a model that supports it.",
			"help.reviewer.timeoutMs": "Total time shared by material preparation, investigation, compression and retries; retries do not restart the timer. Enter a positive whole number of seconds; at least 10 seconds is recommended.",
			"help.mode": "When off, DSH handles new requests. Changing the mode does not revoke earlier decisions or delete records or session model choices.",
			"help.allowEscalationTo": "An action within this limit still has to pass the rules and review.",
			"option.rules.h2Mode.strict": "Strict literal paths (default: block recursive or forced deletes with non-literal targets)",
			"option.rules.h2Mode.recurse-and-autovar": "Recursive & auto-vars (experimental: block recursive non-literal deletes and read-only auto-vars like `$HOME`; let model judge single-file `-Force $tmp`)",
			"field.rules.h2Mode": "H2 static rule strictness",
			"hint.rules.h2Mode": "Controls how strictly delete commands (the H2 rule) are blocked. The experimental tier is looser and may allow more deletes with variables.",
			"help.rules.h2Mode": "Strict: recursive or forced deletes whose target path contains a variable are always blocked. Experimental: only recursive non-literal deletes and read-only auto-vars like `$HOME` are blocked; single-file `-Force $tmp` goes to the review model.",
			"field.ui.cardStyleDuringReview": "Card style during review",
			"option.ui.cardStyleDuringReview.compact": "Compact status bar",
			"option.ui.cardStyleDuringReview.expanded": "Expanded with manual buttons",
			"hint.ui.cardStyleDuringReview": "The compact bar shows the status and a command summary; the buttons appear after you choose Inspect / Take over.",
			"help.ui.cardStyleDuringReview": "Either way, the card switches to a yellow warning card at the top when your decision is needed.",
			"field.concurrency.perTask": "Allow parallel reviews within one task",
			"field.concurrency.perTaskCount": "Max simultaneous reviews per task",
			"hint.concurrency.perTask": "By default, reviews within one task run one at a time. Turn on to allow 2 or more; mind the risk notice below.",
			"help.concurrency.perTask": "Requests within one task are reviewed one at a time by default to avoid duplicate concurrent execution. When on, several requests from the same task can be reviewed at once.",
			"risk.taskConcurrency.title": "Risk notice (concurrency race conditions)",
			"risk.taskConcurrency.order": "Order and state races: Two actions touching the same files or directory may execute out of order or invalidate each other's assumptions after parallel approval.",
			"risk.taskConcurrency.duplicate": "Duplicate one-time actions: Two concurrent requests for a one-time irreversible operation may each be approved because neither sees the other as completed yet.",
			"option.safety.advanced": "Takeover presets & maximum permission",
			"option.concurrency.modelRules": "Match review model by acting model",
			"option.concurrency.rateLimits": "Rate-limit individual models",
			"tag.experimental": "Experimental",
			"tag.subagent": "Subagent",
			"option.unlimited": "Unlimited",
			"option.blankUnlimited": "Leave blank for unlimited",
			"hint.timeoutZero": "0 s = time out immediately.",
			"help.fallback": "Forked sessions can go to manual approval just like main sessions. In both, the separate “Show the approval card during review” setting controls whether you can answer before review finishes.",
			"help.ui.inject": "Notices explain the decision, key reasons and applicable next steps. You can omit approvals or turn off notices entirely. Review records are configured separately.",
			"composer.label": "Review model",
			"composer.openSettings": "Open plugin settings",
			"composer.officialAuto": "Official Auto (auto) is active. This plugin is inactive in this session.",
			"composer.title": "Choose a review model for this session. A root session’s choice also applies to delegated agents without their own choice.",
			"composer.rootChoice": "Root session choice: {model}",
			"composer.actualModel": "Model used: {model}",
			"composer.actualUnknown": "The model in use could not be confirmed.",
			"composer.source": "Source: {source}",
			"composer.currentSource": "Current: {source}",
			"composer.unspecified": "Not specified",
			"composer.empty": "No models available",
			"composer.catalogFailed": "Could not load the model catalog. Check the model service and try again.",
			"composer.failed": "Could not change this session’s review model.",
			"composer.error.invalidModelRef": "Enter the provider and the full model ID.",
			"composer.error.storeUnwritable": "Could not write the local model choice. The previous setting is unchanged.",
			"composer.error.storeCapacityFull": "The storage limit has been reached. This choice was not saved; existing choices are unchanged.",
			"composer.error.storeBackupFailed": "The damaged choices file could not be backed up and was not overwritten. Check local storage and try again.",
			"composer.storeReadFailed": "Could not read the saved review model choices. Check local storage.",
			"composer.storeCorrupt": "The session model choices file is damaged. It will be backed up before the next save. Earlier choices must be set again.",
			"composer.storeDamaged": "Some session review model choices are damaged. The plugin will back up the original file before the next save.",
			"composer.storeReselect": "Select the review model for this session again.",
			"composer.storeRecovered": "The original file was backed up to {file}. This choice has been saved. Set the other sessions’ choices again.",
			"composer.storeRecoveredDamaged": "The original file was backed up to {file}. This choice has been saved.",
			"composer.fallbackBadge": "Fallback",
			"composer.pendingSession": "This setting will apply when the session starts.",
			"composer.restoreDefault": "Restore default (follow acting model)",
			"composer.restoreDefaultOnly": "Restore default",
			"composer.restoreDefaultGlobal": "Restore default (global default {model})",
			"composer.restoreDefaultRoot": "Restore default (root session choice {model})",
			"composer.restoreDefaultRule": "Restore default (matched by acting model to {model})",
			"composer.effortDefaultNote": "Model default {id}",
			"composer.takeoverNext": "The plugin will make a separate call to {model} for the next review.",
			"card.presets.label": "Takeover presets",
			"card.presets.empty": "No presets selected",
			"card.presets.count": "Selected: {n}",
			"card.presets.default": "Default",
			"card.presets.none": "No known preset will use automatic approval.",
			"card.presets.missing": "This configured preset is not in the catalog: {preset}. Check whether it is still enabled in DSH.",
			"card.presets.unavailable": "Could not load the permission preset catalog. Check the DSH permission preset service and try again.",
			"presetRepair.missing": "Auto approval is missing from the permissions menu and cannot be selected.",
			"presetRepair.oldTable": "DSH is using a previously saved list of presets that does not include the new option.",
			"presetRepair.catalogUnreadable": "Could not read the list of presets to check whether Auto approval is missing.",
			"presetRepair.add": "Add the Auto approval preset",
			"presetRepair.confirm": "Confirm addition",
			"presetRepair.cancel": "Cancel",
			"presetRepair.recheck": "Check the preset list again",
			"presetRepair.confirmNeed": "DSH will add Auto approval to the current profile, “{profile}”. It uses the workspace-write sandbox. Wider access still requires approval.",
			"presetRepair.confirmPreserve": "Existing options and default permissions stay the same. Adding the preset does not switch any session or change which presets the plugin covers.",
			"presetRepair.confirmUninstall": "DSH will save this option. It may remain after you uninstall the plugin, but the plugin will no longer handle approvals.",
			"presetRepair.sessionRead": "DSH may need to read sessions locally to check their permissions and avoid changing them. The plugin will not send session content to a model for this check.",
			"presetRepair.reload": "DSH reloads its permission service when adding the preset. Save your work first. Wait until this finishes before starting tasks or changing permissions.",
			"presetRepair.notWritable": "Open local settings on the device running DSH with an account allowed to change this profile.",
			"presetRepair.notReady": "The DSH configuration or permission service is not ready. Check again later.",
			"presetRepair.cannotConfirm": "Could not verify that only this profile would change. The preset was not added.",
			"presetRepair.shared": "Shared configuration or startup settings control this list. Ask the administrator to check them.",
			"presetRepair.sameName": "A preset with this name already has different settings. The plugin will not replace it.",
			"presetRepair.wouldChange": "Existing permissions or sessions might change. The preset was not added. Ask the administrator to check.",
			"presetRepair.unsafeNow": "Reloading the permission service now could interrupt sessions. Finish active work and pending approvals, then check again.",
			"presetRepair.dirty": "Save or discard pending edits first.",
			"presetRepair.restart": "Save your work first. When it is safe to restart DSH, restart it and open plugin settings before starting any tasks.",
			"restartRequired.service": "The plugin was just re-enabled from a disabled state. Restart DSH for it to take effect. Save your work, then restart DSH and reopen plugin settings.",
			"restartRequired.short": "Restart DSH",
			"restartRequired.pending": "{n} pending approval(s) cannot be answered before the restart. Restart DSH, then reopen plugin settings.",
			"presetRepair.stale": "The configuration or session state changed. Check again before deciding whether to add the preset.",
			"presetRepair.already": "Auto approval is already in the list. No change is needed.",
			"presetRepair.checking": "Checking permissions and session state…",
			"presetRepair.submitting": "Adding Auto approval…",
			"presetRepair.added": "Auto approval has been added. No session was switched. To use it, select it in the session’s permissions menu.",
			"presetRepair.menuHint": "If the new option is not visible, save your drafts and refresh the page.",
			"presetRepair.notAdded": "Could not add the preset. The original settings are confirmed unchanged.",
			"presetRepair.writtenNotEffective": "The configuration was saved, but the option is not yet in the permissions list.",
			"presetRepair.unknown": "It is unclear whether the preset was added. Check again before submitting another request.",
			"presetRepair.recoveryFailed": "DSH could not restore the original settings. Stop using Auto approval and ask the administrator to check the configuration.",
			"presetRepair.guidance": "Check the permissions menu, default permissions, and the plugin’s takeover scope.",
			"preset.builtin.auto-approve.label": "Auto approval",
			"preset.builtin.auto-approve.description": "By default, this preset uses the same sandbox and approval policy as `workspace-write`. The plugin reviews escalation requests within its configured scope.",
			"preset.officialAuto.label": "Official Auto (auto)",
			"preset.officialAuto.tag": "Not handled by this plugin",
			"card.valueUnset": "Not set",
			"unit.bytes": "bytes",
			"card.bool.on": "On",
			"card.bool.off": "Off",
			"card.value.unset": "Not set; using the default",
			"option.mode.rules": "On",
			"option.mode.off": "Off (DSH handles approvals)",
			"option.allowEscalationTo.workspace-write": "Workspace write access",
			"option.allowEscalationTo.danger-full-access": "Full access",
			"option.fallback.reject": "Reject",
			"option.fallback.ask": "Ask for a manual decision",
			"option.ui.inject.all": "Approvals, denials, timeouts, and failures",
			"option.ui.inject.reject": "Denials, timeouts, and failures only",
			"option.ui.inject.off": "Do not send",
			// Evidence-send phases (approved copy from requirements 6.4.3; the waiting phase adds
			// where to answer since the take-over card itself stays muted).
			"cardstate.waiting.deny": "The model did not approve this action. Reason: {reason}.",
			"cardstate.waiting.denyNoReason": "The model did not approve this action and gave no reason.",
			"cardstate.waiting.timeout": "Automatic review timed out without a decision.",
			"cardstate.waiting.queueTimeout": "The queue wait expired before model review began.",
			"cardstate.waiting.queueFull": "The queue is full. This request did not reach model review.",
			"cardstate.waiting.queueDisabled": "The request could not start immediately and queueing is disabled.",
			"cardstate.waiting.assembleTimeout": "Preparing the material timed out before model review began.",
			"cardstate.waiting.risk": "The model identified a risk: {reason}",
			"cardstate.waiting.authorization": "Authorization does not cover: {scope}",
			// Structured conclusion rows (requirements §6.4.4 line 542; labels §6.4.5 line 571, levels line 570).
			"conclusion.riskLevel": "Risk level",
			"conclusion.authorizationLevel": "Authorization level",
			"conclusion.line": "{label}: {value}",
			// Unverified facts and remaining checks (requirements 6.4.4 line 542 "Still to be checked: {fact}",
			// 6.4.7 line 611 "You can continue checking {source}.", with the same role words as the server).
			"conclusion.unverifiedFact": "Still to be checked: {fact}",
			"conclusion.permissionTarget": "whether the existing authorization covers this permission change",
			"conclusion.continueFrom": "You can continue checking {source}.",
			"conclusion.continueFrom.source": "{source} from event number {from}",
			"conclusion.unverified.session-material": "new session material in {source} since the review material was captured",
			"conclusion.unverified.pending-input": "accepted input awaiting processing in {source}",
			"conclusion.unverified.other": "the review material needed to recheck this decision",
			"conclusion.source.current": "the current session",
			"conclusion.source.parent": "the parent session",
			"conclusion.source.root": "the root session",
			"conclusion.source.ancestor": "the ancestor session",
			"conclusion.source.generic": "the session",
			"level.risk.low": "Low",
			"level.risk.medium": "Medium",
			"level.risk.high": "High",
			"level.risk.critical": "Critical",
			"level.risk.unknown": "Unknown",
			"level.authorization.unknown": "Unknown",
			"level.authorization.low": "Low",
			"level.authorization.medium": "Medium",
			"level.authorization.high": "High",
			"cardstate.waiting.error": "Automatic review could not finish. This is not a determination that the action is unsafe.",
			"cardstate.waiting.providerRateLimited": "The model service rate-limited the review even after short backoff retries. Retry later or lower the concurrency limit for this model.",
			"dock.title": "Waiting for approval",
			"dock.reasonFallback": "{tool} is requesting additional permission.",
			"dock.command": "Command",
			"dock.action.program": "Program text",
			"dock.action.arguments": "Action arguments",
			"dock.action.reason": "Reason for the request",
			"dock.commandPreview": "Command preview",
			"dock.commandLoading": "Loading full text…",
			"dock.commandMissing": "This action has no command text to display.",
			"dock.commandReadFailed": "Could not load the full text. The preview is shown.",
			"dock.commandUnavailable": "The full text of this request is unavailable.",
			"dock.commandEnded": "This approval has ended and its full text is no longer available.",
			"dock.reloadFull": "Reload full text",
			"dock.expand": "Expand",
			"dock.collapse": "Collapse",
			"dock.reject": "Reject",
			"dock.allowOnce": "Allow once",
			"dock.aria.card": "{action}: waiting for approval",
			"dock.aria.expand": "Expand full text for {action}",
			"dock.aria.collapse": "Collapse full text for {action}",
			"dock.aria.reject": "Reject {action}",
			"dock.aria.allowOnce": "Allow {action} once",
			"dock.ended": "This approval has ended.",
			"dock.statusUnknown": "Approval status could not be confirmed.",
			"dock.answerInvalid": "This request can no longer accept an answer.",
			"dock.answerFailed": "Your answer could not be submitted. Check that the request is still pending before trying again.",
			// Evidence-send confirmation panel (发送确认暂停恢复 browser wiring): only the server
			// projection (kind/safe locator/range/purpose/recipient) is shown, never content;
			// choosing Send is not operation authorization — human approval still goes through
			// the answer buttons above (if the request later waits for a human). Title,
			// explanation (with the risk sentence), buttons and failure reasons use the
			// approved copy from requirements 6.4.3.
			// 送审保护来源措辞: consent to send and actually being sent are different facts; the card
			// never claims the text was sent. Wording follows the record-side vocabulary
			// (permission was granted / was sent / has not been sent).
			// Same wording as the status line (cardstate.resumingEvidence) for the same state.
			// Send-stage safe reason (原文态出口遮蔽): built only from the challenge's closed purpose
			// enums; never reads the escalation reason or command (omitted unless independence
			// from the requested material is proven); states unavailable when not readable.
			"dock.initialReadFailed": "Approval status is unavailable. Trying again.",
			"pending.runtimeUnavailable": "The approval service is not ready. Pending requests cannot be shown yet.",
			"pending.reason": "Reason: {v}",
			"cardline.reviewing": "Reviewing · {model} · {s} s left",
			"cardline.reviewing.noModel": "Reviewing · {s} s left",
			"cardline.reviewing.noTime": "Reviewing · {model}",
			"cardline.reviewing.noTimeNoModel": "Reviewing",
			"cardline.reviewing.prefix": "Reviewing",
			"cardline.reviewing.remaining": "{s} s left",
			"cardline.queued": "Queued for review ({n} ahead)",
			"cardline.queued.noCount": "Queued for review",
			"cardline.handoff": "Your decision needed · Not auto-approved",
			"cardline.handoffRemaining": "{n} s left",
			"cardline.handoffReasonTitle": "Not auto-approved by {model}",
			"cardline.handoffReasonTitle.noModel": "Not auto-approved",
			"cardline.handoffTimeout": "Auto-denied when time runs out",
			"cardline.effortSuffix": "· {effort}",
			"dock.takeover": "Inspect / Take over",
			"dock.takeoverCollapse": "Collapse",
			"dock.takeoverHint": "Don't want to wait? Answer now",
			"dock.submitting": "Submitting…",
			"dock.commandSummary": "Command summary",
			"dock.executionDir": "Execution directory",
			// Failure-location facts and in-place actions (requirements §6.4.4), shared by the approval card and the record detail.
			"limit.field": "Limit for this request: {field}",
			"limit.fieldRow": " ({row})",
			"limit.value": "Limit in effect: {limit}",
			"limit.usage": "Usage for this request: {usage}",
			"limit.source": "Limit source: {source}",
			"limit.source.plugin-default": "Plugin default",
			"limit.source.host-config": "DSH configuration",
			"limit.source.user-setting": "User setting",
			"limit.source.session-setting": "Session setting",
			"limit.source.unknown": "Unknown source",
			"limit.valueMissing": "The limit in effect was not recorded.",
			"limit.usageMissing": "Usage for this request is unknown.",
			"limit.sourceUnknown": "The limit source is unknown.",
			"limit.unit.ms": "ms",
			"limit.unit.tokens": "tokens",
			"limit.actionLocate": "View the “{field}” setting",
			"limit.actionReadonly": "You can view the setting but cannot change it here.",
			"limit.actionNone": "Plugin settings cannot be opened here.",
			"limit.actionService": "The model service sets this limit. It cannot be changed in the plugin.",
			"limit.unit.s": "seconds",
			"limit.fieldName.reviewer.timeoutMs": "Review time limit",
			"limit.fieldName.human.timeoutMs": "Manual approval wait limit",
			"limit.fieldName.concurrency.max": "Global concurrent review limit",
			"limit.fieldName.concurrency.models": "Model concurrency limit",
			"limit.fieldName.concurrency.perTask": "Concurrent reviews per task",
			"limit.fieldName.reviewer.model": "Default review model",
			"limit.fieldName.reviewer.allowShareReads": "Allow shared-drive reads",
			"limit.fieldName.trigger.presets": "Takeover presets",
			"dock.refreshFailed": "Could not refresh approval status. This card shows the last known state. You can’t answer here right now.",
			// A pending card shows only the actual action, reason, current stage, what the user mus
			// decide and the applicable buttons (requirements 6.4.4); no standing material-rule or
			// operation paragraphs. Stopping steps use the same Help/Hide help entry and only
			// appear for operations the user actually has. The retired “messages sent afterwards do
			// not change the decision” assertion is deleted, not paraphrased.
			"dock.stop.reject": "To stop this action, select Reject before approval finishes.",
			"dock.stop.host": "To cancel the original request, use DSH’s cancel action and check the result. Sending a message does not cancel the request.",
			"view.review": "Review records",
			"view.needSession": "Open a session first.",
			"view.empty": "There are no review records to show.",
			"view.loading": "Loading…",
			// A failed refresh with previous content keeps the old list but marks it stale
			// (requirements §7.3:788), same contract as view.staleDetail.
			"view.staleList": "Could not refresh. Showing the last result that loaded.",
			"view.readFailedEmpty": "Could not load review records.",
			"view.detailLoadFailed": "Could not load this record’s details.",
			"view.detailMissing": "This record was not found.",
			"view.partial": "Only part of the information could be loaded.",
			"view.damagedLines": "Some record lines are damaged. The readable entries are still available.",
			"view.tornLastLine": "The last record is incomplete.",
			"view.staleDetail": "Could not refresh. Showing the last result that loaded.",
			"view.noOutcomeUnknown": "The final approval outcome could not be confirmed.",
			"view.streamExit.unconfirmed.waited": "Waited {ms} ms without confirmation that the model call ended.",
			"view.streamExit.unconfirmed": "The model call has not been confirmed to have ended.",
			"view.streamExit.error": "The model call reported an error while stopping: {reason}.",
			"view.streamExit.exited-late": "The model call was confirmed to have ended after the request ended.",
			"view.reload": "Reload",
			"view.retry": "Try again",
			"view.count": "{n} records in total",
			"view.count.one": "{n} record in total",
			"view.count.loaded": "{n} records loaded",
			"view.count.loaded.one": "{n} record loaded",
			"view.loadEarlier": "Load earlier records",
			"view.loadingEarlier": "Loading earlier records…",
			"view.loadEarlierFailed": "Could not load earlier records. Records already shown are still available.",
			"view.retryLoadEarlier": "Retry loading earlier records",
			"view.earliest": "Reached the earliest record.",
			"view.refresh": "Refresh",
			"view.filter.all": "All",
			"view.filter.denied": "Denied & failed",
			"view.filter.human": "Manual",
			"view.filterEmpty": "No review records match this filter.",
			"view.filterLabel": "Filter review records",
			"view.calls": "{n} model calls",
			"view.disabled": "The review records view is turned off for this session.",
			"view.unpersistedBanner": "Some records have not been written to disk and may be lost when the plugin stops.",
			"view.recordUnpersisted": "Part of this record has not been written to disk.",
			"view.unpersistedTag": "Not saved to disk",
			"view.noOutcome": "No final approval outcome was recorded.",
			"view.reasonDefaulted": "The model did not report a rationale.",
			"decision.allow": "Allow",
			"decision.allowed-once": "Allowed once",
			"decision.deny": "Deny",
			"decision.rejected": "Rejected",
			"badge.allow": "Allowed",
			"badge.modelDeny": "Model denied",
			"badge.rule": "Rule blocked",
			"badge.failed": "Review failed",
			"badge.humanAllow": "Allowed manually",
			"badge.humanDeny": "Denied manually",
			"badge.cancelled": "Cancelled",
			"badge.unsettled": "Unsettled",
			"badge.unknown": "Unknown",
			"badge.modelDenyNote": "Model denied first",
			"note.handoff.timeout": "Handed over after review timeout",
			"note.handoff.failure": "Handed over after review failure",
			"note.humanTimeout": "No answer in time; auto-denied",
			"note.ruleKind": "{kind}",
			"detail.unavailable": "Approval unavailable",
			"enum.ruleKind.hard": "Hard safety block",
			"enum.ruleKind.guard": "Guard block",
			"decision.timed-out": "Timed out",
			"decision.error": "Failed",
			"decision.cancelled": "Cancelled",
			"decision.unavailable": "Unavailable",
			// Timing copy (requirements §6.4.5 line 576): measured vs. estimated difference stays
			// labelled; unlinkable, negative or unknown values list only known items instead of zero.
			"time.total": "Total tool time: {duration}",
			"time.approvalOnly": "Approval time: {duration}",
			"time.execEstimated": "Tool execution (estimated): {duration}",
			"time.execUnknown": "Tool execution time could not be confirmed.",
			"time.unit.s": "s",
			"time.queue": "Queue: {n}",
			"time.review": "Model review: {n}",
			"time.human": "Manual wait: {n}",
			"persisted.saved": "Saved",
			"persisted.unsaved": "Not saved",
			"persisted.unknown": "Unknown",
			"time.prepare": "Preparation: {duration}",
			"time.investigation": "Investigation tools: {duration}",
			"time.exec": "Tool execution: {duration}",
			"detail.outcome": "Final approval outcome",
			"detail.decision": "Model review result",
			"detail.decisionSource": "Decision made by",
			"detail.decisionRule": "Reason for the rule decision",
			"detail.manualNote": "Manual note",
			"detail.noModelCall": "No review model was called for this request.",
			"detail.unknownModelCall": "It is unclear whether a review model was called.",
			"detail.actualModel": "Model actually used",
			"detail.requestedModel": "Requested model",
			"detail.effort": "Reasoning effort",
			"detail.modelSource": "Model choice source",
			"detail.fallbackReason": "Fallback reason",
			"detail.fallbackRecovery": "Recovery condition",
			"detail.actualNone": "None",
			"detail.fallbackRecoveryText": "Your original choice is restored automatically once fewer than {threshold} unconfirmed model calls remain; if the count never drops below that, restart DSH.",
			"detail.rationaleTruncated": "Only part of the rationale was saved.",
			"detail.programCheckScope": "The H1–H3 command checks did not cover the program text.",
			"detail.checkScope": "Check scope",
			"detail.attempts": "Attempts",
			"detail.usage": "Reported usage",
			"detail.estimatedInput": "Estimated input",
			"detail.providerWaitMs": "Provider wait",
			"detail.risk": "Risk level",
			"detail.riskSource": "Risk level source",
			"detail.authorization": "Authorization level",
			"detail.authorizationSource": "Authorization source",
			"detail.rationale": "Rationale",
			"detail.rationaleSource": "Rationale source",
			// Special-rule rationale (design 8.4, 10.5): verbatim from requirements 6.4.6.
			"hard.rule.sentence1": "Special rule {rule} stopped this action: {form}. Location: {location}.",
			"hard.rule.sentence2Delete": "The command text matched a deletion rule. This action did not run.",
			"hard.rule.sentence2Remote": "The command text matched a rule against loading remote content. This action did not run.",
			"hard.rule.sentence3": "Choose a materially safer action. If only unrelated explanatory text matched, remove that text before submitting a new request.",
			"hard.form.posixRmRecursiveForce": "Forced recursive deletion",
			"hard.form.psDeleteRecurse": "Recursive deletion in PowerShell",
			"hard.form.cmdDelForce": "Forced file deletion in CMD",
			"hard.form.cmdRdSubdirsQuiet": "Quiet deletion of a directory and its contents in CMD",
			"hard.form.deleteTargetNotLiteral": "The deletion target depends on runtime evaluation",
			"hard.form.deleteReadonlyAutovar": "The deletion target or argument references a read-only automatic variable (such as $HOME)",
			"hard.form.mshtaLoadUrl": "mshta loading a URL",
			"hard.form.rundll32FileprotocolhandlerLoadUrl": "rundll32 loading a URL through FileProtocolHandler",
			"detail.investigation": "Investigation summary",
			"detail.contextSources": "Range checked",
			"detail.contextGaps": "Material gaps",
			"gaps.note.agents-file-skipped-share-off": "The current directory’s AGENTS.md was not read: the working directory is on a network share or its drive type cannot be confirmed, and reading network shares is turned off, so the path was not accessed.",
			"gaps.note.agents-file-skipped-unverified": "The current directory’s AGENTS.md was not read: the path to it passes through a symbolic link, a directory junction, or a segment that could not be verified, so the path was not accessed.",
			"gaps.note.agents-file-missing": "There is no AGENTS.md in the current directory, so nothing was read.",
			"gaps.note.agents-file-empty": "The current directory’s AGENTS.md is empty, so there was nothing to read.",
			"gaps.note.agents-file-read-failed": "Reading the current directory’s AGENTS.md failed, so its content was not obtained.",
			"gaps.agentsFileReadFailureReason": "Read failure: {reason}",
			"gaps.otherReadFailures": "{n} other material reads failed.",
			"gaps.otherReadFailuresReason": "{n} other material reads failed; first reason: {reason}.",
			"detail.finishReason": "Finish reason",
			"detail.streamExit": "Review stream exit state",
			"detail.failureCategory": "Reason review did not finish",
			"detail.failureStage": "Affected stage",
			// 转人工前自动阶段的故障/超时（design §10.5）：与最终结果的故障分列，两处原因都要看得到。
			"detail.reviewFailureCategory": "Reason automatic review did not finish",
			"detail.reviewFailureStage": "Affected stage of automatic review",
			"detail.reviewFailureLimit": "Limits in effect when automatic review did not finish",
			"detail.degraded": "Missing information or errors",
			"detail.preset": "Permission preset",
			"detail.origin": "Session type",
			"detail.escalation": "Requested permission",
			"detail.capture": "Record contents",
			"detail.persisted": "Saved to disk",
			"detail.writeError": "Write error",
			"detail.recordedAt": "Recorded at",
			"detail.schemaVersion": "Record format version",
			"detail.toolArgsSummary": "Argument summary",
			"detail.toolArgsTruncated": "Full arguments exceeded the recorded limit and were truncated; only the saved part is shown.",
			"detail.toolArgsRedactionFailed": "Argument redaction failed, so the original text cannot be shown.",
			"detail.requestReason": "Request reason",
			"detail.cwd": "Working directory",
			"detail.cwdUnknown": "Working directory unknown",
			// Share reads setting in the single-record detail (display rule: design §10.5; field: design §8.4;
			// switch: requirements §3.2.2): the value saved with this record, not the current switch. "Yes" only means
			// reads were allowed at the time, not that the reviewer actually read a share; a record without the value
			// shows "Not recorded" and is not treated as "No".
			"detail.shareReads": "Share reads allowed in this review",
			"shareReads.allowed": "Yes",
			"shareReads.disallowed": "No",
			"shareReads.notRecorded": "Not recorded",
			"detail.callId": "Call ID",
			"detail.reviewId": "Record ID",
			// Same labels as the record copy (design §10.5 read scope; §15.1 item 26 (f)).
			"detail.sourceLine": "Source: {source}",
			"detail.detailsLine": "Details: {detail}",
			"contextSource.events": "Events retrieved: {events}",
			"contextSource.seqRange": "Event number range on this page: {seqRange}",
			"contextSource.cutSeq": "Highest event number available to this read: {cutSeq}",
			"contextSource.unscanned": "Not checked: {range}",
			"contextSource.reason": "Reason: {reason}",
			"detail.prompt": "Prompt",
			"detail.input": "Model input",
			"detail.reasoning": "Reasoning returned by the model",
			"detail.output": "Model output",
			// Investigation summary (design §8.4): per-tool status, code, truncation, incompleteness, skip categories and range.
			"invest.calls": "Investigation calls: {n}",
			"invest.failures": "Failed calls: {n}",
			"invest.code": "Error code",
			"invest.truncated": "Result truncated",
			"invest.incomplete": "Search incomplete",
			"invest.hasMore": "Earlier material remains unread",
			"invest.skipped": "Skipped items",
			"invest.skip.filesSkippedLarge": "Oversized files",
			"invest.skip.filesBinary": "Binary or non-text files",
			"invest.skip.filesUnreadable": "Unreadable files",
			// Link skip labels: new records carry only the merged count symlinksSkipped; the skipped targets are no
			// examined (design §4.3). The last two keys serve records written by alpha.6 and earlier and keep their
			// directory/file split.
			"invest.skip.symlinksSkipped": "Skipped links (targets not checked)",
			"invest.skip.symlinkDirsSkipped": "Linked directories not followed",
			"invest.skip.symlinkFilesSkipped": "Linked files not followed",
			// Entries skipped because of their mount class on POSIX (design §4.3, §4.4); wording awaits owner sign-off (15.1 #10).
			"invest.skip.mountsSkipped": "Entries on network mounts or mounts of unconfirmed type (skipped)",
			"invest.skip.depthCuts": "Directories beyond the search depth",
			"invest.skip.dirErrors": "Directories that could not be listed",
			"invest.range": "Range checked",
			"invest.range.scope": "Session scope",
			"invest.scope.current": "Current session",
			"invest.scope.parent": "Parent session",
			"invest.scope.root": "Root session",
			"invest.range.offset": "Starting byte offset",
			"invest.range.bytes": "Bytes read",
			"invest.range.size": "Total size (bytes)",
			"invest.range.nextOffset": "Next byte offset",
			"invest.range.total": "Total directory entries",
			"invest.range.matchesFound": "Matches found so far",
			"invest.range.returned": "Items returned",
			"invest.range.scanned": "Events scanned",
			"invest.range.files": "Files attempted",
			"invest.range.entriesSeen": "Entries visited",
			"invest.range.seqRange": "Event number range on this page",
			"invest.range.cutSeq": "Highest event number available to this read",
			"invest.status.ok": "Call succeeded",
			"invest.status.empty": "No matches",
			"invest.status.error": "Call failed",
			"invest.status.cancelled": "Cancelled",
			"invest.status.timeout": "Timed out",
			"invest.status.unavailable": "Unavailable",
			"invest.partialEmpty": "No matches in the part searched. Some material was not checked.",
			"invest.partialMatches": "Matches are shown for the part searched. Some material was not checked.",
			"absent.noContext": "No session context was read.",
			"absent.noProbes": "No investigation tools were called.",
			"absent.modelNotProvided": "Not provided by the model",
			"absent.notFullCapture": "Full-text capture was off for this request.",
			// Missing-item and field-status copy (requirements §6.4.5 line 564): confirmed absence and
			// unreadable stay distinct; an ellipsis means part of the field is shown, not a truncated generation.
			"absent.unknown": "This item was not recorded.",
			"absent.unreadable": "This item could not be read.",
			"detail.partialText": "Only part of the text is shown.",
			"detail.showSaved": "Show saved text",
			"detail.showMore": "Show more",
			"detail.collapse": "Collapse",
			"detail.showSaved.field": "Show saved text for {field}",
			"detail.showMore.field": "Show more of {field}",
			"detail.collapse.field": "Collapse {field}",
			"drawer.label": "Debug & audit",
			"drawer.reasoning": "Reasoning",
			"drawer.input": "Model input",
			"drawer.prompt": "System prompt",
			"drawer.output": "Raw output JSON",
			"drawer.tech": "Technical & audit IDs",
			"action.copy": "Copy",
			"action.copied": "Copied",
			"action.copyFailed": "Copy failed",
			"action.expandAll": "Show all",
			"reason.title": "Verdict rationale",
			"reason.manualNote": "Manual note",
			"reason.modelRationale": "Model rationale",
			"reason.cwd": "Working directory",
			"reason.requestReason": "Request reason",
			"reason.command": "Requested command",
			"reason.requestedPermission": "Requested permission",
			"reason.inferred": "(inferred)",
			"reason.sourceNote": "({source})",
			"reason.rationaleSource": "Rationale source: {source}",
			"detail.delegationDepth": "Delegation depth: {n}",
			"detail.failureCode": "Failure code: {code}",
			"detail.ruleHit": "Rule hit: {rule} / {form} / {key}",
			"detail.residualId": "Residual ID: {id}",
			"detail.readState": "Read state: {state}",
			"detail.damagedLinesCount": "Damaged lines: {n}",
			"detail.missingParts": "Missing parts: {parts}",
			"detail.degradedCodes": "Read degradation: {codes}",
			"detail.loadingMore": "Loading more text…",
			"detail.moreFailed": "Could not load more text. You can still read the part already shown.",
			"detail.retryMore": "Retry loading more text",
			"detail.allShown": "All available saved text is shown.",
			"detail.savedPart": "Only part of the text was saved.",
			"detail.removed": "This part of the record has been removed.",
			"detail.noPermission": "You do not have permission to read this part of the record.",
			"detail.unknownComplete": "It is unclear whether the full text was saved.",
			// Separate generation-limit notice (requirements §6.4.5 line 591, "generation limit reached"):
			// it describes the model output only; no full-text section is tagged as truncated.
			"detail.generationTruncated": "The model reached its generation limit before completing a decision.",
			"layer.session": "Session choice",
			"layer.root": "Inherited from root session",
			"layer.parent-map": "Assistant model rule",
			"layer.global": "Global default",
			"layer.follow-parent": "Follow the assistant’s model",
			"layer.unavailable": "No review model available",
			// Value-source notes for risk/rationale/authorization (design §8.4): model-reported,
			// not-provided, invalid, and plugin-filled values stay distinguishable.
			"score.note.model": "Reported by the model",
			"score.note.pluginDefault": "Not provided by the model; filled in by an earlier plugin version",
			"score.note.missing": "Not provided by the model",
			"score.note.invalid": "Invalid value from the model",
			"score.value": "{v} ({note})",
			"usage.inputTokens": "Input tokens: {n}",
			"usage.outputTokens": "Output tokens: {n}",
			"usage.totalTokens": "Total tokens: {n}",
			"usage.cacheReadTokens": "Cache read tokens: {n}",
			"usage.cacheWriteTokens": "Cache write tokens: {n}",
			"usage.reasoningTokens": "Reasoning tokens: {n}",
			"metric.title.model": "Review model",
			"metric.title.decision": "Decision source",
			"metric.title.timing": "Time breakdown",
			"metric.title.usage": "Token usage",
			"metric.calls.total": "{n} model calls",
			"metric.calls.attempts": "{a} attempts",
			"metric.calls.formatRepairs": "{b} format repairs",
			"metric.calls.rateLimitRetries": "{c} rate-limit retries",
			"metric.reviewFailure": "Before handoff: {text}",
			"metric.usage.input": "Input {v}",
			"metric.usage.output": "Output {v}",
			"metric.usage.cacheRead": "(cache hits {v})",
			"metric.usage.none": "No usage recorded",
			"metric.timing.total": "Approval total {v}",
			"metric.timing.queue": "Queued {v}",
			"metric.timing.assemble": "Preparing {v}",
			"metric.timing.review": "Model review {v}",
			"metric.timing.human": "Waiting for human {v}",
			"metric.timing.investigation": "Investigation {v}",
			"metric.timing.execEstimated": "Tool execution (estimated) {v}",
			"metric.timing.execUnknown": "Tool execution time could not be confirmed",
			"metric.timing.totalTrajectory": "Tool row total {v}",
			"metric.originalChoice": "Originally {requested}, {reason}",
			"metric.denialKind": "Denial kind: {kind}",
			"metric.sourceLine": "Source: {source}",
			"source.model": "Review model",
			"source.failure": "Approval failure",
			"source.unknown": "Unknown",
			"finishReason.stop": "Completed normally",
			"finishReason.tool-calls": "Model requested a tool",
			"finishReason.length": "Generation limit reached",
			"finishReason.max-tokens": "Generation limit reached",
			"finishReason.error": "Model response failed",
			"finishReason.aborted": "Model response aborted",
			"finishReason.unknown": "Finish reason not recorded",
			"capture.off": "Details off",
			"capture.summary": "Summary",
			"capture.full": "Full text",
			"degraded.command": "The requested action could not be identified.",
			"degraded.cwd": "The working directory is unknown.",
			"degraded.session-cwd": "The working directory is unknown.",
			"degraded.transcript": "Session material could not be read.",
			"degraded.transcript-read-failed": "Session material could not be read.",
			"degraded.transcript-truncated": "Only part of the session material was read.",
			"degraded.entry": "Only part of this item was kept.",
			"degraded.redaction-failed": "The older version could not mask this content.",
			"degraded.redaction-ambiguous": "The older version could not determine what to mask.",
			"degraded.all": "The model returned no decision.",
			"degraded.output-truncated": "The full model reply was not received.",
			"degraded.output-empty": "The model returned no decision.",
			"degraded.superseded": "This request already has a final decision.",
			"degraded.queue-overflow": "Queue full (queue-overflow)",
			"degraded.queue-timeout": "Queue wait timeout (queue-timeout)",
			"degraded.queue-full": "Queue full (queue-full)",
			"degraded.read-failed": "Records could not be read.",
			"degraded.record-dropped": "Storage capacity was exhausted, so part of this record was not saved.",
			"degraded.corrupt-lines": "Some record lines are damaged. The readable entries are still available.",
			"degraded.torn-line": "The last record is incomplete.",
			"degraded.file-store-failed": "The record could not be written to disk.",
			"degraded.multi-writer": "Another instance is writing to this records directory. Use a separate directory for each instance.",
			"degraded.dir-unavailable": "The records directory is unavailable.",
			"degraded.runtime-unavailable": "The approval runtime is not connected (runtime-unavailable)",
			"degraded.inject-fail": "The notice did not reach the assistant.",
			"degraded.entries-omitted": "Some {item} are omitted in the older record.",
			"degraded.transcript-disabled": "The older version’s settings disabled this read.",
			"degraded.trusted-entries-omitted": "Some {item} are omitted in the older record.",
			"degraded.trusted-entry": "Only part of this item was kept.",
			"degraded.trusted-bytes-truncated": "Some {item} are omitted in the older record.",
			"degraded.trusted-disabled": "The older version’s settings disabled this read.",
			"degraded.backfill-failed": "The older version could not retrieve earlier history.",
			"degraded.legacy-history-disabled": "The older version’s settings disabled this read.",
			// §8.2/§8.5 status tokens — dedicated history tools and legacy backfill migration (§6.1).
			"degraded.ref-bindings-omitted": "Some {item} are omitted in the older record.",
			"degraded.evidence-queries-omitted": "Some {item} are omitted in the older record.",
			"degraded.budget-exhausted": "The older version reached its limit for {item}.",
			// Pending-input projection (§3.2.2 queue rows): count omission and per-entry clipping.
			"degraded.pending-entries-omitted": "Some {item} are omitted in the older record.",
			"degraded.pending-entry": "Only part of this item was kept.",
			// Remaining §8.2 stable status codes (local evidence roots, history scope, versions,
			// basis gaps): one bilingual meaning per code, original code kept in parentheses;
			// the unknown fallback is reserved for genuinely unregistered values (design §7.5).
			"degraded.source-unverified": "The source of this item could not be confirmed.",
			"degraded.turn-unverified": "The turn for this item could not be confirmed.",
			"degraded.workspace-unavailable": "The originating session has no confirmed working directory, so local evidence holds no granted root (workspace-unavailable)",
			"degraded.root-changed": "A granted root changed identity or its handle is no longer valid; a same-name replacement is not a new grant (root-changed)",
			"degraded.root-rejected": "The granted root falls inside a sensitive fence and is unavailable (root-rejected)",
			"degraded.delegation-brief": "The parent agent's dispatch brief — searchable, but not an authorization source (delegation-brief)",
			"degraded.fixed-version-unavailable": "The text of this part is unavailable.",
			"degraded.pending-unavailable": "Accepted pending inputs could not be verified (legacy host shapes only) (pending-unavailable)",
			"degraded.history-partial": "The relevant history for this task could not be read.",
			"degraded.history-unavailable": "The relevant history for this task could not be read.",
			"degraded.history-exhausted": "The older version reached its limit for {item}.",
			"degraded.breaker-open": "The older version was in cooldown; this review did not start.",
			"degraded.material-scope-incomplete": "The older version could not establish the required material range.",
			"degraded.external-condition-unverified": "An external condition relevant to this decision could not be verified.",
			"degraded.authorization-basis-missing": "The older version could not establish a usable authorization basis.",
			"degraded.context-changed": "The user changed a requirement relevant to this action during review.",
			"degraded.recheck-incomplete": "The requirements changed, so the earlier decision no longer applies. A new decision could not be completed for this request.",
			"degraded.recheck-failed": "Information that could change the decision could not be verified: {fact}.",
			"degraded.item.entries": "execution records",
			"degraded.item.trustedEntries": "authorization material",
			"degraded.item.pendingEntries": "pending input",
			"degraded.item.evidenceQueries": "history query results",
			"degraded.item.refBindings": "quote references",
			"degraded.item.trustedBytes": "text retrieved (bytes)",
			"backfill.none": "The older version did not request earlier history.",
			"backfill.ok": "The older version retrieved earlier history.",
			"backfill.no-match": "No trusted message was found in the range checked by the older version.",
			"backfill.failed": "The older version could not retrieve earlier history.",
			"backfill.exhausted": "The older version reached its limit for {item}.",
			"backfill.disabled": "The older version’s settings disabled this read.",
			"backfill.omittedNone": "Nothing was omitted.",
			"backfill.rangeKnown": "Omitted event numbers: {range}",
			"backfill.rangeUnknown": "The omitted range could not be confirmed.",
			// Minimal replayable-summary format fragments (design §8.2): protocol enums such as the
			// four eligibility values are shown as data, mirroring risk/auth record enums.
			"authzMode.crossOn": "cross-turn authorization on ({name})",
			"authzMode.crossOff": "cross-turn authorization off ({name})",
			"eligibility.current-turn": "usable this turn (current-turn) ×{n}",
			"eligibility.cross-turn-enabled": "usable across turns (cross-turn-enabled) ×{n}",
			"eligibility.history-only": "history reference only (history-only) ×{n}",
			"eligibility.unverified": "unverified (unverified) ×{n}",
			// §8.2 identity bindings / evidence queries / coverage / material scope / settlemen
			// checks fragments: protocol values (ref tokens, seq, versions, stable codes) shown
			// verbatim, enum meanings localized; legacy refs counts render as the legacy line.
			"absent.unrecordedUnknown": "Not recorded for this approval; the reason is unknown",
			// Four known delegation edge forms (closed set of proveEdge in lib/history-sources.js;
			// origins are minted in lib/review-arguments.js): meaning first, code kept in
			// parentheses; unregistered origins still fall back to unknownEnumText.
			// 授权引文（design §4.6）：摘记与核对结果码；新格式记录无 quote 字段按「未保存、原因未知」说明，
			// 不据缺席断言记录版本（design §7.4）。
			// quote-not-in-segment: forward-looking §8.2 enum member — the failure does not reach
			// records today; when it does, this key renders it instead of the unknown fallback.
			// quote-no-granting-wording is retired (legacy rows only).
			// Per-family two-language labels for skip families (protocol codes unchanged):
			// overlong lines count in lines, the rest count in files; unknown codes keep the
			// raw value with an unknown note (old records without fields are not backfilled).
			// Truncation coverage (candidates/hits/traversal) shown separately from skip
			// families; complete results carry none of these.
			// When citationsComplete is absent (bindings capped by the defense limit), state the
			// visible subset as not summarized — neither a full-coverage claim nor a failure.
			// 结算再核失败原因逐码解释（design §4.5 步骤 4）：稳定码含义分键、原码随行；
			// 闭集外的值显示「含义未知」并保留原值（design §7.5 不冒充可解）。
			"budgetItem.toolRounds": "tool rounds (toolRounds, per-approval cumulative) = {n}",
			"budgetItem.toolCalls": "evidence tool calls (toolCalls, per-approval cumulative) = {n}",
			"budgetItem.modelCalls": "model calls (modelCalls, incl. retries and rechecks) = {n}",
			"budgetItem.capturedEvents": "captured events (capturedEvents, rescans included) = {n}",
			"budgetItem.scannedEvents": "scanned events (scannedEvents, per-approval cumulative) = {n}",
			"budgetItem.capturedBytes": "captured bytes (capturedBytes, pre-redaction) = {n} bytes",
			"budgetItem.scannedBytes": "scanned bytes (scannedBytes, history + local) = {n} bytes",
			"budgetItem.directories": "directories (directories, per-approval cumulative) = {n}",
			"budgetItem.fileCandidates": "file candidates (fileCandidates, per-approval cumulative) = {n}",
			"budgetItem.modelOutputBytes": "model output, single stream (modelOutputBytes, per-stream cap) = {n} bytes",
			"budgetItem.cumulativeModelOutputBytes": "model output, cumulative (cumulativeModelOutputBytes) = {n} bytes",
			"budgetItem.resultBytes": "single result (resultBytes, per-return cap) = {n} bytes",
			"budgetItem.returnedBytes": "returned bytes (returnedBytes, cumulative) = {n} bytes",
			"budgetItem.modelInputBytes": "model input, single call (modelInputBytes, per-call cap) = {n} bytes",
			"budgetItem.cumulativeModelInputBytes": "model input, cumulative (cumulativeModelInputBytes) = {n} bytes",
			"enum.unknown": "{v} (unrecognized value)",
			"readState.complete": "Complete",
			"readState.partial": "Partial (some lines damaged or incomplete)",
			"readState.unreadable": "Unreadable",
			"level.risk.low": "Low",
			"level.risk.medium": "Medium",
			"level.risk.high": "High",
			"level.risk.critical": "Critical",
			"level.risk.unknown": "Unknown",
			"level.auth.unknown": "Unknown",
			"level.auth.low": "Low",
			"level.auth.medium": "Medium",
			"level.auth.high": "High",
			"source.rule": "Special rule",
			"source.ruleCheck": "Rule check",
			"source.custom": "Custom rule",
			"source.hard": "Special rule",
			"source.llm": "Review model",
			"source.human": "Manual answer",
			"source.timeout": "Timeout",
			"source.gateway": "Manual channel closed",
			"source.signal": "Original request cancelled",
			"source.error": "Approval failure",
			"stage.screened": "Checking eligibility and rules",
			"stage.intake": "Received",
			"stage.passthrough": "Handled by DSH",
			"stage.queued": "Queued",
			"stage.assembling": "Preparing material",
			"stage.reviewing": "Model review",
			"stage.rechecking": "Checking changes",
			"stage.waiting-human": "Waiting for a manual answer",
			"stage.settled": "Settled",
			"stage.error": "Error",
			"failureCategory.queue-timeout": "Queue wait expired",
			"failureCategory.queue-full": "Queue full",
			"failureCategory.review-budget": "Total review time expired",
			"failureCategory.assemble-failed": "Material preparation failed",
			"failureCategory.assemble-timeout": "Material preparation timed out",
			"failureCategory.review-timeout": "Model review timed out",
			"failureCategory.review-failed": "Automatic review failed",
			"failureCategory.human-timeout": "Manual approval timed out",
			"failureCategory.human-unavailable": "Manual approval unavailable",
			"failureCategory.plugin-stopped": "Plugin stopped",
			"failureCategory.format-invalid": "The model reply contains no valid approval decision.",
			"failureCategory.invalid-verdict": "Invalid decision",
			"failureCategory.internal-error": "Internal plugin error",
			"failureCategory.unknown": "Unknown cause",
			"origin.main": "Main session",
			"origin.fork": "Forked session",
			"origin.subagent": "Delegated agent",
			"origin.ambiguous": "Session type not confirmed",
			"legacy.row": "Automatic approval · {tool} · {outcome} · {duration}",
			"legacy.outcome.allowed-once": "Allowed once",
			"legacy.outcome.rejected": "Rejected",
			"legacy.outcome.cancelled": "Cancelled",
			"legacy.outcome.unavailable": "Unavailable",
			"field.reviewer.allowShareReads": "Allow reviewer to read network shares",
			"field.reviewer.timeoutMs": "Review time limit (seconds)",
			"field.ui.trace.ownView": "Show review records tab",
			"help.ui.trace.ownView": "Turning this off hides the view and stops loading its history list. New reviews are still saved according to “Record contents”. Existing records are not deleted.",
			"hint.ui.trace.ownView": "History loads on demand when you open the records view.",
			"field.ui.trace.capture": "Review record capture",
			"help.ui.trace.capture": "With details off, basic outcomes are still kept. Full capture adds the available prompt, input, and model reply. Reducing capture does not delete old records.",
			"hint.ui.trace.capture": "Summaries are saved by default. Full capture may store private information locally.",
			"field.ui.trace.diskKeepSessions": "Finished sessions to keep",
			"help.ui.trace.diskKeepSessions": "With a positive number, the least recently written finished-session records beyond it are cleaned up. Leave blank for no automatic deletion.",
			"hint.ui.trace.diskKeepSessions": "Leave blank for no automatic deletion.",
			"validate.min": "Enter an integer of at least {min} for {label}.",
			"validate.positiveInt": "Enter a whole number of at least {min}.",
			"validate.seconds": "Enter a whole number of seconds, at least 1 (10 or more recommended).",
			"validate.unlimited": "Leave blank for no limit.",
			"validate.rowMaxRequired": "Each row needs a limit of at least 1; clear it to delete the row.",
			"option.ui.trace.capture.off": "No detail capture",
			"option.ui.trace.capture.summary": "Summary only",
			"option.ui.trace.capture.full": "Full text",
			"field.mode": "Enable auto approval",
			"field.allowEscalationTo": "Maximum approvable permission",
			"field.fallback": "When automatic review does not approve",
			"field.ui.inject": "Approval notices for the assistant",
			"field.concurrency.max": "Global concurrent review limit",
			// Trusted context & limited history backfill (design §3.2); wording mirrors the zh pair.
			"field.language.ui": "UI and rationale language",
			"validate.number": "Enter a nonnegative integer for {label}.",
			"validate.option": "Choose a supported option for {label}.",
			"validate.duplicate": "Duplicate entry in {label}: {item}.",
			"validate.limit": "{label} exceeds the limit ({limit}).",
			"validate.ruleRow": "Rule {row} is invalid: {reason}. Changes have not been saved.",
			"option.language.ui.auto": "Follow DSH",
			"option.language.ui.zh": "Chinese",
			"option.language.ui.en": "English",
			"help.language.ui": "With “Follow DSH” selected, the plugin follows the host interface language. Original commands and model replies in existing records are unchanged.",
			"hint.trigger.presets": "Only sessions using a selected preset are eligible for review.",
			"field.trigger.subagents": "Auto-approve delegated agent escalations",
			"option.trigger.subagents.review": "On",
			"option.trigger.subagents.skip": "Off",
			"hint.trigger.subagents": "When enabled, escalations from delegated agents are also reviewed whenever the root session uses Auto approval. Each subagent session can still override its review model; denials for delegated agents cannot hand off to a human and are rejected directly.",
			"help.trigger.subagents": "The plugin does not expand a delegated agent's sandbox. Delegated requests it handles cannot hand off to a human; when off, DSH handles them.",
			"hint.reviewer.model": "Used when neither a session choice nor a rule applies.",
			"hint.effort": "Auto (model default) uses the default set by DSH or the model service.",
			"hint.reviewer.parentModelRules": "Rules use the acting assistant’s model only if neither this session nor its delegation root has a review model choice.",
			"hint.language.ui": "Choose the language for settings, approval cards, and records.",
			"hint.reviewer.timeoutMs": "Preparing material, investigating, and reaching a model decision share this time limit; queueing does not count toward it. 10 seconds or more is recommended.",
			"hint.reviewer.allowShareReads": "When off, UNC paths, mapped network drives, and symlinks are skipped. When on, read-only access is used only as needed without widening assistant permissions.",
			"help.reviewer.allowShareReads": "When this is off, the reviewer does not read network shares. Material already in the session may still be used for review, and anything already sent is not retracted. It does not change the assistant’s permissions or which actions need approval.",
			"help.reviewer.allowShareReads.platform": "This platform cannot identify mounted network directories. Even with network share reads off, the reviewer may read files there and send relevant content to the selected model. Material already in the session may still be used for review. Turning this off cannot recall anything already sent. It does not change the assistant’s permissions or which actions need approval.",
			"shareReads.platformLimit": "This platform cannot identify mounted network directories. Even with network share reads off, the reviewer may read files there and send relevant content to the selected model.",
			"hint.mode": "When on, eligible escalation requests are reviewed by the plugin first and run directly once approved; when off, DSH handles every approval itself.",
			"hint.allowEscalationTo": "Requests above this level are denied directly.",
			"hint.fallback": "Some requests are denied directly, for example when they match a denial rule. Those requests don’t go to manual approval, and neither do requests the plugin handles for delegated agents.",
			"hint.ui.inject": "Choose which outcomes to report to the assistant that requested the action.",
			"hint.concurrency.models": "For each row, enter the full provider/model and a limit of at least 1; clear the limit to delete the row.",
			"hint.concurrency.max": "Leave blank for no limit. Raising the limit wakes queued requests at once; lowering it does not interrupt active reviews.",
			// Standing hints for the fourteen shared-budget keys (design §3.6/§7.2): unit, effective
			// default and zero-value semantics.
			"help.concurrency.models": "Limits concurrent reviews per model; it applies together with the global limit.",
			"help.concurrency.max": "The maximum number of reviews running at the same time. Per-model limits are set separately below.",
			// Expanded help for budget, timeout and step keys (design §3.6/§7.2): where the effective
			// value comes from (unset = effective default), unit, legal range (non-negative integers;
			// ms keys capped at 2147483647), zero-value semantics and on-limit consequences; help
			// states only the current default, explicit override, reset, and next-request effect.
			// Evidence & authorization fields (design §3.2/§6.1/§7.2); wording mirrors the zh pair.
			"auth.risk": "When enabled, the review model checks whether earlier permission still covers this action. A mistaken judgment could allow an action that should not run. Enable this only if the model can make the check reliably.",
			// draft-category sentence are pending-acceptance copy per design 7.2).
			"native.missing": "{component} is missing, so local files can't be read for review. Ask your DSH administrator to check the installation.",
			"native.unsupportedVersion": "Local files can't be read for review. The installed component is version {installedVersion}; the supported version is {supportedVersions}. Check whether DSH needs an update or repair.",
			"native.loadFailed": "The component used to read local files for review could not load. Check the loading error and ask your DSH administrator to inspect the installation.",
			"native.unknown": "Local files can't be read for review right now. The cause is unclear; ask your DSH administrator to investigate.",
			"native.impact": "Local file checks are unavailable. Review can continue if other evidence establishes the facts needed for this action. If necessary evidence is still missing, the action will not be approved automatically.",
			// 四类风险双分支（design B 风险表）——英文档与中档案同键齐备。
			"risk.takeover.configBlocked": "The plugin configuration is invalid. DSH is handling approvals. Check the DSH startup log, correct the configuration, and try again.",
			"risk.autoInList": "The list includes the official Auto preset (auto). This plugin never handles that preset. Remove auto from the list and save.",
			"risk.autoInList.remove": "Remove it",
			"risk.takeover.expanded": "Saving will send more escalation requests to the plugin for review.",
			"risk.capture.current": "Full-text recording is on",
			"risk.capture.full": "Saving will turn on full-text recording.",
			"risk.capture.risk": "Local records may contain private conversations, commands, and model replies.",
			"risk.records.view": "View record settings",
			"risk.locate": "Check “{field}”",
			"datause.title": "What information is used for review",
			"datause.recommend": "Choose a model that handles long conversations and scripts well (e.g., DeepSeek V4.1 Flash, GLM-5.4).",
			"datause.body": "Relevant commands, conversation history, and files are sent to the selected review service.",
			// are no longer used.
			"install.loading": "Checking installation status…",
			"install.incomplete": "Installation is not complete.",
			"install.failed": "The plugin could not load.",
			"install.unknown": "Installation status could not be confirmed.",
			"install.fileServiceUnavailable": "DSH cannot currently read local files for review. Ask your administrator to check the file service.",
			"install.detail": "Details: {detail}",
			"card.clearStagedNote": "Saving removes the custom value for this setting.",
			// Per-field source line on the settings page (design §10.2; §6.4.2 "Source: {source}").
			"card.source": "Source: {source}",
			"value.off": "Off",
		};

		/**
		 * 设置页字段（requirements §5.3、§6.1；design §2.1/§2.2）：四组约 14 项。
		 * 条目形状 `{ section, path, labelKey, kind, options?, unit?, min?, blank? }`：
		 * - 标签与校验文案走字典（`field.<path>`、`hint.<path>`、`help.<path>`），选项文案 `option.<path>.<值>`；
		 * - `unit: "s"`：输入即秒，写入 `× 1000` 毫秒，`min: 1`（存量 `0` 原样显示、未改动不校验，见 `fromDraft`）；
		 * - `blank: "unlimited"`：上限类，清空输入＝显式写 `""`（不限），恢复默认另走 `unset`（design §2.3）。
		 * 默认模型行、接管预设、按执行模型映射表、同任务并发开关行与模型限速表由专用控件渲染（GROUPS 的 `special`）。
		 * 不在页面的后台默认（`human.timeoutMs`、`trigger.unknown`、`audit.*`、`context.redactPatterns`、
		 * `language.prompt`、`ui.trace.diskMaxBytes`、`ui.trace.turnSummary`）不在此表。
		 */
		const FIELDS = [
			// 组 1 核心设置（模型行由专用控件渲染，见 SPECIAL_FIELD_PATHS.model）。
			{ section: "core", path: ["mode"], labelKey: "field.mode", kind: "select", options: ["rules", "off"] },
			{ section: "core", path: ["fallback"], labelKey: "field.fallback", kind: "select", options: ["reject", "ask"] },
			{ section: "core", path: ["reviewer", "timeoutMs"], labelKey: "field.reviewer.timeoutMs", kind: "number", unit: "s", min: 1 },
			// 组 2 安全边界与外观。
			{ section: "safety", path: ["rules", "h2Mode"], labelKey: "field.rules.h2Mode", kind: "select", options: ["strict", "recurse-and-autovar"] },
			{ section: "safety", path: ["reviewer", "allowShareReads"], labelKey: "field.reviewer.allowShareReads", kind: "bool" },
			{ section: "safety", path: ["ui", "cardStyleDuringReview"], labelKey: "field.ui.cardStyleDuringReview", kind: "select", options: ["compact", "expanded"] },
			{ section: "safety", path: ["trigger", "subagents"], labelKey: "field.trigger.subagents", kind: "select", options: ["review", "skip"] },
			{ section: "safety", path: ["allowEscalationTo"], labelKey: "field.allowEscalationTo", kind: "select", options: ["workspace-write", "danger-full-access"] },
			// 组 3 并发与模型规则：全局上限留空＝不限（显式写 ""）；同任务并发由派生开关行渲染（special taskConcurrency）。
			{ section: "concurrency", path: ["concurrency", "max"], labelKey: "field.concurrency.max", kind: "number", min: 1, blank: "unlimited" },
			// 组 4 记录、语言与通知。
			{ section: "records", path: ["language", "ui"], labelKey: "field.language.ui", kind: "select", options: ["auto", "zh", "en"] },
			{ section: "records", path: ["ui", "inject"], labelKey: "field.ui.inject", kind: "select", options: ["all", "reject", "off"] },
			{ section: "records", path: ["ui", "trace", "capture"], labelKey: "field.ui.trace.capture", kind: "select", options: ["off", "summary", "full"] },
			{ section: "records", path: ["ui", "trace", "diskKeepSessions"], labelKey: "field.ui.trace.diskKeepSessions", kind: "number", min: 1, blank: "unlimited" },
			{ section: "records", path: ["ui", "trace", "ownView"], labelKey: "field.ui.trace.ownView", kind: "bool" },
		];

		/**
		 * 设置页分组（requirements §6.1；design §2.1/§2.8）：四组，初次只展开第 1 组「核心设置」，
		 * 其余收起并带一行生效摘要。每项按显示顺序列字段路径（FIELDS 按路径寻位）或 `special` 专用行；
		 * `fold` 标记的连续项收进组内二级折叠（原生 `<details>`，默认收起）。
		 * 折叠组用 `hidden` 保持挂载——fieldShell 含钩子，关闭只隐藏不卸载，调用数量及顺序在任何渲染中不变。
		 */
		const GROUPS = [
			{
				id: "core",
				titleKey: "group.core",
				hintKey: "group.core.hint",
				items: [
					{ path: ["mode"] },
					{ special: "model" },
					{ path: ["fallback"] },
					{ path: ["reviewer", "timeoutMs"] },
				],
			},
			{
				id: "safety",
				titleKey: "group.safety",
				hintKey: "group.safety.hint",
				items: [
					{ path: ["rules", "h2Mode"] },
					{ path: ["reviewer", "allowShareReads"] },
					{ path: ["ui", "cardStyleDuringReview"] },
					{ path: ["trigger", "subagents"] },
					{ special: "presets", fold: "safety.advanced" },
					{ path: ["allowEscalationTo"], fold: "safety.advanced" },
				],
			},
			{
				id: "concurrency",
				titleKey: "group.concurrency",
				hintKey: "group.concurrency.hint",
				items: [
					{ path: ["concurrency", "max"] },
					{ special: "taskConcurrency" },
					{ special: "map", fold: "concurrency.modelRules" },
					{ special: "concurrencyModels", fold: "concurrency.rateLimits" },
				],
			},
			{
				id: "records",
				titleKey: "group.records",
				hintKey: "group.records.hint",
				items: [
					{ path: ["language", "ui"] },
					{ path: ["ui", "inject"] },
					{ path: ["ui", "trace", "capture"] },
					{ path: ["ui", "trace", "diskKeepSessions"] },
					{ path: ["ui", "trace", "ownView"] },
				],
			},
		];
		/** 初次展开的组（requirements §6.1：只展开第 1 组）。 */
		const INITIAL_OPEN_GROUP = "core";

		/**
		 * 字段 → 所属折叠组（design §9.1）：专用控件的字段身份以其 fieldShell 路径为准；
		 * 所有可编辑字段都有组，模型行的推理强度与模型同组。
		 */
		const SPECIAL_FIELD_PATHS = {
			model: "reviewer.model",
			presets: "trigger.presets",
			map: "reviewer.parentModelRules",
			concurrencyModels: "concurrency.models",
			taskConcurrency: "concurrency.perTask",
		};
		/** @type {Map<string, string>} 字段路径（"." 连接）→ 组 id。 */
		const FIELD_GROUP_OF = new Map(
			GROUPS.flatMap((group) =>
				group.items.map((item) => [
					item.special !== undefined ? SPECIAL_FIELD_PATHS[item.special] : item.path.join("."),
					group.id,
				]),
			),
		);
		// 推理强度与模型共用一个外壳，不是独立渲染项；定位错误时仍归核心设置。
		FIELD_GROUP_OF.set("reviewer.effort", "core");
		/** 表单字段序（按组序，推理强度紧随模型）：组外提示按此顺序列出。 */
		const FORM_FIELD_ORDER = GROUPS.flatMap((group) =>
			group.items.map((item) => (item.special !== undefined ? SPECIAL_FIELD_PATHS[item.special] : item.path.join("."))),
		);
		FORM_FIELD_ORDER.splice(FORM_FIELD_ORDER.indexOf("reviewer.model") + 1, 0, "reviewer.effort");
		/** 字段 → 标签字典键：定位按钮以已有字段标签命名（design B）。 */
		const FIELD_LABEL_KEY_OF = new Map([
			...FIELDS.map((field) => [field.path.join("."), field.labelKey]),
			["reviewer.effort", "card.map.col.effort"],
			["trigger.presets", "card.presets.label"],
			["reviewer.parentModelRules", "card.field.parentModelRules"],
			["concurrency.perTask", "field.concurrency.perTask"],
			["concurrency.models", "card.field.concurrencyModels"],
		]);

		/** 注入样式；同一 tagId 只插入一次，避免重复挂载时样式叠加。 */
		const CSS = [
			// 设置界面按官方设置表单规格实现（规格来源见 docs/design.md）；失效令牌的零命中
			// 由测试的负向样本钉住，取色理由见各规则注释。
			// 外壳：无卡片边框/圆角/底色，只做纵向布局。
			// 表单本身是宽度容器：侧栏展开时窗口可能不窄，内容区却已很窄——按容器宽度而不是视口宽度切换布局。
			".dsafm_form{display:flex;flex-direction:column;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);container-type:inline-size;container-name:dsafm}",
			// 渐进式披露八组的折叠头（requirements §6.1）：左侧箭头和标题用于开合，原生 button 保持 Tab/Enter 行为；
			// 收起/展开状态经 ::before 的 ▼ 旋转指示，不只靠颜色；键盘聚焦用品牌色轮廓。
			".dsafm_group{margin-top:8px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px}",
			".dsafm_group_head{display:flex;align-items:center;justify-content:flex-start;gap:8px;width:100%;padding:10px 0;border:none;background:none;font-family:inherit;font-size:13px;font-weight:500;line-height:1.5;color:var(--dsw-alias-label-primary);cursor:pointer;text-align:left}",
			".dsafm_group_hint{margin:0 0 8px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			".dsafm_group_bar{display:flex;align-items:center;gap:8px}",
			".dsafm_group_bar .dsafm_group_head{flex:1;min-width:0}",
			".dsafm_group_help{justify-content:center;min-width:24px;min-height:24px;padding:0;border-radius:50%;font-size:13px;line-height:1;color:var(--dsw-alias-label-secondary)}",
			".dsafm_group_summary{margin:0 0 8px;display:flex;flex-wrap:wrap;gap:6px;align-items:baseline;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}",
			".dsafm_health{margin:0 0 8px;display:flex;flex-direction:column;gap:3px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}",
			".dsafm_health_line{margin:0}",
			".dsafm_group_helpregion{margin:0 0 8px;padding:8px 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2)}",
			".dsafm_group_helpitem{margin:0 0 6px}",
			".dsafm_group_helpitem:last-child{margin-bottom:0}",
			".dsafm_group_helpname{font-weight:500;color:var(--dsw-alias-label-primary)}",
			".dsafm_group_helpitem p{margin:2px 0 0}",
			".dsafm_datause_help{justify-content:center;min-width:24px;min-height:24px;padding:0;border-radius:50%;font-size:13px;line-height:1}",
			".dsafm_datause_entry{display:flex;flex-direction:column;gap:4px;align-items:flex-start}",
			".dsafm_datause_region{margin:4px 0 0;padding:8px 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2)}",
			".dsafm_group_head:hover:not(:disabled){color:var(--dsw-alias-label-primary)}",
			".dsafm_group_head::before{content:'▼';flex:none;font-size:10px;line-height:1;color:var(--dsw-alias-label-tertiary);transition:transform .15s ease}",
			".dsafm_group_head[aria-expanded='false']::before{transform:rotate(-90deg)}",
			".dsafm_group_head:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;border-radius:6px}",
			".dsafm_group_panel{padding:0 0 6px}",
			// 资料使用提醒（requirements §6.4、design §10.2 INV-10）：在隐私组标题下常驻，不逐次弹确认；
			".dsafm_datause{margin:4px 0 8px;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-module-platform);font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}",
			".dsafm_datause_title{font-weight:600;color:var(--dsw-alias-label-primary);margin-bottom:2px}",
			".dsafm_readonly{margin:0 0 12px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}",
			".dsafm_repair{margin:0 0 12px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;font-size:12px;line-height:1.6}",
			".dsafm_repair p{margin:0 0 6px}",
			".dsafm_repair p:last-child{margin-bottom:0}",
			".dsafm_repair_actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}",
			// 安装说明块（requirements §6.4 第 607–608 行；design §10.3）：只读说明行，不进入保存计划。
			".dsafm_rp_state{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}",
			// 字段：竖排，标签行 → 控件 → 常驻说明；相邻字段 0.5px 分隔线（见官方 fields.module.css）。
			".dsafm_field{display:flex;flex-direction:column;gap:6px;padding:12px 0}",
			".dsafm_field + .dsafm_field{border-top:.5px solid var(--dsw-alias-border-l2)}",
			".dsafm_f_head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
			".dsafm_labelgroup{display:flex;align-items:center;gap:4px;flex:1;min-width:0}",
			".dsafm_f_label{font-size:13px;font-weight:500;line-height:1.5;color:var(--dsw-alias-label-primary)}",
			// 帮助按钮基础样式（design §10.2）：组右侧问号与 INV-10 资料用途入口用圆形覆盖；卡片停止步骤
			// 仍用图标＋可见文字「说明／收起说明」。字段通用行不再挂说明按钮。命中区不小于 24×24，
			// 依 label-secondary→primary 取色（官方 .helpButton:hover 引用的底色别名在现行宿主令牌表不存在，不得照抄）。
			".dsafm_helpbtn{display:inline-flex;align-items:center;gap:4px;justify-content:center;flex:none;min-width:24px;min-height:24px;padding:0 8px;border:0;border-radius:6px;background:none;color:var(--dsw-alias-label-secondary);cursor:pointer;font-family:inherit;font-size:12px;line-height:1.5}",
			".dsafm_helpbtn:hover,.dsafm_helpbtn[aria-expanded='true']{color:var(--dsw-alias-label-primary)}",
			".dsafm_helpbtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}",
			".dsafm_helpregion{padding:10px 0 0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			// 组右侧问号与 INV-10 资料用途问号在基础帮助样式之后覆盖为 24px 圆形（同特异性以靠后为准）。
			".dsafm_helpbtn.dsafm_group_help,.dsafm_helpbtn.dsafm_datause_help{justify-content:center;min-width:24px;min-height:24px;padding:0;border-radius:50%;font-size:13px;line-height:1;color:var(--dsw-alias-label-secondary)}",
			// 覆盖组：胶囊「已单独设置」（primitives.Tag 自带样式）＋「恢复默认」文本按钮。
			".dsafm_badges{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}",
			// 重置按钮整词不拆：窄栏里「恢复默认」逐字换行不可读；放不下时整块换到下一行。
			".dsafm_reset{border:none;background:none;padding:0;font:inherit;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);cursor:pointer;white-space:nowrap}",
			".dsafm_reset:hover:not(:disabled){color:var(--dsw-alias-label-primary)}",
			".dsafm_reset:disabled{cursor:default}",
			// 正文类小字一律 secondary 色阶：tertiary 在浅色主题实测对比度 3.71:1（< AA 4.5），
			// 命中元素族含字段提示、秒数读数、审批卡倒计时副文本与命令文本。
			".dsafm_f_hint{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			// 两处宿主数字字段提示（时限、全局并发上限）沿用宿主 .hint 的三级色，浅色实测 3.71:1；
			// 按稳定控件 id 定向改为达标次级文字色（浅色 ≥4.5:1，深色不退化），不改其他字段。
			"#approve-for-me-ctl-reviewer-timeoutMs-message,#approve-for-me-ctl-concurrency-max-message{color:var(--dsw-alias-label-secondary)}",
			// 毫秒字段的秒数读数行——自绘在官方组件之外（官方 hint 在字段非法时被非法文案顶掉）。
			// 负 margin 抵 numhost 与读数行之间的外壳 gap（6px），使读数行紧贴官方校验文案行（视觉归属该字段）。
			".dsafm_f_sec{margin:-6px 0 0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			// 设置页逐字段来源行（design §10.2）：普通文字，读屏可读出。
			".dsafm_f_source{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			".dsafm_f_source:empty{display:none}",
			// 数字字段承载规则（design §7.2）之一：官方根容器内边距归零——官方 .field 自带 padding:12px 0
			//（与插件外壳同规格），嵌进外壳后不归零会使「标签行→输入框」间距 18px 且每字段加高约 24px；
			// 归零后官方根内部 gap:6px 保留，纵向间距回到外壳节奏。
			".dsafm_numhost > div{padding:0}",
			// 承载规则之二：收起官方组件不传 label 时残留的空标签行——官方根 div 的第一个子 div 即标签行，
			// 结构假设由真页巡检与 DOM dump 断言钉住，不依赖随宿主版本变化的 CSS 模块哈希类名。
			".dsafm_numhost > div > div:first-child{display:none}",
			".dsafm_sec_invalid{color:var(--dsw-alias-state-error-primary)}",
			".dsafm_sec_warn{display:block;margin-top:2px;color:#92400e}",
			"body[data-ds-dark-theme] .dsafm_sec_warn{color:var(--dsw-alias-state-warn-primary,#b8860b)}",
			// 只读展示字段（design B L22-25）：无输入控件——与官方输入框同高同内边距的静态值面，
			// 弱化底色＋次级文字表明「展示已核实生效值」，视觉上与可编辑输入框明确区分。
			// 控件本体：官方输入规格（34px/0 12px/0.5px border-l4/8px/bg-layer-3；聚焦与非法边框）。
			// 盒模型统一 border-box（design §7.2）：下拉与文本框共用本类，两者的浏览器默认计宽口径不同
			//（文本框 content-box、下拉 border-box），不归一时文本框的 width:100%＋左右内边距＋边框必超列轨道。
			".dsafm_input{box-sizing:border-box;flex:1;min-width:0;width:100%;height:34px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l4);border-radius:8px;background:var(--dsw-alias-bg-layer-3);font-family:inherit;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary)}",
			".dsafm_input:focus-visible{outline:none;border-color:var(--dsw-alias-brand-primary)}",
			".dsafm_input[aria-invalid='true']{border-color:var(--dsw-alias-state-error-primary)}",
			".dsafm_input:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}",
			".dsafm_area{min-height:64px;height:auto;padding:8px 12px;white-space:pre;overflow:auto;box-sizing:border-box}",
			// 底部：唯一「保存」（实心，不可保存置灰）；失败文案用现行错误别名（官方 .failed 笔误不照抄）。
			".dsafm_footer{display:flex;align-items:center;gap:8px;padding:10px 0;flex-wrap:wrap;border-top:.5px solid var(--dsw-alias-border-l2)}",
			".dsafm_unsaved{color:var(--dsw-alias-label-primary);font-weight:600}",
			".dsafm_leavewarn{color:var(--dsw-alias-label-secondary)}",
			".dsafm_form_blocked .dsafm_footer{position:static}",
			".dsafm_savestat{display:flex;flex-direction:column;gap:2px;margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			".dsafm_savestat_primary{color:var(--dsw-alias-label-primary)}",
			".dsafm_savestat_line{display:block}",
			".dsafm_failed{flex:1;min-width:0;margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary)}",
			".dsafm_save{appearance:none;border:1px solid transparent;border-radius:8px;padding:5px 14px;font-family:inherit;font-size:13px;line-height:1.5;cursor:pointer;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}",
			".dsafm_save{white-space:nowrap}",
			".dsafm_save:disabled{opacity:.4;cursor:default}",
			".dsafm_save:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}",
			".dsafm_chevron{flex:0 0 auto;color:var(--dsw-alias-label-tertiary)}",
			".dsafm_ctl{display:flex;gap:6px;min-width:0}",
			// 分置醒目提示行（design §7.2）：行背景取 warn-tertiary（宿主连接指示器同款），圆角与内边距沿用字段说明区规格。
			// 文字与图标分主题取色（design §7.2 分主题定稿）：requirements §6.5 的两主题 ≥4.5:1 优先于
			// 宿主别名令牌取值——浅色下 warn-label 解析为 amber-600 #dd8629，对 warn-tertiary 浅色值 #fef5e7
			// 仅 2.585:1，改取插件内声明的深琥珀 #92400e（约 6.6:1；宿主静态令牌族无 amber-800，amber 序列为
			// 100/400/500/600/900）；深色按宿主主题机制（body[data-ds-dark-theme] 属性选择器）回到 warn-label
			// （约 5.5:1）。背景两主题均维持 warn-tertiary 不动。
			".dsafm_warnline{display:flex;align-items:flex-start;gap:6px;padding:6px 10px;border-radius:8px;background:var(--dsw-alias-state-warn-tertiary);color:#92400e;font-size:12px;line-height:1.5;overflow-wrap:anywhere}",
			".dsafm_noteline{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			".dsafm_warnline svg{flex:none;color:#92400e}",
			"body[data-ds-dark-theme] .dsafm_warnline,body[data-ds-dark-theme] .dsafm_warnline svg{color:var(--dsw-alias-state-warn-label)}",
			// 结构化规则表与模型并发表（design §10.2）：宽容器下五列／三列表格形态，表头一行列出列名；
			// 操作列 56px 下限——auto 收缩时删除按钮会紧贴字段右缘。
			".dsafm_map{display:flex;flex-direction:column;gap:6px}",
			".dsafm_map_head,.dsafm_map_row{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,1.5fr) minmax(0,1.5fr) minmax(96px,.8fr) minmax(56px,auto);gap:8px;align-items:center;min-width:0}",
			".dsafm_map_head{font-size:12px;color:var(--dsw-alias-label-secondary)}",
			".dsafm_map_row select{width:100%;min-width:0}",
			".dsafm_map_rowwrap{display:flex;flex-direction:column;gap:4px;min-width:0}",
			// 单元格与列名（design §10.2「规则表与并发表的窄布局」）：每个单元格是单列 grid——列名元素在上、
			// 控件在下，同单元格控件的 aria-labelledby 指向列名。宽容器下列名视觉隐藏（读屏仍读到）；窄容器
			// （≤440px）下由容器查询恢复可见，表头隐藏后每个控件靠列名辨认。列名沿用表头的 12px；
			// 取色按 requirements §6.5 两主题 ≥4.5:1 实算宿主 0.3.0 主题令牌：三级标签色浅色为 #81858c，对
			// 白底仅 3.71:1，不达标，故取次级标签色（浅色 #61666b 对白底 5.80:1；深色 #cfd3d6 对 bg-layer-1
			// #232324 为 9.25:1）。列名允许在自身一行内换行，不截断、不加省略号。
			".dsafm_cell{display:grid;grid-template-columns:minmax(0,1fr);gap:4px;min-width:0}",
			".dsafm_cell_label{font-size:12px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}",
			// 作用范围列与自定义输入单元格用单列 grid 纵向堆叠（design §10.2）：`.dsafm_input` 带 flex:1，
			// 在纵向 flex 容器里 flex-basis:0% 会顶掉 height:34px（控件塌到自身内容高）；grid 行不参与
			// flex 主轴计算，控件保持官方高度，堆叠间距同为 4px。自定义单元格内是文本框＋「返回列表选择」
			// 按钮；按钮左对齐，宽度上限为本列文本框（max-width:100%），极窄列下文字换行收缩，不裁切。
			".dsafm_map_scope{display:grid;grid-template-columns:minmax(0,1fr);gap:4px;min-width:0}",
			".dsafm_map_custom{display:grid;grid-template-columns:minmax(0,1fr);gap:4px;min-width:0}",
			".dsafm_map_back{justify-self:start;max-width:100%;white-space:normal;padding:0 10px}",
			".dsafm_map_del{justify-self:start;padding:0 10px}",
			".dsafm_map_dup{font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}",
			// 空条件行的「保存时不保留」说明：非错误（行为是设计内丢弃），用 secondary 正文色。
			".dsafm_map_note{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			// 模型并发映射表（需求增补 H6，design §10.2）：审查模型／上限／操作三列；列距与行编辑
			// 规格沿用规则表（.dsafm_cell 单元格、.dsafm_map_rowwrap 外壳与 .dsafm_map_del 删除键复用，本处只定义三列轨道）。
			".dsafm_cmap_head{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(96px,.8fr) minmax(56px,auto);gap:8px;align-items:center;min-width:0;font-size:12px;color:var(--dsw-alias-label-secondary)}",
			".dsafm_cmap_row{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(96px,.8fr) minmax(56px,auto);gap:8px;align-items:center;min-width:0}",
			// 额外取证目录行表（design §7.2）：工作区／额外目录／操作三列；轨道与行编辑规格沿用
			// 模型并发映射。目录列承载一目录一控件的子控件列（每个目录一个输入＋删除键，
			// 行尾「添加目录」追加空白子控件，纵向堆叠占较宽的 2fr）。
			// 字段级常驻醒目行（design §7.2）：跨轮持续授权开启的常驻风险提示、历史工具字段
			// 的旧补取零值覆盖提示——条件出现即常驻，不藏进组详情。风险行按 requirements §6.1
			// 用黄色警示图标、随主题调整的淡色背景和侧边强调线；`dsafm_f_warn` 供安装说明与名单含 auto 的警示使用。
			".dsafm_f_warn{margin:0;font-size:12px;line-height:1.6;font-weight:600;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}",
			".dsafm_f_warn.dsafm_riskline{display:flex;align-items:flex-start;gap:6px;margin:4px 0 0;padding:6px 10px;border-left:3px solid var(--dsw-alias-state-warn-secondary);border-radius:6px;background:var(--dsw-alias-state-warn-tertiary);font-weight:400;line-height:1.6;color:#92400e}",
			".dsafm_riskline svg{flex:none;margin-top:2px;color:#92400e}",
			"body[data-ds-dark-theme] .dsafm_f_warn.dsafm_riskline,body[data-ds-dark-theme] .dsafm_riskline svg{color:var(--dsw-alias-state-warn-label)}",
			".dsafm_riskparts{display:flex;flex-direction:column;gap:2px;min-width:0}",
			".dsafm_out_notice{margin:4px 0 0;font-size:12px;line-height:1.6;color:var(--dsw-alias-state-error-primary);display:flex;flex-wrap:wrap;gap:4px 8px;align-items:flex-start;overflow-wrap:anywhere}",
			".dsafm_out_notice svg{flex:none;margin-top:2px}",
			".dsafm_out_text{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}",
			".dsafm_out_risk{padding:6px 10px;border-left:3px solid var(--dsw-alias-state-warn-secondary);border-radius:6px;background:var(--dsw-alias-state-warn-tertiary);color:#92400e}",
			".dsafm_out_risk svg{color:#92400e}",
			"body[data-ds-dark-theme] .dsafm_out_risk,body[data-ds-dark-theme] .dsafm_out_risk svg{color:var(--dsw-alias-state-warn-label)}",
			".dsafm_out_fault{padding:6px 10px;border-left:3px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}",
			".dsafm_out_fault svg{color:var(--dsw-alias-label-secondary)}",
			".dsafm_out_error svg,.dsafm_field_error svg,.dsafm_map_dup svg{color:var(--dsw-alias-state-error-primary)}",
			".dsafm_faultline{display:flex;align-items:flex-start;gap:6px;padding:6px 10px;border-left:3px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5;overflow-wrap:anywhere}",
			".dsafm_faultline svg{flex:none;margin-top:2px;color:var(--dsw-alias-label-secondary)}",
			".dsafm_locate{appearance:none;min-height:24px;min-width:24px;border:1px solid var(--dsw-alias-border-l4);border-radius:6px;padding:1px 8px;font-family:inherit;font-size:12px;line-height:1.5;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary);cursor:pointer}",
			// 冷却徽标（需求增补 H5，design §7.3）：输入区座位旁的告警胶囊，与模型控件同一挂点、
			// 同一显隐依据。取色沿用分置醒目提示的两主题对比度方案（浅色深琥珀、深色 warn-label、背景 warn-tertiary）。
			// 挂点行允许换行：分置提示行（未单独选模型等长句）的基准宽远大于徽标，不换行的行按基准宽
			// 比例收缩时徽标只分到约 130px——范围句缩到零、「立即解除」被胶囊 overflow:hidden 裁掉（1416
			// 解除路由后仅剩全局行的实测）。换行后放不下的徽标整体落到下一行，不与模型控件块抢宽度。
			// 分范围徽标容器：路由冷却与全局冷却同时生效时逐项显示、逐项解除（design §7.3）。
			// 项间允许换行，窄挂点不把两项挤成一团。容器不参与收缩（flex:0 0 auto）：与模型控件同行时
			// 取足自身宽度才不会被压缩，放不下则由挂点行换行；上限仍是挂点行宽，不外溢输入卡。
			// 冷却徽标：三段各不逐字断行（white-space:nowrap 继承到各段），胶囊内允许按段换行。不用
			// max-content＋不收缩——那在挂点行剩余空间不足时整体外溢输入卡右缘（en 文案两主题实测溢出
			// 18–24px）。也不靠 min-width:0＋flex:none 硬扛：胶囊比「秒数段＋解除按钮」还窄时 flex:none
			// 的段落照样被 overflow:hidden 裁掉（历史实测按钮被裁到 22px）。现在放不下时按段换行：范围句
			// 与秒数段先占第一行，放不下的「立即解除」落到第二行，每段完整可点；只有单段自身比胶囊宽时
			// 才由该段收缩省略（秒数段独立成层，不随范围句省略丢失——需求 H5「显示剩余自动解除时间」）。
			// 高度下限 28px＋上下内边距各 5px：单行形态与原固定高 28px 一致，多行时胶囊随行数增高。
			// 失败提示另占一行、可断行。
			// 接管审批卡（需求增补 H7，design §12.5）：挂在 conversation.input.dock（输入条上方）。
			// 视觉对齐宿主原生审批框（审批卡对齐原生盒，H7-1/H7-4）：卡片宽度跟随宿主会话内容宽度
			// （--dsh-chat-content-width，缺省 760px——不贴边）、居中；待决描边用主题警示次色、
			// 顶条为警示色圆点标题行（状态不只靠颜色——标题文字承载）；操作行右下角。样式只用
			// 宿主设计令牌，浅深主题随令牌切换。
			".dsafm_dock{display:flex;flex-direction:column;gap:6px;min-width:0;align-items:center}",
			".dsafm_dockcard{display:flex;flex-direction:column;gap:0;width:100%;max-width:var(--dsh-chat-content-width,760px);max-height:min(320px,40vh);border:1px solid var(--dsw-alias-state-warn-secondary);border-radius:var(--dsw-radius-xl,12px);background:var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-2));box-shadow:var(--dsw-shadow-lv2);font-family:var(--dsh-font-family-base,inherit);overflow:hidden}",
			// 警示顶条（原生 strip 同款）：卡第一行、不随正文滚动；圆点经 ::before 渲染，
			// 标题文字承载阶段语义（不只靠颜色）。
			".dsafm_dock_strip{display:flex;align-items:center;gap:8px;flex:none;padding:10px 16px;background:var(--dsw-alias-state-warn-tertiary);color:var(--dsafm-warn-text);font-size:13px;line-height:18px;font-weight:600}",
			".dsafm_dock_scroll{display:flex;flex-direction:column;gap:6px;min-height:0;overflow-y:auto;padding:12px 16px 14px}",
			// 紧凑状态条：窄屏先压缩模型名，倒计时与按钮保持完整；不再让整段文字在末尾截掉剩余秒数。
			".dsafm_compact_bar{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:nowrap}",
			".dsafm_compact_status{display:flex;align-items:center;gap:0;flex:1 1 auto;min-width:0;overflow:hidden}",
			".dsafm_compact_text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dsafm_compact_prefix,.dsafm_compact_sep,.dsafm_compact_remaining{flex:none;white-space:nowrap}",
			".dsafm_compact_sep{margin:0 4px}",
			".dsafm_compact_model{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dsafm_dock_reason{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);word-break:normal;overflow-wrap:break-word}",
			".dsafm_dock_reasonlabel{color:var(--dsw-alias-label-secondary);font-weight:500}",
			".dsafm_dock_cmdwrap{display:flex;flex-direction:column;gap:2px;min-width:0}",
			".dsafm_dock_cmdwrap>.dsafm_button{align-self:flex-start;box-sizing:border-box;min-height:28px;padding:4px 8px;border-radius:6px;line-height:1.5}",
			".dsafm_dock_cmdlabel{font-size:11px;color:var(--dsw-alias-label-secondary)}",
			".dsafm_action_cwd{display:flex;align-items:baseline;gap:6px;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			".dsafm_action_cwd code{font-family:var(--dsh-font-family-mono,ui-monospace,Consolas,monospace);font-size:12px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}",
			".dsafm_cmdbox_note{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			".dsafm_dock_cmdhead{display:flex;justify-content:space-between;align-items:baseline;gap:8px}",
			".dsafm_dock_tool{font-family:var(--dsh-font-family-mono,ui-monospace,Consolas,monospace);font-size:11px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			// 命令块行高 1.5×12px＝18px、上下内边距 6px；pre 浏览器默认 content-box（实测
			// clientHeight 108＝96+12）——显式 border-box 归一后，折叠限高 84px＝整 4 行不露半行；
			// 折叠态 overflow:hidden 真正裁切（预览不可滚到尾行，design §12.5 审批卡命令折叠）；展开上限
			// min(240px,30vh)、块内滚动；scrollbar-gutter 让开合前后内容宽度一致（稳定滚动槽）。
			".dsafm_dock_cmd{box-sizing:border-box;margin:0;padding:6px 8px;border-radius:8px;background:var(--dsw-alias-bg-module-platform);font-family:var(--dsh-font-family-mono,ui-monospace,Consolas,monospace);font-size:12px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;overflow:hidden;max-height:84px;scrollbar-gutter:stable}",
			".dsafm_dock_cmd_open{max-height:min(240px,30vh);overflow-y:auto}",
			// 无可展示动作的最小缺失说明，以及全文加载／读取失败／暂不可取／已确证结束的提示行
			// （design §10.4）：提示行保留预览，只说明当前不是完整动作；终态用次级文字，不伪装成故障。
			".dsafm_dock_cmdmissing{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			".dsafm_dock_cmdissue{font-size:11px;line-height:16px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}",
			".dsafm_dock_cmdissue_ended{color:var(--dsw-alias-label-secondary)}",
			// 操作行右下角（原生 actionRow 同款：右对齐、先拒绝后允许一次；拒绝 hover 用主题危险交互色）。
			".dsafm_dock_actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex:none;padding:10px 16px 14px}",
			".dsafm_dock_btn{display:inline-flex;align-items:center;height:28px;padding:0 14px;border:.5px solid var(--dsw-alias-border-l4);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:12px;line-height:1.5;cursor:pointer}",
			".dsafm_dock_btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
			".dsafm_dock_btn_deny:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-primary));border-color:#0000}",
			".dsafm_dock_btn:disabled{cursor:default;opacity:.6}",
			".dsafm_dock_btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}",
			".dsafm_dock_btn_allow{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-layer-1)}",
			".dsafm_dock_btn_allow:hover:not(:disabled){filter:brightness(1.05)}",
			".dsafm_dock_err{font-size:12px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}",
			".dsafm_dock_stale{font-size:11px;color:var(--dsw-alias-label-secondary)}",
			// 故障定位事实块（requirements §6.4.4「故障处」「原位操作」）：逐行事实＋原位操作；按钮复用定位按钮样式。
			".dsafm_limit{display:flex;flex-direction:column;gap:2px;margin-top:4px}",
			".dsafm_conclusion{display:flex;flex-direction:column;gap:2px;margin-top:4px}",
			".dsafm_conclusion_line{margin:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			".dsafm_limit_line{margin:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			".dsafm_limit_action{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}",
			".dsafm_limit .dsafm_limit_locate{align-self:flex-start;margin-top:2px}",
			".dsafm_dock_readfail{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}",
			// 待答卡的「说明／收起说明」入口（requirements §6.4.4）：停止步骤按需展开，不常驻；
			// 说明文字用次级文字、进滚动区，逐行断行。
			".dsafm_dock_helpwrap{display:flex;flex-direction:column;align-items:flex-start;gap:2px;min-width:0}",
			".dsafm_dock_notice{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);word-break:normal;overflow-wrap:break-word}",
			// 发送确认挑战面板（发送确认暂停恢复）：与命令块同级的模块底块，条目逐行断行；内部操作行
			// 复用 dsafm_dock_actions 的内边距收进面板（贴滚动区宽度，不顶到卡边）。
			".dsafm_button{border:none;background:none;padding:0;font:inherit;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);cursor:pointer}",
			".dsafm_button:hover:not(:disabled){color:var(--dsw-alias-label-primary)}",
			".dsafm_button:disabled{cursor:default}",
			// 空态「添加一行」做成可见的边框按钮（纯文本居中可点性弱，窄窗无表头时更难识别为可点）；
			// 与表头左缘对齐——居中悬空不像表格动作。
			// 层叠顺序：必须排在 .dsafm_button 之后——同为单类选择器，靠后的规则胜出，
			// 排在前面会被 .dsafm_button 的 border:none/background:none/padding:0 覆盖回纯文本形态。
			".dsafm_map_add{align-self:flex-start;display:inline-flex;align-items:center;padding:4px 14px;border:.5px solid var(--dsw-alias-border-l4);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary)}",
			".dsafm_map_add:hover:not(:disabled){color:var(--dsw-alias-label-primary)}",
			".dsafm_badge{flex:none;display:inline-flex;align-items:center;font-size:11px;line-height:16px;padding:1px 7px;border-radius:8px;white-space:nowrap;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}",
			".dsafm_badge_allow{background:var(--dsw-alias-state-success-tertiary,var(--dsw-alias-bg-module-platform));color:var(--dsw-alias-state-success-label,var(--dsw-alias-label-primary))}",
			".dsafm_badge_deny{background:var(--dsw-alias-state-error-tertiary,var(--dsw-alias-bg-module-platform));color:var(--dsw-alias-state-error-label,var(--dsw-alias-state-error-primary))}",
			".dsafm_badge_warn{background:var(--dsw-alias-state-warn-tertiary);color:var(--dsafm-warn-text)}",
			".dsafm_badge_neutral{background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}",
			".dsafm_seat_err{flex:none;font-size:11px;line-height:16px;color:var(--dsw-alias-state-error-primary);margin-left:6px}",
			".dsafm_form,.dsafm_dock,.dsafm_review,.dsafm_seatwrap{--dsafm-warn-text:#92400e}",
			"body[data-ds-dark-theme] .dsafm_form,body[data-ds-dark-theme] .dsafm_dock,body[data-ds-dark-theme] .dsafm_review,body[data-ds-dark-theme] .dsafm_seatwrap{--dsafm-warn-text:var(--dsw-alias-state-warn-label)}",
			".dsafm_hint{color:var(--dsw-alias-label-secondary);font-size:12px;overflow-wrap:anywhere}",
			// 座位按内容取宽，窄视口下会越出视口（不加上限时 375 英文档右缘 378）；上限取「容器宽」与
			// 「视口宽减 156（左邻接约 124 与右缘留白约 32 的预算）」的较小值，模型段随省略号收缩、档位段保持完整。
			// 宿主布局变化时重核该预算。
			".dsafm_seat{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 8px;border:none;border-radius:14px;background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;cursor:pointer;min-width:0;max-width:min(100%, calc(100vw - 156px))}",
			".dsafm_seat:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
			".dsafm_seat:disabled{cursor:default;opacity:.6}",
			// 触发器两段（design §7.3）：模型段可收缩并省略自身文本，档位段不参与省略。
			".dsafm_seat_prefix{flex:none;white-space:nowrap}",
			".dsafm_seat_model{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dsafm_seat_effort{flex:none;white-space:nowrap}",
			".dsafm_seat_effort_base,.dsafm_seat_effort_suffix{white-space:nowrap}",
			// 窄视口（<520px）隐藏「审查模型：」前缀与「（模型默认）」括号，保留模型名与档位；
			// 不按座位自身的容器宽度判断，避免包裹层依赖尺寸容器而塌缩。
			"@media (width < 520px){.dsafm_seat_prefix,.dsafm_seat_effort_suffix{display:none}}",
			".dsafm_effort_label{flex:none;color:var(--dsw-alias-label-secondary);font-size:12px;white-space:nowrap}",
			".dsafm_seat_pending{flex:0 1 auto;min-width:0;font-size:11px;color:#92400e;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			"body[data-ds-dark-theme] .dsafm_seat_pending{color:var(--dsw-alias-state-warn-primary)}",
			// 会话控件的分置提示挂在座位下方（design §7.2/§7.3）：纵向堆叠，不挤压输入行高度。
			// composer 工具行里的包裹层是宿主 flex 项：先让出宿主模式控件的自然宽度，自己占用剩余并允许收缩，
			// 避免窄屏（430px）下宿主把模式容器压缩到内容溢出、与本控件重叠。
			".dsafm_seatwrap{display:inline-flex;flex-direction:column;align-items:flex-start;gap:4px;min-width:0;flex:1 1 0;max-width:100%}",
			// 宿主工具行容器默认按内容取宽（flex-basis:auto），插件座位一旦有可读模型名就会把右侧模型/发送整组
			// 换到第二行。仅在座位所在的 input.left 槽位存在时让该行容器占满剩余宽度并允许收缩；槽位锚点为
			// 宿主稳定 `data-slot` 契约（display:contents），不依赖宿主哈希类名，也不影响其他插件槽位。
			"div:has(> [data-slot=\"conversation.input.left\"] .dsafm_seatwrap){flex:1 1 0;min-width:0}",
			".dsafm_official_auto{flex-wrap:wrap;row-gap:4px}",
			".dsafm_official_auto_settings{color:var(--dsw-alias-state-warn-label);text-decoration:underline;text-underline-offset:2px}",
			// 带提示时宿主在包裹层里再套一层锚点（min-width:auto），其内容宽度可超出包裹层；
			// 允许包裹层的直接子元素收缩，座位才按包裹层宽度收窄（否则 375 下座位会越过宿主容器右缘）。
			// 按位置命中宿主锚点根，不依赖宿主类名；包裹层之外的元素不受影响。
			".dsafm_seatwrap>*{min-width:0;max-width:100%}",
			// 前置宿主控件避让（design §7.3 避让条，全视口恒定）：窄视口宿主把模式行压缩后其预设
			// 触发器向右溢出、叠在提示行上（量测帧：触发器盒右缘 198、提示行左缘 140.44）；宽视口
			//（1416 量测帧）宿主模式标签延伸到 x≈640，提示行左缘 587 仍压其上（en 侵入 52.3px、
			// zh 33.8px）。缩进 78＝74（198−最左座位左缘 124）＋4px 间隙，同时覆盖窄带触发器与
			// 宽带模式标签两种形态、任意视口宽度下生效。只加插件自身左边距：不提升层级、不改宿主
			// 布局；提示行收窄后按 anywhere 断行吸收。
			".dsafm_seatwrap .dsafm_warnline,.dsafm_seatwrap .dsafm_noteline{margin-left:78px}",
			// 待重启 chip（ISS-702）：底栏只放不折行的短提示，完整操作办法在输入框上方的全宽横条。
			// 28px 与宿主单行工具控件同高；flex 收缩并省略文字，430px 下不把宿主右侧模型/发送整组挤到第二行。
			".dsafm_restartchip{display:inline-flex;align-items:center;gap:4px;box-sizing:border-box;flex:0 1 auto;min-width:0;max-width:100%;height:28px;padding:0 8px;border:.5px solid var(--dsw-alias-state-warn-secondary);border-radius:14px;background:var(--dsw-alias-state-warn-tertiary);color:var(--dsafm-warn-text);font-family:inherit;font-size:12px;line-height:1;white-space:nowrap;overflow:hidden}",
			".dsafm_restartchip[type=\"button\"]{cursor:pointer}",
			".dsafm_restartchip:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}",
			".dsafm_restartchip_text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			// 待重启横条（ISS-702）：挂在输入框上方的 dock 区，完整句自然换行；宽度与审批卡同一内容轴。
			".dsafm_restartbar{display:flex;flex-direction:column;gap:6px;width:100%;max-width:var(--dsh-chat-content-width,760px);box-sizing:border-box;border:1px solid var(--dsw-alias-state-warn-secondary);border-radius:var(--dsw-radius-xl,12px);background:var(--dsw-alias-state-warn-tertiary);color:var(--dsafm-warn-text);padding:10px 16px;font-family:var(--dsh-font-family-base,inherit)}",
			".dsafm_restartbar_head{display:flex;align-items:center;gap:8px;font-size:13px;line-height:18px;font-weight:600}",
			".dsafm_restartbar_text{margin:0;font-size:13px;line-height:19px;overflow-wrap:anywhere}",
			".dsafm_restartbar_action{align-self:flex-start;box-sizing:border-box;min-height:28px;padding:4px 10px;border:.5px solid var(--dsw-alias-state-warn-secondary);border-radius:6px;background:var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-2));color:var(--dsafm-warn-text);font-family:inherit;font-size:12px;line-height:1.5;cursor:pointer}",
			".dsafm_restartbar_action:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}",
			".dsafm_stack{display:flex;flex-direction:column;gap:6px;min-width:0}",
			".dsafm_picker{display:flex;align-items:center;gap:8px;width:100%;text-align:left;cursor:pointer}",
			".dsafm_picker_text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dsafm_picker_meta{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary)}",
			".dsafm_popover{display:flex;flex-direction:column;gap:2px;border:.5px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-2);padding:6px;max-height:240px;overflow:auto}",
			".dsafm_option{display:flex;align-items:flex-start;gap:8px;padding:6px 8px;border-radius:8px;cursor:pointer}",
			".dsafm_option:hover{background:var(--dsw-alias-interactive-bg-hover)}",
			".dsafm_option_text{display:flex;flex-direction:column;gap:2px;min-width:0}",
			".dsafm_option_title{display:flex;align-items:center;gap:6px}",
			".dsafm_option_sub{font-size:11px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			".dsafm_tag{font-size:10px;line-height:14px;padding:0 6px;border-radius:7px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}",
			// 官方 auto 标记用警示色（design §10.2）：与“默认”标签区分，不只靠颜色——文字本身写明“不接管”。
			".dsafm_tag_auto{background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-state-warn-label)}",
			// 接管组标题下的 auto 警示：复用字段风险行结构（图标 + 文本 + 动作），与组摘要同宽，收起/展开都显示。
			".dsafm_auto_notice{margin:0 0 8px;flex-wrap:wrap;row-gap:4px}",
			// 同 review_degraded：浅色主题 warn-primary 令牌白底对比不足，浅色用深棕、深色用宿主令牌。
			".dsafm_warn{color:#92400e}",
			"body[data-ds-dark-theme] .dsafm_warn{color:var(--dsw-alias-state-warn-primary)}",
			// 宿主审批卡容器对命令区设了 `word-break:break-all`（便于路径断行），状态行会继承它；
			// 状态行是自然语言，改回按词换行；仅超长不可断 token 交给 break-word。
			// （状态行现由输入条上方的接管卡渲染，design §12.5；规则对两类容器同必要。）
			".dsafm_state{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);font-weight:500;word-break:normal;overflow-wrap:break-word}",
			".dsafm_state_time{font-weight:400;color:var(--dsw-alias-label-secondary)}",
			".dsafm_state_warn{color:#92400e}",
			"body[data-ds-dark-theme] .dsafm_state_warn{color:var(--dsw-alias-state-warn-primary)}",
			".dsafm_state_deny{color:var(--dsw-alias-state-error-primary)}",
			".dsafm_cmd{font-family:var(--ds-font-family-code);word-break:break-all;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}",
			".dsafm_review{display:flex;flex-direction:column;gap:8px;padding:12px 16px;min-width:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}",
			".dsafm_review_bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;position:relative;z-index:3;-webkit-app-region:no-drag;app-region:no-drag}",
			".dsafm_review_filters{display:flex;align-items:center;gap:4px;padding:2px 0;-webkit-app-region:no-drag;app-region:no-drag}",
			".dsafm_review_bar button,.dsafm_filter{min-height:28px;padding:4px 10px;box-sizing:border-box;-webkit-app-region:no-drag;app-region:no-drag;position:relative;z-index:2}",
			".dsafm_review_count{flex:1;min-width:0;color:var(--dsw-alias-label-secondary);font-size:12px}",
			".dsafm_review_list{display:flex;flex-direction:column;gap:6px}",
			".dsafm_review_item{display:flex;flex-direction:column;gap:2px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-module-platform);padding:8px 10px;min-width:0}",
			".dsafm_review_head{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:4px 8px;align-items:baseline;min-width:0;border:none;background:none;cursor:pointer;font-family:inherit;color:inherit;text-align:left;padding:0;width:100%}",
			".dsafm_review_head:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;border-radius:6px}",
			".dsafm_review_head:hover{color:var(--dsw-alias-label-primary)}",
			// 降级提示（11px 小字）：浅色主题宿主 warn-primary 令牌为琥珀色（#F59E0B 级），白底对比约
			// 对比 2.2:1 不达标——浅色改用深棕（与告警行浅色文字同源），深色回退宿主令牌。
			".dsafm_review_detail{display:flex;flex-direction:column;gap:8px;margin-top:6px;border-top:.5px solid var(--dsw-alias-border-l2);padding-top:8px}",
			".dsafm_review_section{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}",
			".dsafm_review_text{font-family:var(--ds-font-family-code);font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto;background:var(--dsw-alias-bg-module-platform);border-radius:8px;padding:8px 10px;color:var(--dsw-alias-label-primary)}",
			// 专项规则判断理由三句各占一段（design §8.4）；span 在 pre-wrap 文本块里需显式块级，否则连成一行。
			".dsafm_review_sentence{display:block}",
			".dsafm_review_absent{color:var(--dsw-alias-label-secondary);font-size:12px}",
			".dsafm_review_source{color:var(--dsw-alias-label-secondary);font-size:12px;margin:-2px 0 4px;overflow-wrap:anywhere}",
			".dsafm_review_hint{color:var(--dsw-alias-label-secondary);font-size:12px;overflow-wrap:anywhere}",
			// 容器窄于 440px（430px 窗口且侧栏展开时内容区远窄于窗口）：模型与档位下拉改为上下排列；
			// 标签组独占一行，「已单独设置／恢复默认」整块换行（右组不收缩会把长标签挤成两三行、断点落在
			// 括号内）。规则表与并发表（design §10.2）：表头隐藏、行收单列，每个单元格的列名恢复可见并按自身
			// 宽度换行；相邻行外壳之间加一条随主题的细边线，行内单元格间距（8px）小于行间距，行级提示留在
			// 行内、分隔线之前。不保留按视口的备用规则：宿主 0.3.0 设置页自身的样式已直接使用容器查询
			// （无 @supports 保护），不支持容器查询的浏览器连宿主设置页也无法正确呈现；而按视口隐藏表头却
			// 按容器显示列名，会在视口 ≤520px、容器 >440px 时重现前面的列名辨认问题。
			"@container dsafm (max-width:440px){.dsafm_ctl{flex-direction:column}.dsafm_ctl>*{width:100%}.dsafm_f_head{flex-wrap:wrap}.dsafm_labelgroup{min-width:100%}.dsafm_footer{flex-wrap:wrap}.dsafm_map_head,.dsafm_cmap_head{display:none}.dsafm_map_row,.dsafm_cmap_row{grid-template-columns:minmax(0,1fr)}.dsafm_cell_label{position:static;width:auto;height:auto;margin:0;overflow:visible;clip:auto;white-space:normal}.dsafm_map_rowwrap + .dsafm_map_rowwrap{margin-top:4px;padding-top:10px;border-top:.5px solid var(--dsw-alias-border-l2)}}",
			".dsafm_config_error{margin:0 0 10px}",".dsafm_config_error_item{margin-top:4px;overflow-wrap:anywhere}",".dsafm_config_error code{font-family:var(--dsh-font-family-mono,ui-monospace,Consolas,monospace);font-size:12px}",".dsafm_group_panel .dsafm_subfold{margin:6px 0;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;padding:0 10px}",".dsafm_subfold_head{cursor:pointer;padding:8px 0;font-size:12px;font-weight:500;color:var(--dsw-alias-label-primary)}",".dsafm_taskconc{display:flex;flex-direction:column;gap:6px;min-width:0}",".dsafm_switch{align-self:flex-start;min-height:24px;padding:2px 10px;border:.5px solid var(--dsw-alias-border-l4);border-radius:12px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;cursor:pointer}",".dsafm_switch[aria-checked='true']{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary)}",".dsafm_switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}",".dsafm_taskconc_count{display:flex;align-items:center;gap:8px;min-width:0}",".dsafm_field_error{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}",".dsafm_risk_title{margin:0 0 2px;font-weight:600;color:var(--dsafm-warn-text)}",".dsafm_riskpart{margin:0;font-size:12px;line-height:1.6;color:var(--dsafm-warn-text)}",".dsafm_f_warn.dsafm_riskline.dsafm_risk_task{padding:8px 10px}",".dsafm_auto_short{display:inline-flex;align-items:center;gap:4px;color:var(--dsafm-warn-text);border-color:var(--dsw-alias-state-warn-secondary);background:var(--dsw-alias-state-warn-tertiary)}",".dsafm_dockcard_compact{display:flex;flex-direction:column;gap:4px;width:100%;max-width:var(--dsh-chat-content-width,760px);border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-xl,12px);background:var(--dsw-alias-bg-layer-2);font-family:var(--dsh-font-family-base,inherit);padding:8px 12px;box-sizing:border-box}",".dsafm_compact_bar{display:flex;align-items:center;gap:8px;min-width:0}",".dsafm_compact_status{flex:1;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",".dsafm_takeoverbtn{flex:none;min-height:24px;padding:2px 10px;border:.5px solid var(--dsw-alias-border-l4);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:12px;line-height:1.5;cursor:pointer}",".dsafm_takeoverbtn:hover{background:var(--dsw-alias-interactive-bg-hover)}",".dsafm_takeoverbtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}",".dsafm_compact_summary{font-family:var(--dsh-font-family-mono,ui-monospace,Consolas,monospace);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",".dsafm_compact_body{display:flex;flex-direction:column;gap:6px;min-width:0;padding-top:4px;border-top:.5px solid var(--dsw-alias-border-l2)}",".dsafm_takeover_hint{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}",".dsafm_compact_body .dsafm_dock_actions{padding:0}",".dsafm_dot{display:inline-block;flex:none;width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}",".dsafm_dot_pulse{background:var(--dsw-alias-brand-primary);animation:dsafm_pulse 1.6s ease-in-out infinite}",".dsafm_dot_warn{background:var(--dsw-alias-state-warn-primary)}","@keyframes dsafm_pulse{0%,100%{opacity:1}50%{opacity:.35}}",".dsafm_dock_footer{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;flex:none;padding:8px 16px 12px;border-top:.5px solid var(--dsw-alias-border-l2)}",".dsafm_dock_footer .dsafm_dock_actions{padding:0}",".dsafm_dock_footer .dsafm_dock_actions:empty{display:none}",".dsafm_handoff_line{flex:1;min-width:0}",".dsafm_handoff_remaining{flex:none;font-weight:400;font-variant-numeric:tabular-nums}",".dsafm_handoff_timeout{font-size:12px;line-height:18px;color:var(--dsafm-warn-text)}",".dsafm_handoff_reason{display:flex;flex-direction:column;gap:4px;min-width:0}",".dsafm_handoff_reason_title{font-size:13px;line-height:18px;color:var(--dsw-alias-label-primary)}",".dsafm_handoff_cause{margin:0;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}",".dsafm_effort{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary)}",".dsafm_pills{display:flex;flex-wrap:wrap;gap:4px}",".dsafm_pill{display:inline-flex;align-items:center;min-height:24px;padding:2px 8px;border-radius:12px;background:var(--dsw-alias-bg-module-platform);font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary)}",".dsafm_review_filters{display:flex;flex-wrap:wrap;gap:4px;min-width:0}",".dsafm_filter{min-height:28px;padding:4px 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:12px;background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;line-height:1.5;cursor:pointer}",".dsafm_filter:hover{background:var(--dsw-alias-interactive-bg-hover)}",".dsafm_filter_active{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary)}",".dsafm_filter:focus-visible,.dsafm_drawer_tab:focus-visible,.dsafm_copybtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}",".dsafm_notice_bar{display:flex;flex-direction:column;gap:2px;padding:6px 10px;border-left:3px solid var(--dsw-alias-state-warn-secondary);border-radius:6px;background:var(--dsw-alias-state-warn-tertiary);font-size:12px;line-height:1.5;color:var(--dsafm-warn-text);overflow-wrap:anywhere}",".dsafm_notice_bar.dsafm_notice_inline{margin:4px 0}",".dsafm_review_summary{min-width:0;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary)}",".dsafm_review_time{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}",".dsafm_review_sub{grid-column:1/-1;display:flex;align-items:center;flex-wrap:wrap;gap:4px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",".dsafm_review_sub code{font-family:var(--dsh-font-family-mono,ui-monospace,Consolas,monospace);font-size:11px}",".dsafm_review_note{grid-column:1/-1;font-size:11px;line-height:16px;color:var(--dsafm-warn-text);overflow-wrap:anywhere}",".dsafm_reason_card{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:10px;background:var(--dsw-alias-bg-module-platform);min-width:0}",".dsafm_manual_note{margin:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-primary);white-space:pre-wrap;overflow-wrap:anywhere}",".dsafm_cmdbox_wrap{display:flex;flex-direction:column;gap:4px;min-width:0}",".dsafm_cmdbox_head{display:flex;align-items:center;justify-content:space-between;gap:8px}",".dsafm_cmdbox_label{font-size:12px;color:var(--dsw-alias-label-secondary)}",".dsafm_copybtn{min-height:24px;padding:2px 8px;border:.5px solid var(--dsw-alias-border-l4);border-radius:6px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:11px;line-height:1.5;cursor:pointer}",".dsafm_cmdbox{box-sizing:border-box;margin:0;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-module-platform);font-family:var(--dsh-font-family-mono,ui-monospace,Consolas,monospace);font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere;overflow:auto;max-height:220px;color:var(--dsw-alias-label-primary)}",".dsafm_cmdbox.dsafm_cmdbox_fold{max-height:84px;overflow:hidden}",".dsafm_review_meta_lines{display:flex;flex-direction:column;gap:4px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",".dsafm_request_line,.dsafm_cwd_line{display:flex;gap:8px;align-items:baseline;min-width:0}",".dsafm_cwd_line code{font-family:var(--dsh-font-family-mono,ui-monospace,Consolas,monospace);font-size:12px;overflow-wrap:anywhere}",".dsafm_metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;min-width:0}",".dsafm_metric{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2);min-width:0}",".dsafm_metric_title{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}",".dsafm_metric_value{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;font-variant-numeric:tabular-nums}",".dsafm_metric_sub{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",".dsafm_drawers{display:flex;flex-direction:column;gap:6px;min-width:0}",".dsafm_drawer_tabs{display:flex;flex-wrap:wrap;gap:4px}",".dsafm_drawer_tab{min-height:24px;padding:2px 8px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;line-height:1.5;cursor:pointer}",".dsafm_drawer_tab_active{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary)}",".dsafm_drawer_panel{display:flex;flex-direction:column;gap:8px;padding:8px 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;min-width:0}",".dsafm_kv{display:flex;flex-direction:column;gap:4px}",".dsafm_kv_row{display:flex;gap:8px;align-items:baseline;font-size:12px;line-height:1.6;min-width:0}",".dsafm_kv_key{flex:none;color:var(--dsw-alias-label-secondary);min-width:96px}",".dsafm_kv_val{flex:1;min-width:0;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;white-space:pre-wrap}",".dsafm_reason_card .dsafm_review_section{font-size:12px;color:var(--dsw-alias-label-secondary)}","@media (max-width:430px){.dsafm_metrics{grid-template-columns:minmax(0,1fr)}.dsafm_review_head{grid-template-columns:auto minmax(0,1fr)}.dsafm_review_time{grid-column:1/-1}.dsafm_kv_row{flex-direction:column;gap:0}.dsafm_kv_key{min-width:0}}","@media (prefers-reduced-motion: reduce){.dsafm_dot_pulse{animation:none}.dsafm_group_head::before{transition:none}}",
		].join("");
		if (typeof document !== "undefined" && document.querySelector('style[data-plugin-css="dsh-approve-for-me"]') === null) {
			const tag = document.createElement("style");
			tag.dataset.plugin = NS;
			tag.dataset.pluginCss = "dsh-approve-for-me";
			tag.textContent = CSS;
			document.head.appendChild(tag);
		}

		/**
		 * 读取路径值；中途当前值非对象（含 null/undefined）时返回 undefined。
		 * @param {object} root - 根对象。
		 * @param {readonly string[]} path - 路径。
		 * @returns {unknown} 值。
		 */
		function getPath(root, path) {
			let current = root;
			for (const key of path) {
				if (current === null || typeof current !== "object") return undefined;
				current = current[key];
			}
			return current;
		}

		/**
		 * 深拷贝配置值（保存确认后并入本地快照，避免新草稿与旧快照共享引用）。
		 * @param {unknown} value - 任意配置值。
		 * @returns {unknown} 副本。
		 */
		function copyConfigValue(value) {
			if (value === undefined) return undefined;
			try {
				return typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value));
			} catch {
				return value;
			}
		}

		/**
		 * 按路径写入或删除配置值；中途缺失对象按需建层。
		 * @param {object} root - 根对象。
		 * @param {readonly string[]} path - 路径。
		 * @param {unknown} value - 写入值。
		 * @param {boolean} remove - 为真时删除末端键。
		 * @returns {void}
		 */
		function writePath(root, path, value, remove) {
			if (root === null || typeof root !== "object" || path.length === 0) return;
			let current = root;
			for (let index = 0; index < path.length - 1; index += 1) {
				const key = path[index];
				if (current[key] === null || typeof current[key] !== "object") current[key] = {};
				current = current[key];
			}
			const last = path[path.length - 1];
			if (remove) delete current[last];
			else current[last] = value;
		}

		/**
		 * 模板字面填值：替换串以函数形态写入，阻断 JS 替换模式（`$&`／`` $` ``／`$'` 等按模式展开）。
		 * 记录值（检索词、未知枚举码、降级项、工具名等）含 `$` 序列时按原字节呈现（design §8.2 逐字口径）；
		 * 纯数字与字典文本的通道不受影响，但统一走本口径避免逐处判别。
		 * @param {string} template - 模板串。
		 * @param {string} placeholder - 占位符字面（如 `"{v}"`）。
		 * @param {string} value - 替换串（按字面写入）。
		 * @returns {string} 填值结果。
		 */
		function fillLiteral(template, placeholder, value) {
			return template.replace(placeholder, () => value);
		}

		/**
		 * UTF-8 字节数（design §10.4 预览截断判定）：TextEncoder 可用时取真实编码长度；旧环境按
		 * 码点回退（代理对计 4 字节）。比较方向保守——算多了才显示展开，不把截断预览当完整文本。
		 * @param {string} text - 待测文本。
		 * @returns {number} UTF-8 字节数。
		 */
		function utf8LengthOf(text) {
			if (typeof text !== "string" || text.length === 0) return 0;
			if (typeof TextEncoder === "function") {
				try {
					return new TextEncoder().encode(text).length;
				} catch {
					// 回退到码点计数。
				}
			}
			let bytes = 0;
			for (const ch of text) {
				const cp = ch.codePointAt(0);
				bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
			}
			return bytes;
		}

		/**
		 * 字段值 → 编辑框文本（design §2.3）：
		 * - `unit: "s"`：毫秒 ÷ 1000 显示为秒（存量 `0` 显示 `0`，非整秒值按原值显示，不静默取整）；
		 * - `blank: "unlimited"`：`""`／缺席显示为空（占位「不限」），其余按数字原样；
		 * - 其余：原样字符串。
		 * @param {unknown} value - 字段当前值。
		 * @param {object} field - 字段定义。
		 * @returns {string} 编辑框文本。
		 */
		function toDraft(value, field) {
			if (value === undefined || value === null) return "";
			if (field.kind === "lines") return Array.isArray(value) ? value.join("\n") : String(value);
			if (field.kind === "number" && field.unit === "s") {
				const ms = Number(value);
				return Number.isFinite(ms) ? String(ms / 1000) : "";
			}
			return String(value);
		}

		/**
		 * 把编辑框文本解析成写入值（design §2.3 三类）。
		 * - 秒字段（`unit: "s"`）：正整数且 ≥ `min`（1），写入 `× 1000` 毫秒；`0` 不可写（存量 `0` 只在不改动时原样显示）；
		 * - 上限字段（`blank: "unlimited"`）：清空＝显式写 `""`（不限），填数字须为 ≥ `min` 的整数；
		 * - 其余数字字段：清空＝不写（`undefined`，保存计划走 unset），非负整数。
		 * @param {string} text - 编辑框内容。
		 * @param {object} field - 字段定义。
		 * @param {(key: string) => string} [translate] - 取词函数（校验文案走字典）；缺省时退回字段键名。
		 * @returns {{ok: true, value: unknown} | {ok: false, error: string}} 解析结果。
		 */
		function fromDraft(text, field, translate) {
			const t = typeof translate === "function" ? translate : ((key) => key);
			const label = t(field.labelKey);
			const raw = text ?? "";
			if (field.kind === "number") {
				const trimmed = raw.trim();
				if (trimmed.length === 0) return { ok: true, value: field.blank === "unlimited" ? "" : undefined };
				const value = Number(trimmed);
				if (field.unit === "s") {
					if (!Number.isSafeInteger(value) || value < (field.min ?? 1)) {
						return { ok: false, error: t("validate.seconds") };
					}
					return { ok: true, value: value * 1000 };
				}
				if (field.blank === "unlimited") {
					const min = Number.isFinite(field.min) && field.min > 0 ? field.min : 1;
					if (!Number.isSafeInteger(value) || value < min) {
						return { ok: false, error: fillLiteral(t("validate.positiveInt"), "{min}", String(min)) };
					}
					return { ok: true, value };
				}
				// 声明正下限的整数字段：能区分最低值约束时报最低整数句。
				if (Number.isFinite(field.min) && field.min > 0) {
					if (!Number.isSafeInteger(value) || value < field.min) {
						return { ok: false, error: fillLiteral(fillLiteral(t("validate.min"), "{label}", label), "{min}", String(field.min)) };
					}
					return { ok: true, value };
				}
				// 可精确表示的非负整数（design B §3 三端一致）：非有限、负值、小数与超出
				// 安全整数范围的值一律可见拒绝，不静默取整或改默认。
				if (!Number.isSafeInteger(value) || value < 0) {
					return { ok: false, error: fillLiteral(t("validate.number"), "{label}", label) };
				}
				if (Number.isFinite(field.min) && value < field.min) {
					return { ok: false, error: fillLiteral(fillLiteral(t("validate.min"), "{label}", label), "{min}", String(field.min)) };
				}
				return { ok: true, value };
			}
			if (field.kind === "lines") {
				const lines = raw.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
				return { ok: true, value: lines };
			}
			if (field.kind === "select") {
				if (raw.length === 0) return { ok: true, value: undefined };
				if (!field.options.includes(raw)) return { ok: false, error: t("validate.option").replace("{label}", label) };
				return { ok: true, value: raw };
			}
			if (field.kind === "bool") {
				if (raw.length === 0) return { ok: true, value: undefined };
				if (raw !== "true" && raw !== "false") return { ok: false, error: t("validate.option").replace("{label}", label) };
				return { ok: true, value: raw === "true" };
			}
			return { ok: true, value: raw };
		}

		/**
		 * 把模型选择归一化为 `{ model, effort }`；旧字符串写法读成 effort 空串（requirements §5.1）。
		 * @param {unknown} value - 配置值。
		 * @returns {{model: string, effort: string}} 归一化结果。
		 */
		function choiceOf(value) {
			if (typeof value === "string") return { model: value.trim(), effort: "" };
			if (value !== null && typeof value === "object") {
				return {
					model: typeof value.model === "string" ? value.model.trim() : "",
					effort: typeof value.effort === "string" ? value.effort.trim() : "",
				};
			}
			return { model: "", effort: "" };
		}

		/**
		 * 规则条件的比较键：provider 归一空值为 null 后与 model 比较，键化为 `[provider, model]` 对。
		 * 键化前 trim provider 与 model，与 `persistableOf` 入库前的裁剪同口径——「chat」与「 chat」
		 * 两行在行级即判重复，不会入库成重复规则后被宿主读取防线拒绝（design §6.2/§7.2）。
		 * @param {string | null} provider - 条件 provider（空值归一为 null）。
		 * @param {string} model - 条件完整纯模型 id。
		 * @returns {string} 条件键。
		 */
		function conditionKeyOf(provider, model) {
			const trimmedProvider = typeof provider === "string" ? provider.trim() : "";
			const normalized = trimmedProvider.length > 0 ? trimmedProvider : null;
			const trimmedModel = typeof model === "string" ? model.trim() : model;
			return JSON.stringify([normalized, trimmedModel]);
		}

		const missingProvider = (row) => row.provider !== null && !row.provider?.trim();

		/**
		 * 只比较匹配条件完整的规则。
		 * @param {object} row - 行状态。
		 * @returns {string | null} 条件键；条件为空时 null。
		 */
		function rowConditionKeyOf(row) {
			if (missingProvider(row)) return null;
			if (typeof row.model !== "string" || row.model.trim().length === 0) return null;
			return conditionKeyOf(row.provider, row.model);
		}

		/**
		 * @param {unknown} rules - `reviewer.parentModelRules`。
		 * @returns {object[]} 行状态表。
		 */
		function tableOf(rules) {
			const rows = [];
			if (Array.isArray(rules)) {
				for (const rule of rules) {
					// 服务端配置形状（lib/config.js 的 ParentModelRuleSchema／design §6.2）：
					// match 是执行助手模型的匹配条件，target 是审查模型完整路由（provider/model 分列），
					// effort 是目标档位。设置页把 target 拼回 `provider/model` 引用呈现，保存时再拆开。
					const match = rule !== null && typeof rule === "object" && !Array.isArray(rule) ? rule.match : undefined;
					const target = rule !== null && typeof rule === "object" && !Array.isArray(rule) ? rule.target : undefined;
					const targetProvider = target !== null && typeof target === "object" && typeof target.provider === "string" ? target.provider : "";
					const targetModel = target !== null && typeof target === "object" && typeof target.model === "string" ? target.model : "";
					rows.push({
						provider: match !== null && typeof match === "object" && typeof match.provider === "string" && match.provider.trim().length > 0 ? match.provider : null,
						model: match !== null && typeof match === "object" && typeof match.model === "string" ? match.model : "",
						ref: targetProvider.trim().length > 0 && targetModel.length > 0 ? `${targetProvider}/${targetModel}` : targetModel,
						effort: typeof rule.effort === "string" ? rule.effort : "",
					});
				}
			}
			return rows;
		}

		/**
		 * 条件与目标按服务端 schema（`match`/`target`/`effort`）落库：目标引用按首个斜杠拆成
		 * `target.provider` 与 `target.model`（模型 id 内后续斜杠保留）；条件未填或目标引用不完整的行
		 * 丢弃，与行级「保存时不保留」说明同口径（design §6.2 目标校验）。
		 * 只去首尾空白，不切执行助手模型 id 的斜杠、不剥前缀（design §6.2）。
		 * @param {object[]} rows - 行状态表。
		 * @returns {object[]} 规则清单。
		 */
		function persistableOf(rows) {
			const rules = [];
			for (const row of rows) {
				if (missingProvider(row)) continue;
				if (typeof row.model !== "string" || row.model.trim().length === 0) continue;
				const target = ruleTargetOf(row.ref);
				if (target === null) continue;
				rules.push({
					match: {
						provider: row.provider === null ? null : row.provider.trim(),
						model: row.model.trim(),
					},
					target: { provider: target.provider, model: target.model },
					effort: typeof row.effort === "string" ? row.effort : "",
				});
			}
			return rules;
		}

		/**
		 * 拆 `provider/model` 引用。
		 * @param {string} ref - 模型引用。
		 * @returns {{provider: string, model: string}} 两段；不是引用时都为空串。
		 */
		function splitRef(ref) {
			const at = typeof ref === "string" ? ref.indexOf("/") : -1;
			if (at <= 0 || at === ref.length - 1) return { provider: "", model: "" };
			return { provider: ref.slice(0, at), model: ref.slice(at + 1) };
		}

		/**
		 * 规则行审查模型的持久化路由：按首个斜杠拆成非空的 provider 与 model；空引用、
		 * 缺 provider 或缺模型时为 null，不写成服务端无效的 `target`（design §6.2/§7.2）。
		 * @param {unknown} ref - 行内审查模型引用。
		 * @returns {{provider: string, model: string} | null} 可写入的目标；不完整为 null。
		 */
		function ruleTargetOf(ref) {
			const target = splitRef(typeof ref === "string" ? ref.trim() : "");
			return target.provider.length > 0 && target.model.length > 0 ? target : null;
		}

		/**
		 * 模型下拉的选项：目录里的全部 `provider/model`，外加目录没有的当前值。
		 * @param {object | null} catalog - `approveForMe/modelCatalog` 的结果。
		 * @param {string} current - 当前模型引用。
		 * @returns {string[]} 选项。
		 */
		function modelRefsOf(catalog, current) {
			const refs = [];
			for (const provider of catalog?.providers ?? []) {
				for (const model of provider.models ?? []) refs.push(`${provider.id}/${model.id}`);
			}
			if (current.length > 0 && !refs.includes(current)) refs.unshift(current);
			return refs;
		}

		/**
		 * 解析并发映射行的模型路由（需求增补 H6，design §12.4）：与 lib/config.js 的
		 * `parseConcurrencyModelRef` 同口径——按首斜杠拆 provider 与模型 id（id 内斜杠保留），
		 * 无 provider 段（空串、无斜杠、首段斜杠）不可解析。设置页行级判重与保存前校验在客户端
		 * 本地先行，与宿主「装载、volatile 读取、设置页保存」三处同口径校验一致。
		 * @param {string} ref - 行内模型路由原文。
		 * @returns {{provider: string, model: string, key: string} | null} 解析结果；不可解析为 null。
		 */
		function parseConcurrencyRoute(ref) {
			if (typeof ref !== "string") return null;
			const trimmed = ref.trim();
			const slash = trimmed.indexOf("/");
			if (slash <= 0 || slash === trimmed.length - 1) return null;
			const provider = trimmed.slice(0, slash);
			const model = trimmed.slice(slash + 1);
			return { provider, model, key: JSON.stringify([provider, model]) };
		}

		/**
		 * 执行助手模型列的候选：按完整纯模型 id 去重，附匹配 provider 信息（design §7.2）。
		 * @param {object | null} catalog - 模型目录。
		 * @returns {{id: string, providers: string[], refs: string[]}[]} 候选（refs＝该模型在各匹配 provider 下的拼接值清单）。
		 */
		function parentModelOptionsOf(catalog) {
			const byId = new Map();
			for (const provider of catalog?.providers ?? []) {
				for (const model of provider.models ?? []) {
					const entry = byId.get(model.id) ?? { id: model.id, providers: [], refs: [] };
					if (!entry.providers.includes(provider.id)) {
						entry.providers.push(provider.id);
						entry.refs.push(`${provider.id}/${model.id}`);
					}
					byId.set(model.id, entry);
				}
			}
			return [...byId.values()].map((entry) => ({ id: entry.id, providers: entry.providers, refs: entry.refs }));
		}

		/**
		 * 档位下拉的选项：首项固定为空串（自动选择）；当前档位不被模型支持时保留该项并置灰（design §7.2）。
		 * 模型未选定或未取到档位时只剩首项且不可写。
		 * @param {{efforts: {id: string}[]} | undefined} entry - 该模型的档位表。
		 * @param {string} current - 当前档位。
		 * @param {string} defaultLabel - 首项文案。
		 * @param {string} unsupportedLabel - 不支持档位的后缀。
		 * @returns {{options: {value: string, label: string, disabled?: boolean}[], writable: boolean}} 选项与可写性。
		 */
		function effortOptions(entry, current, defaultLabel, unsupportedLabel) {
			const ids = (entry?.efforts ?? []).map((item) => item.id);
			const options = [{ value: "", label: defaultLabel }];
			for (const id of ids) options.push({ value: id, label: id });
			if (current.length > 0 && !ids.includes(current)) {
				options.push({ value: current, label: `${current}${unsupportedLabel}`, disabled: true });
			}
			return { options, writable: options.length > 1 };
		}

		/**
		 * 读某模型的档位表；`modelEfforts` 失败时按空表处理（design §7.1）。
		 * @param {((endpoint: string, args: object) => Promise<object | undefined>) | null} rpcCall - RPC 调用。
		 * @param {string} ref - 模型引用。
		 * @returns {Promise<{efforts: {id: string}[]}>} 档位表。
		 */
		function fetchEfforts(rpcCall, ref) {
			const parts = splitRef(ref);
			if (typeof rpcCall !== "function" || parts.model.length === 0) return Promise.resolve({ efforts: [], defaultEffort: "" });
			return Promise.resolve()
				.then(() => rpcCall("approveForMe/modelEfforts", parts))
				.then((response) =>
					response?.ok === true && Array.isArray(response.value?.efforts)
						? {
							efforts: response.value.efforts.filter((item) => typeof item?.id === "string"),
							defaultEffort: typeof response.value.defaultEffort === "string" ? response.value.defaultEffort : "",
						}
						: { efforts: [], defaultEffort: "" },
				)
				.catch(() => ({ efforts: [], defaultEffort: "" }));
		}

		/** 以「不可用原因＋回退结果」两句呈现的键（requirements §6.4.3）：回退句只在确有回退时出现。 */
		const MODEL_ISSUE_FALLBACK_KEYS = new Set(["warn.modelIssue.global", "warn.modelIssue.rule", "warn.modelIssue.session", "warn.modelIssue.root"]);

		/**
		 * 路由熔断原因是否作用于该诊断条目（design §7.4/§10.3）：稳定字段或服务端原样码。
		 * @param {object} issue - `modelIssues` 条目。
		 * @returns {boolean} 是否路由熔断。
		 */
		function isRouteSuspendedIssue(issue) {
			if (issue === null || typeof issue !== "object") return false;
			if (issue.fallbackReason === "route-suspended" || issue.reasonCode === "route-suspended" || issue.reason === "route-suspended") return true;
			if (issue.fallbackRecovery === "unconfirmed-exit-or-host-restart") return true;
			if (typeof issue.reason === "string" && (issue.reason.includes("已暂停发起审查") || /sending reviews on this route is paused/iu.test(issue.reason))) return true;
			return issue.routeSuspended === true;
		}

		/**
		 * 取路由熔断的当前未确认计数（来自 `getState.concurrency.routeSuspended` 或条目自身字段），
		 * 缺字段时返回 null——不伪造 0（design §10.2 健康行安全降级口径）。
		 * @param {object} issue - `modelIssues` 条目。
		 * @param {{routes?: object[]}} [context] - 路由熔断快照。
		 * @returns {number | null} 未确认计数。
		 */
		function suspendedCountOf(issue, context) {
			for (const field of ["unconfirmedOutstanding", "unconfirmedStreams", "suspendedCount"]) {
				if (Number.isFinite(issue?.[field])) return Math.max(0, Math.floor(issue[field]));
			}
			const configured = typeof issue?.configured === "string" ? issue.configured : "";
			const split = splitRef(configured);
			const routes = Array.isArray(context?.routes) ? context.routes : [];
			const match = routes.find((route) =>
				route !== null && typeof route === "object"
				&& typeof route.provider === "string" && typeof route.model === "string"
				&& route.provider === split.provider && route.model === split.model);
			if (match !== undefined && Number.isFinite(match.unconfirmedOutstanding)) return Math.max(0, Math.floor(match.unconfirmedOutstanding));
			return null;
		}

		/**
		 * 路由熔断原因短句（`{reason}` 占位内容，供不可用模板共用）；无计数时退回普通原因或简述。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {object} issue - `modelIssues` 条目。
		 * @param {{routes?: object[]}} [context] - 路由熔断快照。
		 * @returns {string} 原因文本。
		 */
		function suspendedReasonOf(t, issue, context) {
			const count = suspendedCountOf(issue, context);
			if (count !== null) return fillLiteral(t("warn.modelIssue.suspendedReason"), "{n}", String(count));
			if (typeof issue?.reason === "string" && issue.reason.length > 0 && issue.reason !== "route-suspended") return issue.reason;
			if (typeof issue?.suspendedReason === "string" && issue.suspendedReason.length > 0) return issue.suspendedReason;
			return t("warn.modelIssue.suspendedReason").replace(/\{n\}/gu, "—");
		}

		/**
		 * 审查模型分置醒目提示行（design §7.2/§10.3）：警告图标＋不可用原因；确有回退时另起一句
		 * 「改用 {model}（{source}）」，没有其他可用模型时写「没有其他可用的审查模型。」。
		 * 路由熔断时原因换为带计数的短语，并紧随其后显示含阈值的恢复条件句；全局默认自身熔断或
		 * 跟随执行模型自身熔断时使用各自的不可用句。回退句与实际使用分开，不把实际模型拼进不可用句。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {string} key - 提示键（`warn.modelIssue.*`）。
		 * @param {object} issue - `modelIssues` 条目。
		 * @param {{threshold?: number, routes?: object[]}} [context] - 熔断阈值与路由快照。
		 * @returns {object} React 元素。
		 */
		function modelIssueLine(t, key, issue, context = {}) {
			const layerKey = `layer.${issue?.effectiveLayer}`;
			const rawLayer = t(layerKey);
			const layerText = rawLayer === layerKey ? fillLiteral(t("enum.unknown"), "{v}", String(issue?.effectiveLayer)) : rawLayer;
			const model = typeof issue?.effectiveModel === "string" ? issue.effectiveModel : "";
			const suspended = isRouteSuspendedIssue(issue);
			const reasonText = suspended ? suspendedReasonOf(t, issue, context) : String(issue?.reason ?? "");
			const threshold = Number.isFinite(context.threshold) ? context.threshold : 2;
			const recoveryBase = t("warn.modelIssue.recovery");
			const recoveryText = suspended
				? `${/[\u3400-\u9fff]/u.test(recoveryBase) ? "" : " "}${fillLiteral(recoveryBase, "{threshold}", String(threshold))}`
				: "";
			// 所配引用占位符：session 键带 `{model}`；旧键写作 `{configured}`，一并替换为空操作不影响的占位符。
			const template = fillLiteral(
				fillLiteral(fillLiteral(t(key), "{configured}", String(issue?.configured ?? "")), "{model}", String(issue?.configured ?? "")),
				"{reason}",
				reasonText,
			);
			const joinSentence = (base, suffix) => suffix.length === 0
				? base
				: `${base}${/[\u3400-\u9fff]/u.test(base) ? "" : " "}${suffix}`;
			if (MODEL_ISSUE_FALLBACK_KEYS.has(key)) {
				// 旧遮蔽键带「实际使用：{effective}」尾句；回退结果改由独立句呈现，先剥掉旧尾句。
				let base = template.replace(/\s*(?:实际使用：|Currently using:)\s*\{effective\}[。.]\s*$/u, "");
				// 全局默认自身被熔断且没有回退：按 design §10.3 用专用句，不拼原因短语。
				const globalSelfSuspended = suspended && key === "warn.modelIssue.global" && model.length === 0;
				if (globalSelfSuspended) {
					base = t("warn.modelIssue.globalSuspended");
				}
				const fallback = globalSelfSuspended
					? ""
					: model.length > 0
						? fillLiteral(fillLiteral(t("warn.modelIssue.fallback"), "{model}", model), "{source}", layerText)
						: t("warn.modelIssue.noFallback");
				return jsxRuntime.jsxs("div", {
					className: "dsafm_warnline",
					children: [
						warningIcon(),
						jsxRuntime.jsx("span", { children: joinSentence(base, fallback) }),
						recoveryText.length > 0 ? jsxRuntime.jsx("span", { className: "dsafm_warnpart dsafm_suspended_recovery", children: recoveryText }) : null,
					],
				});
			}
			// 空全局默认键：`followParent` 的「实际使用」尾句只在确有模型时保留，`globalUnset` 无此占位。
			const stripped = template.replace(/\s*(?:实际使用：|Currently using:)\s*\{effective\}[。.]\s*$/u, "");
			const text = model.length > 0
				? fillLiteral(template, "{effective}", `${layerText}${/[\u3400-\u9fff]/u.test(layerText) ? "：" : ": "}${model}`)
				: stripped;
			return jsxRuntime.jsxs("div", {
				className: "dsafm_warnline",
				children: [
					warningIcon(),
					jsxRuntime.jsx("span", { children: text }),
					recoveryText.length > 0 ? jsxRuntime.jsx("span", { className: "dsafm_warnpart dsafm_suspended_recovery", children: recoveryText }) : null,
				],
			});
		}

		/**
		 * `modelIssues` 里按作用域取条目（design §7.2）；结果缺字段或非数组时不产生条目。
		 * @param {unknown} issues - `getState` 的 `modelIssues`。
		 * @param {"global" | "rule" | "session"} scope - 作用域。
		 * @returns {object[]} 条目。
		 */
		function issuesOf(issues, scope) {
			if (!Array.isArray(issues)) return [];
			return issues.filter((issue) => issue !== null && typeof issue === "object" && issue.scope === scope);
		}

		/**
		 * 条目是否为空全局默认条目（design §7.2/§10.2 判据）：`configured` 为空串
		 * （区别于不可用条目的非空配置目标）。宿主按 `reviewer.model` 为空追加，中英与位置无关。
		 * @param {object} issue - `modelIssues` 条目。
		 * @returns {boolean} 是否空全局默认条目。
		 */
		function isGlobalUnsetIssue(issue) {
			return typeof issue?.configured === "string" && issue.configured === "";
		}

		/**
		 * 详情字段是否只显示了一部分（requirements §6.4.5「字段已裁剪」）：
		 * 记录写入时已截短（如理由超过保存上限）并追加省略号，读取端不再按旧字节上限裁剪。
		 * 结尾省略号只说明字段不全、不能当全文，**不是**模型生成截断。
		 * @param {unknown} value - 字段值。
		 * @returns {boolean} 是否带裁剪标记。
		 */
		function clippedTextOf(value) {
			return typeof value === "string" && (value.endsWith("…") || /^\.{1,2}$/u.test(value));
		}

		/**
		 * 把毫秒时长统一格式化成秒文本：≥1 秒保留一位小数，不足 1 秒保留最多两位小数（不混用毫秒单位）。
		 * 单位取插件界面语言字典（requirements §6.4.2 第 508 行）；不读 `document.lang`——宿主页面
		 * 语言与插件《界面语言》设置可以不同（requirements §5.4）。
		 * @param {unknown} ms - 毫秒数。
		 * @param {(key: string) => string} t - 插件界面语言取词。
		 * @returns {string} 文本；不可用时 `-`。
		 */
		function formatMillis(ms, t) {
			if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "-";
			const unitS = typeof t === "function" ? t("time.unit.s") : "s";
			// 全部耗时统一用秒，避免同一拆解里混用“6.6 s”和“38 毫秒”；秒级保留一位小数、亚秒最多两位。
			const seconds = ms / 1000;
			const text = seconds >= 1 ? seconds.toFixed(1) : String(Math.round(seconds * 100) / 100);
			return `${text} ${unitS}`;
		}


		/**
		 * 把 epoch 毫秒格式化成 `MM-DD HH:MM:SS`（本地时区；列表行的「开始时间」列）。
		 * @param {unknown} ms - epoch 毫秒。
		 * @returns {string} 文本；不可用时 `-`。
		 */
		function formatClock(ms) {
			if (typeof ms !== "number" || !Number.isFinite(ms)) return "-";
			const date = new Date(ms);
			const pad = (value) => String(value).padStart(2, "0");
			return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
		}

		/**
		 * 分段耗时的展示文本：缺失段显示 `—`，不按 0 计（design §8.5；缺失不是测量值 0）。
		 * @param {unknown} ms - 分段毫秒数。
		 * @param {(key: string) => string} t - 插件界面语言取词。
		 * @returns {string} 文本。
		 */
		function segmentText(ms, t) {
			return typeof ms === "number" && Number.isFinite(ms) ? formatMillis(ms, t) : "—";
		}

		/**
		 * 审批耗时 Z（design §8.5）：只有记录同时带有起止时间时，才以起止之差作为审批跨度
		 * （含装配差值——装配段不落独立分段字段，其耗时按「起止差−在场分段之和」归入审批一侧）。
		 * 起止缺失（旧记录）时审批跨度未知：不把 queue/review/human 的阶段之和冒充完整审批时长，
		 * 那些分段仍在各自行显示。两者都无事实时返回 `null`（未知），不补 0 冒充测量值。
		 * @param {object | null | undefined} record - 记录（摘要或合并详情）。
		 * @returns {number | null} 毫秒；无法确认时 null。
		 */
		function approvalMsOf(record) {
			const { startedAt, endedAt } = record ?? {};
			if (
				typeof startedAt === "number" && Number.isFinite(startedAt)
				&& typeof endedAt === "number" && Number.isFinite(endedAt)
				&& endedAt >= startedAt
			) {
				return endedAt - startedAt;
			}
			return null;
		}

		/**
		 * 耗时对照里的实测总时长 X 与起止时刻（design §10.5）：按同一 `callId` 在记录表
		 * 快照里取结算行，`totalMs = time − callTime`（复刻宿主轨迹口径，下限 0）。仍一并返回两个
		 * 时刻，供调用方核对「总时长确含审批」；`callTime` 缺失（窗口截断）或调用在飞时返回 `null`
		 * ——不猜 X，也不用轨迹里的其他行代替。
		 * @param {object | null | undefined} snapshot - `useTrajectory` 选择器返回的记录表快照。
		 * @param {string | null | undefined} callId - 审批请求的 `callId`。
		 * @returns {{totalMs: number, callTime: number, time: number} | null} 实测时长与起止毫秒。
		 */
		function trajectoryTimingOf(snapshot, callId) {
			if (typeof callId !== "string" || callId.length === 0) return null;
			const nodes = Array.isArray(snapshot?.eventNodes) ? snapshot.eventNodes : [];
			const ownTiming = (block) => {
				const later = block?.time;
				const earlier = block?.callTime;
				if (!Number.isFinite(later) || !Number.isFinite(earlier)) return null;
				return { totalMs: Math.max(0, later - earlier), callTime: earlier, time: later };
			};
			const scan = (block) => {
				if (block === null || typeof block !== "object") return null;
				if (block.kind === "tool-result" && block.callId === callId) {
					const hit = ownTiming(block);
					if (hit !== null) return hit;
				}
				const subs = Array.isArray(block.subCalls) ? block.subCalls : [];
				for (const sub of subs) {
					const hit = scan(sub);
					if (hit !== null) return hit;
				}
				return null;
			};
			for (const node of nodes) {
				if (node?.kind === "tool-result") {
					const hit = scan(node);
					if (hit !== null) return hit;
				}
			}
			return null;
		}

		/**
		 * 判定文案的字典键：兼容 verdict 词汇（allow/deny/error，现行 host 落盘值）与
		 * 结局词汇（allowed-once/rejected/cancelled/unavailable，design §8.2/§8.4 的字段口径；timed-ou
		 * 为防御性兼容显示）；其余原样返回 null。
		 * @param {unknown} decision - 判定值。
		 * @returns {string | null} 字典键。
		 */
		function decisionKeyOf(decision) {
			if (typeof decision !== "string" || decision.length === 0) return null;
			if (["allow", "allowed-once", "deny", "rejected", "timed-out", "error", "cancelled", "unavailable"].includes(decision)) return `decision.${decision}`;
			return null;
		}

		/**
		 * 模型结论的字典键（requirements §6.4.5）：模型结论只取 allow / deny（旧记录里的
		 * model-allow / model-deny 视同）；timeout、cancelled、error 等旧取值不是模型结论，
		 * 返回 null 按「没有模型结论」处理（design §8.4、§10.5）。
		 * @param {unknown} decision - 模型判定值。
		 * @returns {string | null} 字典键（decision.allow / decision.deny）。
		 */
		function recommendationKeyOf(decision) {
			if (decision === "allow" || decision === "model-allow") return "decision.allow";
			if (decision === "deny" || decision === "model-deny") return "decision.deny";
			return null;
		}

		/** 模型流报告的停止原因闭集（requirements §6.4.5「输出停止原因」行；design §8.4）：历史值 length 仍可显示。 */
		const STOP_REASON_KEYS = Object.freeze(["stop", "tool-calls", "length", "max-tokens", "error", "aborted"]);

		/**
		 * 停止原因文案（requirements §6.4.5「输出停止原因」行）：只显示模型流报告的结束原因；
		 * 其余旧代码不显示原值，写「未记录停止原因」。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {unknown} value - 记录里的 finishReason。
		 * @returns {string} 文案。
		 */
		function finishReasonTextOf(t, value) {
			if (typeof value === "string" && STOP_REASON_KEYS.includes(value)) return t(`finishReason.${value}`);
			return t("finishReason.unknown");
		}

		/**
		 * 双标注方向谓词（design §8.5）：allow 系（allow/allowed-once）与 deny 系（deny/rejected）同向；
		 * error、cancelled 与其余取值没有方向。同向的模型结论与最终审批不并列标注。
		 * @param {unknown} decision - 判定值。
		 * @returns {"allow" | "deny" | undefined} 方向。
		 */
		function directionOf(decision) {
			if (decision === "allow" || decision === "allowed-once") return "allow";
			if (decision === "deny" || decision === "rejected") return "deny";
			return undefined;
		}

		/**
		 * 运行中启用但服务尚未加载/需重启的宿主错误：gateway 的 service-unavailable /
		 * definition-unavailable，或插件禁用时返回的 not found 文本。只用于展示重启提示，不热挂载。
		 * @param {unknown} value - 错误原文或响应。
		 * @returns {boolean} 是否属于服务尚未就绪。
		 */
		function isRestartRequiredServiceError(value) {
			const parts = [];
			const seen = new Set();
			const collect = (item, depth) => {
				if (item === null || item === undefined || depth > 4) return;
				if (typeof item === "string") {
					if (item.length > 0) parts.push(item);
					return;
				}
				if (typeof item !== "object" || seen.has(item)) return;
				seen.add(item);
				if (typeof item.code === "string") parts.push(item.code);
				if (typeof item.message === "string") parts.push(item.message);
				if (typeof item.detail === "string") parts.push(item.detail);
				if (typeof item.reason === "string") parts.push(item.reason);
				if (typeof item.error === "string") parts.push(item.error);
				else if (item.error && typeof item.error === "object") collect(item.error, depth + 1);
				if (typeof item.value === "string") parts.push(item.value);
				else if (item.value && typeof item.value === "object") collect(item.value, depth + 1);
				if (Array.isArray(item.details)) {
					for (const detail of item.details) collect(detail, depth + 1);
				} else if (item.details && typeof item.details === "object") {
					collect(item.details, depth + 1);
				}
			};
			collect(value, 0);
			const text = parts.join(" ");
			return /gateway\/(?:service-unavailable|definition-unavailable)|"not found" is not valid JSON|Unexpected token[^"]*"not found"/iu.test(text);
		}

		/**
		 * 成功响应中的安装态是否要求重启（运行中才启用、宿主本次启动时没有该 bundle）。
		 * 服务可能已能应答 `getState`，但仍须重启后才能作为可用状态展示。
		 * @param {unknown} value - 成功响应的 `value`（getState／pendingState）。
		 * @returns {boolean} 安装态为 `restart-required` 时为 true。
		 */
		function isRestartRequiredInstall(value) {
			return value !== null && typeof value === "object" && value.install?.status === "restart-required";
		}

		/**
		 * 待重启提示的跨槽位信号（ISS-702）：composer 座位认定待重启后写入事实，
		 * `conversation.input.dock` 的全宽横条订阅同一事实；成功读到正常状态即写回 false。
		 * 每次 `apply` 新建一份，插件停用/卸载随作用域消失，重新启用时重新判定。
		 * 只保存布尔值，不保存会话或审核内容；单个订阅者失败不影响其他渲染。
		 * @returns {{get: () => boolean, set: (next: boolean) => void, subscribe: (listener: (value: boolean) => void) => () => void}} 信号对象。
		 */
		function createRestartNotice() {
			let value = false;
			const listeners = new Set();
			return {
				get: () => value,
				set(next) {
					const normalized = next === true;
					if (normalized === value) return;
					value = normalized;
					for (const listener of listeners) {
						try {
							listener(value);
						} catch {
							// 单个订阅者的渲染错误不阻断其余订阅者。
						}
					}
				},
				subscribe(listener) {
					if (typeof listener !== "function") return () => {};
					listeners.add(listener);
					return () => {
						listeners.delete(listener);
					};
				},
			};
		}

		/**
		 * composer 的审查模型下拉：模型段 + 档位段的两段式菜单（design §7.3）。
		 *
		 * 状态来自 RPC `approveForMe/getState`；选择写入 `approveForMe/setSessionModel`，
		 * 成功后重新拉取状态，不依赖会话投影（design §7.3）。取不到会话 id 时不渲染。
		 * @param {object} props - 注入的 `rpcCall`、`sessionIdOf`、`subscribeSessions` 与 `t`。
		 * @returns {object | null} React 元素。
		 */
		function ComposerModelSelect(props) {
			// 槽位注入的 useNsT 优先（强制语言档）；旧宿主/直调测试没传时退回宿主 t（auto 行为）。
			const { t: hostT, useNsT, sessionIdOf, subscribeSessions } = props;
			const t =
				typeof useNsT === "function"
					? useNsT(hostT)
					: typeof hostT === "function"
						? hostT
						: (key) => key;
			const [sessionId, setSessionId] = react.useState(() => sessionIdOf?.(props.sessionId) ?? "");
			const [snapshot, setSnapshot] = react.useState(null);
			const state = snapshot?.requestSession === sessionId ? snapshot : null;
			const setState = (value) => setSnapshot(value ? { ...value, requestSession: sessionId } : null);
			const [catalog, setCatalog] = react.useState(null);
			// 模型目录读取失败：座位因无选项置灰时必须说明原因（design §7.3 失败处理），
			// 不能只留下一颗不可点的控件。成功读取即清除。
			const [catalogError, setCatalogError] = react.useState(false);
			// 服务未加载（运行中启用/宿主重启前）：getState 失败时在座位位置给出重启提示，不静默消失。
			const [serviceRestartHint, setServiceRestartHint] = react.useState(false);
			const [effortsByRef, setEffortsByRef] = react.useState({});
			const [open, setOpen] = react.useState(false);
			const [busy, setBusy] = react.useState(false);
			const [error, setError] = react.useState("");
			// 接管条件：委派子代理还要看委派链根会话是否仍在接管名单。`rootTakeover` null＝尚未确认
			// （仅委派子代理会话消费），未确认不显示控件。
			const [rootTakeover, setRootTakeover] = react.useState(null);
			// 损坏文件「备份后重建」的一次性恢复提示（requirements §5.1）：内容＝备份文件名，随
			// 本次保存结果设置；不持久化——错过（下次保存或卸载）后不再重现，属已接受的取舍。
			const [recovered, setRecovered] = react.useState("");
			// 待重启事实（ISS-702）：同一判定同时决定底栏短提示与输入框上方全宽横条；
			// 成功读到非待重启状态即清除，普通读取失败不清除已确认的待重启状态。
			const restartNoticeSignal = props.restartNotice;
			const restartRequiredNow = serviceRestartHint || state?.install?.status === "restart-required";

			// 会话 id 来自 sessions 服务：`sessionId` 标准 prop 在本构建里可能是空值，
			// 而 slot 的 kit 钩子只能作标准 prop 在渲染期调用（client-ui-cordis:741 即此用法）；
			// 订阅回调等非渲染时机调用违反 hook 规则会抛错，所以这里只读 store 快照（design §7.3）。
			react.useEffect(() => {
				const update = () => setSessionId(sessionIdOf?.(props.sessionId) ?? "");
				update();
				const stop = subscribeSessions?.(update);
				const timer = setTimeout(update, 400);
				return () => {
					clearTimeout(timer);
					if (typeof stop === "function") stop();
				};
			}, []);

			// 显隐与展示依赖签名覆盖的全部字段；值没变就不 setState——10 s 回退轮询与预设变化后的
			// 刷新路径都靠它避免无意义重渲染。签名闭集＝控件实际渲染消费的全部字段（design §7.3）：
			// active、preset、found、effective、sessionModel、sessionEffort、layer、effectiveEffort、
			// storeCorrupt、blockedBy、modelIssues——found 供 pendingSession 徽标与座位无障碍描述（非活会话经
			// defaultPreset 承接可 active=true 且 found=false，会话建立后仅 found 翻转、其余签名字段
			// 可全同），effectiveEffort 供档位段（非会话层生效时取生效档位原值）；新增渲染消费字段
			// 须同步入签名，否则仅该字段变化的刷新会被去重吞掉、控件保留旧值。
			const signatureOf = (value) =>
				value === undefined || value === null
					? ""
					: [
							value.active,
							value.preset,
							value.found,
							value.effective,
							value.sessionModel,
							value.sessionEffort,
							value.layer,
							value.effectiveEffort,
							value.storeCorrupt === true,
							value.sessionStoreState ?? null,
							value.rootChoiceModel ?? null,
							value.rootChoiceEffort ?? null,
							value.fallbackReason ?? null,
							value.blockedBy ?? null,
							value.takeover?.blocked,
							value.install?.status,
							value.savedAutoListed,
							value.currentOfficialAuto,
							// 名单是否含官方 `auto`（requirements §6.2）：移除后 blockedBy/preset/active 都不变，只有名单变。
							JSON.stringify(triggerPresetsOf(value.triggerPresets)?.list ?? null),
							JSON.stringify(Array.isArray(value.modelIssues) ? value.modelIssues : []),
							JSON.stringify(value.concurrency ?? null),
						].join("|");
			const lastSignatureRef = react.useRef(null);
			const aliveRef = react.useRef(true);
			// 会话最新值 ref（竞态类守卫）：aliveRef 是组件级，换会话重跑 effect 即置回 true，
			// 拦不住旧会话的迟到响应——由请求时快照与最新会话比对代次（与列表刷新同范式）。
			const sessionRefOf = react.useRef(sessionId);
			sessionRefOf.current = sessionId;
			/**
			 * 接管条件刷新：委派链根会话的接管判定（根预设不覆盖子代理）。
			 * 随状态轮询与预设变化一起重拉；迟到应答按会话代次丢弃。
			 * @returns {void}
			 */
			const refreshTakeover = () => {
				if (typeof props.rpcCall !== "function") return;
				if (typeof sessionId !== "string" || sessionId.length === 0) return;
				const requestSession = sessionId;
				const origin = typeof props.sessionOriginOf === "function"
					? props.sessionOriginOf(sessionId)
					: { origin: null, parentId: "", rootId: sessionId };
				if (origin.origin !== "subagent") {
					setRootTakeover(null);
					return;
				}
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/getState", { sessionId: origin.rootId }))
					.then((response) => {
						if (requestSession !== sessionRefOf.current || aliveRef.current !== true) return;
						setRootTakeover(response?.ok === true && response.value?.active === true);
					})
					.catch(() => {
						if (requestSession === sessionRefOf.current && aliveRef.current === true) setRootTakeover(false);
					});
			};

			/**
			 * 拉一次状态；`active` 决定控件显隐，所以预设被切换后必须重新拉（design §7.3）。
			 * 接管条件随同一节拍刷新。
			 * @returns {void}
			 */
			const refreshState = () => {
				if (typeof props.rpcCall !== "function") return;
				if (typeof sessionId !== "string" || sessionId.length === 0) return;
				refreshTakeover();
				const requestSession = sessionId;
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/getState", { sessionId }))
					.then((response) => {
						if (requestSession !== sessionRefOf.current) return; // 过期响应：已属新会话。
						if (aliveRef.current !== true) return;
						if (response?.ok !== true) {
							// 普通失败不清除已知待重启状态；直到成功读到正常状态才解除。
							if (isRestartRequiredServiceError(response)) setServiceRestartHint(true);
							return;
						}
						const restartRequired = isRestartRequiredInstall(response.value);
						setServiceRestartHint(restartRequired);
						if (restartRequired) {
							const next = JSON.stringify([requestSession, signatureOf(response.value)]);
							if (next === lastSignatureRef.current) return;
							lastSignatureRef.current = next;
							setState(response.value);
							return;
						}
						const next = JSON.stringify([requestSession, signatureOf(response.value)]);
						if (next === lastSignatureRef.current) return;
						lastSignatureRef.current = next;
						setState(response.value);
					})
					.catch((failure) => {
						if (requestSession === sessionRefOf.current && aliveRef.current === true) {
							if (isRestartRequiredServiceError(failure)) setServiceRestartHint(true);
						}
					});
			};

			react.useEffect(() => {
				if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
				if (typeof props.rpcCall !== "function") return undefined;
				aliveRef.current = true;
				refreshState();
				// 回退轮询：投影不可用（旧宿主 / 未注册）时才靠它；间隔 10 s，正常路径不吃这个延迟。
				const poll = setInterval(refreshState, 10000);
				return () => {
					aliveRef.current = false;
					clearInterval(poll);
				};
			}, [sessionId]);

			const catalogBlocked = state?.takeover?.blocked === true || state?.install?.status === "failed" || state?.install?.status === "restart-required" || state?.blockedBy === "config-blocked";
			react.useEffect(() => {
				if (!sessionId || typeof props.rpcCall !== "function") return undefined;
				if (catalogBlocked) {
					setCatalog(null);
					return undefined;
				}
				let alive = true;
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/modelCatalog", {}))
					.then((response) => {
						if (!alive) return;
						if (response?.ok === true) {
							setCatalog(response.value);
							setCatalogError(false);
							// 目录更新后重新解析：目录是状态服务求值的输入之一，取得新目录后
							// 再拉一次状态，让控件的实际接收方与回退原因跟审批侧的同一次求值对齐。
							refreshState();
							return;
						}
						setCatalogError(true);
					})
					.catch(() => {
						if (alive) setCatalogError(true);
					});
				return () => { alive = false; };
			}, [sessionId, catalogBlocked]);

			// 权限预设变化即刷新：宿主已把权限状态发布成 `permissions` 投影（`dsh-permission-presets`，
			// 值为 `{options, currentValue}`），客户端只把它当"该刷新了"的闹钟——**接管判定仍在宿主侧**（design §2.1／§7.3）。
			// 钩子可能不存在（旧宿主）：用恒定空实现占位，保证 hooks 顺序稳定。
			const projectionHook = typeof props.useProjection === "function" ? props.useProjection : () => undefined;
			const permissionsValue = (() => {
				try {
					return projectionHook("permissions");
				} catch {
					return undefined;
				}
			})();
			const presetKey = typeof permissionsValue?.currentValue === "string" ? permissionsValue.currentValue : "";
			react.useEffect(() => {
				if (presetKey.length === 0) return undefined;
				refreshState();
				return undefined;
			}, [presetKey, sessionId]);

			// 档位表数据源：当前生效模型与进入二级菜单的模型按需读取（design §7.3；失败按空表）。
			react.useEffect(() => {
				const ref = typeof state?.effective === "string" ? state.effective : "";
				if (ref.length === 0) return undefined;
				let alive = true;
				fetchEfforts(props.rpcCall, ref).then((entry) => {
					if (alive) setEffortsByRef((previous) => (previous[ref] === undefined ? { ...previous, [ref]: entry } : previous));
				});
				return () => {
					alive = false;
				};
			}, [state?.effective]);
			react.useEffect(() => {
				if (!open || typeof props.rpcCall !== "function") return undefined;
				let alive = true;
				const pending = [];
				for (const provider of catalog?.providers ?? []) {
					for (const item of provider.models ?? []) {
						const ref = `${provider.id}/${item.id}`;
						if (effortsByRef[ref] !== undefined) continue;
						pending.push(fetchEfforts(props.rpcCall, ref).then((entry) => {
							if (!alive) return;
							setEffortsByRef((previous) => (previous[ref] === undefined ? { ...previous, [ref]: entry } : previous));
						}));
					}
				}
				void pending;
				return () => {
					alive = false;
				};
			}, [open, catalog]);

			// 把待重启事实发布给 dock 横条：只在值变化时通知；成功读到正常状态由同一 effect 写回 false。
			// 信号缺席（旧接线/直调测试）时 composer 仍按自身状态显示 chip，横条仅由 dock 本地错误降级。
			react.useEffect(() => {
				if (restartNoticeSignal === undefined || typeof restartNoticeSignal.set !== "function") return;
				restartNoticeSignal.set(restartRequiredNow);
			}, [restartNoticeSignal, restartRequiredNow]);

			/**
			 * 把 composer 挂点的三次早退判定写进诊断对象（`window.__dsafmProbe.composer`）。
			 *
			 * 存在的理由：控件不可见时，页面既不报错也不留痕（三种早退都合法）。这条诊断让「没渲染」能自证是哪一个条件不满足——排查用，不影响渲染分支。
			 * @param {object} snapshot - 判定当时的 `sessionId`/`state`/`props.sessionId`。
			 * @returns {void}
			 */
			const noteComposerGate = (snapshot) => {
				try {
					if (typeof window === "undefined") return;
					const probe = (window.__dsafmProbe = window.__dsafmProbe ?? {});
					probe.composer = snapshot;
				} catch {
					// 诊断失败不影响渲染。
				}
			};

			if (typeof sessionId !== "string" || sessionId.length === 0) {
				noteComposerGate({ gate: "no-session-id", propSessionId: props.sessionId ?? null, stateLoaded: state !== null });
				return null;
			}
			if (restartRequiredNow) {
				noteComposerGate({ gate: "restart-required", sessionId });
				// 底栏只放 28px 高的短提示（ISS-702）：完整操作办法在输入框上方的全宽横条，
				// 这里不再把整句塞进底栏窄缝（430px 下会一字一行并遮住会话消息）。
				const shortText = t("restartRequired.short");
				const fullText = t("restartRequired.service");
				const separator = /[\u3400-\u9fff]/u.test(shortText) ? "。" : ". ";
				const accessibleText = `${shortText}${separator}${fullText}`;
				const chipBody = [warningIcon(), jsxRuntime.jsx("span", { className: "dsafm_restartchip_text", children: shortText })];
				return jsxRuntime.jsx("div", {
					className: "dsafm_seatwrap",
					role: "status",
					children: typeof props.openSettings === "function"
						? jsxRuntime.jsx("button", {
							type: "button",
							className: "dsafm_restartchip",
							title: fullText,
							"aria-label": accessibleText,
							onClick: () => props.openSettings(),
							children: chipBody,
						})
						: jsxRuntime.jsx("span", {
							className: "dsafm_restartchip",
							role: "note",
							title: fullText,
							"aria-label": accessibleText,
							children: chipBody,
						}),
				});
			}
			if (state === null) {
				noteComposerGate({ gate: "state-null", sessionId, serviceRestartHint });
				return null;
			}
			// 显隐先看服务端 `blockedBy`，再看会话自身的接管资格（design §10.3）：服务端给出非空原因时
			// 以它为准——配置阻断一种全局原因在原座位说明原因并给出设置入口，会话可接管性
			// 原因只隐藏控件，不把全局提示套到与它无关的会话。`blockedBy` 为 null 或字段缺席（旧宿主，
			// 或服务端取不到委派事实）时，仍按客户端掌握的预设、委派根与子代理覆盖推导；任一环节判定
			// 不接管就隐藏控件与提醒，不宣称自动审查。
			const serverBlockedBy = typeof state.blockedBy === "string" && state.blockedBy.length > 0 ? state.blockedBy : null;
			const blockedReasonKey = serverBlockedBy === "config-blocked" ? "risk.takeover.configBlocked" : null;
			// 本会话使用官方 auto 与根会话使用 auto 是两件事。旧服务端只在可核实本会话预设时提醒。
			const officialAutoActive = (state.currentOfficialAuto ?? (state.found === true && state.preset === "auto")) === true
				&& (state.savedAutoListed ?? triggerPresetsOf(state.triggerPresets)?.list.includes("auto")) === true;
			// 旧宿主（部署里 client 比 host 新）没有 `active` 字段：此时按「照常显示」处理，宁可多显示也不要让控件消失。
			if (state.active !== undefined && state.active !== true && blockedReasonKey === null && !officialAutoActive) {
				noteComposerGate({ gate: "not-active", sessionId, active: state.active, blockedBy: state.blockedBy ?? null, preset: state.preset ?? null, layer: state.layer ?? null });
				return null;
			}
			// 接管条件（requirements §6.4.3「实际独立调用」行）：控件按该会话是否具备接管条件显示。
			// 已开始的会话预设未知（`preset=null` 只按 `trigger.unknown` 的部署默认折算，不冒充实际预设）、
			// 委派子代理未被 `trigger.subagents` 覆盖或委派链根会话不在接管名单（根判定未确认同样）时，
			// 都不显示控件、不宣称自动审查。旧宿主无 `preset` 字段（undefined）按可知处理，与 `active`
			// 缺席同一容错口径。
			const started = state.found === true;
			const origin = typeof props.sessionOriginOf === "function" ? props.sessionOriginOf(sessionId) : { origin: null };
			const subagent = origin.origin === "subagent";
			const coverage = subagent && typeof props.subagentCoverageOf === "function" ? props.subagentCoverageOf() : "review";
			// 服务端非空原因优先；为 null 时才继续客户端推导，两条路径任一判定不接管都隐藏。
			const takeoverBlock = serverBlockedBy !== null
				? serverBlockedBy
				: started && state.preset === null
					? "preset-unknown"
					: subagent && coverage === null
						? "subagents-unknown"
						: subagent && coverage !== "review"
							? "subagents-skip"
							: subagent && rootTakeover !== true
								? "root-not-takeover"
								: null;
			if (takeoverBlock !== null && !officialAutoActive) {
				noteComposerGate({ gate: "not-takeover", sessionId, reason: takeoverBlock, preset: state.preset ?? null, found: state.found ?? null });
				// 全局原因造成的暂不接管不能只留下空白：说明原因，并给出可键盘操作的设置入口。
				if (blockedReasonKey !== null) {
					return jsxRuntime.jsxs("div", {
						className: "dsafm_seatwrap",
						role: "status",
						children: [
							jsxRuntime.jsxs("span", {
								className: "dsafm_warnline",
								children: [warningIcon(), jsxRuntime.jsx("span", { children: t(blockedReasonKey) })],
							}),
							typeof props.openSettings === "function"
								? jsxRuntime.jsx("button", {
									type: "button",
									className: "dsafm_reset",
									onClick: () => props.openSettings(),
									children: t("composer.openSettings"),
								})
								: null,
						],
					});
				}
				return null;
			}

			// `found=false` 只是「宿主里没有这个活会话」，不是禁用理由：写入按会话 id 落文件载体，
			// 会话开始后生效（requirements §6.2）。
			const pendingSession = state.found === false;
			const model = typeof state.effective === "string" ? state.effective : "";
			// 档位随生效层取值（design §7.3）：会话层生效（`layer === 'session'`，即会话选择被实际采用）
			// 取会话档位原值——未指定即「自动选择」，显式不被支持仍显示所选原值；回退与未单独选择形态
			// 取生效档位原值（解析器实际采用的档位：未指定时不代选 low、跟随 DSH 或模型服务默认，空串即「自动选择」）。
			// 档位段显隐跟随所取来源：所取来源为 undefined 即不显示档位段（另一字段有值不补显）；
			// 旧宿主无 `layer` 字段按生效档位。
			const effortSource = state.layer === "session" ? state.sessionEffort : state.effectiveEffort;
			const effort = typeof effortSource === "string" ? effortSource : undefined;
			// 触发器两段（design §7.3）：模型段承载 `composer.label` 与模型引用，档位段承载
			// 分隔符与档位文案。两段文本直接相连必须与单段写法逐字相同；没有可确认的生效模型时
			// 模型段显示「未指定」，不把继承动作冒充当前值。模型引用不改写取值，只由样式省略。
			// 拼接冒号随界面语言（design §7.5）：按同源本地化片段的汉字字符类判定，不新增字典键。
			const labelModelPrefix = model.length === 0
				? ""
				: `${t("composer.label")}${/[\u3400-\u9fff]/u.test(t("composer.label")) ? "：" : ": "}`;
			const labelModelBody = model.length === 0
				? t(pendingSession ? "composer.pendingSession" : "composer.unspecified")
				: model;
			const labelModel = labelModelPrefix + labelModelBody;
			const effortLabel = model.length === 0 || effort === undefined
				? null
				: (effort.length === 0 ? t("effort.default") : effort);
			// 窄屏隐藏「（模型默认）」括号只留「自动」：按同源本地化片段拆出括号后缀，不新增字典键。
			const effortSplit = effortLabel === null
				? null
				: (() => {
					const match = effortLabel.match(/^(.*?)((?:\uFF08[^\uFF08\uFF09]*\uFF09)| \([^()]*\))$/u);
					return match === null
						? { base: effortLabel, suffix: "" }
						: { base: match[1], suffix: match[2] };
				})();
			const labelEffort = effortLabel === null ? null : ` · ${effortLabel}`;
			const visibleLabel = labelModel + (labelEffort ?? "");
			// 分隔符随界面语言取中文「；」或英文「; 」（design §7.3 无障碍）：不新增字典键，
			// 按渲染语言的标签文本判定——中文标签含汉字，英文标签不含。
			const labelSeparator = /[\u3400-\u9fff]/u.test(t("composer.label")) ? "；" : "; ";
			const failedSeparator = /[\u3400-\u9fff]/u.test(t("composer.failed")) ? "" : " ";
			// 座位说明按接管条件选句（requirements §6.4.3「实际独立调用」行）：尚未开始→「会话开始后将使用此设置。」；
			// 已有当前请求（会话已建立且具备接管条件）且有生效模型→「插件将独立调用 {model} 审查下一次申请。」，
			// 没有可命名的模型时退回选择器标题；失败句另行成句，错误原文作为数据附后。
			// 官方 auto 生效时座位禁用，说明与 aria 名称都用“本插件不生效”句（design §10.3“不冒充已接管”）。
			const seatDescription = officialAutoActive
				? t("composer.officialAuto")
				: pendingSession
					? t("composer.pendingSession")
						: error === ""
					? model.length > 0
						? fillLiteral(t("composer.takeoverNext"), "{model}", model)
						: t("composer.title")
					: `${t("composer.failed")}${failedSeparator}${error}`;

			const modelItems = [];
			for (const provider of catalog?.providers ?? []) {
				for (const item of provider.models ?? []) {
					const ref = `${provider.id}/${item.id}`;
					const table = effortsByRef[ref];
					const efforts = table !== null && typeof table === "object" && Array.isArray(table.efforts) ? table.efforts : [];
					const defaultEffort = table !== null && typeof table === "object" && typeof table.defaultEffort === "string" ? table.defaultEffort : "";
					const submenu = [{ id: `${ref}::__auto__`, label: t("effort.default") }];
					if (defaultEffort.length > 0) {
						submenu.push({ type: "label", id: `${ref}::__default_note__`, text: fillLiteral(t("composer.effortDefaultNote"), "{id}", defaultEffort) });
					}
					submenu.push(...efforts.map((effort) => ({ id: `${ref}::${effort.id}`, label: effort.id })));
					modelItems.push({
						id: ref,
						label: `${provider.id} / ${item.id}`,
						submenu,
					});
				}
			}

			/**
			 * 写会话级选择；`model` 为 `null` 清除本会话选择，`effort` 为 `null` 表示沿用受支持的当前档位。
			 * @param {string | null} nextModel - 目标模型。
			 * @param {string | null} nextEffort - 目标档位。
			 * @returns {void}
			 */
			const choose = (nextModel, nextEffort) => {
				const pending =
					nextEffort !== null
						? Promise.resolve(nextEffort)
						: nextModel === null || effort === undefined || effort.length === 0
							? Promise.resolve("")
							: fetchEfforts(props.rpcCall, nextModel).then((entry) =>
								entry.efforts.some((item) => item.id === effort) ? effort : "",
							);
				Promise.resolve(pending).then((settled) => {
					setOpen(false);
					setBusy(true);
					setError("");
					setRecovered("");
					return props.rpcCall("approveForMe/setSessionModel", { sessionId, model: nextModel, effort: settled })
						.then((response) => {
							// 外层 ok 只是 RPC 传输成功；业务结果在 value 信封（design §7.5）：业务失败按稳定
							// 错误码解释，成功且经历备份重建时 value.backupFile 提示一次备份位置。
							const value =
								response?.ok === true && response.value !== null && typeof response.value === "object"
									? response.value
									: undefined;
							if (value?.ok !== true) {
								// 稳定错误码及两个已知旧中文错误走字典按语言解释；外层失败保留外层错误原文；其他字符串原样显示。
								const raw =
									(typeof value?.error === "string" && value.error.length > 0 ? value.error : "") ||
									(typeof response?.error === "string" && response.error.length > 0 ? response.error : "");
								const copyKey = SESSION_MODEL_ERROR_KEYS.get(raw);
								setError(copyKey !== undefined ? t(copyKey) : raw.length > 0 ? raw : t("composer.failed"));
								return undefined;
							}
							// 备份重建的成功结果附备份文件名与损坏形态（requirements §5.1/§6.2）：整文件损坏与部分损坏
							// 分别使用对应成功句，不把“其余会话的选择需要重新设置”套到只损坏个别条目的文件上。
							const backupFile = typeof value.backupFile === "string" && value.backupFile.length > 0 ? value.backupFile : "";
							const backupKey = value.backupKind === "damaged" ? "composer.storeRecoveredDamaged" : "composer.storeRecovered";
							if (backupFile !== "") setRecovered(t(backupKey).replaceAll("{file}", backupFile));
							return props.rpcCall("approveForMe/getState", { sessionId }).then((next) => {
								// 会话守卫：写后回读的应答只属于发起时的会话；用户已切换会话时不得把旧
								// 会话状态写进新会话的下拉（与 refreshState 的 sessionRefOf 守卫同口径）。
								if (aliveRef.current !== true || sessionRefOf.current !== sessionId) return;
								if (next?.ok === true) setState(next.value);
							});
						})
						.catch((failure) => {
							setError(failure instanceof Error ? failure.message : String(failure));
						})
						.finally(() => setBusy(false));
				});
			};

			// 回退形态（design §7.3）：会话已单独选择且 `modelIssues` 含 `scope='session'` 条目
			// （与 §7.2 会话指定不可用提示同一数据源，外加 `sessionModel` 非空的条件）。座位在档位段
			// 之后追加回退标识段；会话层生效与未单独选择两种形态都不得出现，不常挂「已回退」。
			const sessionModelRef = typeof state?.sessionModel === "string" ? state.sessionModel : "";
			const sessionFaultIssues = issuesOf(state?.modelIssues, "session").filter((issue) =>
				issue !== null && typeof issue === "object"
				&& ((typeof issue.fallbackReason === "string" && issue.fallbackReason.startsWith("session-choice-"))
					|| (issue.scope === "session" && typeof issue.configured === "string" && issue.configured === "" && typeof state?.sessionStoreState === "string" && state.sessionStoreState !== "" && state.sessionStoreState !== "set" && state.sessionStoreState !== "none")));
			// 路由熔断快照（design §7.4/§10.3）：阈值缺省 2；计数只取实际下发字段，不伪造 0。
			const concurrencySnapshot = state?.concurrency !== null && typeof state?.concurrency === "object" ? state.concurrency : null;
			const suspendedRoutes = Array.isArray(concurrencySnapshot?.routeSuspended)
				? concurrencySnapshot.routeSuspended.filter((route) => route !== null && typeof route === "object")
				: [];
			const suspendThreshold = Number.isFinite(concurrencySnapshot?.streamSuspendThreshold) && concurrencySnapshot.streamSuspendThreshold > 0
				? Math.floor(concurrencySnapshot.streamSuspendThreshold)
				: 2;
			const issueContext = { threshold: suspendThreshold, routes: suspendedRoutes };
			const storeState = typeof state?.sessionStoreState === "string" ? state.sessionStoreState : "";
			const isFaultSessionIssue = (issue) =>
				issue !== null && typeof issue === "object"
				&& (typeof issue.fallbackReason === "string" && issue.fallbackReason.startsWith("session-choice-")
					|| (issue.scope === "session" && typeof issue.configured === "string" && issue.configured === "" && storeState !== "" && storeState !== "set" && storeState !== "none"));
			const sessionIssues = issuesOf(state?.modelIssues, "session").filter((issue) => !isFaultSessionIssue(issue));
			const globalIssues = issuesOf(state?.modelIssues, "global").filter((issue) => issue !== null && !isGlobalUnsetIssue(issue));
			// 故障会话按“选择不可读”回退到实际接收方：仍按确有过回退显示徽标，不把回退写成选择仍生效。
			const faultSession = storeState === "unreadable" || storeState === "corrupt" || storeState === "damaged"
				|| state?.storeCorrupt === true || sessionFaultIssues.length > 0;
			const fallback = (sessionModelRef.length > 0 && sessionIssues.length > 0) || (faultSession && model.length > 0);
			// 触发器（design §7.3）：无障碍名＝完整当前选择＋（回退形态时）空格与回退标识＋分号＋现行说明句，
			// 视觉可见文案只承担模型段与档位段（回退标识段只表达「当前显示的是回退结果」）；
			// `title` 保持现行说明句，不追加当前值。
			const seat = jsxRuntime.jsxs("button", {
				type: "button",
				className: "dsafm_seat",
				"aria-haspopup": "menu",
				"aria-expanded": open,
				"aria-label": `${visibleLabel}${fallback ? ` ${t("composer.fallbackBadge")}` : ""}${labelSeparator}${seatDescription}`,
				title: seatDescription,
				disabled: officialAutoActive || busy || modelItems.length === 0,
				onClick: () => {
					if (officialAutoActive) return;
					setOpen((value) => !value);
				},
				children: [
					jsxRuntime.jsxs("span", {
						className: "dsafm_seat_model",
						children: [
							labelModelPrefix === "" ? null : jsxRuntime.jsx("span", { className: "dsafm_seat_prefix", children: labelModelPrefix }),
							labelModelBody,
						],
					}),
					effortSplit === null ? null : effortSplit.suffix === ""
						? jsxRuntime.jsx("span", { className: "dsafm_seat_effort", children: ` · ${effortLabel}` })
						: jsxRuntime.jsxs("span", {
							className: "dsafm_seat_effort",
							children: [
								" · ",
								jsxRuntime.jsx("span", { className: "dsafm_seat_effort_base", children: effortSplit.base }),
								jsxRuntime.jsx("span", { className: "dsafm_seat_effort_suffix", children: effortSplit.suffix }),
							],
						}),
					fallback ? jsxRuntime.jsx("span", { className: "dsafm_badge", children: t("composer.fallbackBadge") }) : null,
					pendingSession && model.length > 0 ? jsxRuntime.jsx("span", { className: "dsafm_seat_pending", children: t("composer.pendingSession") }) : null,
					error === "" ? null : jsxRuntime.jsx("span", { className: "dsafm_seat_err", children: t("composer.failed") }),
					jsxRuntime.jsx(ChevronDownIcon, { className: "dsafm_chevron" }),
				],
			});

			// 会话作用域的分置提示（design §7.2/§7.3）：空全局默认条目在「全局默认为空且
			// 会话未单独选择审查模型」时渲染，按 `effectiveLayer` 选句——`follow-parent` 用中性
			// 来源行说明正跟随执行助手；`parent-map` 用「此会话按规则使用 {model}」说明规则生效
			// （模型缺席时退回中性来源行，不拼残句）；`unavailable` 用警告说明没有可用审查模型；
			// 其余未知/缺失值也用中性来源行写明不可判定的来源，不冒充跟随或不可用。它与 session
			// 不可用条目条件互斥（选择空 vs 已选择且不可用），控件附近至多一条；求值失败或旧宿主
			// 无 modelIssues 字段时不产生条目。
			const unsetIssue = issuesOf(state?.modelIssues, "global").find(isGlobalUnsetIssue) ?? null;
			// 映射层回退：本会话没有自己的选择、生效值正是某条执行助手模型规则
			// 回退后的结果时，把该规则的不可用原因与实际接收方放在控件旁。只取生效层与引用都与
			// 当前状态一致的条目，不罗列全部规则行；目录或父模型变化后由状态重解析刷新。
			const explainingRuleIssue =
				sessionModelRef.length === 0 && sessionIssues.length === 0
					? issuesOf(state?.modelIssues, "rule").find((issue) =>
						typeof issue?.effectiveModel === "string" && issue.effectiveModel.length > 0
						&& issue.effectiveModel === model
						&& (typeof state?.layer !== "string" || state.layer === "" || issue.effectiveLayer === state.layer),
					) ?? null
					: null;
			const followParentIssue =
				sessionModelRef.length === 0 && sessionIssues.length === 0 && explainingRuleIssue === null && unsetIssue !== null ? unsetIssue : null;
			// 空全局默认按真实解析分语气：跟随成功、规则生效与来源不可判定都用中性说明，
			// 只有不可用才是警告。
			const followLayer = followParentIssue?.effectiveLayer;
			const followModel = typeof followParentIssue?.effectiveModel === "string" ? followParentIssue.effectiveModel : "";
			const rootChoiceModel = typeof state?.rootChoiceModel === "string" ? state.rootChoiceModel : "";
			const issueKeyOf = (issue, fallbackKey) => {
				if (issue?.scope === "root" || issue?.requestedLayer === "root" || issue?.sourceLayer === "root"
					|| (typeof issue?.fallbackReason === "string" && issue.fallbackReason.startsWith("root"))
					|| (issue?.scope === "global" && rootChoiceModel.length > 0 && issue?.configured === rootChoiceModel
						&& typeof state?.globalDefault === "string" && state.globalDefault !== rootChoiceModel)) return "warn.modelIssue.root";
				if (issue?.scope === "session") return "warn.modelIssue.session";
				if (issue?.scope === "rule") return "warn.modelIssue.rule";
				return fallbackKey ?? "warn.modelIssue.global";
			};
			const sessionNotes = [];
			if (sessionModelRef.length === 0 && rootChoiceModel.length > 0) {
				sessionNotes.push(jsxRuntime.jsx("div", {
					className: "dsafm_noteline dsafm_root_choice",
					children: fillLiteral(t("composer.rootChoice"), "{model}", rootChoiceModel),
				}));
			}
			// 来源说明不再常驻按钮下方撑高底栏：点开选模菜单后在顶部说明行显示当前来源（ISS 输入框选模条布局）；
			// 不可用/回退原因仍由下方警告行说明。
			// 入口定位到接管名单字段（design §10.3）：设置页挂载后展开接管组并聚焦名单，用户不必自己找；
			// 定位请求由设置页挂载时一次性取走，不会留到下一次打开。
			const officialAutoWarn = officialAutoActive
				? jsxRuntime.jsxs("div", {
					className: "dsafm_warnline dsafm_official_auto",
					role: "status",
					children: [
						warningIcon(),
						jsxRuntime.jsx("span", { children: t("composer.officialAuto") }),
						typeof props.openSettings === "function"
							? jsxRuntime.jsx("button", {
								type: "button",
								className: "dsafm_reset dsafm_official_auto_settings",
								onClick: () => props.openSettings("trigger.presets"),
								children: t("composer.openSettings"),
							})
							: null,
					],
				})
				: null;
			const faultSessionLines = [];
			if (storeState === "unreadable") {
				faultSessionLines.push(t("composer.storeReadFailed"));
			} else if (storeState === "damaged") {
				faultSessionLines.push(t("composer.storeDamaged"), t("composer.storeReselect"));
			} else if (storeState === "corrupt" || state?.storeCorrupt === true) {
				faultSessionLines.push(t("composer.storeCorrupt"));
			} else if (faultSession) {
				// 旧服务端只给会话故障条目、不给 sessionStoreState 时，按故障原因仍显示读取故障行。
				faultSessionLines.push(t("composer.storeReadFailed"));
			}
			const followSuspended = followLayer === "unavailable" && (
				isRouteSuspendedIssue(followParentIssue)
				|| state?.fallbackReason === "route-suspended"
				|| (typeof followParentIssue?.reason === "string" && (followParentIssue.reason === "route-suspended" || /已暂停发起审查|review calls are paused/u.test(followParentIssue.reason)))
			);
			const globalIssuesForSeat =
				sessionModelRef.length === 0 && explainingRuleIssue === null && followParentIssue === null
					&& state?.layer !== "session" && state?.layer !== "parent-map"
					? globalIssues
					: [];
			// 实际来源与实际使用（requirements §6.4.3）：来源只在确有生效层时显示；
			// 故障会话也把实际接收方的来源放在座位旁，确保“资料此刻发往何处”可见。
			const layerOfState = typeof state?.layer === "string" && state.layer.length > 0
				? state.layer
				: (typeof followLayer === "string" ? followLayer : "");
			const sourceText = layerOfState.length === 0
				? null
				: ["session", "root", "parent-map", "global", "follow-parent", "unavailable"].includes(layerOfState)
					? fillLiteral(t("composer.source"), "{source}", t(`layer.${layerOfState}`))
					: fillLiteral(t("composer.source"), "{source}", fillLiteral(t("enum.unknown"), "{v}", layerOfState));
			const currentSourceText = layerOfState.length === 0
				? null
				: ["session", "root", "parent-map", "global", "follow-parent", "unavailable"].includes(layerOfState)
					? fillLiteral(t("composer.currentSource"), "{source}", t(`layer.${layerOfState}`))
					: fillLiteral(t("composer.currentSource"), "{source}", fillLiteral(t("enum.unknown"), "{v}", layerOfState));
			const menuSourceLabel = layerOfState === "parent-map" && followModel.length > 0
				? fillLiteral(t("composer.ruleNext"), "{model}", followModel)
				: currentSourceText;
			if (faultSessionLines.length > 0 && sourceText !== null) {
				sessionNotes.push(jsxRuntime.jsx("div", {
					className: "dsafm_noteline dsafm_fault_source",
					children: sourceText,
				}));
			}
			const sessionWarns = [
				// 官方 auto 提醒（requirements §6.2）在最先：说明本插件在本会话不生效，比其他提示优先。
				...(officialAutoWarn ? [officialAutoWarn] : []),
				// 载体四态故障行（requirements §6.2/design §10.3）：读取失败/部分损坏/整文件损坏各自成句，
				// 以故障行呈现，不当作「未设置」；损坏期间座位仍照常显示实际生效来源。
				...faultSessionLines.map((line, index) => jsxRuntime.jsxs("div", {
					className: "dsafm_warnline dsafm_faultline",
					children: [warningIcon(), jsxRuntime.jsx("span", { children: line })],
				}, `fault:${index}`)),
				...(recovered !== ""
					? [jsxRuntime.jsx("div", { className: "dsafm_warnline dsafm_recovered_line", children: recovered })]
					: []),
				// 目录读取失败：控件无可选项置灰时说明原因与可行下一步，不把失败留成「无模型可选」的假空态。
				...(catalogError
					? [jsxRuntime.jsx("div", { className: "dsafm_warnline", children: t("composer.catalogFailed") })]
					: []),
				...(followLayer === "unavailable" && !pendingSession
					? [jsxRuntime.jsxs("div", {
						className: "dsafm_warnline",
						children: [
							warningIcon(),
							jsxRuntime.jsx("span", {
								children: followSuspended
									? t("warn.modelIssue.followFailed")
									: `${t("warn.modelIssue.followFailed")}${/[\u3400-\u9fff]/u.test(t("warn.modelIssue.followFailed")) ? "" : " "}${t("warn.modelIssue.noFallback")}`,
							}),
							followSuspended
								? jsxRuntime.jsx("span", {
									className: "dsafm_warnpart dsafm_suspended_recovery",
									children: `${/[\u3400-\u9fff]/u.test(t("warn.modelIssue.recovery")) ? "" : " "}${fillLiteral(t("warn.modelIssue.recovery"), "{threshold}", String(suspendThreshold))}`,
								})
								: null,
						],
					})]
					: []),
				...globalIssuesForSeat.map((issue, index) => modelIssueLine(t, issueKeyOf(issue, "warn.modelIssue.global"), issue, issueContext)),
				...(explainingRuleIssue !== null
					? [modelIssueLine(t, "warn.modelIssue.rule", explainingRuleIssue, issueContext)]
					: []),
				...sessionIssues.map((issue, index) => modelIssueLine(t, issueKeyOf(issue, "warn.modelIssue.session"), issue, issueContext)),
			];

			// 恢复默认的真实去向（ISS-624、ISS-707）：优先用服务端按“不带本会话选择”重解的结果；
			// 旧快照没有该字段时按当前可见的根选择/全局默认/匹配规则回退，不写死“跟随执行模型”。
			const restoreSource = state?.restoreDefault;
			let restoreLayer = null;
			let restoreModel = "";
			if (restoreSource !== null && typeof restoreSource === "object") {
				restoreLayer = typeof restoreSource.layer === "string" ? restoreSource.layer : null;
				restoreModel = typeof restoreSource.model === "string" ? restoreSource.model : "";
			} else if (restoreSource === undefined) {
				const rootModelNow = typeof state?.rootChoiceModel === "string" ? state.rootChoiceModel : "";
				const globalNow = typeof state?.globalDefault === "string" ? state.globalDefault : "";
				const effectiveNow = typeof state?.effective === "string" ? state.effective : "";
				if (rootModelNow.length > 0) { restoreLayer = "root"; restoreModel = rootModelNow; }
				else if (globalNow.length > 0) { restoreLayer = "global"; restoreModel = globalNow; }
				else if (state?.layer === "parent-map" && effectiveNow.length > 0) { restoreLayer = "parent-map"; restoreModel = effectiveNow; }
				else if (state?.layer === "follow-parent") restoreLayer = "follow-parent";
			}
			const restoreDefaultLabel = restoreModel.length > 0 && restoreLayer === "global"
				? fillLiteral(t("composer.restoreDefaultGlobal"), "{model}", restoreModel)
				: restoreModel.length > 0 && restoreLayer === "root"
					? fillLiteral(t("composer.restoreDefaultRoot"), "{model}", restoreModel)
					: restoreModel.length > 0 && restoreLayer === "parent-map"
						? fillLiteral(t("composer.restoreDefaultRule"), "{model}", restoreModel)
						: restoreLayer === "follow-parent"
							? t("composer.restoreDefault")
							: t("composer.restoreDefaultOnly");
			const menu = jsxRuntime.jsx(primitives.Menu, {
				open: !officialAutoActive && open,
				onClose: () => setOpen(false),
				items: [
					// 当前来源说明放在菜单顶部，不再占按钮下方的常驻行。
					...(menuSourceLabel === null ? [] : [{ id: "__source_note__", type: "label", text: menuSourceLabel }]),
					{ id: "__restore_default__", label: restoreDefaultLabel },
					...(modelItems.length === 0 ? [{ id: "__empty__", label: t("composer.empty"), disabled: true }] : modelItems),
				],
				// 保存的会话选择保持不变：回退时下拉仍勾选已保存的模型（而不是实际回退接收方）；
				// 没有单独选择时勾选恢复默认项。
				selectedId: sessionModelRef.length > 0 ? sessionModelRef : "__restore_default__",
				selectedIds: model.length > 0 && effort !== undefined
					? [`${model}::${effort.length > 0 ? effort : "__auto__"}`]
					: [],
				onSelect: (id) => {
					if (officialAutoActive || id === "__empty__") return;
					if (id === "__restore_default__" || id === "__follow_global__") return choose(null, "");
					if (id.startsWith("__effort__")) {
						if (id === "__effort__") return choose(model, "");
						if (id.startsWith("__effort__:")) return choose(model, id.slice("__effort__:".length));
					}
					const split = id.indexOf("::");
					if (split > 0) {
						const ref = id.slice(0, split);
						const eff = id.slice(split + 2);
						return choose(ref, eff === "__auto__" ? "" : eff);
					}
					if (modelItems.some((item) => item.id === id)) return choose(id, "");
				},
				align: "start",
				portal: true,
				anchor: seat,
			});
			if (officialAutoActive) return jsxRuntime.jsxs("div", { className: "dsafm_seatwrap", children: [menu, officialAutoWarn] });
			// 无提示时也保留包裹层：它才是宿主工具行的 flex 项，负责收缩并让出宿主模式控件宽度（design §7.3）。
			return jsxRuntime.jsxs("div", { className: "dsafm_seatwrap", children: [menu, ...sessionNotes, ...sessionWarns] });
		}


	/**
	 * 校验 `getState.triggerPresets` 的形状（design §10.2“名单中的官方 `auto`”）：只采用形状完备的快照，
	 * 形状不对按没有下发处理（返回 null），不猜名单、不猜目录可读性。
	 * @param {unknown} value - `getState` 结果里的 `triggerPresets`。
	 * @returns {{list: string[], readable: boolean, catalog: {names: string[], presets: object[]} | null} | null}
	 */
	const triggerPresetsOf = (value) => {
		if (value === null || typeof value !== "object" || !Array.isArray(value.list)) return null;
		const catalog = value.catalog;
		return {
			list: value.list.filter((id) => typeof id === "string" && id.length > 0),
			readable: value.readable === true,
			catalog: catalog !== null && typeof catalog === "object" && Array.isArray(catalog.names) && Array.isArray(catalog.presets)
				? {
					names: catalog.names.filter((id) => typeof id === "string" && id.length > 0),
					presets: catalog.presets.filter((row) => row !== null && typeof row === "object" && typeof row.id === "string"),
				}
				: null,
		};
	};

		/**
		 * 「接管预设」多选控件（requirements §6.1）。
		 *
		 * 触发器是一个按钮，点开是复选框面板：选项来自宿主预设目录 `approveForMe/presetCatalog`，
		 * 展示名优先用宿主给的 `label`（部署可能已给中文名），并标出默认预设。
		 * 勾选只暂存（`onChange` 上抛新数组），由设置界面的「保存」一次写入，不走选中即写。
		 * @param {object} props - `selected`（暂存显示数组）、`onChange`、`writable`、`rpcCall` 与 `t`。
		 * @returns {object} React 元素。
		 */
		function PresetPicker(props) {
			const { t, id, describedby, selected, onChange, writable, catalog, open, setOpen } = props;

			/**
			 * 勾选/取消一个预设：只上抛新数组（暂存），不写库（只有保存才写）。
			 * @param {string} id - 预设 id。
			 * @returns {void}
			 */
			const toggle = (id) => {
				const next = selected.includes(id) ? selected.filter((entry) => entry !== id) : [...selected, id];
				onChange(next);
			};

			// 随包内置预设（requirements §6.4、design §10.7）：宿主目录随包提供的是中文默认名与说明，
			// label===id 表示部署没有给标签。默认名与说明分别按界面语言本地化，用户覆盖的任一项
			// 保持原值——以随包中文默认值判定“未覆盖”，名称与说明互不牵连。
			const builtinLabel = zh["preset.builtin.auto-approve.label"];
			const builtinDescription = zh["preset.builtin.auto-approve.description"];
			// 官方 `auto` 不作为可新增选项（design §10.2“名单中的官方 `auto`”）：只有已在暂存名单里时才出现在多选中，
			// 让用户看见它从哪来并能取消勾选；标“官方自动审查，不接管”。
			const autoRow = selected.includes("auto")
				? { id: "auto", label: t("preset.officialAuto.label"), description: "", isDefault: false, isAuto: true }
				: null;
			const rows = [
				...(catalog?.presets ?? [])
					.filter((row) => row.id !== "auto")
					.map((row) => {
						if (row.id !== "auto-approve") return row;
						const labelIsBundled = row.label === row.id || row.label === builtinLabel;
						const descriptionIsBundled = row.description === "" || row.description === builtinDescription;
						if (labelIsBundled !== true && descriptionIsBundled !== true) return row;
						return {
							...row,
							...(labelIsBundled ? { label: t("preset.builtin.auto-approve.label") } : {}),
							...(descriptionIsBundled ? { description: t("preset.builtin.auto-approve.description") } : {}),
						};
					}),
				// 已保存名单含 `auto` 但宿主目录此刻没有它（官方自动审查未启用）：仍以原名列出，不凭空消失。
				...(autoRow === null ? [] : [autoRow]),
			];
			const configured = catalog?.configured ?? [];
			const missing = configured.filter((id) => id !== "auto" && !rows.some((row) => row.id === id));
			// 并列连接随界面语言（design §7.5）：拼接项是宿主预设名/原值 id、无同源本地化片段，
			// 判定源取同组件渲染必经的 `card.presets.count` 字典值（中文顿号、英文半角逗号加空格）。
			const summary =
				selected.length === 0
					? t("card.presets.empty")
					: selected
						.map((id) => rows.find((row) => row.id === id)?.label ?? id)
						.join(/[\u3400-\u9fff]/u.test(t("card.presets.count")) ? "、" : ", ");

			return jsxRuntime.jsxs("div", {
				className: "dsafm_stack",
				children: [
					jsxRuntime.jsxs("button", {
						type: "button",
						className: "dsafm_input dsafm_picker",
						id,
						"aria-haspopup": "listbox",
						"aria-expanded": open,
						"aria-label": t("card.presets.label"),
						"aria-describedby": describedby,
						disabled: !writable || rows.length === 0,
						onClick: () => setOpen((value) => !value),
						children: [
							jsxRuntime.jsx("span", { className: "dsafm_picker_text", children: summary }),
							jsxRuntime.jsx("span", { className: "dsafm_picker_meta", children: t("card.presets.count").replace("{n}", String(selected.length)) }),
							jsxRuntime.jsx(ChevronDownIcon, { className: "dsafm_chevron" }),
						],
					}),
					open && rows.length > 0
						? jsxRuntime.jsx("div", {
							className: "dsafm_popover",
							role: "listbox",
							"aria-multiselectable": "true",
							children: rows.map((row) =>
								jsxRuntime.jsxs(
									"label",
									{
										className: "dsafm_option",
										children: [
											jsxRuntime.jsx("input", {
												type: "checkbox",
												className: "dsafm_check",
												checked: selected.includes(row.id),
												onChange: () => toggle(row.id),
											}),
											jsxRuntime.jsxs("span", {
												className: "dsafm_option_text",
												children: [
													jsxRuntime.jsxs("span", {
														className: "dsafm_option_title",
														children: [
															row.label,
															row.isDefault ? jsxRuntime.jsx("span", { className: "dsafm_tag", children: t("card.presets.default") }) : null,
															row.isAuto ? jsxRuntime.jsx("span", { className: "dsafm_tag dsafm_tag_auto", children: t("preset.officialAuto.tag") }) : null,
														],
													}),
													jsxRuntime.jsxs("span", {
														className: "dsafm_option_sub",
														// 官方 auto 不显示说明或重复的 id（requirements 594）；宿主没给展示名时
														// `label === id`，副标题里也不再重复一遍 id（只留说明）。
														children: row.isAuto
															? null
															: row.label === row.id
																? row.description
																: row.description === "" ? row.id : `${row.id} · ${row.description}`,
													}),
												],
											}),
										],
									},
									row.id,
								),
							),
						})
						: null,
					selected.length === 0 ? jsxRuntime.jsx("div", { className: "dsafm_hint dsafm_warn", children: t("card.presets.none") }) : null,
					catalog === null || (catalog.presets?.length ?? 0) === 0 ? jsxRuntime.jsx("div", { className: "dsafm_hint", children: t("card.presets.unavailable") }) : null,
					missing.length === 0
						? null
						: jsxRuntime.jsx("div", {
							className: "dsafm_hint",
							children: fillLiteral(
								t("card.presets.missing"),
								"{preset}",
								missing.join(/[\u3400-\u9fff]/u.test(t("card.presets.missing")) ? "、" : ", "),
							),
						}),
					// 缺失态附补救指引（requirements §6.1／design §9.2）——指引服务于缺失态，不是常驻文案。
				],
			});
		}

		/**
		 * 故障定位事实的数量文本（requirements §6.4.2 单位行；与通知侧 UNIT_TEXT 同口径）：毫秒／token 带单位名，
		 * 计数与未知单位码写裸数值；值不是有限非负数时返回 null（由调用方按缺失项选句，不补 0、不猜）。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {unknown} value - 数值。
		 * @param {unknown} unit - 单位码。
		 * @returns {string | null} 带单位的数量文本。
		 */
		const limitFieldNameOf = (t, field) => {
			const key = `limit.fieldName.${field}`;
			const label = t(key);
			return label === key ? field : label;
		};
		const limitQuantityTextOf = (t, value, unit, field) => {
			if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
			// 超时类字段按用户可读的自然单位呈现（180000ms → 180 秒），其余毫秒字段保留原单位。
			if (unit === "ms" && typeof field === "string" && /timeoutMs$/u.test(field)) return `${value / 1000} ${t("limit.unit.s")}`;
			if (unit === "ms" || unit === "tokens") return `${value} ${t(`limit.unit.${unit}`)}`;
			return String(value);
		};

		/**
		 * 故障定位事实（requirements §6.4.4「故障处」「原位操作」两行）：待答卡与记录详情共用。
		 *
		 * 文本行：有字段写「本次限制：{field}」（fieldRow 另起括注）；上限／用量有值带单位、没有值或列入
		 * `missing` 写对应缺失句（不补 0、不猜）；仅插件字段写「上限来源」，来源未知写「上限来源未知。」。
		 * 原位操作按 `adjustable` 选句：plugin 且有字段→「查看「{field}」设置」入口（只读页改写为「设置可查看，
		 * 但此处不能修改。」）；service→「此限制由模型服务决定，不能在插件中修改。」；其余→「当前无法打开
		 * 插件设置。」。不推断危险等级、不补造原因；`adjustable='none'` 且无任何事实时不渲染（不暗示存在可调限制）。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {unknown} limit - 服务端下发的 `limit` 事实（`null`／缺席＝没有事实）。
		 * @param {{readonly?: boolean}} [options] - `readonly`：设置页不可写。
		 * @returns {{lines: string[], action: {kind: "locate" | "text", field: string | null, text: string} | null} | null}
		 *   事实块；无可渲染事实时 null。
		 */
		const limitFactOf = (t, limit, options = {}) => {
			if (limit === null || limit === undefined || typeof limit !== "object") return null;
			const field = typeof limit.field === "string" && limit.field.length > 0 ? limit.field : null;
			const hasValue = typeof limit.value === "number" && Number.isFinite(limit.value) && limit.value >= 0;
			const hasUsage = typeof limit.usage === "number" && Number.isFinite(limit.usage) && limit.usage >= 0;
			const missing = Array.isArray(limit.missing) ? limit.missing : [];
			const adjustable = limit.adjustable === "plugin" || limit.adjustable === "service" ? limit.adjustable : "none";
			if (adjustable === "none" && field === null && hasValue !== true && hasUsage !== true && missing.length === 0) return null;
			const lines = [];
			const fieldLabel = field === null ? null
				: (typeof limit.fieldRow === "string" && limit.fieldRow.length > 0 ? limit.fieldRow : limitFieldNameOf(t, field));
			if (field !== null) {
				lines.push(fillLiteral(t("limit.field"), "{field}", fieldLabel));
			}
			lines.push(hasValue !== true || missing.includes("limit")
				? t("limit.valueMissing")
				: fillLiteral(t("limit.value"), "{limit}", limitQuantityTextOf(t, limit.value, limit.unit, field) ?? String(limit.value)));
			lines.push(hasUsage !== true || missing.includes("usage")
				? t("limit.usageMissing")
				: fillLiteral(t("limit.usage"), "{usage}", limitQuantityTextOf(t, limit.usage, limit.usageUnit, field) ?? String(limit.usage)));
			if (adjustable === "plugin") {
				// 来源按 §6.4.2「设置来源已知」行五项映射；unknown 或空写「上限来源未知。」；
				// 闭集之外的值按 §6.4.5 的未知码规则写「{v}（含义未知）」，不猜成五项之一（design §10.5）。
				const source = typeof limit.source === "string" && limit.source.length > 0 && limit.source !== "unknown" ? limit.source : null;
				if (source === null) lines.push(t("limit.sourceUnknown"));
				else if (["plugin-default", "host-config", "user-setting", "session-setting"].includes(source)) {
					lines.push(fillLiteral(t("limit.source"), "{source}", t(`limit.source.${source}`)));
				} else {
					lines.push(fillLiteral(t("limit.source"), "{source}", fillLiteral(t("enum.unknown"), "{v}", source)));
				}
			}
			let action;
			if (adjustable === "service") {
				action = { kind: "text", field: null, text: t("limit.actionService") };
			} else if (adjustable === "plugin" && field !== null && options.readonly !== true) {
				action = { kind: "locate", field, text: fillLiteral(t("limit.actionLocate"), "{field}", fieldLabel ?? field) };
			} else if (adjustable === "plugin" && field !== null) {
				action = { kind: "text", field, text: t("limit.actionReadonly") };
			} else {
				action = { kind: "text", field: null, text: t("limit.actionNone") };
			}
			return { lines, action };
		};

		/**
		 * 故障定位事实块（requirements §6.4.4「故障处」「原位操作」）：逐行事实＋原位操作。可定位字段渲染为按钮
		 * （经注入的 `openSettings` 打开插件设置并定位到该字段）；没有定位通道时按「当前无法打开插件设置。」
		 * 说明，不留一颗无动作的假入口；其余为说明文本。没有事实时返回 null。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {unknown} limit - 服务端下发的 `limit` 事实。
		 * @param {{readonly?: boolean, openSettings?: (fieldId: string) => void}} [options] - 只读页标记与定位入口。
		 * @returns {object | null} React 元素。
		 */
		function renderLimitFact(t, limit, options = {}) {
			const fact = limitFactOf(t, limit, options);
			if (fact === null) return null;
			const canLocate = fact.action.kind === "locate" && typeof options.openSettings === "function";
			const action = fact.action === null
				? null
				: jsxRuntime.jsx(
					canLocate ? "button" : "span",
					canLocate
						? {
							type: "button",
							className: "dsafm_button dsafm_locate dsafm_limit_locate",
							onClick: () => options.openSettings(fact.action.field),
							children: fact.action.text,
						}
						: {
							className: "dsafm_limit_action",
							children: fact.action.kind === "locate" ? t("limit.actionNone") : fact.action.text,
						},
				);
			return jsxRuntime.jsxs("div", {
				className: "dsafm_limit",
				role: "note",
				children: [
					...fact.lines.map((line, index) => jsxRuntime.jsx("p", { className: "dsafm_limit_line", children: line }, String(index))),
					action,
				],
			});
		}

	/**
	 * 记录详情读取完整度下的最终结果句（requirements §6.4 总表第 405／406 行）：
	 * `finalOutcome` 缺席而 `modelOutcome` 在场时，只有整文件读到且无损坏（`readState='complete'`）
	 * 或确认未找到（`status='not-found'`）才写「本次未记录最终审批结果」；部分可读／读不到
	 * （`partial`／`unreadable`）或 `missing` 含 `settle` 都只能说「无法确认最终审批结果」。旧服务端
	 * 不带 `readState` 时按 `status` 推导：`partial`／`failed` 视为无法确认，其余沿用确认未记录。
	 * @param {{readState?: string, status: string, missing?: string[]}} read - 详情读取状态。
	 * @returns {string} 字典键（`view.noOutcome`／`view.noOutcomeUnknown`）。
	 */
	const outcomeAbsenceKeyOf = (read) => {
		const readState = typeof read?.readState === "string" ? read.readState : "";
		const missing = Array.isArray(read?.missing) ? read.missing : [];
		if (missing.includes("settle")) return "view.noOutcomeUnknown";
		if (readState === "partial" || readState === "unreadable") return "view.noOutcomeUnknown";
		if (readState === "complete") return "view.noOutcome";
		return read?.status === "partial" || read?.status === "failed" ? "view.noOutcomeUnknown" : "view.noOutcome";
	};

		/**
		 * 结论里的缺项／续核位置统一成对象数组（服务端给数组；旧形态给单个对象时也接受）。
		 * @param {unknown} value - `conclusion.unverifiedFact`／`conclusion.continueFrom`。
		 * @returns {object[]} 只保留对象项。
		 */
		const conclusionItemsOf = (value) => (Array.isArray(value) ? value : [value]).filter((item) => item !== null && typeof item === "object");

		/**
		 * 缺项来源的显示名：认不出的 `sourceRole` 退回通用「会话」，不把未知来源说成已知来源；
		 * 有 `sessionId` 时原样附在后面（与服务端 `unverifiedFactText` 同口径）。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {object} item - 缺项或续核位置。
		 * @returns {string} 来源显示名。
		 */
		const conclusionSourceLabelOf = (t, item) => {
			const role = typeof item?.sourceRole === "string" && ["current", "parent", "root", "ancestor"].includes(item.sourceRole)
				? item.sourceRole
				: null;
			const label = role === null ? t("conclusion.source.generic") : t(`conclusion.source.${role}`);
			const id = typeof item?.sessionId === "string" && item.sessionId.length > 0 ? item.sessionId : "";
			return id.length > 0 ? `${label} ${id}` : label;
		};

		/**
		 * 并列缺项的连接：中文顿号；英文两项用 and、三项起按英文习惯加逗号（与服务端 joinList 同口径）。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {string[]} parts - 已本地化的片段。
		 * @returns {string} 连接后的文本。
		 */
		const conclusionJoinOf = (t, parts) => {
			if (parts.length <= 1) return parts.join("");
			if (/[\u3400-\u9fff]/u.test(t("conclusion.unverifiedFact"))) return parts.join("\u3001");
			return parts.length === 2 ? `${parts[0]} and ${parts[1]}` : `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`;
		};

		/**
		 * 结构化模型结论的卡片分行（requirements §6.4.4 第 542 行）：只把服务端
		 * `conclusion` 实报且来源可信的等级各成一行——风险等级、授权程度；没有该字段、值不是
		 * 非空字符串或来源标为未提供／无效时整行省略，不推断等级（§6.4.5「不替用户指定风险级别」）。
		 * 等级值按 §6.4.5 第 570 行本地化；目录外的协议值按原值作数据，不冒充未知枚举。
		 * 缺事实（仍需核对）只按服务端 `conclusion.unverifiedFact`／`continueFrom` 的结构化项渲染；
		 * 没有字段或项都认不出时不补造。来源角色认不出时按通用「会话」写，不夸大来源。
		 * 已核实的撤销（`conclusion.revoked`）把服务端给出的撤销原因作为一行，不写「仍需核对」。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {unknown} conclusion - 服务端下发的结构化模型结论。
		 * @param {unknown} [reason] - 本次结论原因句（已核实的撤销原因）。
		 * @returns {string[]} 逐行文本（标签：值）。
		 */
		const conclusionLinesOf = (t, conclusion, reason, options = {}) => {
			if (conclusion === null || conclusion === undefined || typeof conclusion !== "object") return [];
			const trusted = (source) => source === undefined || source === null || source === "" || source === "model";
			const levelText = (group, value) => {
				const key = `level.${group}.${value}`;
				const text = t(key);
				return text === key ? value : text;
			};
			const lines = [];
			// 已核实的撤销是确定事实：直接显示服务端原因句，不再显示「仍需核对」行。
			if (conclusion.revoked === true && typeof reason === "string" && reason.trim().length > 0 && reason.trim() !== REASON_DEFAULTED) {
				lines.push(reason.trim());
			}
			const add = (labelKey, group, value, source) => {
				if (typeof value !== "string" || value.length === 0 || trusted(source) !== true) return;
				lines.push(fillLiteral(
					fillLiteral(t("conclusion.line"), "{label}", t(labelKey)),
					"{value}",
					levelText(group, value),
				));
			};
			if (options.skipLevels !== true) {
				add("conclusion.riskLevel", "risk", conclusion.risk, conclusion.riskSource);
				add("conclusion.authorizationLevel", "authorization", conclusion.authorization, conclusion.authorizationSource);
			}
			// 已核实的撤销是确定事实：服务端即使还带着旧缺项，也不再显示「仍需核对」。
			if (conclusion.revoked !== true) {
				// 模型给出的未能核实事实（design §5.2/§5.5：普通字符串）直接作为结论行；
				// 旧版复核的结构化缺项仍按旧字段回读（design §8.6），不补造新字段。
				const unverifiedString = typeof conclusion.unverifiedFact === "string" ? conclusion.unverifiedFact.trim() : "";
				if (unverifiedString.length > 0) {
					lines.push(fillLiteral(t("conclusion.unverifiedFact"), "{fact}", unverifiedString));
				} else {
					// 缺事实：同一来源的多条同义事实只写一次，未知 role 用通用说明（与服务端 unverifiedFactText 一致）。
					const factParts = [];
					for (const item of conclusionItemsOf(conclusion.unverifiedFact)) {
						const role = item.role === "session-material" || item.role === "pending-input" || item.role === "other" ? item.role : "other";
						// 旧记录中由点名核对留下的缺项按需求 §6.4.5 原句说明；该分支只回读旧字段。
						const text = item.permissionTarget === true
							? t("conclusion.permissionTarget")
							: fillLiteral(t(`conclusion.unverified.${role}`), "{source}", conclusionSourceLabelOf(t, item));
						if (!factParts.includes(text)) factParts.push(text);
					}
					if (factParts.length > 0) {
						lines.push(fillLiteral(t("conclusion.unverifiedFact"), "{fact}", conclusionJoinOf(t, factParts)));
					}
				}
				// 续核位置：只认服务端给出会话与事件序号的位置；没有合格位置时不写继续句。
				const fromParts = [];
				for (const item of conclusionItemsOf(conclusion.continueFrom)) {
					if (typeof item.sessionId !== "string" || item.sessionId.length === 0) continue;
					if (!Number.isSafeInteger(item.fromSeq) || item.fromSeq < 0) continue;
					const source = fillLiteral(
						fillLiteral(t("conclusion.continueFrom.source"), "{source}", conclusionSourceLabelOf(t, item)),
						"{from}",
						String(item.fromSeq),
					);
					const text = fillLiteral(t("conclusion.continueFrom"), "{source}", source);
					if (!fromParts.includes(text)) fromParts.push(text);
				}
				if (fromParts.length > 0) lines.push(conclusionJoinOf(t, fromParts));
			}
			return lines;
		};

		/**
		 * 待决条目的状态行文本、原因子句与色阶（design §7.4／requirements §6.4）：
		 * `reviewing` →「正在审查」；`waiting-human` →「等待你决定」＋原因子句。原因子句明确
		 * 归属自动审查（deny/timeout/error），不冠「最终」字样——人工未决不是最终拒绝；deny
		 * 且理由为空时省略冒号与理由；cause 缺失或写错按 error（与 pending-state 归一化同向）。
		 * 轮询停在上层；这里只选句，不补造状态。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {object} entry - 待决条目。
		 * @returns {{text: string, causeText: string | null, cls: string}} 状态行文本、原因子句与类名。
		 */
		/** 条目模型短文本：`provider / model` 目录原名；缺失为 null。 */
		const modelTextOf = (entry) => {
			const model = entry?.model;
			if (model === null || typeof model !== "object") return null;
			const provider = typeof model.provider === "string" ? model.provider.trim() : "";
			const name = typeof model.model === "string" ? model.model.trim() : "";
			return provider.length > 0 && name.length > 0 ? `${provider} / ${name}` : null;
		};
		/** 条目档位后缀：非空才显示（design §3.1）。 */
		const effortSuffixOf = (t, entry) => {
			const effort = typeof entry?.effort === "string" ? entry.effort.trim() : "";
			return effort.length === 0 ? "" : ` ${fillLiteral(t("cardline.effortSuffix"), "{effort}", effort)}`;
		};
		/**
		 * 人工转交的原因正文（design §3.3）：只按服务端事实选句，不补造。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {object} entry - 待决条目。
		 * @returns {{causeText: string | null, cause: string, fromModel: boolean}} 原因正文与来源标记。
		 */
		const handoffCauseOf = (t, entry) => {
			const rawCause = typeof entry.cause === "string" ? entry.cause : "";
			const limitCategory = typeof entry.limit?.category === "string" ? entry.limit.category : null;
			// 队列已满与「需要排队但设置为不允许排队」是两种不同条件（requirements §6.4.4 第 543 行）：
			// 旧服务端曾把 queue-full 归到 queue-timeout，但 limit 事实仍保留真实类别。
			const queueDisabled = limitCategory === "queue-timeout" && entry.limit?.field === "concurrency.queueMax";
			const cause =
				rawCause === "deny" || rawCause === "authorization" || rawCause === "timeout" || rawCause === "queue-timeout" || rawCause === "queue-full" || rawCause === "assemble-timeout"
					? rawCause
					: "error";
			let causeText = null;
			let fromModel = false;
			if (cause === "timeout") causeText = t("cardstate.waiting.timeout");
			else if (cause === "queue-timeout") {
				causeText = limitCategory === "queue-full"
					? t("cardstate.waiting.queueFull")
					: queueDisabled
						? t("cardstate.waiting.queueDisabled")
						: t("cardstate.waiting.queueTimeout");
			} else if (cause === "queue-full") causeText = t("cardstate.waiting.queueFull");
			else if (cause === "assemble-timeout") causeText = t("cardstate.waiting.assembleTimeout");
			else if (cause === "authorization") {
				// 旧版点名核对转人工留下的原因码只作旧状态回读（新记录不再产生）。
				const revoked = entry.conclusion !== null && typeof entry.conclusion === "object" && entry.conclusion.revoked === true;
				const scope = entry.conclusion !== null && typeof entry.conclusion === "object" && typeof entry.conclusion.scope === "string" ? entry.conclusion.scope.trim() : "";
				const reason = entry.reason === REASON_DEFAULTED ? "" : (typeof entry.reason === "string" ? entry.reason.trim() : "");
				if (revoked && reason.length > 0) {
					causeText = reason;
					fromModel = true;
				} else if (scope.length > 0) {
					causeText = fillLiteral(t("cardstate.waiting.authorization"), "{scope}", scope);
					fromModel = true;
				} else if (reason.length > 0) {
					causeText = reason;
					fromModel = true;
				}
			} else if (cause === "deny") {
				// 模型拒绝转人工（design §7.2/§10.4）：按模型给出的字段选句；未填时用理由句，
				// 不靠风险等级或工具名代填范围。旧版缺省原因句只在理由缺失时使用。
				const conclusion = entry.conclusion !== null && typeof entry.conclusion === "object" ? entry.conclusion : null;
				const missingScope = typeof conclusion?.missingScope === "string" ? conclusion.missingScope.trim() : "";
				const unverifiedFact = typeof conclusion?.unverifiedFact === "string" ? conclusion.unverifiedFact.trim() : "";
				const rationale = typeof conclusion?.rationale === "string" ? conclusion.rationale.trim() : "";
				const reason = entry.reason === REASON_DEFAULTED ? "" : (typeof entry.reason === "string" ? entry.reason.trim() : "");
				if (missingScope.length > 0) {
					causeText = fillLiteral(t("cardstate.waiting.authorization"), "{scope}", missingScope);
					fromModel = true;
				} else if (unverifiedFact.length > 0) {
					causeText = null;
					fromModel = true;
				} else if (rationale.length > 0) {
					causeText = fillLiteral(t("cardstate.waiting.risk"), "{reason}", rationale);
					fromModel = true;
				} else if (reason.length > 0) {
					causeText = fillLiteral(t("cardstate.waiting.deny"), "{reason}", reason);
					fromModel = true;
				} else {
					causeText = t("cardstate.waiting.denyNoReason");
					fromModel = false;
				}
			} else {
				// requirements §6.4「审查故障，不替代最终结果」：定稿句不含原因槽；上游限流按 failureCode 定稿。
				causeText = entry.failureCode === "provider-rate-limited"
					? t("cardstate.waiting.providerRateLimited")
					: t("cardstate.waiting.error");
			}
			return { causeText, cause, fromModel };
		};
		/**
		 * 剩余秒数（design §3.4）：按状态锚定；审查中排队阶段与 deadlineKind 缺失/queue 不出秒数。
		 * @param {object} entry - 待决条目。
		 * @param {number} now - 当前墙钟毫秒。
		 * @param {number | null} [remainingMs] - 本页单调剩余毫秒。
		 * @returns {number | null} 剩余秒数（≥0）；无可靠截止时 null。
		 */
		const remainingSecondsOf = (entry, now, remainingMs = null) => {
			if (entry.state !== "waiting-human") {
				if (entry.stage === "queued" || entry.deadlineKind === "queue" || entry.deadlineKind === null) return null;
			} else if (entry.deadlineKind === "queue") {
				// 状态锚定：人工态永远按人工截止读；只有 deadlineKind=queue 且 state 非人工时才不显示。
			}
			const raw = Number.isFinite(remainingMs)
				? remainingMs
				: (typeof entry.deadlineAt === "number" && Number.isFinite(entry.deadlineAt) ? entry.deadlineAt - now : null);
			if (raw === null) return null;
			return Math.max(0, Math.ceil(raw / 1000));
		};
		/**
		 * 待决条目的状态行文本与原因子句（design §3.1–§3.4）：
		 * 审查中/排队用 cardline.* 定稿句；人工转交用 cause 正文，两者不混用。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {object} entry - 待决条目。
		 * @param {number} now - 当前墙钟毫秒。
		 * @param {number | null} [remainingMs] - 本页单调剩余毫秒。
		 * @returns {{text: string, causeText: string | null, cls: string, remainingSeconds: number | null, cause: string, fromModel: boolean}} 状态行与原因。
		 */
		const pendingStatusOf = (t, entry, now, remainingMs = null) => {
			const remainingSeconds = remainingSecondsOf(entry, now, remainingMs);
			if (entry.state === "waiting-human") {
				const cause = handoffCauseOf(t, entry);
				return {
					text: t("cardline.handoff"),
					causeText: cause.causeText,
					cls: "dsafm_handoff_reason",
					remainingSeconds,
					cause: cause.cause,
					fromModel: cause.fromModel,
				};
			}
			if (entry.stage === "queued") {
				const ahead = typeof entry.queueAhead === "number" && Number.isFinite(entry.queueAhead) && entry.queueAhead >= 0
					? Math.floor(entry.queueAhead)
					: null;
				return {
					text: ahead === null ? t("cardline.queued.noCount") : fillLiteral(t("cardline.queued"), "{n}", String(ahead)),
					causeText: null,
					cls: "dsafm_state",
					remainingSeconds: null,
					cause: "reviewing",
					fromModel: false,
				};
			}
			const model = modelTextOf(entry);
			const seconds = remainingSeconds;
			let text;
			if (model === null) {
				text = seconds === null ? t("cardline.reviewing.noTimeNoModel") : fillLiteral(t("cardline.reviewing.noModel"), "{s}", String(seconds));
			} else if (seconds === null) {
				text = fillLiteral(t("cardline.reviewing.noTime"), "{model}", model);
			} else {
				text = fillLiteral(fillLiteral(t("cardline.reviewing"), "{model}", model), "{s}", String(seconds));
			}
			return {
				text,
				causeText: null,
				cls: "dsafm_state",
				remainingSeconds: seconds,
				cause: "reviewing",
				fromModel: false,
				// 紧凑状态条把模型名与倒计时分开渲染，窄屏优先压缩模型名，倒计时与按钮始终完整。
				compactModel: model,
				compactRemaining: seconds === null ? null : fillLiteral(t("cardline.reviewing.remaining"), "{s}", String(seconds)),
			};
		};

		/**
		 * 本页单调毫秒（performance.now 优先，缺省回退墙钟）：与服务端 `remainingMs` 配合，
		 * 让倒计时与点击闸按单调流逝推进；墙钟回拨不改写已过截止的答案资格。
		 * @returns {number} 单调毫秒。
		 */
		const monoNowMsOf = () =>
			(typeof performance !== "undefined" && typeof performance.now === "function")
				? performance.now()
				: Date.now();

		/**
		 * 条目携带的绝对截止是否已过（按到达时刻，不分状态）：审查相（含发送确认等待相）
		 * 与人工相同用这一到达判定，服务端对迟到应答一律拒绝；恰等于截止仍有效。
		 * 截止缺失或非法不判过期，留给服务端裁决。gate 结算后条目会随轮询消失，本判定
		 * 只收尾撤回前的短暂窗口——不把已过截止的条目继续当成可作答。
		 * @param {object} entry - 带绝对截止的待决条目或挑战投影。
		 * @param {number} at - 判定时刻（毫秒）。
		 * @returns {boolean} 已过截止为 true。
		 */
		const deadlinePassedOf = (entry, at) =>
			typeof entry?.deadlineAt === "number"
			&& Number.isFinite(entry.deadlineAt)
			&& at > entry.deadlineAt;

		/**
		 * 宿主审批卡片 body 的关联命令（design §7.1/§12.5）。
		 *
		 * 与 `dsh-client-ui-chat` 的 `ApprovalCommand` 同源：用 `useChat` 找到关联命令并原样渲染。
		 * 该 seat 是 `single`，本组件接管后必须自己渲染命令，注册时用负数 priority 抢到
		 * `entriesOfSlot[0]`；非接管审批（其他预设走宿主瀑布）的观感因此与原生一致。接管请求
		 * 不再产生宿主卡片（§12.5 人工通道改型），状态行与应答按钮由输入条上方的接管卡承担。
		 * @param {object} props - owner props `{ callId }`、标准 props `{ useChat, t }` 与槽位注入的
		 * `{ useNsT }`（`rpcCall`/`sessionIdOf` 不再使用，保留注入形状兼容直调测试）。
		 * @returns {object | null} React 元素。
		 */
		function ApprovalDetail(props) {
			// 强制语言档优先（requirements §5.4：`language.ui` 控制插件所有界面文案，审批卡片同样适用）；
			// 旧宿主或直调测试未传 `useNsT` 时退回宿主 `t`（auto 行为），与设置卡、composer 与记录视图同一口径。
			const { callId } = props;
			const command = props.useChat((snapshot) => {
				for (const node of snapshot.nodes.values()) {
					const root = node.kind === "tool-call" ? node.data.root : undefined;
					if (root !== undefined && root.callId === callId && !("kind" in root)) {
						try {
							const args = JSON.parse(root.argsRaw);
							return typeof args.command === "string" ? args.command : undefined;
						} catch {
							return undefined;
						}
					}
				}
				return undefined;
			});
			if (command === undefined || command === null) return null;
			return jsxRuntime.jsx("span", { className: "dsafm_cmd", children: command }, callId);
		}

		/**
		 * 条目本地状态键（design §12.5）：取每次投递唯一的 approvalId——同 callId 的再次
		 * 投递（design §5.1 按新请求处理）天然不复用旧状态，即使「结算清理→再登记」整个落在
		 * 两次轮询之间、客户端从未观察到条目离场，新条目也不会被残留的已应答/展开/错误状态
		 * 锁死。approvalId 缺席（空串＝不可应答条目）回落 callId；`a:`／`c:` 前缀防止两类
		 * id 字面相同（形如 `a:…` 的 callId）时互撞。
		 * @param {object} entry - 待决条目。
		 * @returns {string} 状态键。
		 */
		function entryStateKey(entry) {
			return typeof entry?.approvalId === "string" && entry.approvalId.length > 0
				? `a:${entry.approvalId}`
				: `c:${entry.callId}`;
		}

		/**
		 * 解析待决条目的升权理由（design §12.5 `string | LocalizedText` union）：字符串（旧后端）
		 * 原样返回；对象交给注入的 `resolveLocalized` 按本页面实际插件 UI 语言取支（auto 用宿主
		 * 当前 locale、强制 zh/en 取对应键、键缺席回退 en、空串保留——解析出的文本按原值使用，
		 * 不再翻译）。未注入解析通道（旧宿主／直调测试）时对象按理由缺席处理；字符串理由属于
		 * 数据，同样不翻译不改写。
		 * @param {((text: object) => string | undefined) | undefined} resolveLocalized - LocalizedText 解析通道。
		 * @param {unknown} reason - 条目的 escalationReason。
		 * @returns {string | null} 解析后的理由文本；无理由时 null（卡片按工具名模板回落）。
		 */
		function resolveEscalationReason(resolveLocalized, reason) {
			if (typeof reason === "string") return reason;
			if (reason !== null && typeof reason === "object") {
				if (typeof resolveLocalized !== "function") return null;
				const text = resolveLocalized(reason);
				return typeof text === "string" ? text : null;
			}
			return null;
		}

		/**
		 * 跨会话待决徽标管理器（侧栏待审批标记）：会话列表的「待审批」状态点不绑定在
		 * **当前查看会话**的审批卡上，也不由客户端按条目状态自行推断是否可作答——权威判据
		 * 在服务端 `approveForMe/pendingSessions`（活的实际登记＋会话鉴权）：审查中确可抢答
		 * 与人工等待才计入。
		 *
		 * 语义（requirements H7-6、§6.4.4「发现待审批不以前台访问该会话为前提」）：只有「确认可作答」才亮——
		 * 在场卡每次状态变化经 `sync` 报告会话与读取状态（stale＝读失败＝未确认 → 撤）；切走/卸载经
		 * `retire` 转入后台确认（不立即撤，该会话可能仍待决）；侧栏列表里的全部会话经 `track` 进入后台
		 * 跟踪（未打开的会话新建待答同样点亮），后台按 `pollMs` 对被跟踪的会话分批（每批 ≤64）
		 * 查询服务端可作答结论（服务端修订号随条目透出，用于判定是否变化），结算或读失败即撤——未知
		 * 状态不亮。在场卡的轮询让位由 `lastSyncAt` 承担（刚确认过不重复查询）。徽标 key 按
		 * 会话限定（宿主按 key 去重、按 sessionId 取投影），kind 用宿主白名单的 "approval"；
		 * precedence −1 与卡片内发布一致（宿主原生审批/问题域恒胜出）。发布器缺失（旧宿主）
		 * 时管理器为空操作，不调用旧端点伪造结论。
		 * @param {object} options - `{ publish, call, pollMs?, tickMs? }`。
		 * @returns {{sync: Function, track: Function, retire: Function, dispose: Function}} 管理器。
		 */
		function createPendingBadgeManager(options) {
			const publish = typeof options?.publish === "function" ? options.publish : null;
			const call = typeof options?.call === "function" ? options.call : null;
			const pollMs = Number.isFinite(options?.pollMs) ? options.pollMs : 2000;
			const tickMs = Number.isFinite(options?.tickMs) ? options.tickMs : 500;
			/** sessionId → { remove, lastSyncAt }（remove＝null 表示已撤）。 */
			const held = new Map();
			/** sessionId → { lastSyncAt, revision?, actionable?, tracked? }（按服务端状态跟踪的会话；在场与后台共用，`tracked` 表示来自侧栏列表）。 */
			const watched = new Map();
			let ticker = null;
			let disposed = false;

			/** 无持有/跟踪会话时停节拍（避免空转）。 */
			const stopTickerIfIdle = () => {
				if (held.size === 0 && watched.size === 0 && ticker !== null) {
					clearInterval(ticker);
					ticker = null;
				}
			};

			/** 撤一个会话的徽标（幂等，不动其他会话）。 */
			const withdraw = (sessionId) => {
				const entry = held.get(sessionId);
				if (entry === undefined) return;
				try {
					entry.remove?.();
				} catch {
					// 宿主注销器幂等；失败不阻断。
				}
				held.delete(sessionId);
				stopTickerIfIdle();
			};

			/** 按服务端 actionable 结论发布（幂等；未持有才发布）。 */
			const markAnswerable = (sessionId) => {
				if (publish === null) return;
				let entry = held.get(sessionId);
				if (entry === undefined) {
					entry = { remove: null, lastSyncAt: 0 };
					held.set(sessionId, entry);
				}
				if (entry.remove === null) {
					entry.remove = publish(
						{ kind: "approval", key: `dsh-approve-for-me-pending:${sessionId}`, sessionId },
						async () => {},
					);
				}
				restockTicker();
			};

			/**
			 * 向服务端批量确认被跟踪会话的可作答结论并发布/撤销状态点。失败或不可核验一律
			 * 撤（未知不亮）；未回条目的会话同样按未知撤。成功读取才更新 `lastSyncAt`，
			 * 避免读失败被当成刚确认而推迟下一次探询。
			 *
			 * 分批：服务端 `pendingSessions` 单批最多 64 个会话，整批超限即拒绝——到期会话按
			 * 64 切批并行查询，逐批隔离失败（某批读失败只让该批会话按未知撤下，不拖累其余批），合并时按
			 * 会话去重（同一会话只取首条结论）。
			 *
			 * 去重只在「当前显示状态已是服务端结论」时成立：读失败撤标后 `watched` 仍留着旧修订与
			 * 旧结论，恢复时若修订号没变，不能因「修订与结论都没变」跳过重发——状态点已不在场就必须重建。
			 * 不靠少标或用旧状态保持点亮解决。
			 * @param {string[]} sessionIds - 待确认会话。
			 * @returns {Promise<void>}
			 */
			const refresh = async (sessionIds) => {
				const ids = [...new Set(sessionIds)].filter((id) => watched.has(id) === true);
				if (disposed === true || call === null || ids.length === 0) return;
				const entriesById = new Map();
				await Promise.all(chunkOf(ids, PENDING_SESSIONS_BATCH).map(async (batch) => {
					let rows = null;
					try {
						const response = await call("approveForMe/pendingSessions", { sessionIds: batch });
						if (response?.ok === true && response.value?.status !== "unavailable" && Array.isArray(response.value?.entries)) {
							rows = response.value.entries;
						}
					} catch {
						rows = null;
					}
					if (rows === null) return;
					for (const row of rows) {
						if (typeof row?.sessionId !== "string" || entriesById.has(row.sessionId)) continue;
						entriesById.set(row.sessionId, row);
					}
				}));
				if (disposed === true) return;
				for (const sessionId of ids) {
					if (watched.has(sessionId) !== true) continue;
					const row = entriesById.get(sessionId);
					// 未返回条目（读取失败/partial/该批被拒）＝该会话状态未知：撤下已确认提示，不冒充
					// 已知可作答或已知无申请。
					if (row === undefined) {
						withdraw(sessionId);
						continue;
					}
					const previous = watched.get(sessionId);
					const revision = Number.isInteger(row.revision) ? row.revision : undefined;
					const actionable = row.actionable === true;
					// 服务端修订号关联合并同会话多项：修订、结论都没变且状态点已在场（或已按结论撤下）时
					// 无需重复发布/撤除，只刷新在场时间（同会话多个请求在服务端已合并为一条会话结论）。
					if (previous !== undefined && revision !== undefined
						&& previous.revision === revision && previous.actionable === actionable
						&& held.has(sessionId) === actionable) {
						previous.lastSyncAt = Date.now();
						continue;
					}
					previous.lastSyncAt = Date.now();
					previous.revision = revision;
					previous.actionable = actionable;
					if (actionable === true) markAnswerable(sessionId);
					else withdraw(sessionId);
				}
			};

			/** 按持有量启停全局探询节拍（无跟踪会话时零空转）。 */
			const restockTicker = () => {
				if (disposed === true) return;
				if ((held.size > 0 || watched.size > 0) && ticker === null) {
					ticker = setInterval(() => {
						const now = Date.now();
						const due = [];
						for (const [sessionId, entry] of watched) {
							if (now - entry.lastSyncAt < pollMs) continue;
							due.push(sessionId);
						}
						if (due.length > 0) void refresh(due);
					}, tickMs);
				}
			};

			return {
				/**
				 * 在场审批卡报告会话状态变化：立即向服务端确认该会话的可作答结论（不再用
				 * 客户端条目推断）；stale（读失败）＝未确认，撤下状态点并保留跟踪等待恢复。
				 * @param {string} sessionId - 会话 id。
				 * @param {{stale?: boolean}} state - 该会话读取状态。
				 */
				sync(sessionId, state) {
					if (disposed === true || publish === null) return;
					if (typeof sessionId !== "string" || sessionId.length === 0) return;
					// 该会话本轮读取失败＝状态未知：撤下已确认提示（H7-6 未确认不亮），并且
					// 不向服务端补一次可能不适用的确认；恢复成功读取（stale 翻回）时由同步
					// 重新登记跟踪并按服务端状态重建。
					if (state?.stale === true) {
						withdraw(sessionId);
						watched.delete(sessionId);
						stopTickerIfIdle();
						return;
					}
					// 保留已知的服务端修订/结论：仅刷新在场时间并触发一次确认。
					const previous = watched.get(sessionId) ?? {};
					watched.set(sessionId, { ...previous, lastSyncAt: Date.now() });
					restockTicker();
					void refresh([sessionId]);
				},
				/**
				 * 侧栏会话全集跟踪：发现待审批不以前台访问该会话为前提——列表里的每个会话都进入
				 * 后台确认，未打开的会话新建待答同样点亮；从列表消失（删除）的会话撤标并停止跟踪。
				 * 在场卡登记的会话（`sync`）不受列表增删影响。`sessionIds` 为 null（列表未就绪／读不到）时不动。
				 * @param {string[] | null} sessionIds - 侧栏当前会话 id 全集。
				 */
				track(sessionIds) {
					if (disposed === true || publish === null || Array.isArray(sessionIds) !== true) return;
					const listed = new Set(sessionIds.filter((id) => typeof id === "string" && id.length > 0));
					let changed = false;
					for (const sessionId of listed) {
						if (watched.has(sessionId)) continue;
						watched.set(sessionId, { lastSyncAt: 0, tracked: true });
						changed = true;
					}
					for (const [sessionId, entry] of [...watched]) {
						if (entry.tracked !== true || listed.has(sessionId)) continue;
						withdraw(sessionId);
						watched.delete(sessionId);
						changed = true;
					}
					if (changed === true) {
						stopTickerIfIdle();
						restockTicker();
					}
				},
				/**
				 * 在场卡卸载/切走：徽标转入后台确认（不立即撤——该会话可能仍待决）；
				 * 清 `lastSyncAt` 让后台探询立即接管。
				 */
				retire(sessionId) {
					const entry = watched.get(sessionId);
					if (entry !== undefined) entry.lastSyncAt = 0;
				},
				/** 插件停用：撤下全部徽标并停节拍。 */
				dispose() {
					disposed = true;
					if (ticker !== null) {
						clearInterval(ticker);
						ticker = null;
					}
					for (const sessionId of [...held.keys()]) withdraw(sessionId);
					watched.clear();
				},
			};
		}

	/**
		 * 输入条上方的接管审批卡（需求增补 H7，design §12.5）：轮询本会话待决条目逐条渲染。
		 *
		 * 每条卡片的组成：标题、升权申请理由（缺席按「{tool} 申请使用更高权限。」模板回落）、
		 * 关联命令（默认限高可展开，展开后内部滚动）、状态行与倒计时、「拒绝」「允许一次」按钮
		 * （用词与宿主面板一致）。应答经 `approveForMe/answerPending` 按 `{sessionId, approvalId}`
		 * 寻址；提交期间该条目按钮禁用，失败显示错误可重试，迟到（no-pending）随下一次轮询条目
		 * 消失。键盘纪律与宿主面板一致：Enter＝允许一次、Esc＝拒绝，仅当事件目标位于卡片内部
		 * 且不在输入类元素上时消费（Enter 且目标在按钮上不触发，交给按钮自身），修饰键、输入法
		 * 合成态与按住重复不触发。
		 *
		 * 轮询失败时保留最后一次成功条目并标注刷新失败，恢复后自愈；从未成功读取时不渲染
		 * （服务失败不伪造状态）。会话存在接管请求的待审批条目期间，经注入的发布器登记一个
		 * 插件待决交互（precedence −1，低于宿主审批域 0 与问题域 1/2，宿主审批/问题卡在场时
		 * 由其承载投影与双 Esc 抑制）：等待期间误按双 Esc 不会终止正在等待审批的轮次；该对象
		 * 不是 `PendingApproval`，宿主面板的链选择器不命中，输入条保持可见可用（design §12.5
		 * 待决交互登记）。条目清空即撤除。
		 *
		 * 逐条目的本地状态（展开／提交中／已应答／错误）以 entryStateKey（投递唯一的
		 * approvalId，理由见其注释）为键放在本组件的状态表里：条目消失即随之不可见；钩子
		 * 全部在组件顶层调用（条目循环里不调钩子）。
		 * @param {object} props - 标准 props `{ sessionId, t }` 与槽位注入的
		 * `{ rpcCall, sessionIdOf, subscribeSessions, useNsT, pendingBadges }`。
		 * @returns {object | null} React 元素。
		 */
		function ApprovalDockCard(props) {
			const { t: hostT, useNsT } = props;
			const t = typeof useNsT === "function" ? useNsT(hostT) : typeof hostT === "function" ? hostT : (key) => key;
			// 会话 id 与 composer 下拉同一条通道；宿主也传标准 `sessionId` prop，作为备用（design §7.1）。
			const sessionId = react.useMemo(() => {
				const fromSessions = typeof props.sessionIdOf === "function" ? props.sessionIdOf(props.sessionId) : "";
				if (typeof fromSessions === "string" && fromSessions.length > 0) return fromSessions;
				return typeof props.sessionId === "string" ? props.sessionId : "";
			}, [props.sessionId]);
			const [entries, setEntries] = react.useState([]);
			const [everRead, setEverRead] = react.useState(false);
			const [stale, setStale] = react.useState(false);
			const [restartRequired, setRestartRequired] = react.useState(false);
			// 跨槽位待重启事实（ISS-702）：composer 座位写入、本卡订阅。注入信号存在时以它为准
			// （本地 pendingState 命中只作旧接线/无信号降级），保证恢复后 chip 与横条不会一真一假。
			const restartNoticeSignal = props.restartNotice;
			const [sharedRestart, setSharedRestart] = react.useState(() => (typeof restartNoticeSignal?.get === "function" ? restartNoticeSignal.get() === true : false));
			react.useEffect(() => {
				if (typeof restartNoticeSignal?.subscribe !== "function") return undefined;
				// 先订阅再读初值：消除“初读与订阅之间漏一次变化”的窗口。
				const unsubscribe = restartNoticeSignal.subscribe((value) => setSharedRestart(value === true));
				setSharedRestart(restartNoticeSignal.get() === true);
				return unsubscribe;
			}, [restartNoticeSignal]);
			// `pendingState.status='failed'`（运行时未接入）与传输失败分开：服务端明确说不可用时
			// 不能显示成「没有待决条目」；原因码留在本卡，恢复成功即清除。
			const [unavailable, setUnavailable] = react.useState(false);
			const [pendingReason, setPendingReason] = react.useState("");
			const [now, setNow] = react.useState(() => Date.now());
			// 本页单调时刻与每次轮询的剩余毫秒锚点（人工截止单调仲裁·追加）：服务端 remainingMs 是单调
			// 剩余，客户端只叠加本页单调流逝——墙钟回拨不会延长倒计时或把过期按钮算回可作答。
			const [nowMono, setNowMono] = react.useState(() => monoNowMsOf());
			const remainingAnchorRef = react.useRef(new Map());
			/**
			 * 条目当前剩余单调毫秒：服务端 remainingMs 配合本页单调流逝；条目未携带时返回
			 * null（回退墙钟 deadlineAt，只作旧服务端兼容显示与点击闸）。
			 * @param {object} entry - 待决条目。
			 * @param {number} [atMono] - 当前本页单调毫秒。
			 * @returns {number | null} 剩余毫秒（可为负）；无该字段时 null。
			 */
			const remainingMsOf = (entry, atMono = monoNowMsOf()) => {
				if (!Number.isFinite(entry?.remainingMs)) return null;
				const key = entryStateKey(entry);
				const cached = remainingAnchorRef.current.get(key);
				const base = cached !== undefined
					&& cached.remainingMs === entry.remainingMs
					&& cached.deadlineAt === entry.deadlineAt
					? cached
					: { mono: monoNowMsOf(), remainingMs: entry.remainingMs, deadlineAt: entry.deadlineAt };
				if (base !== cached) remainingAnchorRef.current.set(key, base);
				return base.remainingMs - Math.max(0, atMono - base.mono);
			};
			/**
			 * 人工等待卡是否已过人工截止：优先用服务端单调剩余，未携带时回退墙钟（旧服务端
			 * 兼容）。恰在截止时刻仍有效（拒绝口径「到达 > 截止」）。
			 * @param {object} entry - 待决条目。
			 * @returns {boolean} 已过人工截止为 true。
			 */
			const humanExpiredOf = (entry) => {
				if (entry?.state !== "waiting-human") return false;
				const remaining = remainingMsOf(entry);
				if (remaining !== null) return remaining < 0;
				return deadlinePassedOf(entry, Date.now());
			};
			// 逐条目本地状态（approvalId 键，entryStateKey）：展开集合、提交中集合、已应答集合、错误文本表。
			const [expandedKeys, setExpandedKeys] = react.useState(() => new Set());
			// 紧凑状态条的人工接管展开态（design §3.2）：显式开合覆盖设置中的默认样式。
			const [bodyOpenKeys, setBodyOpenKeys] = react.useState(() => new Map());
			const cardStyleDefaultExpanded = typeof props.cardStyle === "function" && props.cardStyle() === "expanded";
			const [answeringKeys, setAnsweringKeys] = react.useState(() => new Set());
			const [answeredKeys, setAnsweredKeys] = react.useState(() => new Set());
			const [errorMap, setErrorMap] = react.useState(() => new Map());
			// 命令块真实溢出测量（design §12.5 审批卡命令折叠）：折叠 pre 的 DOM 节点表由 ref 回调
			// 填入（ref 回调不是钩子，条目循环内可用）；无 DOM 的测试替身经注入的
			// measureCommandOverflow(text) 判定。测量收敛在卡级 effect，卡层钩子数量恒定。
			const cmdNodes = react.useRef(new Map());
			const [overflowKeys, setOverflowKeys] = react.useState(() => new Set());
			// 完整动作文本（design §10.1、§10.4）：展开时经 `approveForMe/pendingCommand` 按摘要
			// 取全文并缓存（缓存键＝会话＋摘要，同一文本只取一次）；读取失败／暂不可取／已确证
			// 结束按条目＋摘要记问题类别，避免每秒轮询重复取同一摘要。收起只换显示，不清缓存。
			const [fullCommandByKey, setFullCommandByKey] = react.useState(() => new Map());
			const [commandIssuesByKey, setCommandIssuesByKey] = react.useState(() => new Map());
			const fullCommandPendingRef = react.useRef(new Set());
			// 说明入口与终态/答复状态（requirements §6.4.4、design §10.4）：停止步骤不常驻，
			// 收进「说明／收起说明」；全文取不到不推断终态，独立核实待决集合后再决定是否结束
			// 与隐藏可答按钮。状态键与 entryStateKey 同源，条目离场即清理。
			const [helpOpenKeys, setHelpOpenKeys] = react.useState(() => new Set());
			const [endedKeys, setEndedKeys] = react.useState(() => new Set());
			const [invalidKeys, setInvalidKeys] = react.useState(() => new Set());
			const [answerUnknownKeys, setAnswerUnknownKeys] = react.useState(() => new Set());

			// 状态来自宿主（`pendingState`）；失败时保留最后一次成功条目（stale 标注），从未成功不渲染。
			react.useEffect(() => {
				if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
				if (typeof props.rpcCall !== "function") return undefined;
				let alive = true;
				// 轮询代次与在飞互斥（design §12.5 返回顺序栅栏）：上一轮未返回不发下一轮；
				// 迟到响应按代次丢弃——慢响应不得覆盖新快照、迟到成功不得复活旧条目状态。
				let pollGen = 0;
				let pollInFlight = false;
				const poll = () => {
					if (pollInFlight === true) return;
					pollInFlight = true;
					const myGen = ++pollGen;
					Promise.resolve()
						.then(() => props.rpcCall("approveForMe/pendingState", { sessionId }))
						.then((response) => {
							if (alive !== true || myGen !== pollGen) return;
							if (response?.ok !== true) {
								if (isRestartRequiredServiceError(response)) setRestartRequired(true);
								setStale(true);
								return;
							}
							const value = response.value ?? {};
							setEverRead(true);
							// 服务端真实条目形状：status/revision/entries/reason。运行时不可用返回
							// status=failed（不是空成功）——保留最后已知条目并按陈旧处理，同时让
							// 失败原因在本卡可见；读失败不清除已确认的待重启提示。
							if (value.status === "failed") {
								setUnavailable(true);
								setPendingReason(typeof value.reason === "string" ? value.reason : "");
								setStale(true);
								// 失败时保留最后一次成功条目（design §7.8／§12.5 刷新失败保留旧内容并标旧）；
								// 服务端 failed 可能携带空 entries，不得据此清空旧卡或显示成「没有待决条目」。
								return;
							}
							setRestartRequired(false);
							setUnavailable(false);
							setPendingReason("");
							setStale(false);
							const freshEntries = Array.isArray(value.entries) ? value.entries : [];
							setEntries(freshEntries);
							// 成功读到待决集合即独立确认状态：条目仍在时清除「状态未知」（answerable=false
							// 的条目由投影本身停止渲染按钮），此前因取全文失败而隐藏的按钮随确认恢复
							// （design §10.4）。已确证结束与服务端已判失效的答复保持隐藏，等条目离场。
							setAnswerUnknownKeys((keys) => {
								if (keys.size === 0) return keys;
								const present = new Set(freshEntries.map((fresh) => entryStateKey(fresh)));
								const next = new Set([...keys].filter((key) => !present.has(key)));
								return next.size === keys.size ? keys : next;
							});
							// 服务端确认同一张卡已恢复可答时清除短时「不可作答」；
							// 只有投影仍为 answerable=false 的条目保留该句，避免按钮永久消失。
							setInvalidKeys((keys) => {
								if (keys.size === 0) return keys;
								const answerableNow = new Set(
									freshEntries
										.filter((fresh) => fresh?.answerable !== false)
										.map((fresh) => entryStateKey(fresh)),
								);
								const next = new Set([...keys].filter((key) => !answerableNow.has(key)));
								return next.size === keys.size ? keys : next;
							});
						})
						.catch((failure) => {
							if (alive === true && myGen === pollGen) {
								if (isRestartRequiredServiceError(failure)) setRestartRequired(true);
								setStale(true);
							}
						})
						.finally(() => {
							pollInFlight = false;
						});
				};
				poll();
				const timer = setInterval(poll, 1000);
				return () => {
					alive = false;
					clearInterval(timer);
					// 会话切换重置（竞态类守卫）：effect 依赖 sessionId 重跑时清旧会话待决残留——
					// 新会话首轮轮询返回前不显示旧会话条目（旧条目 approvalId 在新会话查无，无数据
					// 危害，纯观感）；卸载同路。轮询失败保留旧卡的 stale 语义不走这里。
					setEntries([]);
					setStale(false);
					setEverRead(false);
					setRestartRequired(false);
					setUnavailable(false);
					setPendingReason("");
				};
			}, [sessionId]);


			// 本地倒数只在有条目带截止时跑（单一计时器），避免空转；刷新只改文本（design §12.5 焦点纪律）。
			// 出现带截止的条目时先按当前时刻刷新一帧（design §7.4 首帧）：`now` 是挂载时缓存，挂载久、
			// 条目晚到时沿用旧时刻会显示显著偏大的首帧剩余；250ms 间隔与其余行为不变。
			const hasDeadline = entries.some((entry) => entry.deadlineAt !== null || Number.isFinite(entry.remainingMs));
			react.useEffect(() => {
				if (!hasDeadline) return undefined;
				setNow(Date.now());
				setNowMono(monoNowMsOf());
				const timer = setInterval(() => {
					setNow(Date.now());
					setNowMono(monoNowMsOf());
				}, 250);
				return () => clearInterval(timer);
			}, [hasDeadline]);

			// 待决交互登记（design §12.5／requirements H7-6／侧栏待审批标记）：改经插件级
			// 跨会话徽标管理器——状态点不再绑定当前查看会话的卡片（切走后由后台探询维持），
			// 也不再由客户端按条目状态自行推断可作答：管理器向服务端 `pendingSessions` 确认
			// 活的实际登记（审查中确可抢答／人工等待），stale＝读失败＝未确认即撤
			// （不亮未知状态）。key 按会话限定（宿主以 key 做域内去重、按 sessionId 取投影），
			// kind 用宿主白名单的 "approval"，precedence −1 与旧发布一致（宿主原生审批/问题域
			// 恒胜出）。管理器缺席（旧接线／直调测试）时不发布——卡片照常渲染。
			// 触发信号＝条目集合的状态摘要（不含轮询产生的新数组引用）：条目增减或状态换相
			// 才重新向服务端确认，普通轮询不重复查询；切走后的持续确认由管理器节拍承担。
			const badgeSignal = entries.map((entry) => `${entry.approvalId}\u0000${entry.state}`).join("\u0001");
			react.useEffect(() => {
				const manager = props.pendingBadges;
				if (manager === undefined || sessionId.length === 0) return undefined;
				manager.sync(sessionId, { stale });
				return () => manager.retire(sessionId);
			}, [sessionId, stale, badgeSignal]);

			// 条目离场即清其本地状态（键取 entryStateKey，理由见其注释）：render 期算差集，
			// 仅在确有离场键时写回，避免每次轮询新数组引用引起额外渲染。
			const liveKeys = entries.map((entry) => entryStateKey(entry));
			react.useEffect(() => {
				const live = new Set(liveKeys);
				const prune = (set) => {
					const next = [...set].filter((id) => live.has(id));
					return next.length === set.size ? set : new Set(next);
				};
				setExpandedKeys((keys) => prune(keys));
				setAnsweringKeys((keys) => prune(keys));
				setAnsweredKeys((keys) => prune(keys));
				setHelpOpenKeys((keys) => prune(keys));
				setEndedKeys((keys) => prune(keys));
				setInvalidKeys((keys) => prune(keys));
				setAnswerUnknownKeys((keys) => prune(keys));
				setErrorMap((map) => {
					let changed = false;
					const next = new Map();
					for (const [id, text] of map) {
						if (live.has(id)) next.set(id, text);
						else changed = true;
					}
					return changed ? next : map;
				});
				// 剩余毫秒锚点同样只留当前条目：离场后旧锚点不再参与任何判定。
				for (const key of [...remainingAnchorRef.current.keys()]) {
					if (!live.has(key)) remainingAnchorRef.current.delete(key);
				}
			}, [entries]);

			// 取全文（design §10.1、§10.4）：只对已展开、带摘要标识且缓存里没有的条目取一次；
			// 摘要标识与请求不一致（同 approvalId 换了动作）视为读取失败，绝不把别的文本冒充全文。
			// `not-found` 不证明终态（design §10.1）：按原因分开「无可显示文本」与「暂不可取」，
			// 并独立读取同一会话的待决集合——成功读到且不含本审批才算确证结束；读不到保持未知。
			// 未知时不保留可答按钮，待决集合确认仍可答后恢复；读取失败可点「重新读取全文」重试。
			/**
			 * 请求并核实一条卡片的完整动作文本。
			 * @param {object} entry - 待决条目（带 `commandDigest`）。
			 * @returns {void}
			 */
			const requestFullCommand = (entry) => {
				const digest = typeof entry?.commandDigest === "string" && entry.commandDigest.length > 0 ? entry.commandDigest : null;
				if (digest === null || typeof entry.approvalId !== "string" || entry.approvalId.length === 0) return;
				const stateKey = entryStateKey(entry);
				const cacheKey = `${sessionId}\u0000${digest}`;
				const issueKey = `${sessionId}\u0000${entry.approvalId}\u0000${digest}`;
				if (fullCommandByKey.has(cacheKey) || fullCommandPendingRef.current.has(issueKey)) return;
				const setIssue = (issue) => setCommandIssuesByKey((map) => new Map(map).set(issueKey, issue));
				const clearUnknown = () => setAnswerUnknownKeys((keys) => {
					if (keys.has(stateKey) !== true) return keys;
					const next = new Set(keys);
					next.delete(stateKey);
					return next;
				});
				const markUnknown = () => setAnswerUnknownKeys((keys) => new Set(keys).add(stateKey));
				/**
				 * 独立核对本次审批是否仍在同一会话的待决集合中（不暴露其他会话的申请）。
				 * @param {'read-failed' | 'unavailable'} issue - 待展示的全文问题类别。
				 * @returns {void}
				 */
				const verify = (issue) => {
					Promise.resolve()
						.then(() => props.rpcCall("approveForMe/pendingState", { sessionId }))
						.then((response) => {
							const value = response?.ok === true && response.value !== null && typeof response.value === "object" ? response.value : undefined;
							if (value === undefined || value.status === "failed" || !Array.isArray(value.entries)) {
								markUnknown();
								return;
							}
							const fresh = value.entries.find((item) => item?.approvalId === entry.approvalId);
							if (fresh === undefined) {
								setIssue("ended");
								setEndedKeys((keys) => new Set(keys).add(stateKey));
								clearUnknown();
								return;
							}
							setIssue(issue);
							// answerable=false 只由服务端投影派生，不写成持久的失效状态；
							// 同一张卡恢复可答后按钮随投影恢复，只有实际提交被拒才显示失效答复句。
							clearUnknown();
						})
						.catch(() => {
							markUnknown();
						});
				};
				fullCommandPendingRef.current.add(issueKey);
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/pendingCommand", { sessionId, approvalId: entry.approvalId }))
					.then((response) => {
						const value = response?.ok === true && response.value !== null && typeof response.value === "object" ? response.value : undefined;
						const text = typeof value?.command === "string" ? value.command : "";
						if (value?.status === "ok" && text.length > 0 && value.commandDigest === digest) {
							setFullCommandByKey((map) => new Map(map).set(cacheKey, text));
							setCommandIssuesByKey((map) => {
								if (map.has(issueKey) !== true) return map;
								const next = new Map(map);
								next.delete(issueKey);
								return next;
							});
							clearUnknown();
							return;
						}
						if (value?.status === "not-found" && value.reason === "no-command-text") {
							// 服务端确认本次动作没有可展示文本：不是读取失败，也不是结束。
							setIssue("no-text");
							clearUnknown();
							return;
						}
						const issue = value?.status === "not-found" ? "unavailable" : "read-failed";
						setIssue(issue);
						markUnknown();
						verify(issue);
					})
					.catch(() => {
						setIssue("read-failed");
						markUnknown();
						verify("read-failed");
					})
					.finally(() => {
						fullCommandPendingRef.current.delete(issueKey);
					});
			};

			// 展开态且尚无全文/问题时取一次；失败或已结束的摘要不随轮询自动重取——用户收起后再
			// 展开，或在失败提示上点「重新读取全文」才重试。
			react.useEffect(() => {
				if (typeof props.rpcCall !== "function") return;
				if (typeof sessionId !== "string" || sessionId.length === 0) return;
				for (const entry of entries) {
					if (typeof entry.commandDigest !== "string" || entry.commandDigest.length === 0) continue;
					const stateKey = entryStateKey(entry);
					if (expandedKeys.has(stateKey) !== true) continue;
					// 完整 command/program 的展开只是视觉显示，不再请求全文；否则完整的全文会被
					// 当成失败预览。
					const kind = entry.actionKind === "arguments" ? "arguments" : "command";
					const preview = typeof entry.command === "string" ? entry.command : "";
					const truncated = kind !== "arguments" && Number.isFinite(entry.commandBytes) && entry.commandBytes > utf8LengthOf(preview);
					if (kind !== "arguments" && !truncated) continue;
					const issueKey = `${sessionId}\u0000${entry.approvalId}\u0000${entry.commandDigest}`;
					if (commandIssuesByKey.has(issueKey) || fullCommandPendingRef.current.has(issueKey)) continue;
					requestFullCommand(entry);
				}
			}, [entries, expandedKeys]);

			// 命令折叠实测溢出（design §12.5）：折叠命令块按内容自然高度/宽度对预览容量实测，
			// 决定「展开」键是否出现；展开态按钮常驻不测。宽度/字体变化经 ResizeObserver 复测
			// （观察器缺失的旧环境只在 entries/expanded 变化时重测）。未挂载、零宽或无 DOM 且无
			// 测量替身时不是「已确认放得下」——按放不下处理，保留展开入口（保守方向，不锁内容）。
			react.useEffect(() => {
				const observers = [];
				/**
				 * 测单个折叠命令块是否真实溢出（1px 容差吸收亚像素取整）。
				 * @param {object} node - 折叠 pre 的 DOM 节点。
				 * @param {string} text - 命令文本（无节点时交测量替身）。
				 * @returns {boolean} 是否溢出。
				 */
				const measureOne = (node, text) => {
					if (node !== null && node !== undefined) {
						if (typeof node.scrollHeight !== "number" || typeof node.clientWidth !== "number" || node.clientWidth <= 0) return true;
						return node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1;
					}
					if (typeof props.measureCommandOverflow === "function") return props.measureCommandOverflow(text) === true;
					return true;
				};
				const next = new Set();
				for (const entry of entries) {
					if (typeof entry.command !== "string" || entry.command.length === 0) continue;
					const key = entryStateKey(entry);
					if (expandedKeys.has(key)) continue;
					const node = cmdNodes.current.get(key) ?? null;
					if (measureOne(node, entry.command) === true) next.add(key);
					if (node !== null && typeof ResizeObserver !== "undefined") {
						const observer = new ResizeObserver(() => {
							setOverflowKeys((keys) => {
								const updated = new Set(keys);
								if (measureOne(node, entry.command) === true) updated.add(key);
								else updated.delete(key);
								return updated;
							});
						});
						observer.observe(node);
						observers.push(observer);
					}
				}
				setOverflowKeys((keys) => {
					if (keys.size === next.size && [...next].every((id) => keys.has(id))) return keys;
					return next;
				});
				return () => {
					for (const observer of observers) observer.disconnect();
				};
			}, [entries, expandedKeys]);

			// 展开瞬间滚到尾（design §12.5）：新内容在底部的命令块展开后直接呈现最新输出；
			// 普通轮询不移动滚动位置（只在展开集合变化时执行）。
			react.useEffect(() => {
				if (expandedKeys.size === 0) return;
				for (const entry of entries) {
					if (typeof entry.command !== "string" || entry.command.length === 0) continue;
					const key = entryStateKey(entry);
					if (expandedKeys.has(key) !== true) continue;
					const node = cmdNodes.current.get(key);
					if (node !== null && node !== undefined && typeof node.scrollHeight === "number") {
						node.scrollTop = node.scrollHeight;
					}
				}
			}, [expandedKeys, fullCommandByKey]);

			/**
			 * 提交一次人工应答（按钮点击与键盘共用）；状态键取 entryStateKey（理由见其注释）。
			 * @param {object} entry - 待决条目。
			 * @param {'allowed-once' | 'rejected'} outcome - 人工结果。
			 * @returns {void}
			 */
			const answer = (entry, outcome) => {
				const stateKey = entryStateKey(entry);
				// 已提交中／已应答的条目不可再答；无法寻址（approvalId 空串）的条目不渲染按钮，
				// 键盘路径同样按寻址守卫（design §12.5 失败处理：不伪造可应答状态）。
				if (answeringKeys.has(stateKey) || answeredKeys.has(stateKey)) return;
				// stale（刷新失败保留旧卡）时旧快照条目不可作答（design §12.5）——按钮已随
				// stale 置灰，此处守键盘与竞态路径。
				if (stale === true) return;
				// 服务端 answerable 投影（design §12.5）：审查结束到人工接管的窗口内条目仍 unsettled
				// 但不可作答，服务端 answer() 会返回 not-answerable；本地不再派发注定无效的请求。
				if (entry.answerable === false) return;
				// 人工截止已过（人工截止单调仲裁·追加）：服务端通道同样拒绝截止后到达的答复——
				// 不派发注定无效的请求（截止前渲染的旧按钮在截止后点击同样走这里）。判定取
				// 服务端单调剩余加本页单调流逝，墙钟回拨不会把它算回可作答；旧服务端未带
				// remainingMs 时回退墙钟，点击仍由服务端单调仲裁保底。
				if (humanExpiredOf(entry)) return;
				// 已确证结束、服务端已判失效的答复与当前无法核实的审批都不接受应答
				// （requirements §6.4.4：已证结束不接受应答；未知时不保留可答按钮）。
				if (endedKeys.has(stateKey) || invalidKeys.has(stateKey) || answerUnknownKeys.has(stateKey)) return;
				if (typeof entry.approvalId !== "string" || entry.approvalId.length === 0) return;
				if (typeof props.rpcCall !== "function") return;
				const digest = typeof entry.commandDigest === "string" && entry.commandDigest.length > 0 ? entry.commandDigest : null;
				const issueKey = digest === null ? null : `${sessionId}\u0000${entry.approvalId}\u0000${digest}`;
				/**
				 * 已确证结束时把已记录的全文问题改为终态（已取得的全文仍保留，不谎称不可用）。
				 * @returns {void}
				 */
				const markCommandEnded = () => {
					if (issueKey === null) return;
					setCommandIssuesByKey((map) => {
						const issue = map.get(issueKey);
						if (issue !== "read-failed" && issue !== "unavailable") return map;
						return new Map(map).set(issueKey, "ended");
					});
				};
				setAnsweringKeys((keys) => new Set(keys).add(stateKey));
				setErrorMap((map) => {
					const next = new Map(map);
					next.delete(stateKey);
					return next;
				});
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/answerPending", { sessionId, approvalId: entry.approvalId, outcome }))
					.then((response) => {
						// 业务结果在 value 信封（bridge 在运行时缺席时返回 status:'failed'）：
						// answered＝成功兑现；no-pending＝条目已由他路结算、迟到点击或人工绝对截止已过，
						// 本次审批不再可应答（消息由「已结束」句承接）；not-answerable＝当前窗口不能作答
						// （如审查结束到人工接管的切换瞬间），显示失效答复句并停用按钮。
						const value = response?.ok === true && response.value !== null && typeof response.value === "object" ? response.value : undefined;
						const status = typeof value?.status === "string" ? value.status : "";
						if (status === "answered") {
							setAnsweredKeys((keys) => new Set(keys).add(stateKey));
						} else if (status === "no-pending") {
							setAnsweredKeys((keys) => new Set(keys).add(stateKey));
							setEndedKeys((keys) => new Set(keys).add(stateKey));
							markCommandEnded();
						} else if (status === "not-answerable") {
							setInvalidKeys((keys) => new Set(keys).add(stateKey));
						} else {
							// RPC 层失败或运行时不可用：显示可恢复的提交失败、按钮回到可重试。
							setErrorMap((map) => new Map(map).set(stateKey, t("dock.answerFailed")));
						}
					})
					.catch(() => {
						setErrorMap((map) => new Map(map).set(stateKey, t("dock.answerFailed")));
					})
					.finally(() => {
						setAnsweringKeys((keys) => {
							const next = new Set(keys);
							next.delete(stateKey);
							return next;
						});
					});
			};


			/**
			 * 键盘纪律（design §12.5，与宿主面板 ApprovalFlow 同款守卫与消费次序）：已被他人
			 * 消费、修饰键、输入类目标、Enter 落在按钮上不触发；命中本卡条目即先
			 * preventDefault＋stopPropagation（占用按键），再按住重复与组合态（含 keyCode 229）
			 * 不作答。
			 * @param {object} event - 键盘事件。
			 * @returns {void}
			 */
			const onKeyDown = (event) => {
				if (event.defaultPrevented === true) return;
				if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
				const target = event.target;
				if (target !== null && typeof target === "object") {
					const tag = typeof target.tagName === "string" ? target.tagName.toLowerCase() : "";
					const editable = target.isContentEditable === true || tag === "input" || tag === "textarea" || tag === "select";
					if (editable) return;
					if (event.key === "Enter" && (tag === "button" || (typeof target.closest === "function" && target.closest("button") !== null))) return;
				}
				if (event.key !== "Enter" && event.key !== "Escape") return;
				const card = target instanceof Object && typeof target.closest === "function" ? target.closest(".dsafm_dockcard") : null;
				if (card === null) return;
				const entryKey = card?.dataset?.entryKey;
				// 键盘按投递身份寻址（design §12.5）：entryStateKey 与 React key 同源——
				// 同 callId 的再次投递是新条目，旧卡身份不命中新投递。
				const entry = entries.find((item) => entryStateKey(item) === entryKey);
				if (entry === undefined) return;
				// 命中即消费（宿主面板同款次序：先占用按键，再作组合态与重复检查）。
				event.preventDefault();
				if (typeof event.stopPropagation === "function") event.stopPropagation();
				// stale 卡占用按键但不应答：旧快照的 approvalId 可能已被他路结算（design §12.5）。
				if (stale === true) return;
				if (event.repeat === true || event.isComposing === true || event.keyCode === 229) return;
				answer(entry, event.key === "Enter" ? "allowed-once" : "rejected");
			};

			/**
			 * 开合一条卡片的停止步骤说明（requirements §6.4.4「说明／收起说明」入口）：只改本地
			 * 显示，不派发应答、不动输入与焦点。
			 * @param {string} stateKey - entryStateKey。
			 * @returns {void}
			 */
			const toggleHelp = (stateKey) => {
				setHelpOpenKeys((keys) => {
					const next = new Set(keys);
					if (next.has(stateKey)) next.delete(stateKey);
					else next.add(stateKey);
					return next;
				});
			};

			/**
			 * 用户点「重新读取全文」时重试一次：清除读取失败／暂不可取标记并立即重发取全文请求；
			 * 已确证结束的摘要不重试。
			 * @param {object} entry - 待决条目。
			 * @returns {void}
			 */
			const retryFullCommand = (entry) => {
				const digest = typeof entry?.commandDigest === "string" && entry.commandDigest.length > 0 ? entry.commandDigest : null;
				if (digest === null) return;
				const issueKey = `${sessionId}\u0000${entry.approvalId}\u0000${digest}`;
				setCommandIssuesByKey((map) => {
					const issue = map.get(issueKey);
					if (issue !== "read-failed" && issue !== "unavailable") return map;
					const next = new Map(map);
					next.delete(issueKey);
					return next;
				});
				requestFullCommand(entry);
			};

			/**
			 * 展开／收起一条卡片的完整动作（design §10.4）：只改本地显示状态，不派发应答、不改
			 * 输入框内容、不移动焦点、不改按钮可用性。收起保留全文缓存；再次展开读取失败或
			 * 暂不可取的条目会清除问题标记，让取全文 effect 重试一次（已确证结束的不重试）。
			 * @param {object} entry - 待决条目。
			 * @param {string} stateKey - entryStateKey。
			 * @returns {void}
			 */
			const toggleExpanded = (entry, stateKey) => {
				if (endedKeys.has(stateKey)) return;
				const digest = typeof entry.commandDigest === "string" && entry.commandDigest.length > 0 ? entry.commandDigest : null;
				if (digest === null) return;
				if (expandedKeys.has(stateKey) !== true) {
					const issueKey = `${sessionId}\u0000${entry.approvalId}\u0000${digest}`;
					setCommandIssuesByKey((map) => {
						const issue = map.get(issueKey);
						if (issue !== "read-failed" && issue !== "unavailable") return map;
						const next = new Map(map);
						next.delete(issueKey);
						return next;
					});
				}
				setExpandedKeys((keys) => {
					const next = new Set(keys);
					if (next.has(stateKey)) next.delete(stateKey);
					else next.add(stateKey);
					return next;
				});
			};

			if (sessionId.length === 0) return null;
			// 首次读取失败/运行时不可用：不伪造卡片，只显示区域提示并继续按轮询重读；
			// 与刷新失败（stale 旧卡＋禁答）是两种形态，不用同一句文案。
			const pendingReasonText = pendingReason.length === 0
				? null
				: pendingReason === "runtime-unavailable"
					? t("pending.runtimeUnavailable")
					: fillLiteral(t("pending.reason"), "{v}", pendingReason);
			const unavailableNotice = jsxRuntime.jsxs("div", {
				className: "dsafm_dock_readfail",
				role: "status",
				children: [
					jsxRuntime.jsx("span", { children: t("dock.initialReadFailed") }),
					pendingReasonText === null ? null : jsxRuntime.jsx("div", { className: "dsafm_dock_notice", children: pendingReasonText }),
				],
			}, "pending-read-failed");
			// 待重启横条（ISS-702）：完整操作办法放在输入框上方全宽区，随内容自然换行；
			// 底栏只保留 composer 的 28px 短提示。重启态先返回横条，不把旧待审条目显示为可用；
			// 服务仍返回待审条目时如实说明条数与“重启前不能作答”，不静默撤下真实审批。
			const restartSignalInjected = restartNoticeSignal !== undefined && typeof restartNoticeSignal.get === "function";
			const showRestart = restartSignalInjected ? sharedRestart : restartRequired;
			const restartBanner = jsxRuntime.jsxs("div", {
				className: "dsafm_restartbar",
				role: "status",
				children: [
					jsxRuntime.jsxs("div", {
						className: "dsafm_restartbar_head",
						children: [warningIcon(), jsxRuntime.jsx("span", { children: t("restartRequired.short") })],
					}),
					jsxRuntime.jsx("p", { className: "dsafm_restartbar_text", children: t("restartRequired.service") }),
					entries.length > 0
						? jsxRuntime.jsx("p", { className: "dsafm_restartbar_text", children: t("restartRequired.pending").replace("{n}", String(entries.length)) })
						: null,
					typeof props.openSettings === "function"
						? jsxRuntime.jsx("button", {
							type: "button",
							className: "dsafm_restartbar_action",
							onClick: () => props.openSettings(),
							children: t("composer.openSettings"),
						})
						: null,
				],
			}, "restart-bar");
			// 放在 `.dsafm_dock` 内：继承该容器定义的深浅主题警示色，并沿用审批卡同一内容轴与居中；
			// 裸返回会落在变量作用域之外，深色下文字取到浅色值。
			if (showRestart) return jsxRuntime.jsx("div", { className: "dsafm_dock", children: restartBanner }, "restart-bar-wrap");
			if (everRead !== true) {
				if (stale !== true) return null;
				return unavailableNotice;
			}
			// 已成功读取过但当前无条目：正常空态返回 null；运行时不可用或刷新失败时必须显式
			// 说明不可用，不能显示成「没有待决条目」。
			if (entries.length === 0) {
				if (unavailable === true || stale === true) return unavailableNotice;
				return null;
			}

			// 设置页是否不可写（只读时）：经注入的 `settingsWritable` 现读生效配置快照；未注入按可写。
			const settingsReadonly = typeof props.settingsWritable === "function" && props.settingsWritable() !== true;

			/**
			 * 渲染单条卡片（纯渲染＋事件闭包，无钩子）。
			 * @param {object} entry - 待决条目。
			 * @returns {object} React 元素。
			 */
			const renderEntry = (entry) => {
				const stateKey = entryStateKey(entry);
				/** 可寻址的条目才渲染应答按钮（design §12.5 失败处理：无法寻址时不伪造可应答状态）。 */
				const addressable = typeof entry.approvalId === "string" && entry.approvalId.length > 0;
				/** 服务端 answerable 投影：false＝当前窗口不可作答（如审查结束到人工接管的切换瞬间，
				 * 条目仍 unsettled）；此卡只展示不渲染按钮，等轮询刷新为可答或撤回。缺字段按旧服务端兼容。 */
				const answerable = entry.answerable !== false;
				/** 人工截止已过（人工截止单调仲裁·追加）：不再渲染应答按钮（服务端通道与 gate 都按
				 * 人工超时收束）；保留卡片直到服务端结算撤回，不渲染可作答的按钮。判定优先用
				 * 服务端单调剩余（remainingMs）加本页单调流逝，墙钟回拨不会把过期卡算回可答。 */
				const expired = humanExpiredOf(entry);
				const busy = answeringKeys.has(stateKey) || answeredKeys.has(stateKey);
				// 命令全文展开（服务端预览截断或实测溢出）：与紧凑卡片的展开态是两回事。
				const expanded = expandedKeys.has(stateKey);
				// 终态、失效答复与状态未知（requirements §6.4.4）：已确证结束用终态句替换阶段行，
				// 且都不渲染可答按钮；未知时不保留可答按钮，等轮询独立确认后恢复。
				const ended = endedKeys.has(stateKey);
				const invalid = invalidKeys.has(stateKey);
				const answerUnknown = answerUnknownKeys.has(stateKey);
				const handoff = entry.state === "waiting-human";
				const status = ended
					? { text: t("dock.ended"), causeText: null, cls: "dsafm_state", remainingSeconds: null, cause: "ended", fromModel: false }
					: pendingStatusOf(t, entry, now, remainingMsOf(entry, nowMono));
				// 故障定位事实块：只按条目携带的 `limit` 事实渲染；设置页不可写时「查看设置」改写为只读说明。
				const limitBlock = renderLimitFact(t, entry.limit, {
					readonly: settingsReadonly,
					openSettings: typeof props.openSettings === "function" ? props.openSettings : undefined,
				});
				// 结构化模型结论：风险/授权作为顶部胶囊（仅模型来源），其余缺事实/续核位置保留独立行。
				const conclusionObj = entry.conclusion !== null && typeof entry.conclusion === "object" ? entry.conclusion : null;
				const pills = [];
				if (conclusionObj !== null) {
					const levelText = (group, value) => {
						const key = `level.${group}.${value}`;
						const text = t(key);
						return text === key ? value : text;
					};
					const addPill = (labelKey, group, value, source) => {
						if (typeof value !== "string" || value.length === 0 || source !== "model") return;
						pills.push(fillLiteral(fillLiteral(t("conclusion.line"), "{label}", t(labelKey)), "{value}", levelText(group, value)));
					};
					addPill("conclusion.riskLevel", "risk", conclusionObj.risk, conclusionObj.riskSource);
					addPill("conclusion.authorizationLevel", "authorization", conclusionObj.authorization, conclusionObj.authorizationSource);
				}
				const conclusionNotes = conclusionLinesOf(t, entry.conclusion, entry.reason, { skipLevels: true });
				// 完整动作文本与展开（design §10.4）：摘要标识缺席＝参数无可展示文本，不显示展开；
				// 预览被服务端按 2048 字节截断或当前宽度放不下时出现展开键。展开态用已取得的全文，
				// 收起恢复预览；未取得全文时仍显示预览，读取失败／暂不可取／终态分别成句，不冒充完整动作。
				const digest = typeof entry.commandDigest === "string" && entry.commandDigest.length > 0 ? entry.commandDigest : null;
				const previewText = typeof entry.command === "string" ? entry.command : "";
				// 动作种类（design §1）：服务端 `actionKind` 优先；旧宿主缺该字段时按工具名还原改前语义——
				// `run_code` 的载荷是程序内容，其余（含缺 toolName）按关联命令。
				const declaredActionKind = entry.actionKind === "program" || entry.actionKind === "arguments" || entry.actionKind === "none" || entry.actionKind === "command" ? entry.actionKind : null;
				const actionKind = declaredActionKind ?? (entry.toolName === "run_code" ? "program" : "command");
				const argumentsKind = actionKind === "arguments";
				const noCommandText = previewText.length === 0 && digest === null;
				const commandCacheKey = digest === null ? null : `${sessionId}\u0000${digest}`;
				const commandIssueKey = digest === null ? null : `${sessionId}\u0000${entry.approvalId}\u0000${digest}`;
				const fullCommandText = commandCacheKey !== null && fullCommandByKey.has(commandCacheKey) ? fullCommandByKey.get(commandCacheKey) : undefined;
				const storedIssue = commandIssueKey !== null && typeof fullCommandText !== "string" ? commandIssuesByKey.get(commandIssueKey) : undefined;
				const commandIssue = expanded ? storedIssue : undefined;
				const previewTruncated = !argumentsKind && digest !== null && Number.isFinite(entry.commandBytes) && entry.commandBytes > utf8LengthOf(previewText);
				// 已确证结束是终态：不再提供展开入口（已缓存的全文只读展示）；完整文本仅因当前宽度
				// 放不下时仍可展开，但不请求全文。
				const canExpand = ended !== true && digest !== null && (argumentsKind || expanded || overflowKeys.has(stateKey) || previewTruncated);
				const shownCommand = expanded && typeof fullCommandText === "string" ? fullCommandText : previewText;
				// 无文本（摘要标识缺席或服务端确认无文本）不渲染空命令块；已确证结束时问题行改为终态句。
				const noDisplayableText = noCommandText || commandIssue === "no-text";
				const fullTextShown = expanded && typeof fullCommandText === "string";
				// 只有还需要向服务端取全文时才显示读取中：完整 command/program 的展开只是显示
				// 参数预览始终可能需要取全文。
				const loadingFullText = expanded && digest !== null && fullTextShown !== true && commandIssue === undefined && (argumentsKind || previewTruncated);
				const canRetryFullText = ended !== true && (commandIssue === "read-failed" || commandIssue === "unavailable");
				// 「命令预览」只用于服务端按字节截短、手里确实只有预览的情形；当前宽度放不下属于
				// 视觉溢出，全文已完整取得，仍按动作种类标「关联命令／程序内容／操作参数」。
				const previewOnly = !argumentsKind && digest !== null && fullTextShown !== true && previewTruncated;
				const actionTypeLabel = argumentsKind || noDisplayableText
					? t("dock.action.arguments")
					: actionKind === "program"
						? t("dock.action.program")
						: t("dock.command");
				const commandLabel = previewOnly ? t("dock.commandPreview") : actionTypeLabel;
				// 卡片辅助名称的 `{action}`：工具名加调用标识（完整 `callId`）；callId 缺席时只填工具名。
				const actionCallId = typeof entry.callId === "string" && entry.callId.length > 0 ? entry.callId : "";
				const actionName = [
					typeof entry.toolName === "string" && entry.toolName.length > 0 ? entry.toolName : "",
					actionCallId,
				].filter((part) => part.length > 0).join(" · ") || t("dock.title");
				const effortSuffix = effortSuffixOf(t, entry);
				const modelText = modelTextOf(entry);
				// stale 或已结束时冻结/隐藏倒计时：截止是旧快照值，冻结显示会误导。
				const seconds = stale || ended ? null : status.remainingSeconds;
				// 失效答复／状态未知／可恢复的提交失败分别成句（requirements §6.4.4）；不互相混用。
				const errorText = invalid
					? t("dock.answerInvalid")
					: answerUnknown
						? t("dock.statusUnknown")
						: errorMap.has(stateKey)
							? errorMap.get(stateKey)
							: null;
				// 停止步骤只向实际持有该操作的用户显示：当前可答＝卡片「拒绝」，否则＝宿主取消途径。
				const canReject = addressable && answerable && !expired && !stale && !busy && !ended && !invalid && !answerUnknown;
				const stopText = canReject ? t("dock.stop.reject") : t("dock.stop.host");
				const helpOpen = helpOpenKeys.has(stateKey);
				const helpId = `dsafm_dock_help_${stateKey}`;
				const helpWord = t(helpOpen ? "help.collapse" : "help.expand");
				const helpName = `${t("dock.title")}${/[\u3400-\u9fff]/u.test(helpWord) ? "：" : ": "}${helpWord}`;
				// 升权理由按页面语言解析（design §12.5 union）：解析出的空串与理由缺席同观感。
				const reasonText = resolveEscalationReason(props.resolveLocalized, entry.escalationReason);
				const reason = reasonText !== null && reasonText.length > 0
					? reasonText
					: typeof entry.toolName === "string" && entry.toolName.length > 0
						? fillLiteral(t("dock.reasonFallback"), "{tool}", entry.toolName)
						: null;
				// 人工应答按钮（requirements §6.4.4：已证结束、已过截止、不可答、不可寻址时不渲染按钮）。
				const canAnswer = addressable && answerable && !expired && !ended && !invalid && !answerUnknown;
				const actionButtons = canAnswer
					? jsxRuntime.jsxs("div", {
						className: "dsafm_dock_actions",
						children: [
							jsxRuntime.jsx("button", {
								type: "button",
								className: "dsafm_dock_btn dsafm_dock_btn_deny",
								"aria-label": fillLiteral(t("dock.aria.reject"), "{action}", actionName),
								// stale（刷新失败保留旧卡）时禁答：旧快照条目不可作答（design §12.5）。
								disabled: busy || stale,
								onClick: () => answer(entry, "rejected"),
								children: t("dock.reject"),
							}),
							jsxRuntime.jsx("button", {
								type: "button",
								className: "dsafm_dock_btn dsafm_dock_btn_allow",
								"aria-label": fillLiteral(t("dock.aria.allowOnce"), "{action}", actionName),
								disabled: busy || stale,
								onClick: () => answer(entry, "allowed-once"),
								children: t("dock.allowOnce"),
							}),
						],
					})
					: null;
				const helpBlock = ended
					? null
					: jsxRuntime.jsxs("div", {
						className: "dsafm_dock_helpwrap",
						children: [
							jsxRuntime.jsxs("button", {
								type: "button",
								className: "dsafm_helpbtn",
								"aria-label": helpName,
								"aria-expanded": helpOpen,
								"aria-controls": helpId,
								onClick: () => toggleHelp(stateKey),
								children: [
									jsxRuntime.jsx(primitives.IconInfoOutlineRegular, { size: 12 }),
									jsxRuntime.jsx("span", { className: "dsafm_helpbtn_text", children: helpWord }),
								],
							}),
							helpOpen
								? jsxRuntime.jsx("div", { id: helpId, className: "dsafm_dock_notice", role: "region", "aria-label": helpName, children: stopText })
								: null,
						],
					});
				// 关联命令块（design §3.1–§3.3）：无文本不渲染空块；放不下或服务端截断才出展开键。
				const commandHead = jsxRuntime.jsxs("div", {
					className: "dsafm_dock_cmdhead",
					children: [
						jsxRuntime.jsx("div", { className: "dsafm_dock_cmdlabel", children: commandLabel }),
						effortSuffix.length > 0 ? jsxRuntime.jsx("span", { className: "dsafm_effort", children: effortSuffix.trim() }) : null,
						typeof entry.toolName === "string" && entry.toolName.length > 0
							? jsxRuntime.jsx("div", { className: "dsafm_dock_tool", children: entry.toolName })
							: null,
					],
				});
				const commandBlock = noDisplayableText
					? jsxRuntime.jsxs("div", {
						className: "dsafm_dock_cmdwrap",
						children: [
							jsxRuntime.jsxs("div", {
								className: "dsafm_dock_cmdhead",
								children: [
									jsxRuntime.jsx("div", { className: "dsafm_dock_cmdlabel", children: t("dock.action.arguments") }),
									typeof entry.toolName === "string" && entry.toolName.length > 0
										? jsxRuntime.jsx("div", { className: "dsafm_dock_tool", children: entry.toolName })
										: null,
								],
							}),
							jsxRuntime.jsx("div", { className: "dsafm_dock_cmdmissing", children: t("dock.commandMissing") }),
						],
					})
					: previewText.length > 0 || digest !== null
						? jsxRuntime.jsxs("div", {
							className: "dsafm_dock_cmdwrap",
							children: [
								commandHead,
								previewText.length > 0 || fullTextShown
									? jsxRuntime.jsx("pre", {
										id: `dsafm_cmd_${stateKey}`,
										tabIndex: -1,
										// 折叠节点经 ref 回调入卡级测量表（命令折叠实测溢出；ref 回调不是钩子）。
										ref: (node) => {
											if (node === null) cmdNodes.current.delete(stateKey);
											else cmdNodes.current.set(stateKey, node);
										},
										className: expanded ? "dsafm_dock_cmd dsafm_dock_cmd_open" : "dsafm_dock_cmd",
										children: shownCommand,
									})
									: null,
								canExpand
									? jsxRuntime.jsx("button", {
										type: "button",
										className: "dsafm_button",
										"aria-label": fillLiteral(t(expanded ? "dock.aria.collapse" : "dock.aria.expand"), "{action}", actionName),
										"aria-expanded": expanded === true,
										"aria-controls": `dsafm_cmd_${stateKey}`,
										onClick: () => toggleExpanded(entry, stateKey),
										children: expanded ? t("dock.collapse") : t("dock.expand"),
									})
									: null,
								loadingFullText
									? jsxRuntime.jsx("div", { className: "dsafm_dock_cmdissue", children: t("dock.commandLoading") })
									: commandIssue === "ended"
										? jsxRuntime.jsx("div", { className: "dsafm_dock_cmdissue dsafm_dock_cmdissue_ended", children: t("dock.commandEnded") })
										: commandIssue === "read-failed"
											? jsxRuntime.jsx("div", { className: "dsafm_dock_cmdissue", children: t(argumentsKind ? "dock.commandUnavailable" : "dock.commandReadFailed") })
											: commandIssue === "unavailable"
												? jsxRuntime.jsx("div", { className: "dsafm_dock_cmdissue", children: t("dock.commandUnavailable") })
												: null,
								canRetryFullText
									? jsxRuntime.jsx("button", {
										type: "button",
										className: "dsafm_button",
										onClick: () => retryFullCommand(entry),
										children: t("dock.reloadFull"),
									})
									: null,
							],
						})
						: null;
				// 工具另设执行目录（ISS-664、ISS-701）：与会话目录不同时在操作参数旁单独显示，避免相对路径看错目标。
				const actionCwd = typeof entry.cwd === "string" && entry.cwd.length > 0 && entry.cwdKnown !== false
					&& (typeof entry.sessionCwd !== "string" || entry.sessionCwd.length === 0 || entry.sessionCwd !== entry.cwd)
					? entry.cwd : null;
				const actionCwdBlock = actionCwd === null
					? null
					: jsxRuntime.jsxs("div", {
						className: "dsafm_action_cwd",
						children: [
							jsxRuntime.jsx("span", { className: "dsafm_kv_key", children: t("dock.executionDir") }),
							jsxRuntime.jsx("code", { children: actionCwd }),
						],
					});
				const pillsBlock = pills.length === 0
					? null
					: jsxRuntime.jsx("div", {
						className: "dsafm_pills",
						children: pills.map((pill, index) => jsxRuntime.jsx("span", { className: "dsafm_pill", children: pill }, String(index))),
					});
				const conclusionNoteBlock = conclusionNotes.length === 0
					? null
					: jsxRuntime.jsx("div", {
						className: "dsafm_conclusion",
						role: "note",
						children: conclusionNotes.map((line, index) =>
							jsxRuntime.jsx("p", { className: "dsafm_conclusion_line", children: line }, String(index)),
						),
					});
				const cardAttrs = {
					tabIndex: -1,
					"aria-label": fillLiteral(t("dock.aria.card"), "{action}", actionName),
					"data-entry-key": stateKey,
					"data-call-id": entry.callId,
					onKeyDown,
				};
				if (handoff) {
					// 黄色警示卡（design §3.1）：顶栏状态＋剩余秒数；顶部显眼位置给未放行原因。
					const reasonTitleBase = status.fromModel && modelText !== null
						? fillLiteral(t("cardline.handoffReasonTitle"), "{model}", `${modelText}${effortSuffix}`)
						: t("cardline.handoffReasonTitle.noModel");
					const reasonTitle = `${reasonTitleBase}${/[\u3400-\u9fff]/u.test(reasonTitleBase) ? "：" : ": "}`;
					const canShowFooter = canAnswer;
					return jsxRuntime.jsxs("div", {
						...cardAttrs,
						className: "dsafm_dockcard dsafm_dockcard_handoff",
						children: [
							jsxRuntime.jsxs("div", {
								className: "dsafm_dock_strip",
								children: [
									jsxRuntime.jsx("span", { className: "dsafm_dot dsafm_dot_warn", "aria-hidden": "true" }),
									jsxRuntime.jsx("span", { className: "dsafm_handoff_line", children: status.text }),
									seconds === null ? null : jsxRuntime.jsx("span", { className: "dsafm_handoff_remaining", children: fillLiteral(t("cardline.handoffRemaining"), "{n}", String(seconds)) }),
								],
							}),
							jsxRuntime.jsxs("div", {
								className: "dsafm_dock_scroll",
								children: [
									jsxRuntime.jsxs("div", {
										className: "dsafm_handoff_reason",
										children: [
											jsxRuntime.jsx("strong", { className: "dsafm_handoff_reason_title", children: reasonTitle }),
											status.causeText === null ? null : jsxRuntime.jsx("p", { className: "dsafm_handoff_cause", children: status.causeText }),
											pillsBlock,
											conclusionNoteBlock,
										],
									}),
									reason === null ? null : jsxRuntime.jsxs("div", {
										className: "dsafm_dock_reason",
										children: [
											jsxRuntime.jsx("span", { className: "dsafm_dock_reasonlabel", children: `${t("dock.action.reason")}${/[\u3400-\u9fff]/u.test(t("dock.action.reason")) ? "：" : ": "}` }),
											reason,
										],
									}),
									commandBlock,
									actionCwdBlock,
									limitBlock,
									helpBlock,
									errorText === null ? null : jsxRuntime.jsx("div", { className: "dsafm_dock_err", children: errorText }),
								],
							}),
							canShowFooter
								? jsxRuntime.jsxs("div", {
									className: "dsafm_dock_footer",
									children: [
										jsxRuntime.jsx("span", { className: "dsafm_handoff_timeout", children: t("cardline.handoffTimeout") }),
										actionButtons,
									],
								})
								: null,
						],
					}, stateKey);
				}
				// 中性简洁状态条（design §3.1–§3.2）：审查中/排队中不制造假警报；可一键原地展开抢答。
				const bodyOpen = bodyOpenKeys.has(stateKey) ? bodyOpenKeys.get(stateKey) === true : cardStyleDefaultExpanded;
				const queued = entry.stage === "queued";
				return jsxRuntime.jsxs("div", {
					...cardAttrs,
					role: "group",
					className: "dsafm_dockcard_compact",
					children: [
						jsxRuntime.jsxs("div", {
							className: "dsafm_compact_bar",
							children: [
								jsxRuntime.jsx("span", { className: queued ? "dsafm_dot" : "dsafm_dot dsafm_dot_pulse", "aria-hidden": "true" }),
								jsxRuntime.jsx("span", {
									className: "dsafm_compact_status",
									title: status.text,
									children: typeof status.compactModel === "string" && status.compactModel.length > 0 && typeof status.compactRemaining === "string"
										? jsxRuntime.jsxs(react.Fragment, {
											children: [
												jsxRuntime.jsx("span", { className: "dsafm_compact_prefix", children: t("cardline.reviewing.prefix") }, "prefix"),
												jsxRuntime.jsx("span", { className: "dsafm_compact_sep", children: "·" }, "sep1"),
												jsxRuntime.jsx("span", { className: "dsafm_compact_model", children: status.compactModel }, "model"),
												jsxRuntime.jsx("span", { className: "dsafm_compact_sep", children: "·" }, "sep2"),
												jsxRuntime.jsx("span", { className: "dsafm_compact_remaining", children: status.compactRemaining }, "remaining"),
											],
										})
										: jsxRuntime.jsx("span", { className: "dsafm_compact_text", children: status.text }, "text"),
								}),
								ended
									? null
									: jsxRuntime.jsx("button", {
										type: "button",
										className: "dsafm_takeoverbtn",
										"aria-expanded": bodyOpen === true,
										onClick: () => setBodyOpenKeys((map) => {
											const next = new Map(map);
											next.set(stateKey, bodyOpen !== true);
											return next;
										}),
										children: bodyOpen ? t("dock.takeoverCollapse") : t("dock.takeover"),
									}),
							],
						}),
						previewText.length > 0
							? jsxRuntime.jsx("div", { className: "dsafm_compact_summary", title: previewText, children: previewText })
							: null,
						bodyOpen
							? jsxRuntime.jsxs("div", {
								className: "dsafm_compact_body",
								children: [
									commandBlock,
									actionCwdBlock,
									pillsBlock,
									conclusionNoteBlock,
									limitBlock,
									jsxRuntime.jsx("p", { className: "dsafm_takeover_hint", children: t("dock.takeoverHint") }),
									helpBlock,
									errorText === null ? null : jsxRuntime.jsx("div", { className: "dsafm_dock_err", children: errorText }),
									actionButtons,
								],
							})
							: null,
					],
				}, stateKey);
			};

			return jsxRuntime.jsxs("div", {
				className: "dsafm_dock",
				children: [
					stale ? jsxRuntime.jsx("div", { className: "dsafm_dock_stale", children: t("dock.refreshFailed") }) : null,
					...entries.map((entry) => renderEntry(entry)),
				],
			});
		}

		/**
		 * 会话视图「审查记录」（design §8.5 呈现层第一落点）：本会话已保存的自动审批记录（不再按旧条数窗口限制；已按轮转规则删除的除外）+ 单次详情 + 每轮耗时对照。按需分页与长内容分段属后续工作。
		 *
		 * 列表走 `approveForMe/traceRecords`（只回摘要字段），点开一条再按需拉 `approveForMe/traceRecord` 全文；
		 * X（工具调用在记录表里的总时长）从标准 prop `useTrajectory` 取、按 `callId` 匹配工具行
		 * （匹配不上只显示 Z 并标注「未匹配到工具行」，整段 try/catch 承接，绝不猜 X）。
		 * 会话 id 为空时只显示「请先打开一个会话」，不渲染内容。
		 * @param {object} props - 注入的 `rpcCall`/`sessionIdOf`/`subscribeSessions`、标准 props（`t`/`useTrajectory`）
		 *   与 owner props（`viewRequest`/`completeViewRequest`）。
		 * @returns {object} React 元素。
		 */
		function ReviewView(props) {
			// 槽位注入的 useNsT 优先（强制语言档）；旧宿主/直调测试没传时退回宿主 t（auto 行为）。
			const { t: hostT, useNsT, sessionIdOf, subscribeSessions } = props;
			const t =
				typeof useNsT === "function"
					? useNsT(hostT)
					: typeof hostT === "function"
						? hostT
						: (key) => key;
			const [sessionId, setSessionId] = react.useState(() => sessionIdOf?.(props.sessionId) ?? "");
			const [records, setRecords] = react.useState(null);
			const [error, setError] = react.useState("");
			// 列表刷新失败但保留了上次成功内容：必须明确标旧（requirements §7.3:788），
			// 不能只显示「读取失败」而让旧列表看起来仍是当前结果；恢复刷新即清除。
			const [listStale, setListStale] = react.useState(false);
			// 列表读取状态（design §8.6）：服务端 status 为 ok/partial/failed。failed 不得显示成
			// 「没有记录」；partial 必须标注不完整；hasUnpersisted 表示会话内有记录尚未落盘。
			const [listStatus, setListStatus] = react.useState("");
		// 列表读取完整度：`readState` 为 complete/partial/unreadable；旧服务端缺省为空串，按 status 推导。
		const [listReadState, setListReadState] = react.useState("");
			const [hasUnpersisted, setHasUnpersisted] = react.useState(false);
			const [openId, setOpenId] = react.useState("");
			// 筛选与三层详情的客户端本地状态（design §4.1/§4.3/§4.6）：切换筛选不重新请求。
			const [filter, setFilter] = react.useState("all");
			const [drawerKey, setDrawerKey] = react.useState("");
			const [copiedKey, setCopiedKey] = react.useState("");
			const [commandOpenKeys, setCommandOpenKeys] = react.useState(() => new Set());
			const [detail, setDetail] = react.useState(null);
			// 详情状态：loading 拉取中、missing 明确无记录、error 失败可重试、ready 已就绪；
			// stale＝本次读取失败但保留上一次成功内容（审查视图读取状态「标记保留的旧结果」）；空串＝尚未展开。
			const [detailStatus, setDetailStatus] = react.useState("");
			// 详情结果的顶层读取状态与降级码（status/reason/degraded）：详情读取失败或部分可读
			// 由服务端在这一层报告，不能到 record 里找。
			const [detailRead, setDetailRead] = react.useState({ status: "", reason: "", degraded: "" });
			// 重试计数：清详情键守卫并变化计数触发效果重拉。
			const [detailRetry, setDetailRetry] = react.useState(0);
			// 详情镜像与键迹（审查视图读取状态）：detailRef 让失败路径能判断「是否有旧内容可保留」；
			// lastDetailKeyRef 区分换行（清空详情）与同键重试（保留旧内容直到新结果到达）。
			const detailRef = react.useRef(null);
			const lastDetailKeyRef = react.useRef("");
			// 分页详情的长字段描述符与逐字段续读状态；切换记录/重取详情时按代次撤销旧续读请求。
			const [detailFields, setDetailFields] = react.useState([]);
			const [fieldViews, setFieldViews] = react.useState({});
			const detailFieldsRef = react.useRef([]);
			const fieldViewsRef = react.useRef({});
			const fieldGenRef = react.useRef(0);
			const openIdRef = react.useRef(openId);
			openIdRef.current = openId;
			detailFieldsRef.current = detailFields;
			fieldViewsRef.current = fieldViews;
			const setFieldView = (field, next) => {
				const updated = { ...fieldViewsRef.current, [field]: next };
				fieldViewsRef.current = updated;
				setFieldViews(updated);
			};
			const resetFieldViews = () => {
				detailFieldsRef.current = [];
				setDetailFields([]);
				fieldViewsRef.current = {};
				setFieldViews({});
				fieldGenRef.current += 1;
			};
			const detailFieldsFrom = (value) => (Array.isArray(value?.fields) ? value.fields : [])
				.filter((item) => item !== null && typeof item === "object" && typeof item.field === "string" && item.field.length > 0 && typeof item.version === "string")
				.map((item) => ({
					field: item.field,
					version: item.version,
					totalChars: Number.isFinite(item.totalChars) ? item.totalChars : null,
					previewChars: Number.isSafeInteger(item.previewChars) && item.previewChars >= 0 ? item.previewChars : 0,
					savedPart: item.savedPart === true,
					unknownComplete: item.unknownComplete === true,
				}));
			const applyDetailFields = (value) => {
				const fields = detailFieldsFrom(value);
				fieldGenRef.current += 1;
				detailFieldsRef.current = fields;
				setDetailFields(fields);
				fieldViewsRef.current = {};
				setFieldViews({});
			};			const [viewOff, setViewOff] = react.useState(false);
			// 分页只在服务端给出分页元数据时启用；旧服务端/旧桩返回完整数组，继续按已知总数显示。
			const [pageMode, setPageMode] = react.useState(false);
			const [pageHasMore, setPageHasMore] = react.useState(false);
			const [pageCursor, setPageCursor] = react.useState(null);
			const [totalKnown, setTotalKnown] = react.useState(false);
			const [earliestReached, setEarliestReached] = react.useState(false);
			const [earlierLoading, setEarlierLoading] = react.useState(false);
			const [earlierFailed, setEarlierFailed] = react.useState(false);
			const viewOffRef = react.useRef(false);
			const pageModeRef = react.useRef(false);
			const pageHasMoreRef = react.useRef(false);
			const pageCursorRef = react.useRef(null);
			const totalKnownRef = react.useRef(false);
			const earliestRef = react.useRef(false);
			const earlierLoadingRef = react.useRef(false);
			pageModeRef.current = pageMode;
			pageHasMoreRef.current = pageHasMore;
			pageCursorRef.current = pageCursor;
			totalKnownRef.current = totalKnown;
			earliestRef.current = earliestReached;
			earlierLoadingRef.current = earlierLoading;
			// 会话键守卫：同一会话只做一次「重置 + 首拉」（效果对 sessionId 幂等，避免重渲染把已展开行冲掉）。
			const loadedRef = react.useRef("");
			// 详情键守卫：同一 (会话, reviewId) 只拉一次，关闭行时清空缓存；detailGenRef 记请求
			// 代次——键每次变化（关行／换行／换会话／重试）都递增，旧代的迟到响应按代次作废。
			const detailKeyRef = react.useRef("");
			const detailGenRef = react.useRef(0);
			// 列表镜像：失败路径据此判断「是否有上次成功内容可保留并标旧」——闭包里的 records
			// 是渲染时快照，异步应答应用时以 ref 的最新值为准。
			const recordsRef = react.useRef(null);
			recordsRef.current = records;
			// 列表请求代次（列表竞态守卫）：每次刷新取单调代次，只有不早于「已应用结论」的应答
			// 才生效——新成功优先，迟到的旧成功不得覆盖新成功；已应用新成功后，旧失败同样不得
			// 把列表改回错误/标旧态。失败仍按最新一轮保留旧列表并标旧（见 refresh）。
			const listGenRef = react.useRef(0);
			const listAppliedRef = react.useRef({ epoch: -1, gen: 0 });
			// 会话访问代次（会话重进守卫）：A→B→A 回到同一会话 id 不是同一次访问——旧访问
			// 发起、尚未返回的列表/详情应答不得落入新访问（仅比较当前 id 与已应用代次会把
			// 旧 A 的迟到结果当成新 A 的结果）。渲染期按 id 变化抬升，请求发起时捕获 epoch，
			// 生效前要求仍相等；列表代次键同时含 epoch，旧 epoch 的一律丢弃。
			const accessEpochRef = react.useRef(0);
			const accessSessionRef = react.useRef(sessionId);
			if (accessSessionRef.current !== sessionId) {
				accessSessionRef.current = sessionId;
				accessEpochRef.current += 1;
			}

			// 会话 id：与 composer 下拉同一条通道——标准 `sessionId` prop 在本构建可能为空，从 sessions 快照取。
			react.useEffect(() => {
				const update = () => setSessionId(sessionIdOf?.(props.sessionId) ?? "");
				update();
				const stop = subscribeSessions?.(update);
				const timer = setTimeout(update, 400);
				return () => {
					clearTimeout(timer);
					if (typeof stop === "function") stop();
				};
			}, []);

			/**
			 * 拉一次列表；失败保留旧列表并提示。会话与访问代次守卫（竞态类）：换会话或
			 * A→B→A 重进后，旧访问的在途响应——成功与失败一样——不得覆盖新访问的列表状态
			 *（详情路径 detailGenRef 同范式）。列表请求另带逐请求代次（列表竞态）：
			 * 晚到的旧成功不得覆盖较新的成功，已应用新成功之后到达的旧失败也不得清掉列表或
			 * 改回错误态；最新一轮失败照旧保留旧列表并标旧。
			 * @returns {void}
			 */
			const recordKeyOf = (record) => {
				if (typeof record?.approvalId === "string" && record.approvalId.length > 0) return `a:${record.approvalId}`;
				return "x:" + JSON.stringify(record ?? null);
			};
			const dedupeByKey = (list) => {
				const map = new Map();
				for (const record of Array.isArray(list) ? list : []) {
					const key = recordKeyOf(record);
					if (!map.has(key)) map.set(key, record);
				}
				return [...map.values()];
			};
			const refresh = () => {
				if (typeof sessionId !== "string" || sessionId.length === 0) return;
				if (typeof props.rpcCall !== "function") return;
				if (viewOffRef.current === true) return;
				const requestSession = sessionId;
				const requestEpoch = accessEpochRef.current;
				const requestGen = listGenRef.current + 1;
				listGenRef.current = requestGen;
				const SKIP = { skip: true };
				const FAIL = { fail: true };
				/** 本次应答是否仍可应用：会话与访问代次未变，且没有更新的结论已应用
				 *（旧成功/旧失败一律丢弃；A→B→A 后旧 A 的应答即使 id 相同也丢弃）。 */
				const claim = () => {
					if (requestSession !== sessionRefOf.current) return false;
					if (requestEpoch !== accessEpochRef.current) return false;
					const applied = listAppliedRef.current;
					if (applied.epoch === requestEpoch && requestGen <= applied.gen) return false;
					listAppliedRef.current = { epoch: requestEpoch, gen: requestGen };
					return true;
				};
				const failList = () => {
					if (claim() !== true) return;
					if (recordsRef.current !== null) {
						// 合法失败信封与 Promise 拒绝同观：已有上次成功内容时在列表栏提示失败并标旧
						//（数据可能已过期）；没有旧内容时进入失败空态，由同一失败句显示一次，不重复。
						setError(t("view.readFailedEmpty"));
						setListStale(true);
					} else {
						setError("");
						setListStatus("failed");
						setRecords([]);
					}
				};
				// 先核显示开关再读历史：视图关闭时（刷新/重连/重进保留页签）不得为显示去读记录。
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/getState", { sessionId }))
					.then((stateResponse) => {
						if (requestSession !== sessionRefOf.current || requestEpoch !== accessEpochRef.current) return SKIP;
						if (stateResponse?.ok === true && stateResponse.value?.trace?.ownView === false) {
							viewOffRef.current = true;
							setViewOff(true);
							return SKIP;
						}
						if (stateResponse?.ok !== true) return FAIL;
						return Promise.resolve().then(() => props.rpcCall("approveForMe/traceRecords", { sessionId }));
					})
					.then((response) => {
						if (response === SKIP) return;
						if (response === FAIL) {
							failList();
							return;
						}
						if (claim() !== true) return; // 过期响应：换会话或已有更新的结论生效，不更新。
						if (viewOffRef.current === true) return; // 请求在途时显示已关闭：丢弃回报，不为关闭视图回填历史。
						if (response?.ok !== true) {
							if (recordsRef.current !== null) {
								setError(t("view.readFailedEmpty"));
								setListStale(true);
							} else {
								setError("");
								setListStatus("failed");
								setRecords([]);
							}
							return;
						}
						const value = response.value ?? {};
						// 服务端真实形状（design §8.6）：status ok/partial/failed + records +
						// hasUnpersisted；failed 是明确的读取失败，不能显示成空列表——有上次成功内容时
						// 保留并标旧（列表刷新失败保留旧内容），没有旧内容时才显示空态与失败原因。
						// `readState='partial'`（有损坏行或末行不全）与 `status='partial'` 同样标注只读到部分内容。
						const status = value.status === "partial" || value.readState === "partial" ? "partial" : value.status === "failed" ? "failed" : "ok";
						if (status === "failed") {
							setListStatus("failed");
							// 无上次成功内容时落到空分支显示明确读取失败（不显示 0 条/空列表）；
							// 有旧内容时保留旧列表并标旧，两者都不把 failed 当空成功。
							if (recordsRef.current !== null) {
								setError(t("view.readFailedEmpty"));
								setListStale(true);
							} else {
								setError("");
								setRecords([]);
							}
							return;
						}
						const incoming = Array.isArray(value.records) ? dedupeByKey(value.records) : [];
						const pagedResponse = Object.prototype.hasOwnProperty.call(value, "hasMore") || Object.prototype.hasOwnProperty.call(value, "cursor");
						if (pagedResponse !== true) {
							// 旧服务端/旧桩返回完整记录数组：总数已知，按原样展示。
							const next = dedupeByKey(incoming);
							recordsRef.current = next;
							setRecords(next);
							pageModeRef.current = false;
							setPageMode(false);
							pageHasMoreRef.current = false;
							setPageHasMore(false);
							pageCursorRef.current = null;
							setPageCursor(null);
							totalKnownRef.current = true;
							setTotalKnown(true);
							earliestRef.current = false;
							setEarliestReached(false);
							setEarlierFailed(false);
						} else if (recordsRef.current === null || pageModeRef.current !== true) {
							// 首次按页读取：只保存这一页与它的冻结快照游标。
							const next = dedupeByKey(incoming);
							recordsRef.current = next;
							setRecords(next);
							pageModeRef.current = true;
							setPageMode(true);
							const more = value.hasMore === true && typeof value.cursor === "string" && value.cursor.length > 0;
							const known = value.hasMore !== true;
							pageHasMoreRef.current = more;
							setPageHasMore(more);
							pageCursorRef.current = typeof value.cursor === "string" && value.cursor.length > 0 ? value.cursor : null;
							setPageCursor(pageCursorRef.current);
							totalKnownRef.current = known;
							setTotalKnown(known);
							earliestRef.current = value.hasMore === false;
							setEarliestReached(earliestRef.current);
							setEarlierFailed(false);
						} else {
							// 已有已加载页：新写入只并入顶部；旧页与旧快照游标保持不动，避免漏读、
							// 重复或旧页位置漂移。已加载的旧记录保留原位置，重复键只更新字段。
							const existing = recordsRef.current;
							const freshByKey = new Map();
							for (const record of incoming) freshByKey.set(recordKeyOf(record), record);
							const existingKeys = new Set(existing.map(recordKeyOf));
							const merged = existing.map((record) => freshByKey.get(recordKeyOf(record)) ?? record);
							for (const record of incoming) {
								const key = recordKeyOf(record);
								if (existingKeys.has(key)) continue;
								existingKeys.add(key);
								merged.push(record);
							}
							recordsRef.current = merged;
							setRecords(merged);
							const overlap = incoming.some((record) => existing.some((old) => recordKeyOf(old) === recordKeyOf(record)));
							const oldHasMore = pageHasMoreRef.current === true;
							if (oldHasMore) {
								// 旧快照还有更早页未读：原游标继续负责更早页。
								setEarlierFailed(false);
							} else if (overlap || value.hasMore !== true) {
								// 顶页与已加载内容重叠或已是完整快照：全部可见，不提供假翻页。
								pageHasMoreRef.current = false;
								setPageHasMore(false);
								pageCursorRef.current = null;
								setPageCursor(null);
								totalKnownRef.current = true;
								setTotalKnown(true);
								earliestRef.current = value.hasMore !== true ? true : earliestRef.current;
								setEarliestReached(earliestRef.current);
								setEarlierFailed(false);
							} else {
								// 旧页本已读到最早，但顶页全为新记录且服务端仍报有更早页：可能存在顶页与
								// 旧内容之间的新记录，接受新快照游标按需继续，由同一标识去重。
								const more = typeof value.cursor === "string" && value.cursor.length > 0;
								pageHasMoreRef.current = more;
								setPageHasMore(more);
								pageCursorRef.current = more ? value.cursor : null;
								setPageCursor(pageCursorRef.current);
								totalKnownRef.current = !more;
								setTotalKnown(!more);
								earliestRef.current = !more;
								setEarliestReached(!more);
								setEarlierFailed(false);
							}
						}
						setListStatus(status);
						setListReadState(["complete", "partial", "unreadable"].includes(value.readState) ? value.readState : "");
						setHasUnpersisted(value.hasUnpersisted === true);
						setError("");
						setListStale(false);
					})
					.catch(() => {
						failList();
					});
			};
			// 读取更早的一页：只带服务端快照游标，不重取全历史；失败保留已显示内容并可重试同一游标。
			const loadEarlier = () => {
				if (typeof sessionId !== "string" || sessionId.length === 0) return;
				if (typeof props.rpcCall !== "function") return;
				if (viewOffRef.current === true) return;
				if (earlierLoadingRef.current === true) return;
				const cursor = pageCursorRef.current;
				if (pageHasMoreRef.current !== true || typeof cursor !== "string" || cursor.length === 0) return;
				const requestSession = sessionId;
				const requestEpoch = accessEpochRef.current;
				earlierLoadingRef.current = true;
				setEarlierLoading(true);
				setEarlierFailed(false);
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/traceRecords", { sessionId, cursor }))
					.then((response) => {
						if (requestSession !== sessionRefOf.current || requestEpoch !== accessEpochRef.current) return;
						if (viewOffRef.current === true) {
							earlierLoadingRef.current = false;
							setEarlierLoading(false);
							return;
						}
						if (response?.ok !== true) {
							earlierLoadingRef.current = false;
							setEarlierLoading(false);
							setEarlierFailed(true);
							return;
						}
						const value = response.value;
						if (value === null || typeof value !== "object" || value.status === "failed" || value.readState === "unreadable") {
							earlierLoadingRef.current = false;
							setEarlierLoading(false);
							setEarlierFailed(true);
							return;
						}
						const incoming = dedupeByKey(Array.isArray(value.records) ? value.records : []);
						const existing = recordsRef.current ?? [];
						const existingKeys = new Set(existing.map(recordKeyOf));
						const older = [];
						for (const record of incoming) {
							const key = recordKeyOf(record);
							if (existingKeys.has(key)) continue;
							existingKeys.add(key);
							older.push(record);
						}
						const next = [...older, ...existing];
						recordsRef.current = next;
						setRecords(next);
						const more = value.hasMore === true && typeof value.cursor === "string" && value.cursor.length > 0;
						pageHasMoreRef.current = more;
						setPageHasMore(more);
						pageCursorRef.current = more ? value.cursor : null;
						setPageCursor(pageCursorRef.current);
						const known = value.hasMore !== true;
						totalKnownRef.current = known;
						setTotalKnown(known);
						earliestRef.current = known;
						setEarliestReached(known);
						earlierLoadingRef.current = false;
						setEarlierLoading(false);
						setEarlierFailed(false);
						setHasUnpersisted((old) => old === true || value.hasUnpersisted === true);
						setListStatus((old) => (old === "partial" || value.status === "partial" || value.readState === "partial" ? "partial" : "ok"));
						setListReadState((old) => (old === "partial" || value.readState === "partial" ? "partial" : old === "unreadable" ? "unreadable" : ["complete", "partial", "unreadable"].includes(value.readState) ? value.readState : ""));
					})
					.catch(() => {
						if (requestSession !== sessionRefOf.current || requestEpoch !== accessEpochRef.current || viewOffRef.current === true) {
							earlierLoadingRef.current = false;
							setEarlierLoading(false);
							return;
						}
						earlierLoadingRef.current = false;
						setEarlierLoading(false);
						setEarlierFailed(true);
					});
			};
			// 会话最新值 ref（列表代次守卫）：then/catch 闭包持请求时快照，与最新会话比对拦迟到响应。
			const sessionRefOf = react.useRef(sessionId);
			sessionRefOf.current = sessionId;

			// 换会话即重置并首拉；顺带读一次 `ownView` 档（关了就只显示说明行）；10 s 回退轮询让新记录露出来。
			react.useEffect(() => {
				if (typeof sessionId !== "string" || sessionId.length === 0) {
					loadedRef.current = "";
					return undefined;
				}
				if (typeof props.rpcCall !== "function") return undefined;
				if (loadedRef.current === sessionId) return undefined;
				loadedRef.current = sessionId;
				setRecords(null);
				setError("");
				setListStale(false);
				setListStatus("");
				setListReadState("");
				setHasUnpersisted(false);
				setOpenId("");
				setDetail(null);
				setDetailStatus("");
				setDetailRead({ status: "", reason: "", degraded: "", readState: "", damagedLines: null, tornLastLine: false, missing: [] });
				// 关闭态/刷新/重进保留页签都不为显示读取历史：refresh 先核显示开关；关闭后轮询也不再读取。
				viewOffRef.current = false;
				setViewOff(false);
				pageModeRef.current = false;
				setPageMode(false);
				pageHasMoreRef.current = false;
				setPageHasMore(false);
				pageCursorRef.current = null;
				setPageCursor(null);
				totalKnownRef.current = false;
				setTotalKnown(false);
				earliestRef.current = false;
				setEarliestReached(false);
				earlierLoadingRef.current = false;
				setEarlierLoading(false);
				setEarlierFailed(false);
				refresh();
				const poll = setInterval(() => {
					if (viewOffRef.current !== true) refresh();
				}, 10000);
				return () => clearInterval(poll);
			}, [sessionId]);

			// 点开一条时按需拉详情（全文只有 `capture=full` 才有，缺段由渲染层说明）。详情状态绑定
			// 当前会话、条目与请求代次：换行、关行、换会话或重试都开启新代次，旧代仍在途的响应——
			// 成功与失败一样——不得更新当前详情，防止先点 A 再点 B 时 A 的迟到结果盖到 B 的行上。
			react.useEffect(() => {
				const key = typeof openId === "string" && openId.length > 0 ? `${sessionId} ${openId}` : "";
				if (detailKeyRef.current === key) return undefined;
				detailKeyRef.current = key;
				const generation = detailGenRef.current + 1;
				detailGenRef.current = generation;
				fieldGenRef.current += 1;
				// 详情同样属于本次访问：A→B→A 后旧 A 的迟到详情不得回填到新访问的同一行。
				const requestEpoch = accessEpochRef.current;
				const isCurrent = () => detailGenRef.current === generation && accessEpochRef.current === requestEpoch;
				if (key === "" || typeof props.rpcCall !== "function" || viewOffRef.current === true) {					setDetail(null);
					detailRef.current = null;
					setDetailStatus("");
					setDetailRead({ status: "", reason: "", degraded: "", readState: "", damagedLines: null, tornLastLine: false, missing: [] });
					resetFieldViews();
					return undefined;
				}
				// 换行（或首次展开）清空旧详情；同键重试保留旧内容——失败时以 stale 形态标注保留
				//（审查视图读取状态「详情刷新可丢掉上一次可用内容」），新结果到达才覆盖。
				if (lastDetailKeyRef.current !== key) {
					setDetail(null);
					detailRef.current = null;
					resetFieldViews();
				}
				lastDetailKeyRef.current = key;
				setDetailStatus("loading");
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/traceRecord", { sessionId, approvalId: openId }))
					.then((response) => {
						if (isCurrent() !== true || viewOffRef.current === true) return; // 过期或显示已关闭：不把历史回填到关闭视图。
						if (response?.ok !== true) {
							// 失败信封：有旧内容时保留并标 stale（审查视图读取状态标记保留的旧结果），否则错误态给重试。
							if (detailRef.current !== null) {
								setDetailStatus("stale");
								return;
							}
							setDetailStatus("error");
							return;
						}
						const value = response.value ?? {};
						const record = value.record ?? null;
						// 读取完整度三态：`readState`／`damagedLines`／`tornLastLine`／`missing` 由服务端在
						// 结果层给出，详情按它选「未记录最终审批结果」还是「无法确认」并标注部分可读；旧服务端缺省。
						setDetailRead({
							status: typeof value.status === "string" ? value.status : "",
							reason: typeof value.reason === "string" ? value.reason : "",
							degraded: typeof value.degraded === "string" ? value.degraded : "",
							readState: typeof value.readState === "string" ? value.readState : "",
							damagedLines: typeof value.damagedLines === "number" ? value.damagedLines : null,
							tornLastLine: value.tornLastLine === true,
							missing: Array.isArray(value.missing) ? value.missing : [],
						});
						// 结构化读取状态（design B §4）：区分确认缺失（not-found）与读取失败（failed）；
						// partial＝读到实际内容但完整性不可证（record 可为 null——目标未见但文件部分损坏，
						// 不凭部分读取确认缺失）。旧后端无 status 字段时按旧形态回落（record null＝missing）。
						if (typeof value.status === "string") {
							if (value.status === "failed") {
								if (value.permissionDenied === true || value.reason === "not-authorized") {
									setDetail(null);
									detailRef.current = null;
									setDetailStatus("no-permission");
									resetFieldViews();
									return;
								}
								if (detailRef.current !== null) {
									setDetailStatus("stale");
									return;
								}
								setDetail(null);
								detailRef.current = null;
								setDetailStatus("error");
								resetFieldViews();
								return;
							}
							if (value.status === "not-found") {
								setDetail(null);
								detailRef.current = null;
								setDetailStatus("missing");
								resetFieldViews();
								return;
							}
							// ok / partial：record 在场即展示（partial 附带不完整标注由渲染层处理）。
							setDetail(record);
							detailRef.current = record;
							if (record !== null && typeof record === "object") applyDetailFields(value);
							else resetFieldViews();
							setDetailStatus(record === null ? "unconfirmed" : value.status === "partial" ? "partial" : "ready");
							return;
						}
						setDetail(record);
						detailRef.current = record;
						if (record !== null && typeof record === "object") applyDetailFields(value);
						else resetFieldViews();
						setDetailStatus(record === null ? "missing" : "ready");
					})
					.catch(() => {
						if (isCurrent() !== true || viewOffRef.current === true) return; // 过期错误同样不更新当前详情。
						if (detailRef.current !== null) {
							setDetailStatus("stale");
							return;
						}
						setDetailStatus("error");
					});
				return undefined;
			}, [openId, sessionId, detailRetry]);
			// 重试：清详情键守卫＋计数变化触发效果重拉。
			const retryDetail = () => {
				detailKeyRef.current = "";
				setDetailRetry((value) => value + 1);
			};

			/**
			 * 读取某字段的下一段已保存内容：从当前已显示字符位置续读，带服务端给出的字段版本。
			 * 失败保留已显示文本并允许重试同一位置；切记录、关行或重取详情按代次丢弃迟到响应。
			 * @param {string} field - 字段名。
			 * @returns {void}
			 */
			const loadField = (field) => {
				if (typeof props.rpcCall !== "function") return;
				if (typeof openId !== "string" || openId.length === 0) return;
				if (typeof sessionId !== "string" || sessionId.length === 0) return;
				if (viewOffRef.current === true) return;
				const desc = detailFieldsRef.current.find((item) => item.field === field);
				if (desc === undefined || typeof desc.version !== "string") return;
				const record = detailRef.current;
				if (record === null || typeof record !== "object" || record.approvalId !== openId) return;
				const base = typeof record[field] === "string" ? record[field] : "";
				const current = fieldViewsRef.current[field];
				if (current?.loading === true) return;
				if (current !== undefined && (current.complete === true || current.state === "removed" || current.state === "no-permission")) return;
				const offset = current !== undefined && Number.isSafeInteger(current.offset)
					? current.offset
					: (Number.isSafeInteger(desc.previewChars) ? desc.previewChars : Array.from(base).length);
				if (offset < 0) return;
				if (current === undefined && desc.totalChars !== null && desc.totalChars <= offset) return;
				const approvalId = openId;
				const requestSession = sessionId;
				const requestEpoch = accessEpochRef.current;
				const requestGen = fieldGenRef.current;
				const previous = current ?? {
					field,
					text: base,
					offset,
					complete: false,
					savedPart: desc.savedPart === true,
					unknownComplete: desc.unknownComplete === true,
					state: "",
					loading: false,
					error: false,
					expanded: false,
					version: desc.version,
					totalChars: desc.totalChars,
					previewChars: desc.previewChars,
				};
				const loadingView = {
					...previous,
					text: typeof previous.text === "string" ? previous.text : base,
					offset,
					loading: true,
					expanded: true,
					error: false,
				};
				setFieldView(field, loadingView);
				const isCurrent = () => requestSession === sessionRefOf.current
					&& requestEpoch === accessEpochRef.current
					&& requestGen === fieldGenRef.current
					&& openIdRef.current === approvalId;
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/traceRecord", { sessionId: requestSession, approvalId, field, offset, version: desc.version }))
					.then((response) => {
						if (isCurrent() !== true) return;
						const latest = fieldViewsRef.current[field] ?? loadingView;
						if (response?.ok !== true) {
							setFieldView(field, { ...latest, loading: false, error: true, expanded: true });
							return;
						}
						const value = response.value;
						if (value === null || typeof value !== "object") {
							setFieldView(field, { ...latest, loading: false, error: true, expanded: true });
							return;
						}
						const fieldState = typeof value.fieldState === "string" ? value.fieldState : "";
						if (fieldState === "no-permission" || value.permissionDenied === true || (value.status === "failed" && value.reason === "not-authorized")) {
							setFieldView(field, { ...latest, loading: false, error: false, state: "no-permission", expanded: true });
							return;
						}
						if (fieldState === "removed" || value.status === "not-found") {
							setFieldView(field, { ...latest, loading: false, error: false, state: "removed", expanded: true });
							return;
						}
						const segment = value.segment;
						const terminalState = fieldState === "saved-part" || fieldState === "unknown-complete" || fieldState === "complete";
						if (value.status === "failed" || segment === null || typeof segment !== "object" || typeof segment.text !== "string") {
							if (terminalState) {
								setFieldView(field, { ...latest, loading: false, error: false, state: fieldState, complete: true, expanded: true });
							} else {
								setFieldView(field, { ...latest, loading: false, error: true, expanded: true });
							}
							return;
						}
						if (segment.field !== field || segment.offset !== offset
							|| (typeof segment.version === "string" && segment.version !== desc.version)) {
							setFieldView(field, { ...latest, loading: false, error: true, expanded: true });
							return;
						}
						const text = (typeof latest.text === "string" ? latest.text : base) + segment.text;
						const complete = segment.complete === true
							|| fieldState === "complete" || fieldState === "saved-part" || fieldState === "unknown-complete";
						const savedPart = segment.savedPart === true || latest.savedPart === true || fieldState === "saved-part" || desc.savedPart === true;
						const unknownComplete = segment.unknownComplete === true || latest.unknownComplete === true
							|| fieldState === "unknown-complete" || desc.unknownComplete === true;
						const nextOffset = Number.isSafeInteger(segment.nextOffset) && segment.nextOffset >= offset
							? segment.nextOffset
							: offset + Array.from(segment.text).length;
						const state = complete
							? (savedPart ? "saved-part" : unknownComplete ? "unknown-complete" : "complete")
							: (fieldState === "more" ? "more" : fieldState);
						setFieldView(field, {
							...latest,
							text,
							offset: nextOffset,
							complete,
							savedPart,
							unknownComplete,
							state,
							loading: false,
							error: false,
							expanded: true,
						});
					})
					.catch(() => {
						if (isCurrent() !== true) return;
						const latest = fieldViewsRef.current[field] ?? loadingView;
						setFieldView(field, { ...latest, loading: false, error: true, expanded: true });
					});
			};

			// `viewRequest` 只是「打开本视图」的请求（`{view, focus}`）：本视图没有可聚焦的子目标，收到即完成。
			const viewRequest = props.viewRequest ?? null;
			react.useEffect(() => {
				if (viewRequest === null || typeof props.completeViewRequest !== "function") return undefined;
				try {
					props.completeViewRequest();
				} catch {
					// 完成请求失败只是视图状态残留，不影响内容。
				}
				return undefined;
			}, [viewRequest]);

			// 记录表快照整只取出（选择器必须返回稳定引用，否则 useSyncExternalStore 会循环重渲染）。
			// `useTrajectory` 可能不存在（旧宿主 / 未挂轨迹插件）：恒定 noop 占位保证 hooks 顺序稳定
			// （与 composer 的 `useProjection` 同一手法）。
			const trajectoryHook = typeof props.useTrajectory === "function" ? props.useTrajectory : () => undefined;
			const trajectorySnapshot = (() => {
				try {
					return trajectoryHook((snapshot) => snapshot);
				} catch {
					return undefined;
				}
			})();

			if (typeof sessionId !== "string" || sessionId.length === 0) {
				return jsxRuntime.jsx("div", { className: "dsafm_review", children: jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.needSession") }) });
			}
			if (viewOff) {
				return jsxRuntime.jsx("div", { className: "dsafm_review", children: jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.disabled") }) });
			}
			// 徽章与筛选映射（design §4.2）：一枚徽章只属一个胶囊；已取消/未结算/未知只在「全部」。
			// 先于顶栏计算，顶栏计数按当前筛选后的行数显示，不再在筛选为空时报总数。
			const enumOrRawOf = (prefix, value) => {
				if (typeof value !== "string" || value.length === 0) return null;
				const key = `${prefix}.${value}`;
				try {
					const candidate = t(key);
					if (candidate !== key) return candidate;
				} catch {
					// 强制语言档缺键按原值展示。
				}
				return fillLiteral(t("enum.unknown"), "{v}", value);
			};
			const badgeInfoOf = (record) => {
				const rawSource = decisionSourceValueOf(record.decisionSource) ?? record.decisionSource;
				const source = rawSource === "custom" ? "rule" : rawSource;
				const outcome = typeof record.finalOutcome === "string" && record.finalOutcome.length > 0 ? record.finalOutcome : null;
				const modelOutcome = typeof record.modelOutcome === "string" ? record.modelOutcome : null;
				const rejected = outcome === "rejected" || outcome === "denied";
				const allowed = outcome === "allowed-once" || outcome === "allowed";
				const rateLimited = record.failureCode === "provider-rate-limited";
				const failureNote = () => {
					if (rateLimited) return t("cardstate.waiting.providerRateLimited");
					const category = typeof record.failureCategory === "string" ? record.failureCategory : "";
					if (category === "human-timeout") return t("note.humanTimeout");
					if (category.length > 0) return enumOrRawOf("failureCategory", category);
					return null;
				};
				if (outcome === null) {
					return {
						key: "badge.unsettled",
						tone: "neutral",
						filter: "all",
						note: t(outcomeAbsenceKeyOf({ readState: listReadState, status: listStatus === "partial" ? "partial" : "ok" })),
					};
				}
				if (source === "human" && allowed) {
					let note = null;
					if (modelOutcome === "deny") note = t("badge.modelDenyNote");
					else if (rateLimited) note = t("cardstate.waiting.providerRateLimited");
					else if (typeof record.failureCategory === "string" && record.failureCategory.startsWith("timeout")) note = t("note.handoff.timeout");
					else if (typeof record.failureCategory === "string" && record.failureCategory.startsWith("failure")) note = t("note.handoff.failure");
					return { key: "badge.humanAllow", tone: "allow", filter: "human", note };
				}
				if (source === "human" && rejected) return { key: "badge.humanDeny", tone: "deny", filter: "denied", filters: ["denied", "human"], note: null };
				if (source === "model" && allowed) return { key: "badge.allow", tone: "allow", filter: "all", note: null };
				if (source === "model" && rejected) return { key: "badge.modelDeny", tone: "deny", filter: "denied", note: null };
				if (source === "rule" && rejected) {
					const kind = record.decisionRuleKind;
					const kindText = kind === "hard" || kind === "guard" ? t(`enum.ruleKind.${kind}`) : (typeof kind === "string" && kind.length > 0 ? kind : null);
					return { key: "badge.rule", tone: "deny", filter: "denied", note: kindText };
				}
				if ((source === "timeout" || source === "failure") && rejected) {
					return { key: "badge.failed", tone: "warn", filter: "denied", note: failureNote() };
				}
				if (source === "unknown" && outcome === "cancelled") return { key: "badge.cancelled", tone: "neutral", filter: "all", note: null };
				if (source === "unknown" && outcome === "unavailable") {
					return { key: "badge.cancelled", tone: "neutral", filter: "all", note: t("detail.unavailable") };
				}
				const rawParts = [typeof record.decisionSource === "string" ? record.decisionSource : "", outcome].filter((part) => part.length > 0);
				return { key: "badge.unknown", tone: "neutral", filter: "all", note: rawParts.length > 0 ? rawParts.join(" / ") : null };
			};
			const badgeByApproval = new Map((records ?? []).map((record) => [record.approvalId, badgeInfoOf(record)]));
			const filteredRecords = (records ?? []).filter((record) => {
				if (filter === "all") return true;
				const info = badgeByApproval.get(record.approvalId);
				return info !== undefined && (info.filters?.includes(filter) ?? info.filter === filter);
			});

			// 清爽顶栏（requirements §7.3；design §4.1/§4.2）：筛选胶囊＋刷新；仅真实读取降级或
			// 未落盘时亮轻量提示条。旧「保留范围」免责声明与冗余计数行删除。
			const listUnavailable = records !== null && records.length === 0 && listStatus === "failed";
			const listPartialEmpty = records !== null && records.length === 0 && listStatus === "partial";
			const loadedOnly = pageMode && totalKnown !== true;
			const filterDefs = [["all", "view.filter.all"], ["denied", "view.filter.denied"], ["human", "view.filter.human"]];
			const filterIndex = Math.max(0, filterDefs.findIndex(([id]) => id === filter));
			const bar = jsxRuntime.jsxs("div", {
				className: "dsafm_review_bar",
				children: [
					jsxRuntime.jsx("div", {
						className: "dsafm_review_filters",
						role: "tablist",
						"aria-label": t("view.filterLabel"),
						onKeyDown: (event) => {
							if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
							event.preventDefault?.();
							const step = event.key === "ArrowRight" ? 1 : -1;
							const nextIndex = (filterIndex + step + filterDefs.length) % filterDefs.length;
							const next = filterDefs[nextIndex][0];
							setFilter(next);
							// 方向键切筛选后焦点跟随选中项，不留在旧按钮上。
							const tabs = event.currentTarget.querySelectorAll('[role="tab"]');
							tabs[nextIndex]?.focus?.();
						},
						children: filterDefs.map(([id, key]) => jsxRuntime.jsx("button", {
							type: "button",
							role: "tab",
							"aria-selected": filter === id,
							tabIndex: filter === id ? 0 : -1,
							className: filter === id ? "dsafm_filter dsafm_filter_active" : "dsafm_filter",
							onClick: () => setFilter(id),
							children: t(key),
						}, id)),
					}),
					jsxRuntime.jsx("span", {
						className: "dsafm_review_count",
						children: records === null
							? error === "" ? t("view.loading") : null
							: listUnavailable || listPartialEmpty
								? null
								: filteredRecords.length === 1
									? t(loadedOnly ? "view.count.loaded.one" : "view.count.one").replace("{n}", "1")
									: t(loadedOnly ? "view.count.loaded" : "view.count").replace("{n}", String(filteredRecords.length)),
					}),
					jsxRuntime.jsx("button", { type: "button", className: "dsafm_button dsafm_review_refresh", onClick: refresh, children: t("view.refresh") }),
				],
			});
			const noticeItems = [];
			if (error !== "") noticeItems.push(error);
			if (listStale) noticeItems.push(t("view.staleList"));
			if (listStatus === "partial") noticeItems.push(t("view.partial"));
			if (hasUnpersisted) noticeItems.push(t("view.unpersistedBanner"));
			const noticeBar = noticeItems.length === 0
				? null
				: jsxRuntime.jsx("div", {
					className: "dsafm_notice_bar",
					role: "status",
					children: noticeItems.map((text, index) => jsxRuntime.jsx("span", { children: text }, `notice:${index}`)),
				});
			if (records === null) return jsxRuntime.jsxs("div", { className: "dsafm_review", children: [bar, noticeBar] });
			if (records.length === 0) {
				return jsxRuntime.jsxs("div", {
					className: "dsafm_review",
					children: [
						bar,
						noticeBar,
						listUnavailable
							? jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.readFailedEmpty") })
							: listPartialEmpty
								? jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.partial") })
								: jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.empty") }),
					],
				});
			}
			/**
			 * 展开行的耗时对照（requirements §6.4.5 第 576 行；design §10.5）：
			 * 只有同一 `callId` 的轨迹总时长**确实覆盖本次审批**且相减有意义（X ≥ Z）时，才把差值
			 * 标「业务工具执行（估算）」；负差、总时长不覆盖审批、只能关联一半或全部未知时只列
			 * 已知项并写「无法确认业务工具的执行时长。」，不把差值归零冒充执行耗时。
			 * @param {object} source - 详情记录（含起止时间与 `callId`）。
			 * @returns {object | null} 耗时对照元素；没有任何已知值时 null。
			 */
			const equationOf = (source) => {
				const zMs = approvalMsOf(source);
				const timing = trajectoryTimingOf(trajectorySnapshot, source?.callId);
				const startedMs = source?.startedAt;
				const endedMs = source?.endedAt;
				// 「总时长确含完整审批」：审批区间整体落在该调用的实测区间内，相减才只扣掉审批本身；
				// 审批早于调用开始（只与调用末段重叠）或晚于调用结束（覆盖不住）都不算。
				const coversApproval =
					timing !== null
					&& typeof startedMs === "number" && Number.isFinite(startedMs)
					&& typeof endedMs === "number" && Number.isFinite(endedMs)
					&& endedMs >= startedMs
					&& startedMs >= timing.callTime
					&& endedMs <= timing.time;
				// 申请被拒、操作未执行（D9，design §10.5）：只有 allowed-once 才进入差值估算；
				// 其余最终结果只显示已知的工具总时长（审批跨度已由第一行审批总计给出，不重复），
				// 不把宿主处理拒绝的时间写成执行时间。
				// 无法关联/负差/审批未知时按需求 §6.4.5 补「无法确认业务工具的执行时长。」，不以 0 补。
				const allowedOnce = source?.finalOutcome === "allowed-once";
				// 耗时卡片第一行已经展示审批总计；第二行只在能说明工具行总时长或业务执行差值时出现，
				// 不再重复一条只有“审批耗时/总耗时”的相同数字。
				if (timing === null) return null;
				const sameAsApproval = zMs !== null && timing.totalMs === zMs;
				if (allowedOnce && zMs !== null && coversApproval && timing.totalMs >= zMs) {
					const execMs = timing.totalMs - zMs;
					const parts = [];
					if (!sameAsApproval) parts.push(t("time.total").replace("{duration}", formatMillis(timing.totalMs, t)));
					parts.push(t("time.execEstimated").replace("{duration}", formatMillis(execMs, t)));
					if (parts.length === 0) return null;
					return jsxRuntime.jsx("div", {
						className: "dsafm_review_equation",
						children: parts.join(" · "),
					});
				}
				if (sameAsApproval) return null;
				const known = [t("time.total").replace("{duration}", formatMillis(timing.totalMs, t))];
				const unusable = zMs === null || !coversApproval || timing.totalMs < zMs;
				return jsxRuntime.jsx("div", {
					className: "dsafm_review_equation",
					children: (unusable ? [...known, t("time.execUnknown")] : known).join(" · "),
				});
			};

			/**
			 * 详情的一段全文：缺段按分派出的 absent 键显示说明而不是空白；字段本身被显示上限裁短
			 * （结尾省略号）时标「仅显示部分内容。」。生成截断另在详情顶部整条说明，
			 * 不按段贴「已截断」——完整生成的提示不能被说成截断。
			 * @param {string} titleKey - 段标题的字典键。
			 * @param {string} absentKey - 缺段说明的字典键（由 `absentKeyOf` 按事实分派）。
			 * @param {unknown} value - 字段值（只有字符串算采到了）。
			 * @param {string | null} [note] - 紧跟标题的出处注记；没有可注记的事实时为 null。
			 * @returns {object} 段元素。
			 */
			const sectionOf = (titleKey, absentKey, value, note = null, extra = null) => {
				const present = typeof value === "string";
				return jsxRuntime.jsxs("div", {
					children: [
						jsxRuntime.jsxs("div", {
							className: "dsafm_review_section",
							children: [
								t(titleKey),
								// extra（专项规则三句）在场时正文不是 value，裁短标记须按实际显示的三句判；
								// 组句只填规则、形态与键路径，不经过字段截断，故不标「仅显示部分内容。」。
								extra === null && present && clippedTextOf(value) ? jsxRuntime.jsx("span", { className: "dsafm_tag", children: t("detail.partialText") }) : null,
							],
						}),
						note === null ? null : jsxRuntime.jsx("div", { className: "dsafm_review_source", children: note }),
						extra === null
							? (present
								? jsxRuntime.jsx("div", { className: "dsafm_review_text", children: value })
								: jsxRuntime.jsx("div", { className: "dsafm_review_absent", children: t(absentKey) }))
							: jsxRuntime.jsx("div", { className: "dsafm_review_text", children: extra }),
					],
				});
			};

			/**
			 * 详情中带分页描述符的字段：先显示服务端给出的预览；按展开/继续查看逐段取回已出口处理的稳定文本。
			 * 无描述符（短字段或旧服务端）保持一次显示的原行为。
			 * @param {string} field - 字段名。
			 * @param {string} titleKey - 段标题字典键。
			 * @param {string} absentKey - 缺段说明字典键。
			 * @param {unknown} value - 预览或完整值（仅字符串算采到）。
			 * @param {string | null} [note] - 出处注记。
			 * @param {unknown} [extra] - 专项规则三句覆盖正文。
			 * @param {Array<object>} descriptors - 当前详情返回的长字段描述符。
			 * @returns {object} 段元素。
			 */
			const savedFieldSectionOf = (field, titleKey, absentKey, value, note, extra, descriptors) => {
				if (extra !== null || typeof value !== "string" || !Array.isArray(descriptors)) return sectionOf(titleKey, absentKey, value, note, extra);
				const desc = descriptors.find((item) => item.field === field && typeof item.version === "string");
				if (desc === undefined) return sectionOf(titleKey, absentKey, value, note, extra);
				const fieldTitle = t(titleKey);
				const ariaOf = (key) => t(key).replace("{field}", fieldTitle);
				const view = fieldViews[field];
				const base = value;
				const previewChars = Number.isSafeInteger(desc.previewChars) ? desc.previewChars : Array.from(base).length;
				const totalChars = desc.totalChars;
				const shownText = view !== undefined && typeof view.text === "string" ? view.text : base;
				const expanded = view?.expanded === true;
				const loading = view?.loading === true;
				const error = view?.error === true;
				const complete = view?.complete === true;
				const terminal = view?.state === "removed" || view?.state === "no-permission";
				const offset = view !== undefined && Number.isSafeInteger(view.offset) ? view.offset : previewChars;
				const savedPart = view?.savedPart === true || desc.savedPart === true;
				const unknownComplete = view?.unknownComplete === true || desc.unknownComplete === true;
				const hasMore = !complete && !terminal && (totalChars === null || offset < totalChars);
				const hasStoredText = view !== undefined && Number.isSafeInteger(view.offset) && view.offset > previewChars;
				const visibleText = expanded ? shownText : base;
				const collapse = () => {
					const latest = fieldViewsRef.current[field];
					if (latest === undefined) return;
					setFieldView(field, { ...latest, expanded: false });
				};
				const expand = () => {
					const latest = fieldViewsRef.current[field];
					if (latest !== undefined && latest.loading !== true && latest.error !== true
						&& Number.isSafeInteger(latest.offset) && latest.offset > previewChars) {
						setFieldView(field, { ...latest, expanded: true });
						return;
					}
					loadField(field);
				};
				const statusNodes = [];
				if (savedPart) statusNodes.push(jsxRuntime.jsx("div", { className: "dsafm_review_hint dsafm_warn", children: t("detail.savedPart") }, "saved-part"));
				if (unknownComplete) statusNodes.push(jsxRuntime.jsx("div", { className: "dsafm_review_hint dsafm_warn", children: t("detail.unknownComplete") }, "unknown-complete"));
				if (terminal) {
					statusNodes.push(jsxRuntime.jsx("div", {
						className: "dsafm_review_hint",
						children: t(view.state === "removed" ? "detail.removed" : "detail.noPermission"),
					}, "terminal"));
				}
				const controls = [];
				if (expanded) {
					if (loading) {
						controls.push(jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("detail.loadingMore") }, "loading"));
					} else if (error) {
						controls.push(jsxRuntime.jsxs("div", { className: "dsafm_review_hint", children: [
							jsxRuntime.jsx("span", { className: "dsafm_hint dsafm_warn", children: t("detail.moreFailed") }),
							jsxRuntime.jsx("button", {
								type: "button",
								className: "dsafm_button",
								"aria-label": ariaOf("detail.showMore.field"),
								onClick: () => loadField(field),
								children: t("detail.retryMore"),
							}),
						] }, "error"));
					} else if (!terminal) {
						if (complete) {
							controls.push(jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("detail.allShown") }, "all-shown"));
						} else if (hasMore) {
							controls.push(jsxRuntime.jsx("button", {
								type: "button",
								className: "dsafm_button",
								"aria-label": ariaOf("detail.showMore.field"),
								onClick: () => loadField(field),
								children: t("detail.showMore"),
							}, "show-more"));
						}
						if (!loading) {
							controls.push(jsxRuntime.jsx("button", {
								type: "button",
								className: "dsafm_button",
								"aria-label": ariaOf("detail.collapse.field"),
								onClick: collapse,
								children: t("detail.collapse"),
							}, "collapse"));
						}
					}
				} else if (hasMore || hasStoredText) {
					controls.push(jsxRuntime.jsx("button", {
						type: "button",
						className: "dsafm_button",
						"aria-label": ariaOf("detail.showSaved.field"),
						onClick: expand,
						children: t("detail.showSaved"),
					}, "show-saved"));
				}
				return jsxRuntime.jsxs("div", {
					children: [
						jsxRuntime.jsxs("div", {
							className: "dsafm_review_section",
							children: [
								fieldTitle,
								view === undefined && clippedTextOf(value) ? jsxRuntime.jsx("span", { className: "dsafm_tag", children: t("detail.partialText") }) : null,
							],
						}),
						note === null ? null : jsxRuntime.jsx("div", { className: "dsafm_review_source", children: note }),
						jsxRuntime.jsx("div", { className: "dsafm_review_text", children: visibleText }),
						...statusNodes,
						...controls,
					],
				});
			};

			// 旧在后 → 新在前展示。
			// 行级详情按展开行（openId）归属：同一时刻只有展开行的内容区展示详情；其余行只读列表行事实
			// （design §10.5：列表行不带详情字段；详情是展开时才拉取的）。详情与展开行同 ID 时以详情为准，
			// 详情回读的字段是这一行更完整/更新的事实。
			const detailOfRow = (record, isOpen = true) => {
				if (!isOpen || detail === null || typeof detail !== "object") return null;
				// 详情只在属于本行时并入渲染；旧服务端或竞态下的他行详情不能替换本行事实。
				if (detail.approvalId !== record.approvalId) return null;
				return detail;
			};
			// 列表筛选（纯客户端，不重新请求）：先过滤再反转（旧在后 → 新在前）。
			const rows = (filter === "all" ? [...records] : filteredRecords).reverse().map((record) => {
				const open = record.approvalId === openId;
				const rowDetail = detailOfRow(record, open);
				const info = badgeByApproval.get(record.approvalId) ?? { key: "badge.unknown", tone: "neutral", filter: "all", note: null };
				const sourceRow = rowDetail ?? record;
				const toolName = typeof record.toolName === "string" && record.toolName.length > 0 ? record.toolName : "-";
				const summaryText = (typeof sourceRow.toolArgsSummary === "string" && sourceRow.toolArgsSummary.length > 0
					? sourceRow.toolArgsSummary
					: typeof sourceRow.requestReason === "string" && sourceRow.requestReason.length > 0
						? sourceRow.requestReason
						: toolName);
				const approvalMs = approvalMsOf(record);
				const startedDate = typeof record.startedAt === "number" && Number.isFinite(record.startedAt) ? new Date(record.startedAt) : null;
				const clockText = startedDate === null
					? "-"
					: `${String(startedDate.getHours()).padStart(2, "0")}:${String(startedDate.getMinutes()).padStart(2, "0")}`;
				const timeText = [approvalMs === null ? null : formatMillis(approvalMs, t), clockText].filter((part) => part !== null && part !== undefined && part !== "").join(" · ");
				const rowModel = typeof sourceRow.actualModel === "string" ? sourceRow.actualModel : "";
				const rowAttempts = typeof sourceRow.attempts === "number" && Number.isFinite(sourceRow.attempts) ? sourceRow.attempts : undefined;
				const rowModelShort = rowModel.length > 0
					? (rowModel.includes("/") ? rowModel.slice(rowModel.lastIndexOf("/") + 1) : rowModel)
					: t(rowAttempts === 0 || (record.decisionSource === "rule" && recommendationKeyOf(record.modelOutcome) === null) ? "detail.noModelCall" : "detail.unknownModelCall");
				const rowEffortRaw = typeof sourceRow.effort === "string" && sourceRow.effort.length > 0 ? sourceRow.effort : "";
				const rowEffort = rowEffortRaw === "" ? "" : rowEffortRaw === "none" ? t("effort.autoShort") : rowEffortRaw;
				const rowCalls = typeof record.modelCalls === "number" && Number.isFinite(record.modelCalls) ? record.modelCalls : null;
				const subParts = [
					jsxRuntime.jsx("code", { children: toolName }, "tool"),
					` · ${rowModelShort}${rowEffort.length > 0 ? ` · ${rowEffort}` : ""}`,
				];
				if (rowCalls !== null) subParts.push(` · ${fillLiteral(t("view.calls"), "{n}", String(rowCalls))}`);
				if (record.origin === "subagent") subParts.push(jsxRuntime.jsx("span", { className: "dsafm_tag", children: t("tag.subagent") }, "subagent"));

				// 缺段说明（按事实分句）：完整读取且承载字段时才写「本次未记录此项」。
				const absentKeyOf = (segment) => {
					const fullText = segment === "prompt" || segment === "input" || segment === "reasoning" || segment === "output";
					if (segment === "rationale" && rowDetail?.rationaleSource === "not-provided") return "absent.modelNotProvided";
					if (fullText && (rowDetail?.capture === "summary" || rowDetail?.capture === "off")) return "absent.notFullCapture";
					const missingParts = Array.isArray(detailRead.missing) ? detailRead.missing : [];
					if (missingParts.includes("review")) return "absent.unreadable";
					if (detailStatus === "stale" || detailStatus === "partial") return "absent.unreadable";
					if (detailRead.readState === "partial" || detailRead.readState === "unreadable") return "absent.unreadable";
					return "absent.unknown";
				};
				const enumText = (prefix, value) => {
					if (typeof value !== "string" || value.length === 0) return null;
					const key = `${prefix}.${value}`;
					let text = null;
					try {
						const candidate = t(key);
						if (candidate !== key) text = candidate;
					} catch {
						// 强制语言档缺键：按含义未知展示，不中断视图。
					}
					if (text === null) return fillLiteral(t("enum.unknown"), "{v}", value);
					return /\{[a-zA-Z][\w]*\}/u.test(text) ? null : text;
				};
				const sourceTextOf = (value) => {
					if (typeof value !== "string" || value.length === 0) return null;
					const literal = value.trim();
					const normalized = literal.toLowerCase();
					if (literal === zh["layer.global"] || literal === zh["layer.follow-parent"]
						|| literal === en["layer.global"] || literal === en["layer.follow-parent"]
						|| literal === "跟随执行模型" || normalized === "global default" || normalized === "execution model") {
						return literal;
					}
					return enumText("layer", value);
				};
				const fieldSourceTextOf = (source) => {
					if (typeof source !== "string" || source.length === 0) return null;
					if (source === "model") return t("score.note.model");
					if (source === "plugin-default") return t("score.note.pluginDefault");
					if (source === "not-provided") return t("score.note.missing");
					if (source === "invalid") return t("score.note.invalid");
					return enumText("source", source);
				};
				const levelTextOf = (kind) => (value) => {
					if (typeof value !== "string" || value.length === 0) return null;
					const known = kind === "risk" ? ["low", "medium", "high", "critical", "unknown"] : ["unknown", "low", "medium", "high"];
					return known.includes(value) ? t(`level.${kind}.${value}`) : enumText(kind, value);
				};
				const withSourceOf = (value, source, translate) => {
					if (value === undefined || value === null || value === "") return null;
					const raw = translate === undefined ? String(value) : translate(String(value));
					const note = fieldSourceTextOf(source);
					return note === null ? raw : fillLiteral(fillLiteral(t("score.value"), "{v}", raw), "{note}", note);
				};
				const jsonValueTextOf = (value) => {
					if (value === undefined || value === null) return null;
					if (typeof value === "string") return value.length > 0 ? value : null;
					try {
						return JSON.stringify(value);
					} catch {
						return String(value);
					}
				};
				const labelOr = (key, value) => {
					try {
						const text = t(key);
						return text === key ? String(value) : text;
					} catch {
						return String(value);
					}
				};
				const investigationTextOf = (investigation) => {
					if (investigation === null || typeof investigation !== "object" || Array.isArray(investigation)) return null;
					const zhText = /[\u3400-\u9fff]/u.test(t("detail.investigation"));
					const sep = zhText ? "；" : "; ";
					const listSep = zhText ? "、" : ", ";
					const countText = (value) => (Array.isArray(value) ? value.join("–") : String(value));
					const tools = Array.isArray(investigation.tools) ? investigation.tools : null;
					const searchTools = new Set(["search_files", "find_files", "history_search"]);
					const calls = typeof investigation.calls === "number" ? investigation.calls : tools !== null ? tools.length : undefined;
					const parts = [];
					if (typeof calls === "number") {
						let head = fillLiteral(t("invest.calls"), "{n}", String(calls));
						if (typeof investigation.failures === "number" && investigation.failures > 0) {
							head += listSep + fillLiteral(t("invest.failures"), "{n}", String(investigation.failures));
						}
						parts.push(head);
					}
					for (const tool of tools ?? []) {
						if (tool === null || typeof tool !== "object") continue;
						const name = typeof tool.name === "string" ? tool.name : jsonValueTextOf(tool.name) ?? "?";
						const partial = tool.truncated === true || tool.incomplete === true || tool.hasMore === true
							|| (tool.skipped !== null && typeof tool.skipped === "object" && !Array.isArray(tool.skipped));
						const partialKey = partial && tool.status === "empty"
							? "invest.partialEmpty"
							: partial && (tool.status === "ok" || tool.status === "hit") ? "invest.partialMatches" : null;
						const segments = [`${name}${zhText ? "：" : ": "}${partialKey === null ? labelOr(`invest.status.${tool.status}`, tool.status) : t(partialKey)}`];
						if (typeof tool.code === "string" && tool.code.length > 0) segments.push(`${t("invest.code")}${zhText ? "：" : ": "}${tool.code}`);
						if (tool.truncated === true) segments.push(t("invest.truncated"));
						if (tool.incomplete === true) segments.push(t("invest.incomplete"));
						if (tool.hasMore === true) segments.push(t("invest.hasMore"));
						if (tool.skipped !== null && typeof tool.skipped === "object" && !Array.isArray(tool.skipped)) {
							const skipped = Object.entries(tool.skipped)
								.filter(([, count]) => typeof count === "number" && Number.isFinite(count))
								.map(([key, count]) => `${labelOr(`invest.skip.${key}`, key)} ${countText(count)}`);
							if (skipped.length > 0) segments.push(`${t("invest.skipped")}${zhText ? "：" : ": "}${skipped.join(listSep)}`);
						}
						if (tool.range !== null && typeof tool.range === "object" && !Array.isArray(tool.range)) {
							const range = [];
							for (const [key, value] of Object.entries(tool.range)) {
								if (key === "scope" && typeof value === "string") range.push(`${t("invest.range.scope")} ${labelOr(`invest.scope.${value}`, value)}`);
								else if (typeof value === "number" || Array.isArray(value)) {
									const rangeKey = key === "total" && searchTools.has(name) ? "invest.range.matchesFound" : `invest.range.${key}`;
									range.push(`${labelOr(rangeKey, key)} ${countText(value)}`);
								}
							}
							if (range.length > 0) segments.push(`${t("invest.range")}${zhText ? "：" : ": "}${range.join(listSep)}`);
						}
						parts.push(segments.join(sep));
					}
					return parts.length === 0 ? null : parts.join(zhText ? "。" : ". ");
				};
				const contextGapsTextOf = (gaps) => {
					if (gaps === null || typeof gaps !== "object" || Array.isArray(gaps)) return null;
					const zhText = /[\u3400-\u9fff]/u.test(t("detail.contextGaps"));
					const sep = zhText ? "；" : "; ";
					const notes = Array.isArray(gaps.notes) ? gaps.notes : [];
					const failures = Array.isArray(gaps.readFailures) ? gaps.readFailures : [];
					const parts = [];
					for (const note of notes) {
						if (note === null || typeof note !== "object" || typeof note.key !== "string") continue;
						if (note.key === "agents-file-read-stopped") continue;
						parts.push(labelOr(`gaps.note.${note.key}`, note.key));
					}
					const others = failures.filter((item) => item !== null && typeof item === "object" && item.kind !== "agents-file");
					if (others.length > 0) {
						const reason = typeof others[0].reason === "string" && others[0].reason.length > 0 ? others[0].reason : null;
						parts.push(reason === null
							? fillLiteral(t("gaps.otherReadFailures"), "{n}", String(others.length))
							: fillLiteral(fillLiteral(t("gaps.otherReadFailuresReason"), "{n}", String(others.length)), "{reason}", reason));
					}
					return parts.length === 0 ? null : parts.join(sep);
				};
				// 专项规则命中事实：事实齐全时按界面语言组三句（否则回退已保存理由）。
				const HARD_RULE_FORMS = {
					"posix-rm-recursive-force": "hard.form.posixRmRecursiveForce",
					"ps-delete-recurse": "hard.form.psDeleteRecurse",
					"cmd-del-force": "hard.form.cmdDelForce",
					"cmd-rd-subdirs-quiet": "hard.form.cmdRdSubdirsQuiet",
					"delete-target-not-literal": "hard.form.deleteTargetNotLiteral",
					"delete-readonly-autovar": "hard.form.deleteReadonlyAutovar",
					"mshta-load-url": "hard.form.mshtaLoadUrl",
					"rundll32-fileprotocolhandler-load-url": "hard.form.rundll32FileprotocolhandlerLoadUrl",
				};
				const hardRuleSentencesOf = (row) => {
					const hit = row === null || typeof row !== "object" ? undefined : row.ruleHit;
					if (hit === null || hit === undefined || typeof hit !== "object" || Array.isArray(hit)) return null;
					if (typeof hit.rule !== "string" || hit.rule.length === 0) return null;
					if (typeof hit.form !== "string" || typeof hit.key !== "string" || hit.key.length === 0) return null;
					if (hit.key === "raw") return null;
					const formKey = HARD_RULE_FORMS[hit.form];
					if (formKey === undefined) return null;
					const remote = hit.rule === "H3";
					return [
						fillLiteral(fillLiteral(fillLiteral(t("hard.rule.sentence1"), "{rule}", hit.rule), "{form}", t(formKey)), "{location}", hit.key),
						t(remote ? "hard.rule.sentence2Remote" : "hard.rule.sentence2Delete"),
						t("hard.rule.sentence3"),
					];
				};
				const decisionSourceRaw = decisionSourceValueOf(sourceRow.decisionSource, sourceRow.rationale) ?? sourceRow.decisionSource;
				const decisionSourceNorm = decisionSourceRaw === "custom" ? "rule" : decisionSourceRaw;
				const decisionReason = typeof sourceRow.decisionReason === "string" ? sourceRow.decisionReason : "";
				const rationaleSourceText = typeof sourceRow.rationaleSource === "string" && sourceRow.rationaleSource.length > 0
					? fieldSourceTextOf(sourceRow.rationaleSource)
					: null;
				// 正文不拼「来源：模型」；非模型提供时按 reason.sourceNote 在句末标注（§4.3）。
				const rationaleNote = rationaleSourceText === null || sourceRow.rationaleSource === "model"
					|| rowDetail?.rationaleSource === "not-provided" || rowDetail?.rationaleSource === "invalid"
					|| rowDetail?.rationale === REASON_DEFAULTED
					? null
					: fillLiteral(t("reason.sourceNote"), "{source}", rationaleSourceText);
				const hardSentences = hardRuleSentencesOf(rowDetail);
				const rationaleMissing = rowDetail?.rationaleSource === "not-provided" || rowDetail?.rationaleSource === "invalid"
					|| rowDetail?.rationale === REASON_DEFAULTED;
				const rationaleAbsentKey = rationaleMissing ? "absent.modelNotProvided" : absentKeyOf("rationale");
				const rationaleText = rationaleMissing ? undefined : rowDetail?.rationale;
				const reasonBody = decisionSourceNorm === "rule"
					? (hardSentences === null
						? savedFieldSectionOf("rationale", "reason.title", decisionReason.length > 0 ? absentKeyOf("rationale") : rationaleAbsentKey, decisionReason.length > 0 ? decisionReason : rationaleText, decisionReason.length > 0 ? null : rationaleNote, null, detailFields)
						: savedFieldSectionOf("rationale", "reason.title", rationaleAbsentKey, rowDetail?.rationale, null,
							hardSentences.map((sentence, index) => jsxRuntime.jsx("span", { className: "dsafm_review_sentence", children: sentence }, `hard:${index}`)), detailFields))
					: decisionSourceNorm === "human"
						? jsxRuntime.jsxs(jsxRuntime.Fragment, {
							children: [
								decisionReason.length > 0
									? jsxRuntime.jsxs("div", { className: "dsafm_manual_block", children: [
										jsxRuntime.jsx("div", { className: "dsafm_reason_subtitle", children: t("reason.manualNote") }),
										jsxRuntime.jsx("p", { className: "dsafm_manual_note", children: decisionReason }),
									] })
									: null,
								savedFieldSectionOf("rationale", "reason.modelRationale", rationaleAbsentKey, rationaleText, rationaleNote, null, detailFields),
							],
						})
						: savedFieldSectionOf("rationale", "reason.title", rationaleAbsentKey, rationaleText, rationaleNote, null, detailFields);
				const reasonPills = [];
				{
					const pillOf = (labelKey, kind, value, source) => {
						if (typeof value !== "string" || value.length === 0) return null;
						const level = levelTextOf(kind)(value);
						if (level === null) return null;
						const base = fillLiteral(fillLiteral(t("conclusion.line"), "{label}", t(labelKey)), "{value}", level);
						// 非模型提供时胶囊加「（推断）」后缀（§4.3、§6.4）。
						const note = typeof source === "string" && source.length > 0 && source !== "model" ? t("reason.inferred") : null;
						return note === null ? base : `${base}${note}`;
					};
					const riskPill = pillOf("conclusion.riskLevel", "risk", sourceRow.risk, sourceRow.riskSource);
					const authPill = pillOf("conclusion.authorizationLevel", "authorization", sourceRow.authorization, sourceRow.authorizationSource);
					if (riskPill !== null) reasonPills.push(["risk", riskPill]);
					if (authPill !== null) reasonPills.push(["auth", authPill]);
				}
				const argsSummary = typeof rowDetail?.toolArgsSummary === "string" ? rowDetail.toolArgsSummary : "";
				const argsFull = typeof rowDetail?.toolArgsFull === "string" ? rowDetail.toolArgsFull : "";
				const argsTruncated = rowDetail?.toolArgsTruncated === true;
				const cmdOpen = commandOpenKeys.has(record.approvalId);
				const cmdLong = argsFull.length > argsSummary.length || argsSummary.split(/\r?\n/u).length > 4 || argsSummary.length > 400;
				const argsShown = cmdOpen && argsFull.length > 0 ? argsFull : argsSummary;
				const argsCopy = argsFull.length > 0 ? argsFull : argsSummary;
				const copyKey = `${record.approvalId}\u0000toolArgsSummary`;
				const copyLabel = copiedKey === copyKey
					? t("action.copied")
					: copiedKey === `${copyKey}:failed` ? t("action.copyFailed") : t("action.copy");
				const copyText = (key, text) => {
					try {
						if (typeof navigator !== "undefined" && navigator.clipboard !== undefined && typeof navigator.clipboard.writeText === "function") {
							Promise.resolve(navigator.clipboard.writeText(text)).then(
								() => setCopiedKey(key),
								() => setCopiedKey(`${key}:failed`),
							);
							return;
						}
					} catch {
						// 剪贴板不可用按复制失败处理。
					}
					setCopiedKey(`${key}:failed`);
				};
				const escalationRaw = typeof rowDetail?.escalation === "string" && rowDetail.escalation.length > 0 ? rowDetail.escalation : null;
				const escalationText = escalationRaw === null
					? null
					: enumText("option.allowEscalationTo", escalationRaw) ?? escalationRaw;
				const commandLabel = `${t("reason.command")} · ${toolName}${escalationText === null ? "" : ` · ${escalationText}`}`;
				const commandBox = jsxRuntime.jsxs("div", {
					className: "dsafm_cmdbox_wrap",
					children: [
						jsxRuntime.jsxs("div", {
							className: "dsafm_cmdbox_head",
							children: [
								jsxRuntime.jsx("span", {
									className: "dsafm_cmdbox_label",
									children: commandLabel,
								}),
								argsSummary.length > 0 || argsFull.length > 0
									? jsxRuntime.jsx("button", {
										type: "button",
										className: "dsafm_copybtn",
										onClick: () => copyText(copyKey, argsCopy),
										children: copyLabel,
									})
									: null,
							],
						}),
						argsSummary.length > 0 || argsFull.length > 0
							? jsxRuntime.jsx("pre", { className: cmdLong && !cmdOpen ? "dsafm_cmdbox dsafm_cmdbox_fold" : "dsafm_cmdbox", children: argsShown })
							: jsxRuntime.jsx("div", { className: "dsafm_review_absent", children: t(absentKeyOf("toolArgsSummary")) }),
						argsTruncated
							? jsxRuntime.jsx("div", { className: "dsafm_cmdbox_note", children: t("detail.toolArgsTruncated") })
							: argsSummary === "[redaction-unavailable]" || argsFull === "[redaction-unavailable]"
								? jsxRuntime.jsx("div", { className: "dsafm_cmdbox_note", children: t("detail.toolArgsRedactionFailed") })
								: null,
						cmdLong
							? jsxRuntime.jsx("button", {
								type: "button",
								className: "dsafm_button",
								onClick: () => setCommandOpenKeys((keys) => {
									const next = new Set(keys);
									if (next.has(record.approvalId)) next.delete(record.approvalId);
									else next.add(record.approvalId);
									return next;
								}),
								children: cmdOpen ? t("detail.collapse") : t("action.expandAll"),
							})
							: null,
					],
				});
				const cwdText = rowDetail?.cwdKnown === false
					? t("detail.cwdUnknown")
					: typeof rowDetail?.cwd === "string" && rowDetail.cwd.length > 0 ? rowDetail.cwd : null;
				const metaLines = [];
				if (typeof rowDetail?.requestReason === "string" && rowDetail.requestReason.length > 0) {
					metaLines.push(jsxRuntime.jsxs("div", { className: "dsafm_request_line", children: [
						jsxRuntime.jsx("span", { className: "dsafm_kv_key", children: t("reason.requestReason") }),
						jsxRuntime.jsx("span", { children: rowDetail.requestReason }),
					] }, "requestReason"));
				}
				if (cwdText !== null) {
					metaLines.push(jsxRuntime.jsxs("div", { className: "dsafm_cwd_line", children: [
						jsxRuntime.jsx("span", { className: "dsafm_kv_key", children: t("reason.cwd") }),
						jsxRuntime.jsx("code", { children: cwdText }),
					] }, "cwd"));
				}
				// —— 第二层：四格结构化指标 ——
				const actualModel = typeof sourceRow.actualModel === "string" ? sourceRow.actualModel : "";
				const actualProvider = typeof sourceRow.actualProvider === "string" ? sourceRow.actualProvider : "";
				const actualRoute = actualModel.length > 0
					? (actualProvider.length > 0 && !actualModel.startsWith(`${actualProvider}/`) ? `${actualProvider}/${actualModel}` : actualModel)
					: "";
				const attemptCount = typeof sourceRow.attempts === "number" && Number.isFinite(sourceRow.attempts) ? sourceRow.attempts : undefined;
				const hasModelOutcome = recommendationKeyOf(sourceRow.modelOutcome) !== null;
				const noCallConfirmed = attemptCount === 0 || (sourceRow.decisionSource === "rule" && !hasModelOutcome);
				const hasFallbackReason = typeof rowDetail?.fallbackReason === "string" && rowDetail.fallbackReason.length > 0;
				const effortRaw = typeof sourceRow.effort === "string" && sourceRow.effort.length > 0 ? sourceRow.effort : "";
				const effortShown = effortRaw === "none" ? t("effort.default") : effortRaw;
				const modelValue = actualRoute.length > 0
					? `${actualRoute}${effortShown.length > 0 ? ` · ${effortShown}` : ""}`
					: (hasFallbackReason ? t("detail.actualNone") : noCallConfirmed ? t("detail.noModelCall") : t("detail.unknownModelCall"));
				const modelSourceText = sourceTextOf(rowDetail?.modelSource ?? sourceRow.modelSource);
				const requestedRoute = typeof rowDetail?.requestedModel === "string" && rowDetail.requestedModel.length > 0
					? (typeof rowDetail?.requestedProvider === "string" && rowDetail.requestedProvider.length > 0 && !rowDetail.requestedModel.startsWith(`${rowDetail.requestedProvider}/`)
						? `${rowDetail.requestedProvider}/${rowDetail.requestedModel}`
						: rowDetail.requestedModel)
					: "";
				const originalChoiceText = requestedRoute.length > 0 && requestedRoute !== actualRoute && (actualRoute.length > 0 || hasFallbackReason)
					? fillLiteral(
						fillLiteral(t("metric.originalChoice"), "{requested}", requestedRoute),
						"{reason}",
						hasFallbackReason ? rowDetail.fallbackReason : "",
					).replace(/[,\uFF0C]\s*$/u, "")
					: null;
				// 详情里的故障定位事实块（插件字段可定位到设置）与流退出提示。
				const detailReadonly = typeof props.settingsWritable === "function" && props.settingsWritable() !== true;
				const limitBlockOfDetail = rowDetail === null || rowDetail.limit === null || rowDetail.limit === undefined
					? null
					: renderLimitFact(t, rowDetail.limit, {
						readonly: detailReadonly,
						openSettings: typeof props.openSettings === "function" ? props.openSettings : undefined,
					});
				const reviewFailure = rowDetail?.reviewFailure;
				const reviewFailureLimitBlock = reviewFailure !== null && reviewFailure !== undefined && typeof reviewFailure === "object" && reviewFailure.limit !== null && reviewFailure.limit !== undefined
					? jsxRuntime.jsxs("div", {
						children: [
							jsxRuntime.jsx("div", { className: "dsafm_review_source", children: t("detail.reviewFailureLimit") }),
							renderLimitFact(t, reviewFailure.limit, {
								readonly: detailReadonly,
								openSettings: typeof props.openSettings === "function" ? props.openSettings : undefined,
							}),
						],
					})
					: null;
				const streamExitBlock = (() => {
					const exit = rowDetail?.streamExit;
					if (exit === null || exit === undefined || typeof exit !== "object") return null;
					const status = exit.status ?? exit.code ?? exit.kind;
					const reasonRaw = exit.reason ?? exit.error;
					const errorText = typeof reasonRaw === "string" && reasonRaw.length > 0
						? fillLiteral(t("view.streamExit.error"), "{reason}", reasonRaw)
						: null;
					let text = null;
					if (status === "unconfirmed") {
						text = typeof exit.waitedMs === "number" && Number.isFinite(exit.waitedMs)
							? fillLiteral(t("view.streamExit.unconfirmed.waited"), "{ms}", String(exit.waitedMs))
							: t("view.streamExit.unconfirmed");
						if (errorText !== null) text = `${text}${errorText}`;
					} else if (status === "error") {
						text = errorText ?? fillLiteral(t("view.streamExit.error"), "{reason}", String(reasonRaw ?? ""));
					} else if (status === "exited-late") {
						text = t("view.streamExit.exited-late");
					}
					if (text === null) return null;
					return jsxRuntime.jsx("div", { className: "dsafm_review_source dsafm_stream_exit", children: text });
				})();
				const decisionCalls = [];
				if (typeof sourceRow.modelCalls === "number" && Number.isFinite(sourceRow.modelCalls)) {
					decisionCalls.push(fillLiteral(t("metric.calls.total"), "{n}", String(sourceRow.modelCalls)));
				}
				if (typeof sourceRow.attempts === "number" && Number.isFinite(sourceRow.attempts) && sourceRow.attempts > 0) {
					decisionCalls.push(fillLiteral(t("metric.calls.attempts"), "{a}", String(sourceRow.attempts)));
				}
				if (typeof sourceRow.formatRepairs === "number" && Number.isFinite(sourceRow.formatRepairs) && sourceRow.formatRepairs > 0) {
					decisionCalls.push(fillLiteral(t("metric.calls.formatRepairs"), "{b}", String(sourceRow.formatRepairs)));
				}
				if (typeof sourceRow.rateLimitRetries === "number" && Number.isFinite(sourceRow.rateLimitRetries) && sourceRow.rateLimitRetries > 0) {
					decisionCalls.push(fillLiteral(t("metric.calls.rateLimitRetries"), "{c}", String(sourceRow.rateLimitRetries)));
				}
				const decisionExtras = [];
				const sourceLabel = decisionSourceNorm === "model" ? t("source.model")
					: decisionSourceNorm === "rule" ? t("source.rule")
						: decisionSourceNorm === "human" ? t("source.human")
							: decisionSourceNorm === "timeout" ? t("source.timeout")
								: decisionSourceNorm === "failure" ? t("source.failure")
									: null;
				if (sourceLabel !== null) decisionExtras.push(fillLiteral(t("metric.sourceLine"), "{source}", sourceLabel));
				if (info.note !== null) decisionExtras.push(info.note);
				if (typeof rowDetail?.denialKind === "string" && rowDetail.denialKind.length > 0) {
					decisionExtras.push(fillLiteral(t("metric.denialKind"), "{kind}", rowDetail.denialKind));
				}
				if (decisionCalls.length > 0) decisionExtras.push(decisionCalls.join(" · "));
				if (reviewFailure !== null && reviewFailure !== undefined && typeof reviewFailure === "object") {
					const failureText = reviewFailure.failureCode === "provider-rate-limited"
						? t("cardstate.waiting.providerRateLimited")
						: (typeof reviewFailure.failureCategory === "string" ? enumOrRawOf("failureCategory", reviewFailure.failureCategory) : null);
					if (failureText !== null) decisionExtras.push(fillLiteral(t("metric.reviewFailure"), "{text}", failureText));
				}
				const timingParts = [];
				const timingMs = typeof rowDetail?.startedAt === "number" && typeof rowDetail?.endedAt === "number"
					? Math.max(0, rowDetail.endedAt - rowDetail.startedAt)
					: approvalMsOf(record);
				if (timingMs !== null && timingMs !== undefined) timingParts.push(fillLiteral(t("metric.timing.total"), "{v}", formatMillis(timingMs, t)));
				const addTiming = (key, ms) => {
					if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return;
					timingParts.push(fillLiteral(t(key), "{v}", formatMillis(ms, t)));
				};
				addTiming("metric.timing.queue", rowDetail?.queueMs);
				addTiming("metric.timing.assemble", rowDetail?.assembleMs);
				addTiming("metric.timing.review", rowDetail?.reviewMs);
				addTiming("metric.timing.human", rowDetail?.humanWaitMs);
				const usage = rowDetail?.usage;
				const token = (value) => (value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value));
				let usageText = null;
				if (usage !== null && usage !== undefined && typeof usage === "object") {
					const parts = [];
					if (typeof usage.inputTokens === "number" && Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0) {
						let inputText = fillLiteral(t("metric.usage.input"), "{v}", token(usage.inputTokens));
						if (typeof usage.cacheReadTokens === "number" && Number.isFinite(usage.cacheReadTokens) && usage.cacheReadTokens > 0) {
							inputText += fillLiteral(t("metric.usage.cacheRead"), "{v}", token(usage.cacheReadTokens));
						}
						parts.push(inputText);
					}
					if (typeof usage.outputTokens === "number" && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0) {
						parts.push(fillLiteral(t("metric.usage.output"), "{v}", token(usage.outputTokens)));
					}
					if (typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0) {
						parts.push(fillLiteral(t("usage.totalTokens"), "{n}", token(usage.totalTokens)));
					}
					if (parts.length > 0) usageText = parts.join(" · ");
				}
				if (usageText === null) usageText = t("metric.usage.none");
				const metricCards = [
					jsxRuntime.jsxs("div", { className: "dsafm_metric", children: [
						jsxRuntime.jsx("div", { className: "dsafm_metric_title", children: t("metric.title.model") }),
						jsxRuntime.jsx("div", { className: "dsafm_metric_value", children: modelValue }),
						modelSourceText === null ? null : jsxRuntime.jsx("div", { className: "dsafm_metric_sub", children: modelSourceText }),
						originalChoiceText === null ? null : jsxRuntime.jsx("div", { className: "dsafm_metric_sub", children: originalChoiceText }),
					] }, "metric:model"),
					jsxRuntime.jsxs("div", { className: "dsafm_metric", children: [
						jsxRuntime.jsx("div", { className: "dsafm_metric_title", children: t("metric.title.decision") }),
						jsxRuntime.jsx("div", { className: "dsafm_metric_value", children: t(info.key) }),
						decisionExtras.length === 0 ? null : jsxRuntime.jsx("div", { className: "dsafm_metric_sub", children: decisionExtras.join(" · ") }),
					] }, "metric:decision"),
					jsxRuntime.jsxs("div", { className: "dsafm_metric", children: [
						jsxRuntime.jsx("div", { className: "dsafm_metric_title", children: t("metric.title.timing") }),
						timingParts.length === 0 ? null : jsxRuntime.jsx("div", { className: "dsafm_metric_value", children: timingParts.join(" · ") }),
						equationOf(rowDetail),
					] }, "metric:timing"),
					jsxRuntime.jsxs("div", { className: "dsafm_metric", children: [
						jsxRuntime.jsx("div", { className: "dsafm_metric_title", children: t("metric.title.usage") }),
						jsxRuntime.jsx("div", { className: "dsafm_metric_value", children: usageText }),
					] }, "metric:usage"),
				];
				// —— 第三层：五个默认折叠抽屉 ——
				const activeDrawer = typeof drawerKey === "string" && drawerKey.startsWith(`${record.approvalId}\u0000`)
					? drawerKey.slice(record.approvalId.length + 1)
					: "";
				const shareReadsKey = rowDetail?.shareReads === true
					? "shareReads.allowed"
					: rowDetail?.shareReads === false ? "shareReads.disallowed" : "shareReads.notRecorded";
				const persistedKey = rowDetail?.persisted === true
					? "persisted.saved"
					: rowDetail?.persisted === false ? "persisted.unsaved" : "persisted.unknown";
				const detailDegraded = typeof detailRead.degraded === "string" && detailRead.degraded.length > 0
					? detailRead.degraded
					: typeof detailRead.reason === "string" ? detailRead.reason : "";
				const techPairs = [];
				// 技术标识表是「标签：值」两格：句子模板（如「故障码：{code}」）只取冒号前作标签，
				// 值只放字段原值，避免把整句再拼一遍（design §4.3）。
				const techLabelOf = (labelKey) => {
					const template = t(labelKey);
					const cut = template.indexOf("{");
					if (cut < 0) return template;
					return template.slice(0, cut).replace(/[\uFF1A:\s]+$/u, "");
				};
				const addTech = (labelKey, value) => {
					if (value === undefined || value === null || value === "") return;
					techPairs.push([techLabelOf(labelKey), String(value)]);
				};
				const addTechText = (labelKey, value) => {
					if (typeof value !== "string" || value.length === 0) return;
					techPairs.push([techLabelOf(labelKey), value]);
				};
				addTech("detail.callId", rowDetail?.callId);
				addTech("detail.reviewId", rowDetail?.reviewId);
				addTech("detail.preset", rowDetail?.preset === "auto-approve" ? labelOr("preset.builtin.auto-approve.label", rowDetail.preset) : rowDetail?.preset);
				addTech("detail.origin", enumText("origin", record.origin));
				if (typeof rowDetail?.delegationDepth === "number" && Number.isFinite(rowDetail.delegationDepth)) {
					addTechText("detail.delegationDepth", String(rowDetail.delegationDepth));
				}
				addTech("detail.shareReads", t(shareReadsKey));
				addTech("detail.persisted", t(persistedKey));
				addTech("detail.writeError", rowDetail?.writeError);
				addTech("detail.recordedAt", rowDetail?.recordedAt !== undefined ? formatClock(rowDetail.recordedAt) : null);
				addTech("detail.schemaVersion", rowDetail?.schemaVersion);
				addTech("detail.capture", enumText("capture", rowDetail?.capture));
				addTech("detail.failureCategory", enumText("failureCategory", sourceRow.failureCategory));
				addTech("detail.failureStage", enumText("stage", sourceRow.failureStage));
				if (typeof sourceRow.failureCode === "string" && sourceRow.failureCode.length > 0) {
					addTechText("detail.failureCode", sourceRow.failureCode);
				}
				if (typeof rowDetail?.decisionRuleKind === "string" && rowDetail.decisionRuleKind.length > 0) {
					const ruleKindText = rowDetail.decisionRuleKind === "hard" || rowDetail.decisionRuleKind === "guard"
						? t(`enum.ruleKind.${rowDetail.decisionRuleKind}`)
						: rowDetail.decisionRuleKind;
					addTechText("detail.decisionRule", ruleKindText);
				}
				if (escalationRaw !== null && escalationText !== null) {
					addTechText("detail.escalation", escalationText);
				}
				if (typeof rowDetail?.streamExit === "string" && rowDetail.streamExit.length > 0) {
					addTechText("detail.streamExit", rowDetail.streamExit);
				} else if (rowDetail?.streamExit !== null && typeof rowDetail?.streamExit === "object") {
					const exitStatus = rowDetail.streamExit.status ?? rowDetail.streamExit.code ?? rowDetail.streamExit.kind;
					if (typeof exitStatus === "string" && exitStatus.length > 0) addTechText("detail.streamExit", exitStatus);
				}
				if (rowDetail?.ruleHit !== null && typeof rowDetail?.ruleHit === "object") {
					const hit = rowDetail.ruleHit;
					if (typeof hit.rule === "string" && typeof hit.form === "string" && typeof hit.key === "string") {
						addTechText("detail.ruleHit", `${hit.rule} / ${hit.form} / ${hit.key}`);
					}
				}
				if (rowDetail?.reviewFailure !== null && rowDetail?.reviewFailure !== undefined && typeof rowDetail.reviewFailure === "object") {
					addTech("detail.reviewFailureCategory", enumText("failureCategory", rowDetail.reviewFailure.failureCategory));
					addTech("detail.reviewFailureStage", enumText("stage", rowDetail.reviewFailure.failureStage));
					if (typeof rowDetail.reviewFailure.failureCode === "string" && rowDetail.reviewFailure.failureCode.length > 0) {
						addTechText("detail.failureCode", rowDetail.reviewFailure.failureCode);
					}
				}
				addTech("detail.residualId", rowDetail?.residualId);
				addTech("detail.investigation", investigationTextOf(rowDetail?.investigation));
				addTech("detail.contextGaps", contextGapsTextOf(rowDetail?.contextGaps));
				if (detailDegraded.length > 0 && detailDegraded !== "none") {
					addTechText("detail.degradedCodes", detailDegraded);
				}
				if (typeof detailRead.readState === "string" && detailRead.readState.length > 0) {
					addTechText("detail.readState", enumText("readState", detailRead.readState) ?? detailRead.readState);
				}
				if (typeof detailRead.damagedLines === "number" && detailRead.damagedLines > 0) {
					addTechText("detail.damagedLinesCount", String(detailRead.damagedLines));
				}
				if (Array.isArray(detailRead.missing) && detailRead.missing.length > 0) {
					addTechText("detail.missingParts", detailRead.missing.join(", "));
				}
				if (Array.isArray(detailRead.degradedCodes)) {
					// 服务端另给码集时附在读取降级一行；无码不补。
				}
				const drawerDefs = [
					["reasoning", "drawer.reasoning"],
					["input", "drawer.input"],
					["prompt", "drawer.prompt"],
					["output", "drawer.output"],
					["tech", "drawer.tech"],
				];
				const drawerPanelOf = (key) => {
					if (key === "reasoning") return savedFieldSectionOf("reasoning", "drawer.reasoning", absentKeyOf("reasoning"), rowDetail.reasoning, null, null, detailFields);
					if (key === "input") return savedFieldSectionOf("input", "drawer.input", absentKeyOf("input"), rowDetail.input, null, null, detailFields);
					if (key === "prompt") return savedFieldSectionOf("prompt", "drawer.prompt", absentKeyOf("prompt"), rowDetail.prompt, null, null, detailFields);
					if (key === "output") {
						return jsxRuntime.jsxs(jsxRuntime.Fragment, {
							children: [
								savedFieldSectionOf("output", "drawer.output", absentKeyOf("output"), rowDetail.output, null, null, detailFields),
								jsxRuntime.jsx("div", { className: "dsafm_review_source", children: `${t("detail.finishReason")}${/[\u3400-\u9fff]/u.test(t("detail.finishReason")) ? "：" : ": "}${finishReasonTextOf(t, rowDetail.finishReason)}` }),
								rowDetail.truncated === true
									? jsxRuntime.jsx("div", { className: "dsafm_notice_bar dsafm_notice_inline", children: t("detail.generationTruncated") })
									: null,
							],
						});
					}
					if (key === "tech") {
						return techPairs.length === 0
							? jsxRuntime.jsx("div", { className: "dsafm_review_absent", children: t("absent.unknown") })
							: jsxRuntime.jsx("div", {
								className: "dsafm_kv",
								children: techPairs.map(([labelText, valueText], index) => jsxRuntime.jsxs("div", { className: "dsafm_kv_row", children: [
									jsxRuntime.jsx("span", { className: "dsafm_kv_key", children: labelText }),
									jsxRuntime.jsx("span", { className: "dsafm_kv_val", children: valueText }),
								] }, `kv:${index}`)),
							});
					}
					return null;
				};
				// 详情头与三层（design §4.3）：无「当前阶段」「审批已结束」冗余句。
				const detailHead = rowDetail === null
					? null
					: jsxRuntime.jsxs(jsxRuntime.Fragment, {
						children: [
							detailStatus === "partial" || detailRead.readState === "partial"
								? jsxRuntime.jsxs("div", {
									className: "dsafm_notice_bar dsafm_notice_inline",
									children: [
										jsxRuntime.jsx("span", { children: t("view.partial") }),
										typeof detailRead.damagedLines === "number" && detailRead.damagedLines > 0
											? jsxRuntime.jsx("span", { children: t("view.damagedLines") })
											: null,
										detailRead.tornLastLine === true ? jsxRuntime.jsx("span", { children: t("view.tornLastLine") }) : null,
										jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: retryDetail, children: t("view.reload") }),
									],
								})
								: null,
							detailStatus === "stale"
								? jsxRuntime.jsxs("div", {
									className: "dsafm_notice_bar dsafm_notice_inline",
									children: [
										jsxRuntime.jsx("span", { children: t("view.staleDetail") }),
										jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: retryDetail, children: t("view.reload") }),
									],
								})
								: null,
							rowDetail.persisted === false || rowDetail.unpersisted === true
								? jsxRuntime.jsx("div", { className: "dsafm_notice_bar dsafm_notice_inline", children: t("view.recordUnpersisted") })
								: null,
							rowDetail.truncated === true && rowDetail.rationaleTruncated === true ? null : null,
							rowDetail.rationaleTruncated === true
								? jsxRuntime.jsx("div", { className: "dsafm_notice_bar dsafm_notice_inline dsafm_review_rationale_truncated", children: t("detail.rationaleTruncated") })
								: null,
							jsxRuntime.jsxs("div", {
								className: "dsafm_reason_card",
								children: [
									reasonPills.length === 0
										? null
										: jsxRuntime.jsx("div", {
											className: "dsafm_pills",
											children: reasonPills.map(([id, text]) => jsxRuntime.jsx("span", { className: "dsafm_pill", children: text }, id)),
										}),
									reasonBody,
								],
							}),
							commandBox,
							metaLines.length === 0 ? null : jsxRuntime.jsx("div", { className: "dsafm_review_meta_lines", children: metaLines }),
							limitBlockOfDetail,
							reviewFailureLimitBlock,
							streamExitBlock,
							jsxRuntime.jsx("div", { className: "dsafm_metrics", children: metricCards }),
							jsxRuntime.jsxs("div", {
								className: "dsafm_drawers",
								children: [
									jsxRuntime.jsx("div", {
										className: "dsafm_drawer_tabs",
										role: "tablist",
										"aria-label": t("drawer.label"),
										children: drawerDefs.map(([key, labelKey]) => {
											const selected = activeDrawer === key;
											return jsxRuntime.jsx("button", {
												type: "button",
												role: "tab",
												"aria-selected": selected,
												"aria-controls": `dsafm_drawer_${record.approvalId}_${key}`,
												className: selected ? "dsafm_drawer_tab dsafm_drawer_tab_active" : "dsafm_drawer_tab",
												onClick: () => setDrawerKey((current) => {
													const ownKey = `${record.approvalId}\u0000${key}`;
													return current === ownKey ? "" : ownKey;
												}),
												children: t(labelKey),
											}, key);
										}),
									}),
									activeDrawer === ""
										? null
										: jsxRuntime.jsx("div", {
											className: "dsafm_drawer_panel",
											role: "tabpanel",
											id: `dsafm_drawer_${record.approvalId}_${activeDrawer}`,
											children: drawerPanelOf(activeDrawer),
										}),
								],
							}),
						],
					});
				return jsxRuntime.jsxs(
					"div",
					{
						className: "dsafm_review_item",
						children: [
							jsxRuntime.jsxs("button", {
								type: "button",
								className: "dsafm_review_head",
								"aria-expanded": open,
								onClick: () => setOpenId((value) => (value === record.approvalId ? "" : record.approvalId)),
								children: [
									jsxRuntime.jsx("span", { className: `dsafm_badge dsafm_badge_${info.tone}`, children: t(info.key) }),
									jsxRuntime.jsx("span", { className: "dsafm_review_summary", title: summaryText, children: summaryText }),
									jsxRuntime.jsx("span", { className: "dsafm_review_time", children: timeText }),
									jsxRuntime.jsx("span", { className: "dsafm_review_sub", children: subParts }),
									info.note === null ? null : jsxRuntime.jsx("span", { className: "dsafm_review_note", children: info.note }),
								],
							}),
							open
								? jsxRuntime.jsxs("div", {
									className: "dsafm_review_detail",
									children: [
										detailStatus === "error"
											? jsxRuntime.jsxs("div", {
												className: "dsafm_review_hint",
												children: [
													jsxRuntime.jsx("span", { className: "dsafm_hint dsafm_warn", children: t("view.detailLoadFailed") }),
													jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: retryDetail, children: t("view.retry") }),
												],
											})
											: detailStatus === "no-permission"
												? jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("detail.noPermission") })
											: detailStatus === "missing"
												? jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.detailMissing") })
											: detailStatus === "unconfirmed"
												? jsxRuntime.jsxs("div", {
													className: "dsafm_review_hint",
													children: [
														jsxRuntime.jsx("span", { className: "dsafm_hint dsafm_warn", children: t("view.partial") }),
														jsxRuntime.jsx("span", { className: "dsafm_review_note", children: t("view.noOutcomeUnknown") }),
														jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: retryDetail, children: t("view.reload") }),
													],
												})
												: rowDetail === null
													? jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.loading") })
													: detailHead,
									],
								})
								: null,
						],
					},
					record.approvalId,
				);
			});

			const pagingControls = pageMode && records.length > 0
				? earlierLoading
					? jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.loadingEarlier") })
					: earlierFailed
						? jsxRuntime.jsxs("div", {
							className: "dsafm_review_hint",
							children: [
								jsxRuntime.jsx("span", { className: "dsafm_hint dsafm_warn", children: t("view.loadEarlierFailed") }),
								jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: loadEarlier, children: t("view.retryLoadEarlier") }),
							],
						})
						: pageHasMore === true && typeof pageCursor === "string" && pageCursor.length > 0
							? jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: loadEarlier, children: t("view.loadEarlier") })
							: earliestReached
								? jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.earliest") })
								: null
				: null;

			return jsxRuntime.jsxs("div", {
				className: "dsafm_review",
				children: [
					bar,
					noticeBar,
					filteredRecords.length === 0
						? jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.filterEmpty") })
						: jsxRuntime.jsx("div", { className: "dsafm_review_list", children: rows }),
					pagingControls,
				],
			});
		}

		function SettingsCard(props) {
			// 槽位注入的 useNsT 优先（强制语言档）；旧宿主/直调测试没传时退回宿主 t（auto 行为）。
			const { t: hostT, useNsT, scope } = props;
			const t =
				typeof useNsT === "function"
					? useNsT(hostT)
					: typeof hostT === "function"
						? hostT
						: (key) => key;
			const rpcCall = typeof props.rpcCall === "function" ? props.rpcCall : null;
			const [snapshot, setSnapshot] = react.useState(() => scope.getSnapshot());
			// 暂存（requirements §6.1「只有保存才写」）：键＝字段路径（"." 连接），
			// 值＝{text}（FIELDS 文本）| {value}（结构化：presets/model/行表/布尔）| {clear}（恢复默认）。
			// 控件显示值＝暂存值 ?? 快照种子；暂存是组件本地 state，卸载即弃（离开页面丢弃，官方语义）。
			const [staged, setStaged] = react.useState({});
			// 映射表行工作副本（design §7.2）：承载行草稿与页面保持的编辑形态标记（modelCustom/providerCustom），
			// 不进字段暂存表；null＝未触碰（由快照种子现算）。只有四字段条件与选择的差异（含 clear）才写映射暂存条目。
			const [tableState, setTableState] = react.useState(null);
			// 模型并发映射表行工作副本（需求增补 H6，design §12.4）：与父模型映射同一语义——
			// null＝未触碰（种子现算），行草稿与 modelCustom 形态标记不进字段暂存表。
			const [concTableState, setConcTableState] = react.useState(null);
			// 「返回列表」后的下拉聚焦标记（design §7.2）：控件替换丢焦点，点按钮时按行号标记、下拉挂载时消费。
			const parentBackRef = react.useRef(-1);
			const providerBackRef = react.useRef(-1);
			// 进入自定义后的文本框聚焦标记（design §7.2）：同样按行号标记、文本框挂载时消费——
			// ref 回调随渲染更新身份会被反复调用，标记消费保证只在进入时聚焦一次，不在键入时挪动插入点。
			const parentEnterRef = react.useRef(-1);
			const providerEnterRef = react.useRef(-1);
			// 并发映射行的同套聚焦标记（design §12.4 复用父映射行编辑模式）。
			const concBackRef = react.useRef(-1);
			const concEnterRef = react.useRef(-1);
			const [phase, setPhase] = react.useState("idle");
			const [error, setError] = react.useState("");
			// 保存确认（design B §7「接受不等于确认」）：`accepted` 只表示宿主收单；暂存与行表副本在
			// 控制器推送的新快照回读核对通过后才清空。`confirming` 携带本批 ops 与保存时的快照对象
			// （对象身份判定「新快照」——revision 相同不证明未写入也不证明成功，以回读内容为准）。
			const [confirming, setConfirming] = react.useState(null);
			// 在途保存（design §10.2）：`saveFlightRef` 记下本批 ops、保存时快照、草稿代次与一个
			// 随原请求结算（成功/失败）改变的版本号——回读只决定状态行、不恢复保存入口；
			// 保存入口只在原请求结算（或页面刷新）后恢复。`flightVersion` 是该版本的渲染态，
			// 供渲染期读取「原请求仍未结算」。
			const saveFlightRef = react.useRef(null);
			const flightVersionRef = react.useRef(0);
			const [flightVersion, setFlightVersion] = react.useState(0);
			// 保存后的唯一状态行：saved／unconfirmed／mismatch／effectiveMismatch／unreset／noResponse。
			// 一次回读同时命中多类事实时只保留最靠前的一类（design §10.2），因此通常至多一项；
			// 失败由 phase==='failed' + error 承接，不另造第二条 role=status。
			const [notices, setNotices] = react.useState([]);
			// 本次保存的核对记录（design §10.2）：发出保存起保留本批写入与保存时快照，直到下一次
			// 保存；回读（快照推送与“重新读取”）据此核对，原请求结算失败后也按它核对一次。
			const saveBatchRef = react.useRef(null);
			// “重新读取”带出的新鲜生效值（design §10.2）：getState 下发的 configEffective 或
			// 失败时 null（不下发或带 configError 时不用于核对）；null 表示本次读取不提供新鲜来源。
			const effectiveSourceRef = react.useRef(null);
			// 生效值来源的更新计数（design §10.2）：getState 带回或清掉 configEffective 后，
			// 待复核 effect 要以同一份权威来源重跑；仅用 ref 不会触发重渲染，故另记版本。
			const [effectiveVersion, setEffectiveVersion] = react.useState(0);
			// 原请求始终不结算时保存入口保持禁用（design §10.2）：渲染读取。
			const flightPending = saveFlightRef.current !== null;
			// 生效层待复核：用户层相符而生效值不符（宿主物化滞后）时保留本批
			// ops——晚到的后续快照自动重核，通过即转入成功清理；「重新读取」按钮同场。用户层
			// 不符或 unset 未恢复＝写入未落，不自动重核（重试是正路）。
			const [pendingVerify, setPendingVerify] = react.useState(null);
			// 草稿代次戳（晚到回读不抹掉用户后续编辑）：渲染期比对字段暂存与两张
			// 行表的状态对象身份——任何编辑都会替换状态对象，身份一变即自增。保存提交时
			// 记下当时的代次；确认/自动重核的成功清理只在代次未变（用户没有在等待期间
			// 继续编辑）时清空草稿，晚到的旧批成功不抹掉新编辑。渲染期比对（非 effect）
			// 在异步回包应用时同样可得最新代次。
			const draftsStampRef = react.useRef({ staged: null, table: null, conc: null, stamp: 0 });
			// 成功确认会以程序方式清空草稿，代次同样变化；这不是用户编辑，不能把刚显示的成功提示清掉。
			const clearingSavedDraftRef = react.useRef(false);
			const draftsSeen = draftsStampRef.current;
			if (draftsSeen.staged !== staged || draftsSeen.table !== tableState || draftsSeen.conc !== concTableState) {
				draftsSeen.staged = staged;
				draftsSeen.table = tableState;
				draftsSeen.conc = concTableState;
				draftsSeen.stamp += 1;
			}
			// 编辑作废旧确认：确认/自动重核针对旧草稿；用户一改字段，
			// 旧票据立即失效，保存按钮恢复可点，下一次保存写入新草稿。晚到的旧快照不再匹配新编辑。
			// 设计 §10.2：编辑只清除「设置已保存。」「尚未确认」「生效值未应用」三类提示并作废旧确认；
			// 原请求未结算期间保存入口不恢复（保存按钮保持禁用的“保存中…”）。因此保存按钮是否禁用
			// 以 saveFlightRef 与结算版本号（flightVersion）为准，而不是 phase。
			const draftStampAtEditRef = react.useRef(draftsStampRef.current.stamp);
			const draftStamp = draftsStampRef.current.stamp;
			react.useEffect(() => {
				if (draftStampAtEditRef.current === draftStamp) return;
				draftStampAtEditRef.current = draftStamp;
				if (clearingSavedDraftRef.current === true) {
					clearingSavedDraftRef.current = false;
					return;
				}
				setConfirming(null);
				setPendingVerify(null);
				// 编辑作废旧确认：saved、unconfirmed、effectiveMismatch 都针对旧草稿
				// （未确认与生效层不符也由旧票据承接）。本次编辑作废掉这些事实后，phase 必须同步退出
				// failed——否则页脚落入 card.failed 失败状态，把「已提交未确认／已写入未生效」说成保存失败。
				// 只有**已收单进入确认等待**（confirming 非空且原请求已结算）才退出 saving：mutate RPC 仍在途时
				// 编辑不解除保存中，避免并发提交与旧批回包串台；原请求仍未结算期间保存入口不恢复。
				// mismatch、unreset、noResponse、failed 仍对当前草稿成立，保留到下次保存。
				const kept = notices.filter((fact) => fact.kind === "mismatch" || fact.kind === "unreset" || fact.kind === "noResponse");
				const dropped = kept.length !== notices.length;
				if (dropped) setNotices(kept);
				if (phase === "saving" && saveFlightRef.current === null) {
					setPhase("idle");
					setError("");
				} else if (dropped && kept.length === 0 && phase === "failed") {
					setPhase("idle");
					setError("");
				}
			}, [draftStamp, notices, phase, confirming]);
			const draftStampAtSaveRef = react.useRef(-1);
			// 生效层回读统一判定（确认路径与自动重核用**同一个 helper**，按参照
			// 快照区分「曾物化」与「从未物化」）：参照＝保存时快照（confirming/pendingVerify
			// 票据携带）。生效值在场→与写入比对；缺席→参照快照该路径在场＝曾物化而后缺席
			//（回退/移除＝未追上），参照亦缺席＝从未物化的派生/归一化字段（设置保存生效层核对既有语义，
			// 不判）。混合批里真正派生的字段在两路都恒为不判，不会把整批评复核卡死；曾物化
			// 的路径在两路都严格——首读消失与重核消失同判未追上。
			const effectiveReadbackOf = (reference, live, op) => {
				if (op.op === "unset") {
					const inherited = getPath(live?.base ?? reference?.base, op.path);
					return JSON.stringify(getPath(live?.value, op.path)) === JSON.stringify(inherited) ? "match" : "mismatch";
				}
				const effLive = getPath(live?.value, op.path);
				if (effLive !== undefined) {
					return JSON.stringify(effLive) === JSON.stringify(op.value) ? "match" : "mismatch";
				}
				return getPath(reference?.value, op.path) !== undefined ? "mismatch" : "ignore";
			};
			// 分组开合（requirements §6.1）：仅基本设置默认展开；开合是纯展示状态，不保存、不清草稿、
			// 不动暂存恢复默认与两张行表的编辑状态。关闭组用 `hidden` 保持字段挂载。
			// 初次打开只展开基本设置（requirements §6.1）；其余组收起，开合不改值、不丢草稿。
			const [openGroups, setOpenGroups] = react.useState({ [INITIAL_OPEN_GROUP]: true });
			// 组详情与 INV-10 资料用途问号入口的开合（requirements §6.1、§6.5、design §10.2）：
			// 问号独立于组表单开合，只改本地展示状态，不保存、不清草稿。
			const [openGroupHelp, setOpenGroupHelp] = react.useState({});
			const [catalog, setCatalog] = react.useState(null);
			// 组外故障提示与多选控件共用目录：undefined 尚未读取，null 读取失败。
			const [presetCatalogState, setPresetCatalogState] = react.useState(undefined);
			const [presetCatalogRestartHint, setPresetCatalogRestartHint] = react.useState(false);
			const [efforts, setEfforts] = react.useState({});
			// 审查模型不可用诊断（design §7.2）：设置页以无会话状态求值，取 global 与 rule 两类条目；
			// 求值失败或旧宿主无 modelIssues 字段时不渲染提示，不影响表单本身。
			const [issues, setIssues] = react.useState(null);
			// 配置健康（getState.configHealth / install.detail / configError）：配置整体无效时整张表单
			// 让位给只读配置错误块，按字段路径给出恢复办法（design §2.3）。
			const [configErrorState, setConfigErrorState] = react.useState(null);
			const [configHealth, setConfigHealth] = react.useState(null);
			// 全局接管状态（getState.takeover，design §10 RPC 边界）：配置健康与生效状态，不按默认预设折算。
			// 组摘要据此区分已接管、配置受阻与无法确认；不把模式开关当作已接管。读取失败或旧服务端无字段时保持 null。
			const [configState, setConfigState] = react.useState(null);
			const [savedAutoListed, setSavedAutoListed] = react.useState(false);
			// 插件所在宿主平台（getState.platform）：非 Windows 才显示共享盘平台限制（requirements 第 442 行）；
			// 旧服务端不下发或读取失败时保持 null，不凭猜测显示该限制。
			const [hostPlatform, setHostPlatform] = react.useState(null);
			// 补入缺失预设（requirements §6.4.8、design §11.3）：状态请求本身只读；
			// 只有用户点「添加」后才开始核对会话，确认必须携带服务端一次性标识。
			const [presetRepairState, setPresetRepairState] = react.useState(undefined);
			const [presetRepairPhase, setPresetRepairPhase] = react.useState("idle");
			const [presetRepairResult, setPresetRepairResult] = react.useState(null);
			const presetRepairIdsRef = react.useRef({ pageId: null, operationId: null });
			const presetRepairSeqRef = react.useRef(0);
			const presetRepairPreviewPendingRef = react.useRef(false);
		// 生效层接管名单与宿主预设目录快照（getState.triggerPresets，design §10.2“名单中的官方 `auto`”）：
		// 只按生效层判定名单是否含 `auto`，不看草稿；旧服务端无该字段时为 null，不猜名单。
		// 重取失败时保留上一次成功取得的快照（见下方 getState effect）。
		const [triggerPresets, setTriggerPresets] = react.useState(null);
		// 安装视图（getState.install，design §10.3、§4.7）：安装状态与本地文件服务三态；旧服务端无该字段时保持 null。
		const [installState, setInstallState] = react.useState(null);
		// getState 与并发健康快照（design §10.2、7.4）：首次读取未返回时不渲染空表单；
		// 失败或安装状态未知/失败时只显示说明与“重新读取”。重新读取为异步 RPC，期间显示中间态。
		const [getStatePhase, setGetStatePhase] = react.useState("loading");
		const [getStateRestartHint, setGetStateRestartHint] = react.useState(false);
		const [rereading, setRereading] = react.useState(false);
		const [concurrencyState, setConcurrencyState] = react.useState(null);
		// 设置页逐字段来源行（design §10.2）：只取 `getState.configSources`，客户端不拿快照 `user`/`base` 另判。
		// `null` 或缺键＝来源未知；旧服务端无该字段或从未取得时保持 null。
		const [configSources, setConfigSources] = react.useState(null);
			react.useEffect(() => scope.subscribe(() => setSnapshot(scope.getSnapshot())), [scope]);

			const catalogBlocked = configState?.blocked === true || installState?.status === "failed" || installState?.status === "unknown" || installState?.status === "restart-required" || getStatePhase === "failed";
			react.useEffect(() => {
				if (rpcCall === null) return undefined;
				if (catalogBlocked) {
					setCatalog(null);
					setEfforts({});
					return undefined;
				}
				let alive = true;
				Promise.resolve()
					.then(() => rpcCall("approveForMe/modelCatalog", {}))
					.then((response) => {
						if (alive && response?.ok === true) setCatalog(response.value);
					})
					.catch(() => {});
				return () => {
					alive = false;
				};
			}, [catalogBlocked]);

			/**
			 * 应用一次成功的 getState 快照（设置页诊断状态与并发健康行）。
			 * @param {object} response - `getState` 应答（`{ok, value}`）。
			 * @returns {void}
			 */
			const loadedOnceRef = react.useRef(false);
			const applyGetStateValue = (response) => {
				loadedOnceRef.current = true;
				if (Array.isArray(response.value?.modelIssues)) setIssues(response.value.modelIssues);
				const takeover = response.value?.takeover;
				setConfigState(takeover !== null && typeof takeover === "object"
					&& typeof takeover.active === "boolean" && typeof takeover.blocked === "boolean"
					? { active: takeover.active, blocked: takeover.blocked, reason: typeof takeover.reason === "string" ? takeover.reason : null }
					: null);
				const health = response.value?.configHealth;
				setConfigHealth(health !== null && typeof health === "object" ? health : null);
				const rawError = response.value?.configError;
				setConfigErrorState(typeof rawError === "string" && rawError.length > 0 ? rawError : null);
				setHostPlatform(typeof response.value?.platform === "string" && response.value.platform.length > 0 ? response.value.platform : null);
				setTriggerPresets(triggerPresetsOf(response.value?.triggerPresets));
				setSavedAutoListed(response.value?.savedAutoListed === true);
				const install = response.value?.install;
				setInstallState(install !== null && typeof install === "object" && typeof install.status === "string" ? install : null);
				const concurrency = response.value?.concurrency;
				setConcurrencyState(concurrency !== null && typeof concurrency === "object" ? concurrency : null);
				// 「查看设置」与来源行用服务端下发的唯一判定源（design §10.2）；缺失或形状不对时按读不到处理。
				const sources = response.value?.configSources;
				setConfigSources(sources !== null && typeof sources === "object" && !Array.isArray(sources) ? sources : null);
				// “重新读取”带出的新鲜生效值（design §10.2）：读取失败或服务无有效配置（configError 有值）
				// 时服务端不下发；缺失或形状不对时不用于核对。只认对象（不把数组当生效配置）。
				const effective = response.value?.configEffective;
				effectiveSourceRef.current = response.value?.configError === undefined
					&& effective !== null && typeof effective === "object" && !Array.isArray(effective)
					? effective
					: null;
				setEffectiveVersion((value) => value + 1);
			};
			/**
			 * getState 读取失败：清除依赖快照的诊断状态，页面进入“无法确认安装状态/未能读取设置”态。
			 * @returns {void}
			 */
			const failGetState = (reason = "") => {
				// 读取失败不带新鲜生效值（design §10.2）：本次“重新读取”不能用它核对，保持原有状态。
				effectiveSourceRef.current = null;
				if (isRestartRequiredServiceError(reason)) setGetStateRestartHint(true);
				if (loadedOnceRef.current !== true) {
					setIssues(null);
					setConfigState(null);
					setConfigErrorState(null);
					setConfigHealth(null);
					setHostPlatform(null);
					setInstallState(null);
					setConcurrencyState(null);
				}
				setGetStatePhase("failed");
			};
			// 诊断状态随配置修订重取：保存落库后提示与生效配置同步，不长期显示旧选择（design §6.2）。
			// 重取失败时触发名单保留上一次成功取得的快照（读不到不等于生效层已不含 auto）；
			// 从未取得过名单时保持 null。首次读取尚未返回时页面只显示“正在读取安装状态…”。
			react.useEffect(() => {
				if (rpcCall === null) {
					loadedOnceRef.current = true;
					setGetStatePhase("loaded");
					return undefined;
				}
				let alive = true;
				Promise.resolve()
					.then(() => rpcCall("approveForMe/getState", { sessionId: "" }))
					.then((response) => {
						if (alive !== true) return;
						if (response?.ok !== true || response.value === null || typeof response.value !== "object") {
							failGetState(response);
							return;
						}
						setGetStateRestartHint(isRestartRequiredInstall(response.value));
						applyGetStateValue(response);
						setGetStatePhase("loaded");
					})
					.catch((failure) => {
						if (alive === true) failGetState(failure);
					});
				return () => {
					alive = false;
				};
			}, [snapshot?.revision]);

		// 草稿代次戳在渲染期维护（见状态声明区的渲染期比对），无需 effect。

		/**
		 * 回读通过的清理（design §10.2）：代次未变才显示「设置已保存。」并清暂存；代次已变（等待期间
		 * 用户继续编辑）只退出确认，不显示已保存、不清新草稿。
		 * @returns {void}
		 */
		const settleSaveSuccess = () => {
			setPendingVerify(null);
			setPhase("idle");
			setError("");
			// 之后的迟到结算只恢复保存入口，不再重入确认（design §10.2）。
			if (saveBatchRef.current !== null) saveBatchRef.current.confirmed = true;
			// ISS-713/718：回读已确认生效时，保存请求可能永远不返回旧响应。立即释放保存入口并让该票据失效，
			// 迟到的旧成功/失败响应不能再改状态或覆盖之后的新草稿。
			const pendingFlight = saveFlightRef.current;
			if (pendingFlight !== null) {
				pendingFlight.confirmed = true;
				pendingFlight.settled = true;
				saveFlightRef.current = null;
				flightVersionRef.current = pendingFlight.generation + 1;
				setFlightVersion((value) => value + 1);
			}
			if (draftsStampRef.current.stamp === draftStampAtSaveRef.current) {
				setNotices([{ kind: "saved", fields: [] }]);
				clearingSavedDraftRef.current = true;
				setStaged({});
				// 行状态由新快照重建（design §7.2）：工作副本清空，编辑形态标记随之不在、回到列表形态。
				setTableState(null);
				// 并发映射同套重建（design §12.4 复用父映射行编辑模式）。
				setConcTableState(null);
			} else {
				setNotices([]);
			}
		};

		/**
		 * 回读比较用的值形状（design §10.2）：对象按键名排序；两张行表的行序只是编辑顺序，
		 * 按行身份排序后再比较（并发行按 provider／model，父模型规则按条件与目标）。字段内容的
		 * 对象键序、行序不同不代表写入不同，不能因 JSON 文本顺序判成「不符」。
		 * @param {string} pathKey - 字段路径（"." 连接）。
		 * @param {unknown} value - 用户层、生效值或本批写入的值。
		 * @returns {unknown} 可逐字比较的值。
		 */
		const readbackShapeOf = (pathKey, value) => {
			const shape = (item) => {
				if (Array.isArray(item)) return item.map(shape);
				if (item !== null && typeof item === "object") {
					const result = {};
					for (const key of Object.keys(item).sort()) result[key] = shape(item[key]);
					return result;
				}
				return item;
			};
			const normalized = shape(value);
			if (!Array.isArray(normalized)) return normalized;
			if (pathKey === "concurrency.models") {
				return normalized.slice().sort((left, right) => JSON.stringify([
					left?.provider ?? "", left?.model ?? "", left?.max ?? "",
				]).localeCompare(JSON.stringify([
					right?.provider ?? "", right?.model ?? "", right?.max ?? "",
				])));
			}
			if (pathKey === "reviewer.parentModelRules") {
				return normalized.slice().sort((left, right) => JSON.stringify([
					left?.match?.provider ?? "", left?.match?.model ?? "",
					left?.target?.provider ?? "", left?.target?.model ?? "", left?.effort ?? "",
				]).localeCompare(JSON.stringify([
					right?.match?.provider ?? "", right?.match?.model ?? "",
					right?.target?.provider ?? "", right?.target?.model ?? "", right?.effort ?? "",
				])));
			}
			return normalized;
		};
		/**
		 * 本批写入与回读值是否同义（design §10.2「归一方式与现有回读相同」）。
		 * @param {string} pathKey - 字段路径。
		 * @param {unknown} actual - 回读值。
		 * @param {unknown} expected - 本批写入值。
		 * @returns {boolean} 是否相等。
		 */
		const sameReadbackValue = (pathKey, actual, expected) =>
			JSON.stringify(readbackShapeOf(pathKey, actual)) === JSON.stringify(readbackShapeOf(pathKey, expected));

		/**
		 * 一次回读的事实（design §10.2）：用户层、生效层与本次回读见过的生效层物化路径。
		 * 用户层核对在前：set 路径取用户层值，unset 路径只认用户层键是否删除；生效层核对
		 * 只作补充——`configEffective` 在场时以其为准（宿主快照的生效值可能过期），缺席时按
		 * 参照快照区分「曾物化」与「从未物化」。unset 路径不按 `configEffective` 确认；
		 * `unsetEffective` 为 false 时（原请求未结算的核对）连快照生效值也不用于 unset。
		 * @param {object} batch - `{ops, snapshot}`（保存时的 ops 与参照快照）。
		 * @param {object | null} live - 当前宿主快照。
		 * @param {{effective?: object | null, observedPaths?: string[], unsetEffective?: boolean}} [options] - 核对选项。
		 * @returns {{mismatched: string[], unreset: string[], effMismatched: string[], effMaterialized: string[]}} 事实。
		 */
		const readbackFactsOf = (batch, live, { effective = null, observedPaths = [], unsetEffective = true } = {}) => {
			const mismatched = [];
			const unreset = [];
			const effMismatched = [];
			const effMaterialized = [];
			const observed = Array.isArray(observedPaths) ? observedPaths : [];
			for (const op of batch.ops) {
				const pathKey = op.path.join(".");
				const userValue = getPath(live?.user, op.path);
				if (op.op === "unset") {
					if (userValue !== undefined) {
						unreset.push(pathKey);
					} else if (unsetEffective && effective === null && effectiveReadbackOf(batch.snapshot, live, op) === "mismatch") {
						effMismatched.push(pathKey);
					}
					continue;
				}
				// 观察面先于用户层比对：外部写使该帧用户层暂不符时，首次出现的生效值也要记入，
				// 否则下一帧用户层恢复而生效值缺席会把曾物化的路径当从未物化。
				const effValue = getPath(live?.value, op.path);
				if (effValue !== undefined) effMaterialized.push(pathKey);
				if (!sameReadbackValue(pathKey, userValue, op.value)) {
					mismatched.push(pathKey);
					continue;
				}
				if (effective !== null) {
					if (!sameReadbackValue(pathKey, getPath(effective, op.path), op.value)) effMismatched.push(pathKey);
					continue;
				}
				if (effValue !== undefined) {
					if (!sameReadbackValue(pathKey, effValue, op.value)) effMismatched.push(pathKey);
					continue;
				}
				if (observed.includes(pathKey) || effectiveReadbackOf(batch.snapshot, live, op) === "mismatch") {
					effMismatched.push(pathKey);
				}
			}
			return { mismatched, unreset, effMismatched, effMaterialized };
		};

		/** 合并生效层物化观察面（只增不减）。 */
		const mergeObservedPaths = (previous, current) => {
			const before = Array.isArray(previous) ? previous : [];
			return [...new Set([...before, ...current])];
		};

		/**
		 * 保存已确认生效后，把本批写入值并入本地快照：新鲜 configEffective 优先，其次用户层
		 * 写入值。回读确认时宿主推送快照可能仍停在旧值；不并入就会清掉草稿后立刻回显旧值。
		 * @param {object} batch - `{ops}`。
		 * @param {object | null} effective - 新鲜生效值。
		 * @returns {object | null} 新快照（对象身份变化以触发界面与自动重核）。
		 */
		const adoptConfirmedSnapshot = (batch, effective) => {
			const live = scope.getSnapshot();
			if (live === null || typeof live !== "object" || batch === null) return live;
			const next = {
				...live,
				value: copyConfigValue(live.value ?? {}),
				user: copyConfigValue(live.user ?? {}),
			};
			if (next.value === null || typeof next.value !== "object") next.value = {};
			if (next.user === null || typeof next.user !== "object") next.user = {};
			const hasEffective = effective !== null && typeof effective === "object";
			for (const op of batch.ops) {
				if (op.op === "unset") {
					writePath(next.user, op.path, undefined, true);
					const effectiveValue = hasEffective ? getPath(effective, op.path) : getPath(live.base, op.path);
					if (effectiveValue === undefined) writePath(next.value, op.path, undefined, true);
					else writePath(next.value, op.path, copyConfigValue(effectiveValue), false);
					continue;
				}
				const effectiveValue = hasEffective ? getPath(effective, op.path) : undefined;
				const actual = effectiveValue === undefined ? op.value : effectiveValue;
				writePath(next.user, op.path, copyConfigValue(actual), false);
				writePath(next.value, op.path, copyConfigValue(actual), false);
			}
			return next;
		};

		/**
		 * 核对本批写入并落定状态（design §10.2）：用户层核对在前（快照 user 层），随后生效层核对
		 * （有新鲜生效值 configEffective 时以其为准）。本批全部相符时显示「设置已保存。」并按草稿代次
		 * 清暂存；否则只落定最靠前的一类事实（回读不符、生效值未应用、未恢复依次优先）及字段清单。
		 * @param {object} batch - `{ops, snapshot}`。
		 * @param {{effective?: object | null, observedPaths?: string[]}} [options] - 新鲜生效值；缺席时按快照核对。
		 * @returns {boolean} 是否已按成功清理。
		 */
		const checkBatch = (batch, { effective = null, observedPaths = [] } = {}) => {
			// 新鲜生效值独立于宿主快照：不含 unset 的批次按路径全部相等时即视为已写入并生效，
			// 不因快照用户层尚未更新而停在“不符”（design §10.2「用户层或新鲜生效值」一行）。
			const freshAll = effective !== null
				&& !batch.ops.some((op) => op.op === "unset")
				&& batch.ops.every((op) => sameReadbackValue(op.path.join("."), getPath(effective, op.path), op.value));
			if (freshAll) {
				setSnapshot(adoptConfirmedSnapshot(batch, effective));
				settleSaveSuccess();
				return true;
			}
			const facts = readbackFactsOf(batch, scope.getSnapshot(), { effective, observedPaths });
			if (facts.mismatched.length === 0 && facts.unreset.length === 0 && facts.effMismatched.length === 0) {
				setSnapshot(adoptConfirmedSnapshot(batch, effective));
				settleSaveSuccess();
				return true;
			}
			// 有未通过项：本批尚未确认（记录供迟到结算判断）。
			if (batch.settled !== true) batch.confirmed = false;
			setPhase("failed");
			const kind = facts.mismatched.length > 0
				? "mismatch"
				: facts.effMismatched.length > 0 ? "effectiveMismatch" : "unreset";
			// 只有生效层单独不符才保留本批供后续快照自动重核；用户层不符或 unset 未恢复要重试。
			setPendingVerify(kind === "effectiveMismatch"
				? { ...batch, effObservedPaths: mergeObservedPaths(batch.effObservedPaths, facts.effMaterialized) }
				: null);
			setNotices([{ kind, fields: kind === "mismatch" ? facts.mismatched : kind === "effectiveMismatch" ? facts.effMismatched : facts.unreset }]);
			setError("");
			return false;
		};

		react.useEffect(() => {
			if (confirming === null) return;
			if (snapshot === confirming.snapshot) return; // 旧镜像不作回读（对象身份＝新推送）。
			const pending = confirming;
			setConfirming(null);
			checkBatch(pending, { effective: effectiveSourceRef.current });
		}, [snapshot, confirming]);

		// 生效层自动重核：pendingVerify 在场时，每个新快照
		//（对象身份变化）重跑**与确认路径同一套**回读核对（同一 effectiveReadbackOf helper，
		// 同以保存时快照为参照）——unset 同样核对（用户层键再出现＝宿主把 unset 改写为继承值，
		// 未追上，不复判成功）。生效层缺席按**参照快照**定宽严：确认时在场＝曾物化，后来缺席
		// 是回退/移除＝未追上；确认时就缺席＝从未物化的派生字段＝不判（与确认路径同判——
		// 混合批里派生字段不会把整批判复核卡死）。通过即转入成功清理（草稿清理带代次守卫，
		// 晚到旧批不抹掉后续编辑）；仍不符则保持失败态（说明文字已由确认路径落定，不重复覆盖）。
		// reread 由此触发同一重核。
		react.useEffect(() => {
			if (pendingVerify === null) return;
			// 用户已继续编辑：旧票据由编辑副作用作废，不再重核（也不得把已清除的说明重新挂回）。
			if (typeof pendingVerify.draftStamp === "number" && draftsStampRef.current.stamp !== pendingVerify.draftStamp) return;
			if (snapshot === pendingVerify.snapshot) return;
			const facts = readbackFactsOf(pendingVerify, snapshot, { effective: effectiveSourceRef.current, observedPaths: pendingVerify.effObservedPaths });
			// 观察面累加：本轮见到物化的路径并入票据（只增不减；更新不改变快照引用）。
			const observedMerged = mergeObservedPaths(pendingVerify.effObservedPaths, facts.effMaterialized);
			if (observedMerged.length !== (Array.isArray(pendingVerify.effObservedPaths) ? pendingVerify.effObservedPaths.length : 0)) {
				setPendingVerify({ ...pendingVerify, effObservedPaths: observedMerged });
			}
			if (facts.mismatched.length === 0 && facts.unreset.length === 0 && facts.effMismatched.length === 0) {
				// 生效值已追上：按成功清理（与确认路径同套），并退出待复核；草稿清理带
				// 代次守卫——等待期间用户继续编辑过则保留草稿。
				setPendingVerify(null);
				setSnapshot(adoptConfirmedSnapshot(pendingVerify, effectiveSourceRef.current));
				settleSaveSuccess();
			}
			// 仍不符：保持已落定的“已写入配置，但尚未生效”说明，等宿主继续推送快照再重核；
			// 不在这条路上改写状态行（用户层暂不符可能只是外部写的一帧，观察面仍要累加）。
		}, [snapshot, pendingVerify, effectiveVersion]);

		// 确认等待超时（设置保存生效层核对「超时可见」）：宿主收单后迟迟不推新快照时，5 秒后离开「保存中」
		// 进入失败态并给出专用说明——confirming 保持在场（迟到快照仍按回读核对；保存按钮保持
		// 禁用，不引导重复提交），「重新读取」动作直接拉取控制器当前快照：宿主已写入但未推送的
		// 场景由此完成核对（对象身份变化触发上方确认 effect），未写入则状态如实保持。
		react.useEffect(() => {
			if (confirming === null) return undefined;
			const timer = setTimeout(() => {
				setPhase("failed");
				setError("");
				setNotices([{ kind: "unconfirmed", fields: [] }]);
			}, 5000);
			return () => clearTimeout(timer);
		}, [confirming]);

		/**
		 * 原请求未结算期间的核对（design §10.2）：用户层已等于本批写入（含 unset 键已删除）就当作
		 * 已收单——生效层相符显示“设置已保存。”，不符显示“{field} 已写入配置，但尚未生效。”并保留
		 * 本批自动重核；用户层未落且批次不含 unset 时，新鲜 configEffective 全部相符也可确认已写入。
		 * 其余情况保持无响应句（或等待状态），不落成其他句子。
		 * @param {object} flight - 在途保存票据。
		 * @param {object | null} effective - 新鲜生效值。
		 * @returns {'saved'|'effectiveMismatch'|'noResponse'} 核对结果。
		 */
		const checkWhilePending = (flight, effective) => {
			const live = scope.getSnapshot();
			const userFacts = readbackFactsOf(flight, live, { unsetEffective: false });
			const userOk = userFacts.mismatched.length === 0 && userFacts.unreset.length === 0;
			if (userOk) {
				const facts = readbackFactsOf(flight, live, { effective, observedPaths: flight.effObservedPaths, unsetEffective: false });
				// 用户层已落＝宿主已收单并写入；其后原请求结算只恢复保存入口，不改状态行。
				flight.confirmed = true;
				if (facts.effMismatched.length === 0) {
					setSnapshot(adoptConfirmedSnapshot(flight, effective));
					settleSaveSuccess();
					return "saved";
				}
				const observed = mergeObservedPaths(flight.effObservedPaths, facts.effMaterialized);
				flight.effObservedPaths = observed;
				setPendingVerify({ ...flight, effObservedPaths: observed });
				setPhase("failed");
				setNotices([{ kind: "effectiveMismatch", fields: facts.effMismatched }]);
				setError("");
				return "effectiveMismatch";
			}
			// 用户层无从核对时应靠新鲜生效值确认；含 unset 的批次不按生效值确认。
			if (!flight.ops.some((op) => op.op === "unset") && effective !== null) {
				const freshOk = flight.ops.every((op) => sameReadbackValue(op.path.join("."), getPath(effective, op.path), op.value));
				if (freshOk) {
					flight.confirmed = true;
					setSnapshot(adoptConfirmedSnapshot(flight, effective));
					settleSaveSuccess();
					return "saved";
				}
			}
			return "noResponse";
		};

		// 等待收单超时（design §10.2）：发出保存后 10 秒内没有结算就在状态行显示
		// “设置服务没有响应。请先重新读取，确认是否已保存。”并提供“重新读取”；草稿保留，保存按钮
		// 保持“保存中…”禁用。期间到来的新快照或“重新读取”都按本批写入核对（用户层在前，
		// 生效值以 configEffective 为准）：能确认已写入就转回读通过或尚未生效；确认不了就保持无响应句。
		react.useEffect(() => {
			if (!flightPending) return undefined;
			const timer = setTimeout(() => {
				const flight = saveFlightRef.current;
				if (flight === null || flight.confirmed === true) return;
				if (checkWhilePending(flight, effectiveSourceRef.current) === "noResponse") {
					setPhase("saving");
					setError("");
					setNotices([{ kind: "noResponse", fields: [] }]);
				}
			}, 10000);
			return () => clearTimeout(timer);
		}, [flightPending]);

		// 在途保存期间到来的新快照（design §10.2）：每个新快照对象按本批写入核对一次
		//（用户层在前，生效值以新鲜 configEffective 为准）：能确认已写入就转回读通过或尚未生效，
		// 确认不了就保持现有状态（无响应句/等待状态不变）。
		react.useEffect(() => {
			if (!flightPending) return;
			const flight = saveFlightRef.current;
			if (flight === null || flight.confirmed === true) return;
			if (snapshot === flight.snapshot) return;
			if (flight.lastCheckedSnapshot === snapshot) return;
			flight.lastCheckedSnapshot = snapshot;
			checkWhilePending(flight, effectiveSourceRef.current);
		}, [snapshot, flightPending]);

		/**
		 * 重新读取（需求 584、design §10.2）：异步重新调用 getState（带出新鲜生效值 configEffective）
		 * 并拉取控制器当前快照对象触发回读核对；期间显示“正在重新读取…”。失败时进入“未能读取设置。”，
		 * 不伪称成功，且草稿与原请求状态不变、保存按钮保持读取前的状态。
		 * @returns {void}
		 */
		const reread = () => {
			if (rereading) return;
			if (rpcCall === null) {
				try {
					const fresh = scope.getSnapshot();
					setSnapshot(fresh);
					if (saveFlightRef.current !== null) checkWhilePending(saveFlightRef.current, effectiveSourceRef.current);
				} catch {
					/* 控制器读取异常时保持现状：超时说明与草稿仍在，不伪称已核对 */
				}
				return;
			}
			setRereading(true);
			Promise.resolve()
				.then(() => rpcCall("approveForMe/getState", { sessionId: "" }))
				.then((response) => {
					if (response?.ok !== true || response.value === null || typeof response.value !== "object") {
						failGetState(response);
					} else {
						setGetStateRestartHint(isRestartRequiredInstall(response.value));
						setPresetCatalogRestartHint(false);
						applyGetStateValue(response);
						setGetStatePhase("loaded");
					}
					try {
						const fresh = scope.getSnapshot();
						setSnapshot(fresh);
						// “重新读取”按本批写入核对（design §10.2）：权威结果取决于 configEffective（新鲜来源）
						// 与快照 user 层，保存入口不因回读恢复。原请求未结算、等待确认或仅生效层待复核都在
						// 这里复核；读取失败时不核对，保持原状态。
						const flight = saveFlightRef.current;
						if (response?.ok === true) {
							if (flight !== null) {
								const result = checkWhilePending(flight, effectiveSourceRef.current);
								if (result === "noResponse" && notices.some((fact) => fact.kind === "noResponse")) {
									setNotices([{ kind: "noResponse", fields: [] }]);
								}
							} else if (confirming !== null) {
								const pendingConfirm = confirming;
								setConfirming(null);
								checkBatch(pendingConfirm, { effective: effectiveSourceRef.current });
							} else if (pendingVerify !== null) {
								checkBatch(pendingVerify, { effective: effectiveSourceRef.current, observedPaths: pendingVerify.effObservedPaths });
							}
						}
					} catch {
						/* 控制器读取异常时保持后续状态，不伪称已核对 */
					}
				})
				.catch((failure) => {
					failGetState(failure);
				})
				.then(() => {
					setRereading(false);
				});
		};

			/**
			 * 按需读档位表并写进缓存；同一引用只请求一次，失败时记空表（design §7.2）。
			 * @param {string} ref - 模型引用。
			 * @returns {void}
			 */
			const requestEfforts = (ref) => {
				if (rpcCall === null || splitRef(ref).model.length === 0 || efforts[ref] !== undefined) return;
				setEfforts((previous) => (previous[ref] === undefined ? { ...previous, [ref]: { efforts: [], loading: true } } : previous));
				fetchEfforts(rpcCall, ref).then((entry) => setEfforts((previous) => ({ ...previous, [ref]: entry })));
			};

			const user = snapshot?.user ?? {};
			const value = snapshot?.value ?? {};
			const base = snapshot?.base ?? {};
			const writable = snapshot?.writable === true;

			// 选择立即写进草稿。异步响应只更新按模型区分的档位表，不能改写模型、行或其他草稿。
			const resolveEffort = (choice) => {
				if (!choice.checkEffort) return choice;
				const ref = choice.ref ?? choice.model;
				const entry = efforts[ref];
				if (rpcCall && ref && (!entry || entry.loading)) return choice;
				const effort = entry?.efforts.some((item) => item.id === choice.effort) ? choice.effort : "";
				return { ...choice, effort, checkEffort: false };
			};
			const RULES_PATH = ["reviewer", "parentModelRules"];
			const MAP_KEY = RULES_PATH.join(".");
			const rulesSeedRaw = getPath(value, RULES_PATH);
			const rulesSeed = Array.isArray(rulesSeedRaw) ? rulesSeedRaw : [];
			const rulesBaseRaw = getPath(base, RULES_PATH);
			const rulesBase = Array.isArray(rulesBaseRaw) ? rulesBaseRaw : [];
			const mapStaged = staged[MAP_KEY];
			/** 映射表的显示行状态：clear 回落组合层默认；其余取页面工作副本（未触碰时由快照种子现算）。 */
			const displayTable =
				mapStaged !== undefined && mapStaged.clear === true
					? tableOf(rulesBase)
					: (tableState ?? tableOf(rulesSeed)).map(resolveEffort);
			// 重复条件防线（design §7.2）：按行条件键计数，涉事行显示行级错误并阻止保存。
			const conditionCounts = new Map();
			for (const row of displayTable) {
				const key = rowConditionKeyOf(row);
				if (key === null) continue;
				conditionCounts.set(key, (conditionCounts.get(key) ?? 0) + 1);
			}
			/**
			 * @param {object} row - 行状态。
			 * @returns {boolean} 行条件键在显示表中出现超过一次。
			 */
			const duplicateRow = (row) => {
				const key = rowConditionKeyOf(row);
				return key !== null && conditionCounts.get(key) > 1;
			};
			// rule 作用域的醒目提示按行条件配对（design §7.2）：条件键同一比较口径。
			const ruleIssues = issuesOf(issues, "rule");
			/**
			 * @param {object} row - 行状态。
			 * @returns {object[]} 条件键配对命中的提示（通常 0 或 1 条）。
			 */
			const rowIssuesOf = (row) => {
				const key = rowConditionKeyOf(row);
				if (key === null) return [];
				return ruleIssues.filter((issue) => key === conditionKeyOf(issue.ruleProvider, typeof issue.ruleModel === "string" ? issue.ruleModel : ""));
			};

		/**
			 * @param {string} key - 字段路径（"." 连接）。
			 * @param {object} entry - 暂存值（{text}/{value}/{clear}，只有保存才写库）。
			 * @returns {void}
			 */
			const stageEntry = (key, entry) => setStaged((previous) => ({ ...previous, [key]: entry }));
			/**
			 * @param {object} field - 字段定义。
			 * @param {string} text - 编辑文本。
			 * @returns {void}
			 */
			const stageText = (field, text) => stageEntry(field.path.join("."), { text });
			/**
			 * 暂存「恢复默认」（clear）：控件立即显示组合层默认值，保存时才落 unset。
			 * @param {readonly string[]} path - 字段路径。
			 * @returns {void}
			 */
			const stageClear = (path) => {
				const key = path.join(".");
				if (getPath(user, path) !== undefined) return stageEntry(key, { clear: true });
				setStaged((previous) => {
					const next = { ...previous };
					delete next[key];
					return next;
				});
			};
			/**
			 * @param {readonly string[]} path - 字段路径。
			 * @param {unknown} val - 结构化值（presets 数组 / model 对象 / 行表 / 布尔）。
			 * @returns {void}
			 */
			const stageValue = (path, val) => stageEntry(path.join("."), { value: val });


			/**
			 * FIELDS 字段的暂存显示文本：暂存 ?? base（clear）?? 快照种子（toDraft 现算）。
			 * @param {object} field - 字段定义。
			 * @returns {string} 显示文本。
			 */
			const draftOf = (field) => {
				const key = field.path.join(".");
				// 默认并发上限是 4，不是不限：快照里未写出该键时填入默认值；显式清空为 "" 才显示空的“留空表示不限”。
				const seeded = (raw) => (key === "concurrency.max" && raw === undefined ? 4 : raw);
				const entry = staged[key];
				if (entry === undefined) return toDraft(seeded(getPath(value, field.path)), field);
				if (entry.clear === true) return toDraft(seeded(getPath(base, field.path)), field);
				return entry.text ?? "";
			};

			/**
			 * 结构化字段的暂存显示值。
			 * @param {string} key - 字段路径（"." 连接）。
			 * @param {unknown} seed - 快照种子。
			 * @param {unknown} baseSeed - 组合层默认值（clear 时的显示值）。
			 * @returns {unknown} 显示值。
			 */
			const stagedSpecial = (key, seed, baseSeed) => {
				const entry = staged[key];
				if (entry === undefined) return seed;
				if (entry.clear === true) return baseSeed;
				return entry.value;
			};

			/**
			 * 覆盖标记（requirements §6.1）：只读用户层在场（键存在，不做值比较）——「已单独设置」
			 * 陈述用户配置层的持久状态，与暂存无关：未保存的改动不产生胶囊，保存落库后才出现；
			 * 暂存「恢复默认」在保存 unset 生效前胶囊仍在场。「恢复默认」按钮的在场另含暂存条目
			 * （见 fieldShell 覆盖组），与本函数无关。
			 * @param {readonly string[]} path - 字段路径。
			 * @returns {boolean} 是否显示「已单独设置」。
			 */
			const overriddenOf = (path) => getPath(user, path) !== undefined;

			/**
			 * 结构化字段的显示值与暂存入口（模型选择、行表、预设数组）。
			 * @param {readonly string[]} path - 字段路径。
			 * @param {(seed: unknown, baseSeed: unknown) => unknown} [normalize] - 种子归一化。
			 * @returns {{display: unknown, set: (next: unknown) => void}} 显示值与暂存函数。
			 */
			const specialDisplayOf = (path, normalize) => {
				const key = path.join(".");
				const norm = typeof normalize === "function" ? normalize : (raw) => raw;
				return {
					display: stagedSpecial(key, norm(getPath(value, path)), norm(getPath(base, path))),
					set: (next) => stageValue(path, next),
				};
			};

			/** 结构化字段的保存规格（与 FIELDS 同一条暂存 → 保存路径）；映射表单独处理（见 plan 内）。 */
			const SPECIAL_PLAN = [
				{ path: ["reviewer", "model"], toValue: (val) => val.model === "" ? "" : choiceOf(resolveEffort(val)) },
				{ path: ["trigger", "presets"], toValue: (val) => (Array.isArray(val) ? val : []) },
			];

			const mapOpsFor = (rows) => {
				const rules = persistableOf(rows.map(resolveEffort));
				return { rules, changed: JSON.stringify(rules) !== JSON.stringify(rulesSeed) };
			};
			/**
			 * 行表统一写入口（design §7.2）：行草稿进页面工作副本；四字段条件与选择有差异才写映射暂存条目，
			 * 差异消失时移除该条目——纯切换编辑形态、增删空行不构成「无改动」意义上的暂存，
			 * 「恢复默认」按钮不因此在场。行删除或映射字段「恢复默认」时工作副本随行集合重建、标记随原行销毁。
			 * @param {object[]} next - 新行状态表。
			 * @returns {void}
			 */
			const updateRows = (next) => {
				setTableState(next);
				if (next.some((row) => missingProvider(row) || row.checkEffort) || mapOpsFor(next).changed) {
					stageRows(next);
					return;
				}
				setStaged((previous) => {
					if (previous[MAP_KEY] === undefined) return previous;
					const nextStaged = { ...previous };
					delete nextStaged[MAP_KEY];
					return nextStaged;
				});
			};
			/**
			 * 暂存映射表的行状态（不即时写库）；持久化形状在保存计划里由 `persistableOf` 生成。
			 * @param {object[]} next - 新行状态表。
			 * @returns {void}
			 */
			const stageRows = (next) => stageValue(RULES_PATH, next);

			// 模型并发映射表（需求增补 H6，design §12.4）：一条暂存驱动 `concurrency.models` 一个路径。
			// 行状态 `{model 文本, max 文本, modelCustom 形态标记}`；保存计划投影成服务端行数组
			// `{provider, model, max}`，未选模型或路由不可解析的行不入保存计划，其余行的上限非负整数、
			// 路由不重复由保存计划校验。
			const CONCURRENCY_MODELS_PATH = ["concurrency", "models"];
			const CONCURRENCY_MODELS_KEY = CONCURRENCY_MODELS_PATH.join(".");
			/**
			 * 种子行归一：服务端 `{provider, model, max}`（design §9.2）→ 编辑行（完整路由引用，
			 * 上限转文本，空/坏值转空串）。provider 为空时按裸模型 id 呈现，保存计划再判非法。
			 * @param {unknown} raw - `concurrency.models` 配置值。
			 * @returns {{model: string, max: string}[]} 编辑行。
			 */
			const concRowsOf = (raw) =>
				(Array.isArray(raw) ? raw : [])
					.filter((row) => row !== null && typeof row === "object")
					.map((row) => {
						const provider = typeof row.provider === "string" ? row.provider.trim() : "";
						const model = typeof row.model === "string" ? row.model.trim() : "";
						return {
							model: provider.length > 0 && model.length > 0 ? `${provider}/${model}` : model,
							max: typeof row.max === "number" && Number.isFinite(row.max) ? String(row.max) : "",
						};
					});
			const concSeed = concRowsOf(getPath(value, CONCURRENCY_MODELS_PATH));
			const concBaseRows = concRowsOf(getPath(base, CONCURRENCY_MODELS_PATH));
			const concStagedEntry = staged[CONCURRENCY_MODELS_KEY];
			/** 显示行状态：clear 回落组合层默认；其余取页面工作副本（未触碰时由快照种子现算）。 */
			const concDisplayRows =
				concStagedEntry !== undefined && concStagedEntry.clear === true
					? concBaseRows
					: Array.isArray(concTableState)
						? concTableState
						: concSeed;
			/**
			 * 行表的持久化投影（design §12.4）：未选模型或路由不可解析的行跳过；其余行按服务端
			 * `ConcurrencyModelSchema` 落 `{provider, model, max}`（完整路由按首个斜杠拆分，模型 id
			 * 内后续斜杠保留）；上限为空或非非负整数的行同样跳过（非法行由保存计划整体阻止，
			 * 投影只服务差异比较与写入值——空串不得经 Number 强转成 0 混入暂存差异）。
			 * @param {object[]} rows - 行状态表。
			 * @returns {{provider: string, model: string, max: number}[]} 持久化形状。
			 */
			const concPersistableOf = (rows) =>
				rows
					.map((row) => {
						const model = typeof row?.model === "string" ? row.model.trim() : "";
						const parsed = parseConcurrencyRoute(model);
						return {
							provider: parsed?.provider ?? "",
							model: parsed?.model ?? "",
							max: typeof row?.max === "string" ? row.max.trim() : "",
						};
					})
					.filter((row) => row.model.length > 0 && row.provider.length > 0)
					.filter((row) => {
						if (row.max.length === 0) return false;
						const parsed = Number(row.max);
						return Number.isSafeInteger(parsed) && parsed >= 1;
					})
					.map((row) => ({ provider: row.provider, model: row.model, max: Number(row.max) }));
			const concSeedPersistable = concPersistableOf(concSeed);
			/**
			 * 并发行表统一写入口（与父映射 `updateRows` 同语义）：行草稿进工作副本；投影有差异才写
			 * 暂存条目，差异消失时移除——纯切换编辑形态、增删空行不构成「无改动」意义上的暂存。
			 * @param {object[]} next - 新行状态表。
			 * @returns {void}
			 */
			const updateConcRows = (next) => {
				setConcTableState(next);
				if (JSON.stringify(concPersistableOf(next)) !== JSON.stringify(concSeedPersistable)) {
					stageValue(CONCURRENCY_MODELS_PATH, next);
					return;
				}
				setStaged((previous) => {
					if (previous[CONCURRENCY_MODELS_KEY] === undefined) return previous;
					const nextStaged = { ...previous };
					delete nextStaged[CONCURRENCY_MODELS_KEY];
					return nextStaged;
				});
			};


			/**
			 * 只比较用户层：显式选择与继承值相同也要写入覆盖，无覆盖时不提交清除操作。
			 * @returns {{ops: object[], invalid: boolean, checkingEffort: boolean}} 路径操作、合法性及是否仍需核对档位。
			 */
			const plan = () => {
				const ops = [];
				let invalid = false;
				const checkingEffort = displayTable.some((row) => row.checkEffort) ||
					Boolean(resolveEffort(staged["reviewer.model"]?.value ?? {}).checkEffort);
				for (const field of FIELDS) {
					const entry = staged[field.path.join(".")];
					if (entry === undefined) continue;
					if (entry.clear === true) {
						if (getPath(user, field.path) !== undefined) ops.push({ op: "unset", path: field.path });
						continue;
					}
					const parsed = fromDraft(entry.text, field, t);
					if (parsed.ok !== true) {
						invalid = true;
						continue;
					}
					if (JSON.stringify(getPath(user, field.path)) === JSON.stringify(parsed.value)) continue;
					ops.push(parsed.value === undefined ? { op: "unset", path: field.path } : { op: "set", path: field.path, value: parsed.value });
				}
				for (const spec of SPECIAL_PLAN) {
					const entry = staged[spec.path.join(".")];
					if (entry === undefined) continue;
					if (entry.clear === true) {
						if (getPath(user, spec.path) !== undefined) ops.push({ op: "unset", path: spec.path });
						continue;
					}
					const nextValue = spec.toValue(entry.value);
					if (JSON.stringify(getPath(user, spec.path)) === JSON.stringify(nextValue)) continue;
					ops.push({ op: "set", path: spec.path, value: nextValue });
				}
				const mapEntry = staged[MAP_KEY];
				// 重复条件防线（design §7.2）对显示表恒生效：行级错误在场时保存一并阻止，
				// 包括未触碰映射只改其他字段时——错误在场却可保存会自相矛盾。
				const table = mapEntry !== undefined && mapEntry.clear !== true && Array.isArray(mapEntry.value) ? mapEntry.value : displayTable;
				const seen = new Set();
				for (const row of table) {
					if (missingProvider(row)) invalid = true;
					const key = rowConditionKeyOf(row);
					if (key === null) continue;
					if (seen.has(key)) {
						invalid = true;
						break;
					}
					seen.add(key);
				}
				if (mapEntry !== undefined) {
					if (mapEntry.clear === true) {
						if (getPath(user, RULES_PATH) !== undefined) ops.push({ op: "unset", path: RULES_PATH });
					} else if (invalid !== true) {
						const projection = mapOpsFor(mapEntry.value);
						if (projection.changed) {
							ops.push({ op: "set", path: RULES_PATH, value: projection.rules });
						}
					}
				}
				// 模型并发映射（需求增补 H6，design §12.4）：行级校验（路由可解析、上限非负整数、
				// 路由判重按解析后 provider 与 model 组键）任一不满足即非法草稿阻止保存；未选模型的
				// 行跳过（不入保存计划）。防线对显示表恒生效——含只改其他字段时，与父映射同一纪律。
				const concEntry = staged[CONCURRENCY_MODELS_KEY];
				const concTable =
					concEntry !== undefined && concEntry.clear !== true && Array.isArray(concEntry.value) ? concEntry.value : concDisplayRows;
				const concSeen = new Set();
				for (const row of Array.isArray(concTable) ? concTable : []) {
					const model = typeof row?.model === "string" ? row.model.trim() : "";
					if (model.length === 0) continue;
					const parsed = parseConcurrencyRoute(model);
					if (parsed === null) {
						invalid = true;
						break;
					}
					const rawMax = typeof row.max === "string" ? row.max.trim() : "";
					const maxValue = rawMax.length === 0 ? Number.NaN : Number(rawMax);
					if (!Number.isSafeInteger(maxValue) || maxValue < 1) {
						invalid = true;
						break;
					}
					if (concSeen.has(parsed.key)) {
						invalid = true;
						break;
					}
					concSeen.add(parsed.key);
				}
				if (concEntry !== undefined) {
					if (concEntry.clear === true) {
						if (getPath(user, CONCURRENCY_MODELS_PATH) !== undefined) {
							ops.push({ op: "unset", path: CONCURRENCY_MODELS_PATH });
						}
					} else if (invalid !== true) {
						const persistable = concPersistableOf(concEntry.value);
						if (JSON.stringify(persistable) !== JSON.stringify(concSeedPersistable)) {
							ops.push({ op: "set", path: CONCURRENCY_MODELS_PATH, value: persistable });
						}
					}
				}
				// 同任务并发（design §2.1/§2.3）：派生开关写 1/2，数字输入须 ≥2 的整数；
				// 恢复默认暂存 1（串行）。非法草稿阻止保存。
				const perTaskEntry = staged["concurrency.perTask"];
				if (perTaskEntry !== undefined) {
					if (perTaskEntry.clear === true) {
						if (getPath(user, ["concurrency", "perTask"]) !== undefined) {
							ops.push({ op: "unset", path: ["concurrency", "perTask"] });
						}
					} else {
						let nextPerTask;
						let perTaskOk;
						if (perTaskEntry.raw !== undefined) {
							const text = String(perTaskEntry.raw).trim();
							nextPerTask = Number(text);
							perTaskOk = text.length > 0 && Number.isSafeInteger(nextPerTask) && nextPerTask >= 2;
						} else {
							nextPerTask = typeof perTaskEntry.value === "number" ? perTaskEntry.value : Number.NaN;
							perTaskOk = Number.isSafeInteger(nextPerTask) && nextPerTask >= 1;
						}
						if (!perTaskOk) invalid = true;
						else if (JSON.stringify(getPath(user, ["concurrency", "perTask"])) !== JSON.stringify(nextPerTask)) {
							ops.push({ op: "set", path: ["concurrency", "perTask"], value: nextPerTask });
						}
					}
				}
				return { ops, invalid, checkingEffort };
			};

			const planNow = plan();
			const dirty = planNow.ops.length > 0 || planNow.invalid || planNow.checkingEffort;
			const presetRepairDirty = dirty;
			const presetRepairAliveRef = react.useRef(true);
			react.useEffect(() => {
				if (!presetRepairDirty && presetRepairResult?.status === "dirty-form") setPresetRepairResult(null);
			}, [presetRepairDirty, presetRepairResult]);
			react.useEffect(() => () => { presetRepairAliveRef.current = false; }, []);
			const presetRepairStatus = presetRepairPhase === "loading" || presetRepairPhase === "checking"
				? "checking"
				: presetRepairPhase === "submitting"
					? "submitting"
					: (presetRepairResult?.status ?? presetRepairState?.status);
			const newPresetRepairPageId = () => {
				try {
					if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return `page-${crypto.randomUUID()}`;
				} catch { /* 没有随机源时用页面本地值; 服务端只校验形状 */ }
				return `page-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
			};
			const forgetPresetRepairIds = () => {
				presetRepairIdsRef.current = { pageId: null, operationId: null };
			};
			const cancelPresetRepair = () => {
				const ids = presetRepairIdsRef.current;
				presetRepairSeqRef.current += 1;
				presetRepairPreviewPendingRef.current = presetRepairPhase === "checking";
				forgetPresetRepairIds();
				setPresetRepairResult(null);
				setPresetRepairPhase("idle");
				if (rpcCall !== null && typeof ids.operationId === "string") {
					try {
						Promise.resolve(rpcCall("approveForMe/presetRepairCancel", { pageId: ids.pageId, operationId: ids.operationId })).catch(() => {});
					} catch { /* 取消失败不阻断页面 */ }
				}
			};
			const recheckPresetRepair = () => {
				cancelPresetRepair();
				if (rpcCall === null) return;
				const token = presetRepairSeqRef.current + 1;
				presetRepairSeqRef.current = token;
				setPresetRepairPhase("checking");
				Promise.resolve()
					.then(() => rpcCall("approveForMe/presetRepairState", {}))
					.then((response) => {
						if (!presetRepairAliveRef.current || token !== presetRepairSeqRef.current) return;
						setPresetRepairState(response?.ok === true ? response.value ?? null : null);
					})
					.catch(() => {
						if (!presetRepairAliveRef.current || token !== presetRepairSeqRef.current) return;
						setPresetRepairState(null);
					})
					.finally(() => {
						if (presetRepairAliveRef.current && token === presetRepairSeqRef.current) setPresetRepairPhase("idle");
					});
			};
			const startPresetRepair = () => {
				if (presetRepairDirty) {
					setPresetRepairResult({ status: "dirty-form" });
					return;
				}
				if (rpcCall === null) return;
				const pageId = newPresetRepairPageId();
				const token = presetRepairSeqRef.current + 1;
				presetRepairSeqRef.current = token;
				presetRepairIdsRef.current = { pageId, operationId: null };
				presetRepairPreviewPendingRef.current = false;
				setPresetRepairResult(null);
				setPresetRepairPhase("checking");
				Promise.resolve()
					.then(() => rpcCall("approveForMe/presetRepairPreview", { pageId }))
					.then((response) => {
						const value = response?.ok === true ? response.value ?? null : null;
						if (!presetRepairAliveRef.current || token !== presetRepairSeqRef.current || presetRepairPreviewPendingRef.current) {
							// 离开页面或用户已取消：立即注销已生成的预览，不把标识留在服务端。
							if (value?.status === "preview" && typeof value.operationId === "string") {
								try {
									Promise.resolve(rpcCall("approveForMe/presetRepairCancel", { pageId, operationId: value.operationId })).catch(() => {});
								} catch { /* 已离开页面 */ }
							}
							return;
						}
						if (value?.status === "preview" && typeof value.operationId === "string") {
							presetRepairIdsRef.current = { pageId, operationId: value.operationId };
							setPresetRepairResult(value);
						} else {
							setPresetRepairResult(value ?? { status: "unknown" });
						}
						setPresetRepairPhase("idle");
					})
					.catch(() => {
						if (!presetRepairAliveRef.current || token !== presetRepairSeqRef.current) return;
						setPresetRepairResult({ status: "not-ready" });
						setPresetRepairPhase("idle");
					});
			};
			const confirmPresetRepair = () => {
				if (presetRepairDirty) {
					setPresetRepairResult({ status: "dirty-form" });
					return;
				}
				const ids = presetRepairIdsRef.current;
				if (rpcCall === null || typeof ids.pageId !== "string" || typeof ids.operationId !== "string") {
					setPresetRepairResult({ status: "stale" });
					return;
				}
				const token = presetRepairSeqRef.current + 1;
				presetRepairSeqRef.current = token;
				setPresetRepairPhase("submitting");
				Promise.resolve()
					.then(() => rpcCall("approveForMe/presetRepairConfirm", { pageId: ids.pageId, operationId: ids.operationId }))
					.then((response) => {
						if (!presetRepairAliveRef.current || token !== presetRepairSeqRef.current) return;
						setPresetRepairResult(response?.ok === true ? response.value ?? { status: "unknown" } : { status: "unknown" });
						forgetPresetRepairIds();
						setPresetRepairPhase("idle");
					})
					.catch(() => {
						if (!presetRepairAliveRef.current || token !== presetRepairSeqRef.current) return;
						setPresetRepairResult({ status: "unknown" });
						forgetPresetRepairIds();
						setPresetRepairPhase("idle");
					});
			};
			const presetRepairCopy = (status) => {
				switch (status) {
					case "missing": {
						const reason = presetRepairResult?.missingReason
							?? (presetRepairState?.missingReason ?? (presetRepairState?.oldTableOverride === true ? "old-table" : "plain"));
						if (reason === "old-table") return [t("presetRepair.oldTable")];
						if (reason === "catalog") return [t("presetRepair.catalogUnreadable")];
						return [t("presetRepair.missing")];
					}
					case "old-table": return [t("presetRepair.oldTable")];
					case "checking": return [t("presetRepair.checking")];
					case "submitting": return [t("presetRepair.submitting")];
					case "catalog-unreadable": return [t("presetRepair.catalogUnreadable")];
					case "not-writable": return [t("presetRepair.notWritable")];
					case "not-ready": return [t("presetRepair.notReady")];
					case "cannot-confirm": return [t("presetRepair.cannotConfirm")];
					case "shared-control": return [t("presetRepair.shared")];
					case "same-name": return [t("presetRepair.sameName")];
					case "would-change": return [t("presetRepair.wouldChange")];
					case "unsafe-now": return [t("presetRepair.unsafeNow")];
					case "restart-needed": return [t("presetRepair.restart")];
					case "stale": return [t("presetRepair.stale")];
					case "already-present": return [t("presetRepair.already")];
					case "added": return [t("presetRepair.added"), t("presetRepair.menuHint")];
					case "written-not-effective": return [t("presetRepair.writtenNotEffective"), t("presetRepair.guidance")];
					case "not-added": return [t("presetRepair.notAdded"), t("presetRepair.guidance")];
					case "unknown": return [t("presetRepair.unknown"), t("presetRepair.guidance")];
					case "recovery-failed": return [t("presetRepair.recoveryFailed"), t("presetRepair.guidance")];
					case "dirty-form": return [t("presetRepair.dirty")];
					case "cancelled": return [];
					default: return [];
				}
			};
			const presetRepairPanel = () => {
				if (presetRepairStatus === undefined || presetRepairStatus === null) return null;
				// 初始状态只显示设置页能操作的情形；只读/未就绪不把表单再无谓加长。
				if (presetRepairResult === null && (presetRepairStatus === "not-writable" || presetRepairStatus === "not-ready")) return null;
				if (presetRepairPhase === "loading") return null;
				if (presetRepairStatus === "preview") {
					const profile = presetRepairResult?.profile ?? presetRepairState?.profile ?? "";
					return jsxRuntime.jsxs("div", {
						className: "dsafm_repair dsafm_repair_confirm",
						role: "status",
						children: [
							jsxRuntime.jsx("p", { children: fillLiteral(t("presetRepair.confirmNeed"), "{profile}", profile) }),
							jsxRuntime.jsx("p", { children: t("presetRepair.confirmPreserve") }),
							jsxRuntime.jsx("p", { children: t("presetRepair.confirmUninstall") }),
							jsxRuntime.jsx("p", { children: t("presetRepair.sessionRead") }),
							jsxRuntime.jsx("p", { children: t("presetRepair.reload") }),
							jsxRuntime.jsxs("div", {
								className: "dsafm_repair_actions",
								children: [
									jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: confirmPresetRepair, children: t("presetRepair.confirm") }),
									jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: cancelPresetRepair, children: t("presetRepair.cancel") }),
									jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: recheckPresetRepair, children: t("presetRepair.recheck") }),
								],
							}),
						],
					});
				}
				if (presetRepairStatus === "checking" || presetRepairStatus === "submitting") {
					return jsxRuntime.jsxs("div", { className: "dsafm_repair", role: "status", children: [
						jsxRuntime.jsx("p", { children: presetRepairCopy(presetRepairStatus)[0] }),
						jsxRuntime.jsxs("div", {
							className: "dsafm_repair_actions",
							children: [jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: cancelPresetRepair, children: t("presetRepair.cancel") })],
						}),
					] });
				}
				const copy = presetRepairCopy(presetRepairStatus);
				if (copy.length === 0) return null;
				const canStart = (presetRepairStatus === "missing" || presetRepairStatus === "old-table")
					&& (presetRepairResult?.canAdd ?? presetRepairState?.canAdd) === true;
				const canRecheck = ["missing", "old-table", "catalog-unreadable", "already-present", "stale", "not-writable", "not-ready", "cannot-confirm", "shared-control",
					"same-name", "would-change", "unsafe-now", "restart-needed", "written-not-effective", "not-added", "unknown", "recovery-failed"].includes(presetRepairStatus);
				return jsxRuntime.jsxs("div", { className: "dsafm_repair", role: "status", children: [
					copy.map((text, index) => jsxRuntime.jsx("p", { children: text }, `repair:${index}`)),
					jsxRuntime.jsxs("div", {
						className: "dsafm_repair_actions",
						children: [
							canStart ? jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: startPresetRepair, children: t("presetRepair.add") }) : null,
							canRecheck ? jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: recheckPresetRepair, children: t("presetRepair.recheck") }) : null,
						],
					}),
				] });
			};
			const blocked = planNow.ops.length === 0 || planNow.invalid || planNow.checkingEffort || phase === "saving" || confirming !== null || flightPending;

			// 离开确认（requirements §6.1、design §10.2）：仅在草稿与生效层有差异时注册浏览器原生 beforeunload；
			// 无修改时不注册、不询问。容器内导航无法拦截，页面另持续显示“离开此页会丢失未保存的修改。”。
			react.useEffect(() => {
				if (dirty !== true) return undefined;
				if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
				const handleBeforeUnload = (event) => {
					if (event !== undefined && event !== null) {
						event.preventDefault();
						event.returnValue = "";
					}
					return "";
				};
				window.addEventListener("beforeunload", handleBeforeUnload);
				return () => {
					if (typeof window.removeEventListener === "function") {
						window.removeEventListener("beforeunload", handleBeforeUnload);
					}
				};
			}, [dirty]);

			/**
			 * 原请求结算（design §10.2）：结算成功（宿主已把回包并入快照）按本批写入核对；结算失败
			 * （宿主拒绝或传输错误，不论迟早）立即按本批写入核对一次——本地快照已写入就按回读通过，
			 * 未写入就显示“未能保存”。只用一次结算（`settled` 标志），重复调用无效。
			 * 已由回读确认过的本批（batch.confirmed）迟到结算只恢复保存入口，不改状态行、不重入确认。
			 * @param {object} flight - 在途保存票据。
			 * @param {boolean} accepted - 结算结果（宿主收单 true／拒绝 false／传输失败调用方传 false）。
			 * @param {string} failureMessage - 传输失败的原文（可为空）。
			 * @returns {void}
			 */
			const settleFlight = (flight, accepted, failureMessage = "") => {
				if (flight.settled === true || flight.generation !== flightVersionRef.current) return;
				flight.settled = true;
				flightVersionRef.current = flight.generation;
				setFlightVersion((value) => value + 1);
				if (saveFlightRef.current === flight) saveFlightRef.current = null;
				// 结算即退出“保存中…”——设计 §10.2 表：保存入口只在原请求结算后恢复；已拒绝/传输
				// 失败且回读未通过的批进入失败态（见下），收单成功但回读仍待确认的批进入确认等待。
				if (accepted === true) {
					const stale = draftsStampRef.current.stamp !== flight.draftStamp;
					if (stale === false && flight.confirmed !== true) {
						// 正常收单路径（回读尚未确认）：进入确认等待，由确认 effect 按新快照核对；新批提交
						// 替代旧复核——旧批的生效层待复核不再保留。回读已确认过（回读通过或“尚未生效”）的
						// 本批迟到结算只恢复保存入口（上面已清 saveFlightRef），不改状态行、不重入确认。
						setConfirming({ ops: flight.ops, snapshot: flight.snapshot, draftStamp: flight.draftStamp });
						setPendingVerify(null);
						setPhase("saving");
						setError("");
						setNotices([]);
					} else {
						// 本批已确认过，或等待期间已有新编辑（代次已变）：迟到结算只恢复保存入口。
						// 未确认时若仍停在 saving 以等待核对，这里退出保存中；状态行不变。
						setPhase((value) => (value === "saving" ? "idle" : value));
					}
					return;
				}
				// 已由回读确认过（回读通过或“尚未生效”）的本批迟到失败只恢复保存入口：不改状态行、
				// 不重入核对，已清掉的暂存不重建（design §10.2）。
				if (flight.confirmed === true) {
					setPhase((value) => (value === "saving" ? "idle" : value));
					return;
				}
				// 失败（宿主拒绝或传输错误，不论在 10 秒内还是超过 10 秒才到）：先按本批写入核对一次
				// （迟到失败同样先核对，已写入就不显示“未能保存”）；核对未写入才显示失败并恢复保存按钮。
				// 拒绝或传输失败的“未能保存。”是唯一状态句：核对过程留下的不符事实句属于“已结算回读”，
				// 不再叠加在这条路上（原请求未结算期间的回读核对仍只更新待核对票据，不改状态行）。
				if (checkBatch(flight, { effective: effectiveSourceRef.current }) === true) return;
				// 只剩生效层未追上（用户层已落）：按“已写入配置，但尚未生效”显示并保留自动重核，
				// 不把传输失败说成“未能保存”。
				const facts = readbackFactsOf(flight, scope.getSnapshot(), { effective: effectiveSourceRef.current });
				if (facts.mismatched.length === 0 && facts.unreset.length === 0 && facts.effMismatched.length > 0) return;
				setPendingVerify(null);
				setNotices([]);
				setPhase("failed");
				setError(failureMessage);
			};

			/**
			 * 保存：一次 `mutate` 写入全部暂存；`accepted` 只表示宿主收单（design B §7 接受不等于确认）——
			 * 暂存与行表副本保留到新快照回读核对通过（见确认 effect）；`false` 或传输失败立即失败态并
			 * 保留暂存（官方语义）。宿主控制器对「宿主拒绝」解析 false 而不抛错。
			 * @returns {void}
			 */
			const save = () => {
				const current = plan();
				if (current.ops.length === 0 || current.invalid || current.checkingEffort || phase === "saving" || confirming !== null || flightPending) return;
			// 记下草稿代次：必须在**发出时**（本批 ops 生成、收单
			// 回包之前）捕获——保存中控件仍可编辑（仅 !writable 禁用），宿主收单回包后再取
			// 会把回包前的新编辑并入「本批代次」，本批晚到的成功就会清掉这些新编辑。
			draftStampAtSaveRef.current = draftsStampRef.current.stamp;
				setPhase("saving");
				setError("");
				setNotices([]);
				// 新一代保存作废旧批的生效层待复核：否则旧票据会在新批等待期间读到新快照并误清新草稿。
				setPendingVerify(null);
				setConfirming(null);
				// 新鲜生效值属于上一次读取（design §10.2）：本次保存的核对必须等新的 getState，
				// 不能拿保存前的 configEffective 当本次写入的结论。
				effectiveSourceRef.current = null;
				// 在途保存票据（design §10.2）：保存入口只在原请求结算（成功/失败）或刷新后恢复；
				// 核对记录保留到下一次保存。
				const generation = flightVersionRef.current + 1;
				flightVersionRef.current = generation;
				const flight = {
					ops: current.ops,
					snapshot,
					draftStamp: draftsStampRef.current.stamp,
					generation,
					settled: false,
					confirmed: false,
				};
				saveFlightRef.current = flight;
				saveBatchRef.current = flight;
				setFlightVersion(generation);
				scope.mutate(current.ops).then(
					(accepted) => {
						settleFlight(flight, accepted === true, "");
					},
					(failure) => {
						settleFlight(flight, false, failure instanceof Error ? failure.message : String(failure));
					},
				);
			};

			/**
			 * 组详情开关（requirements §6.1、design §10.2）：右侧问号独立于左侧表单开合，Enter 与 Space
			 * 承载同一动作（`preventDefault` 防 Space 滚动与双触发）；展开区 `role="region"`、
			 * 无障碍名按 requirements §6.4.2 取「{group}：说明／收起说明」。
			 * @param {object} options - `label`/`helpId`/`open`/`setOpen`/`helpText`。
			 * @returns {object[]} 二元组 `[按钮, 展开区]`（收起时展开区为 null）。
			 */
			const helpToggleOf = (options) => {
				const { label, helpId, open, setOpen, helpText } = options;
				const toggle = () => setOpen((state) => !state);
				const nameOf = (isOpen) => {
					const word = t(isOpen ? "help.collapse" : "help.expand");
					return /[\u3400-\u9fff]/u.test(word) ? `${label}\uFF1A${word}` : `${word} for ${label}`;
				};
				const button = jsxRuntime.jsx("button", {
					type: "button",
					className: "dsafm_helpbtn dsafm_group_help",
					"aria-label": nameOf(open),
					"aria-expanded": open,
					"aria-controls": helpId,
					onClick: toggle,
					onKeyDown: (event) => {
						if (event.key !== "Enter" && event.key !== " ") return;
						event.preventDefault();
						toggle();
					},
					children: "?",
				});
				const region = open
					? jsxRuntime.jsx("div", { id: helpId, className: "dsafm_helpregion dsafm_group_helpregion", role: "region", "aria-label": nameOf(true), children: helpText })
					: null;
				return [button, region];
			};

		/**
		 * 字段外壳（requirements §6.1、§6.5、design §10.2）：标签行（label ＋覆盖组）→ 控件 → 常驻短句与来源行。
		 * 字段通用行不再挂说明按钮，详细说明由本组右侧问号的组详情按字段名称组织；问号入口仅在 INV-10 两处
		 * （默认审查模型行与每行模型选择规则）作为资料说明入口。
		 * 覆盖组＝`Tag`「已单独设置」＋文本按钮「恢复默认」（只暂存 `{clear}`，不写库）。
		 * `hint` 允许 `null`：数字字段不渲染外壳自己的常驻短句（官方 message 行承载，design §10.2），
		 * 此时无 `dsafm_f_hint` 段、`describedby` 不含 `hintId`；其余六类传参不变、行为不变。
		 * `note` 是常驻说明之后的就地提示（固定槽位：提示增减不改变其后兄弟节点的位置）。
		 * @param {object} options - `label`/`path`/`hint`/`note`/`onReset` 与 `control(controlId, describedby)`。
		 * @returns {object} 元素。
		 */
		const fieldShell = (options) => {
				const { label, path, hint, note, onReset, control, warn, after, labelExtra } = options;
				const suffix = path.join("-");
				const controlId = `${NS}-ctl-${suffix}`;
				const hintId = `${NS}-hint-${suffix}`;
				// hint 为 null（数字字段）时无外壳常驻短句段：describedby 不含 hintId，input 关联走官方原生通路。
				const describedby = hint === null ? "" : hintId;
				return jsxRuntime.jsxs("div", {
					// 稳定 key（React 协调按 key 对位）：.dsafm_form 的兄弟里组外提示（outsideNotices）随首组
					// 开合增减，无 key 时其后的字段与分组整体按位置前移一位，React 复用 DOM 节点——展开首组后
					// 焦点所在的标题节点会被换写成下一组标题（再按 Enter 展开错组）、收起后焦点掉到 body（真页探针实证）。
					key: `field:${suffix}`,
					className: "dsafm_field",
					id: `${NS}-field-${suffix}`,
					// 组外定位（design B「校验、故障与风险」）：外壳可编程聚焦；-1 不入 Tab 顺序，
					// 控件禁用或行无法精确定位时定位到外壳。
					tabIndex: -1,
					children: [
						jsxRuntime.jsxs("div", {
							className: "dsafm_f_head",
							children: [
								jsxRuntime.jsxs("div", {
									className: "dsafm_labelgroup",
									children: [
										jsxRuntime.jsx("label", { className: "dsafm_f_label", htmlFor: controlId, children: label }),
										labelExtra ?? null,
									],
								}),
								// 只读字段（onReset null，design B L22-25）：保留覆盖标记展示，不渲染重置按钮——
								// 该字段经宿主配置通道管理，本表无可撤销的覆盖动作。
								overriddenOf(path) || (onReset !== null && staged[path.join(".")] !== undefined)
									? jsxRuntime.jsxs("span", {
										className: "dsafm_badges",
										children: [
											overriddenOf(path)
												? jsxRuntime.jsx(primitives.Tag, { tone: "neutral", children: t("card.override") })
												: null,
											onReset !== null
												? jsxRuntime.jsx("button", {
													type: "button",
													className: "dsafm_reset",
													"aria-label": fillLiteral(t("card.resetField.aria"), "{field}", label),
													disabled: !writable,
													onClick: onReset,
													children: t("card.resetField"),
												})
												: null,
										],
									})
									: null,
							],
						}),
						control(controlId, describedby),
						hint === null ? null : jsxRuntime.jsx("p", { id: hintId, className: "dsafm_f_hint", children: hint }),
						// 就地提示（design §10.2“盘符类型查询不可用的提示”）：紧随常驻说明，固定槽位。
						note ?? null,
						// requirements §6.4「暂存清除覆盖，尚未保存」：只在用户本次暂存了 clear 时出现，
						// 说明保存后才取消该处的单独设置。
						staged[path.join(".")]?.clear === true
							? jsxRuntime.jsx("p", { className: "dsafm_f_hint", children: t("card.clearStagedNote") })
							: null,
					// 条件常驻醒目行（design §10.2）：风险句只在条件成立时出现；
					// 与常驻说明同序（控件 → 常驻说明 → 醒目行）。
					Array.isArray(warn) && warn.length > 0
						? jsxRuntime.jsxs("div", {
							className: "dsafm_f_warn dsafm_riskline",
							children: [
								riskIcon(),
								jsxRuntime.jsx("span", {
									className: "dsafm_riskparts",
									children: warn.flatMap((group, groupIndex) =>
										group.parts.map((part, partIndex) =>
											jsxRuntime.jsx("span", { className: "dsafm_riskpart", children: part }, `risk:${groupIndex}:${partIndex}`),
										),
									),
								}),
							],
						})
						: null,
					after ?? null,
					],
				});
			};

		/**
		 * 纯数字字段的输入与校验文案走官方 `SettingsValueField`（其 CSS 无失效令牌）；标签行与覆盖组外置到字段外壳——
		 * 官方组件不传 label/help/overridden（标签行由外壳自绘，详细说明归本组右侧问号，design §10.2），
		 * 覆盖组由外壳自绘。不传 label 时官方组件残留的空标签行由 `.dsafm_numhost` 收行选择器收起。
		 * 输入即秒（`unit:"s"`，design §2.1）：不再有毫秒换算读数行；存量生效值 `0` 未改动时原样显示
		 * 并在控件下方按旧语义说明「0 秒＝立即超时」（ND-4：不校验、不阻塞其他字段保存）。
		 * 上限字段（`blank:"unlimited"`，§2.3）：占位「不限」，旁置「清空设为「不限」」按钮——清空＝显式写 `""`，
		 * 与「恢复默认」（unset）是两种不同的保存计划。
		 * @param {object} field - 字段定义。
		 * @returns {object} 元素。
		 */
		const numberField = (field) => {
			const key = field.path.join(".");
			const entry = staged[key];
			const parsed = entry !== undefined && entry.clear !== true ? fromDraft(entry.text, field, t) : null;
			const invalid = parsed !== null && parsed.ok !== true;
			const invalidLabel = parsed !== null && parsed.ok === false ? parsed.error : fromDraft("invalid", field, t).error;
			const zeroNote = field.unit === "s" && entry === undefined && getPath(value, field.path) === 0
				? jsxRuntime.jsx("p", { className: "dsafm_f_hint", children: t("hint.timeoutZero") })
				: null;
			const unlimited = field.blank === "unlimited";
			const clearedToUnlimited = entry !== undefined && entry.clear !== true && (entry.text ?? "").trim().length === 0;
			return fieldShell({
				label: t(field.labelKey),
				path: field.path,
				hint: null,
				labelExtra: invalid ? jsxRuntime.jsx("span", { className: "dsafm_field_error", "aria-hidden": true, children: errorIcon() }) : null,
				warn: warnLineOf(field),
				onReset: () => stageClear(field.path),
				control: (controlId) =>
					jsxRuntime.jsxs(react.Fragment, {
						children: [
							// 官方组件只承载输入与校验文案（design §10.2）；空标签行与内边距由两条 numhost 承载规则处置。
							jsxRuntime.jsx("div", {
								className: "dsafm_numhost",
								children: jsxRuntime.jsx(primitives.SettingsValueField, {
									id: controlId,
									hint: t(`hint.${key}`),
									invalidLabel,
									numeric: true,
									disabled: !writable,
									invalid,
									text: draftOf(field),
									...(unlimited ? { placeholder: t(key === "concurrency.max" ? "option.blankUnlimited" : "option.unlimited") } : {}),
									onEdit: (text) => stageText(field, text),
								}),
							}),
							zeroNote,
							unlimited
								? jsxRuntime.jsx("button", {
									type: "button",
									className: "dsafm_button dsafm_clear_unlimited",
									disabled: !writable || clearedToUnlimited,
									onClick: () => stageText(field, ""),
									children: t("card.clearUnlimited"),
								})
								: null,
							// 来源行（design §10.2）：普通文字，草稿不改变这一行。
							jsxRuntime.jsx("p", { className: "dsafm_f_source", id: `${NS}-source-${key}`, children: sourceLineOf(key) }),
						],
					}),
			});
		};

			/**
			 * 设置页逐字段来源行（design §10.2 来源行）：`{source}` 只取 `getState.configSources` 的五项之一，
			 * `null` 或缺路径写「来源未知」；不从快照的 `user`/`base` 另判，草稿不改变这一行（保存后随 revision 重取）。
			 * @param {string} key - 字段路径（如 `reviewer.model`、`concurrency.models`）。
			 * @returns {string} 来源行文案。
			 */
			const sourceLineOf = (key) => {
				const raw = configSources !== null && typeof configSources === "object" ? configSources[key] : null;
				// 插件默认不逐项贴来源行，避免设置页被“来源：插件默认值”占满；仅改过/继承时显示来源。
				if (raw === "plugin-default") return "";
				const labelKey = `limit.source.${typeof raw === "string" ? raw : "unknown"}`;
				const label = t(labelKey);
				const sourceText = label === labelKey ? t("limit.source.unknown") : label;
				return fillLiteral(t("card.source"), "{source}", sourceText);
			};

			/**
			 * 模型下拉：目录里的全部引用，外加目录没有的当前值。
			 * @param {string} current - 当前模型引用。
			 * @param {(ref: string) => void} onChange - 选择回调。
			 * @param {string} [controlId] - 控件 id（标签行 htmlFor 指向第一个控件）。
			 * @param {string} [describedby] - aria-describedby。
			 * @param {string} [labelledby] - 同单元格列名元素 id（规则行，design §10.2）；缺省时名称由字段标签提供。
			 * @returns {object} 元素。
			 */
			const modelSelect = (current, onChange, controlId, describedby, ariaProps) =>
				jsxRuntime.jsxs("select", {
					id: controlId,
					className: "dsafm_input dsafm_model",
					value: current,
					title: current,
					disabled: !writable,
					"aria-describedby": describedby,
					...(ariaProps ?? {}),
					onChange: (event) => onChange(event.target.value),
					children: [
						jsxRuntime.jsx("option", { value: "", children: t("card.unset") }, ""),
						...modelRefsOf(catalog, current).map((ref) => jsxRuntime.jsx("option", { value: ref, children: ref }, ref)),
					],
				});

			/**
			 * 档位下拉：首项固定「自动选择」；模型未选定或未取到档位时置灰不可写（design §10.2）；
			 * @param {string} ref - 所属模型引用。
			 * @param {string} current - 当前档位。
			 * @param {(effort: string) => void} onChange - 选择回调。
			 * @param {string} [describedby] - 关联的常驻短句元素 id（需求 §6.4.1 第 433 行）。
			 * @param {string} [labelledby] - 同单元格列名元素 id（规则行）：给出时代替 aria-label，可访问名称与可见列名同源。
			 * @returns {object} 元素。
			 */
			const effortSelect = (ref, current, onChange, describedby, ariaProps) => {
				const loading = efforts[ref]?.loading === true;
				const view = effortOptions(efforts[ref], current, t("effort.default"), loading ? "" : t("card.effort.unsupported"));
				return jsxRuntime.jsxs("select", {
					className: "dsafm_input dsafm_effort",
					value: current,
					title: current.length === 0 ? t("effort.default") : current,
					...(ariaProps ?? { "aria-label": t("card.map.col.effort") }),
					"aria-describedby": typeof describedby === "string" ? describedby : undefined,
					disabled: !writable || loading || !view.writable,
					onChange: (event) => onChange(event.target.value),
					children: view.options.map((option) =>
						jsxRuntime.jsx(
							"option",
							{
								value: option.value,
								disabled: option.disabled === true,
								title: option.disabled === true ? option.label : undefined,
								children: option.label,
							},
							option.value,
						),
					),
				});
			};

			// 结构化字段的显示值（暂存优先；种子与组合层默认值经归一化后取用）；映射表显示值见 displayTable。
			const displayChoice = resolveEffort(specialDisplayOf(["reviewer", "model"], choiceOf).display);
			const displayPresets = specialDisplayOf(["trigger", "presets"], (raw) => (Array.isArray(raw) ? raw : [])).display;

			react.useEffect(() => {
				requestEfforts(displayChoice.model);
				for (const row of displayTable) requestEfforts(row.ref);
			});

			/** @type {(next: object) => void} 模型选择写入暂存（保存才写库）。 */
			const stageModel = (next) => stageValue(["reviewer", "model"], next);

			const chooseDefaultModel = (ref) => {
				requestEfforts(ref);
				const effort = ref ? displayChoice.effort : "";
				stageModel({ model: ref, effort, checkEffort: Boolean(effort) });
			};

			const chooseDefaultEffort = (effort) => {
				stageModel({ model: displayChoice.model, effort });
			};

			/**
			 * @param {number} index - 行号。
			 * @param {object} patch - 行字段补丁。
			 * @returns {void}
			 */
			const patchRow = (index, patch) =>
				updateRows(
					displayTable.map((row, position) => {
						if (position !== index) return row;
						return { ...row, ...patch };
					}),
				);
			/**
			 * 手输执行助手模型 id：完整纯 id 原样入行，不切斜杠、不剥前缀（design §6.2）。
			 * @param {number} index - 行号。
			 * @param {string} text - 输入文本。
			 * @returns {void}
			 */
			const typeRow = (index, text) => patchRow(index, { model: text, modelCustom: true });
			const chooseRowModel = (index, ref) => {
				requestEfforts(ref);
				const effort = ref ? displayTable[index].effort : "";
				patchRow(index, { ref, effort, checkEffort: Boolean(effort) });
			};
			/**
			 * 进入自定义后的文本框聚焦（design §7.2）：选「自定义…」时按行号标记，文本框挂载时消费——
			 * 聚焦并把插入点置于文本末尾；ref 回调随渲染重复触发时不重复聚焦。
			 * @param {{current: number}} markRef - 行号标记（useRef 保持）。
			 * @param {number} index - 行号。
			 * @returns {(node: HTMLInputElement | null) => void} 文本框挂载回调。
			 */
			const focusCustomInput = (markRef, index) => (node) => {
				if (!node || markRef.current !== index) return;
				markRef.current = -1;
				node.focus();
				const end = typeof node.value === "string" ? node.value.length : 0;
				try {
					node.setSelectionRange(end, end);
				} catch {
					// 不支持选区定位的控件只聚焦。
				}
			};
			/**
			 * 「返回列表」后的下拉聚焦（design §7.2）：控件替换丢焦点，点返回按钮时按行号标记，下拉挂载时消费标记并聚焦。
			 * @param {{current: number}} markRef - 行号标记（useRef 保持）。
			 * @param {number} index - 行号。
			 * @returns {(node: HTMLElement | null) => void} 下拉挂载回调。
			 */
			const focusBackSelect = (markRef, index) => (node) => {
				if (!node || markRef.current !== index) return;
				markRef.current = -1;
				node.focus();
			};
			/**
			 * 风险句按界面语言拼接（design B「校验、故障与风险」）：中文句以「。」结尾，直接相连；
			 * 英文句以「.」结尾，句间补一个空格，避免拼成「currently on.The wider」。
			 * @param {string[]} parts - 已翻译的风险句。
			 * @returns {string} 拼接文本。
			 */
			const joinRiskLines = (parts) => {
				let text = "";
				for (const part of parts) {
					if (part.length === 0) continue;
					if (text.length > 0 && !/[\u3400-\u9fff]/u.test(part)) text += " ";
					text += part;
				}
				return text;
			};
			/**
			 * 字段级常驻醒目行（design §7.2）：字段旁常驻风险句与组详情分开渲染，不藏进帮助。
			 * 生效值口径＝暂存草稿优先、空草稿回落快照生效值。
			 * @param {object} field - 字段定义。
			 * @returns {Array<{parts: string[], button: string}>} 风险组（无条件时为空）。
			 */
			const warnLineOf = (field) => {
				const risks = riskLinesByField.get(field.path.join("."));
				return risks === undefined ? [] : risks;
			};
			/**
			 * @param {object} field - 字段定义。
			 * @returns {object} 行元素；数字字段用官方 `SettingsValueField`，其余走字段外壳自绘。
			 */
			const fieldRow = (field) => {
				if (field.kind === "number") return numberField(field);
				const key = field.path.join(".");
				/**
				 * 选项的中文文案：`option.<字段路径>.<值>`；字典缺该键时退回原值（外部来源的值保持原样，design §7.2）。
				 * @param {string} option - 原值。
				 * @returns {string} 展示文案。
				 */
				const label = (option) => {
					const text = t(`option.${key}.${option}`);
					// 选项文案按字典原文显示；技术取值仍保存在设置里，不追加到标签（requirements §6.4.2）。
					return text === `option.${key}.${option}` ? option : text;
				};
				return fieldShell({
					label: t(field.labelKey),
					path: field.path,
					hint: t(`hint.${key}`),
					note: key === "reviewer.allowShareReads"
						? hostPlatform !== null && hostPlatform !== "win32"
							? jsxRuntime.jsx("div", { className: "dsafm_noteline dsafm_platform_notice", children: t("shareReads.platformLimit") })
							: null
						: null,
					warn: warnLineOf(field),
					onReset: () => stageClear(field.path),
					control: (controlId, describedby) =>
						jsxRuntime.jsxs(react.Fragment, {
							children: [
								field.kind === "select" || field.kind === "bool"
									? jsxRuntime.jsxs("select", {
									id: controlId,
									className: "dsafm_input",
									value: draftOf(field),
									disabled: !writable,
									"aria-describedby": describedby,
									onChange: (event) => stageText(field, event.target.value),
									children: [
										jsxRuntime.jsx("option", { value: "", children: t("card.value.unset") }),
										...(field.kind === "bool" ? ["true", "false"] : field.options).map((option) =>
											jsxRuntime.jsx(
												"option",
												{
													value: option,
													children: field.kind === "bool"
														? t(option === "true" ? "card.bool.on" : "card.bool.off")
														: key === "rules.h2Mode" && option === "recurse-and-autovar"
															? `${label(option)} · ${t("tag.experimental")}`
															: label(option),
												},
												option,
											),
										),
									],
								})
							: field.kind === "lines"
								? jsxRuntime.jsx("textarea", {
										id: controlId,
										className: "dsafm_input dsafm_area",
										value: draftOf(field),
										disabled: !writable,
										rows: 4,
										"aria-describedby": describedby,
										onChange: (event) => stageText(field, event.target.value),
									})
								: jsxRuntime.jsx("input", {
										id: controlId,
										className: "dsafm_input",
										type: "text",
										value: draftOf(field),
									disabled: !writable,
									"aria-describedby": describedby,
									onChange: (event) => stageText(field, event.target.value),
								}),
								// 来源行（design §10.2）：紧随字段控件之后，普通文字。
								jsxRuntime.jsx("p", { className: "dsafm_f_source", id: `${NS}-source-${field.path.join(".")}`, children: sourceLineOf(field.path.join(".")) }),
							],
						}),
				});
			};

				/**
			 * 规则表／并发表单元格（design §10.2「规则表与并发表的窄布局」）：列名元素在上、控件在下，
			 * 列名 id 供同单元格控件的 aria-labelledby 引用；宽容器下列名视觉隐藏、窄容器下可见。
			 * @param {string} labelId - 列名元素 id。
			 * @param {string} text - 列名文字（与表头同一字典键）。
			 * @param {object} content - 单元格内容（控件，或堆叠多个控件的容器）。
			 * @returns {object} 元素。
			 */
			const cellOf = (labelId, text, content) =>
				jsxRuntime.jsxs("div", {
					className: "dsafm_cell",
					children: [jsxRuntime.jsx("span", { id: labelId, className: "dsafm_cell_label", children: text }), content],
				});
			/**
			 * 表格行控件的可访问名称（requirements 601、design 1505–1506）：单行时经列名元素；
			 * 多行时按“第 {row} 行：{field}”组成，行号随增删重新生成。
			 * @param {string} labelId - 列名元素 id。
			 * @param {string} fieldText - 列名文字。
			 * @param {number} rowIndex - 行下标（从 0 起）。
			 * @param {number} rowCount - 当前行数。
			 * @returns {object} 供控件展开的 aria 属性。
			 */
			const tableAriaFor = (labelId, fieldText, rowIndex, rowCount) => {
				if (!(rowCount > 1)) return labelId ? { "aria-labelledby": labelId } : { "aria-label": fieldText };
				let text = fillLiteral(t("a11y.rowField"), "{row}", String(rowIndex + 1));
				text = fillLiteral(text, "{field}", fieldText);
				return { "aria-label": text };
			};
			const backName = (field, index, count) => tableAriaFor(null, count > 1 ? field + " " + t("card.map.backToList") : t("card.map.backToList"), index, count);
			/**
			 * 表格删除按钮的可访问名称：多行时“删除第 {row} 行”，单行保留可见文字。
			 * @param {number} rowIndex - 行下标（从 0 起）。
			 * @param {number} rowCount - 当前行数。
			 * @returns {string} 可访问名称。
			 */
			const tableRemoveNameOf = (rowIndex, rowCount) =>
				rowCount > 1 ? fillLiteral(t("a11y.removeRow"), "{row}", String(rowIndex + 1)) : t("card.map.remove");
			/** 规则表第 index 行 column 列的列名元素 id（列名与控件成对，id 随行号区分）。 */
			const mapLabelId = (index, column) => `${NS}-map-${index}-${column}`;
			/** 模型并发表第 index 行 column 列的列名元素 id。 */
			const cmapLabelId = (index, column) => `${NS}-cmap-${index}-${column}`;
			/**
			 * 作用范围列（design §10.2）：下拉两选项（任意 provider 默认／指定 provider）；选「指定」时
			 * 行内出现 provider 选择——选项来自目录 providers，目录不可读或选「自定义…」时手输；
			 * 目录可读时手输形态带「返回列表选择」按钮，目录不可读时无返回按钮（下拉无可列项）。
			 */
			const providerDefault = () => (catalog?.providers ?? [])[0]?.id ?? "";
			/**
			 * @param {object} row - 行状态。
			 * @param {number} index - 行号。
			 * @returns {object} 元素。
			 */
			const providerCell = (row, index) => {
				if (row.providerCustom === true || catalog === null) {
					const manualInput = jsxRuntime.jsx("input", {
						className: "dsafm_input dsafm_map_provider",
						type: "text",
						value: typeof row.provider === "string" ? row.provider : "",
						title: typeof row.provider === "string" ? row.provider : "",
						placeholder: t("card.map.placeholder.provider"),
						disabled: !writable,
						...tableAriaFor(null, t("card.map.placeholder.provider"), index, displayTable.length),
						onChange: (event) => patchRow(index, { provider: event.target.value }),
						ref: catalog !== null && row.providerCustom === true ? focusCustomInput(providerEnterRef, index) : undefined,
					});
					if (catalog === null) return manualInput;
					return jsxRuntime.jsxs("div", {
						className: "dsafm_map_custom",
						children: [
							manualInput,
							jsxRuntime.jsx("button", {
								type: "button",
								className: "dsafm_button dsafm_map_back",
								disabled: !writable,
								onClick: () => {
									providerBackRef.current = index;
									patchRow(index, { providerCustom: false });
								},
								...backName(t("card.map.placeholder.provider"), index, displayTable.length),
								children: t("card.map.backToList"),
							}),
						],
					});
				}
				const ids = catalog.providers.map((provider) => provider.id);
				const current = typeof row.provider === "string" ? row.provider : "";
				return jsxRuntime.jsxs("select", {
					className: "dsafm_input dsafm_map_provider",
					value: current === "" || ids.includes(current) ? current : "__keep__",
					title: current,
					disabled: !writable,
					...tableAriaFor(null, t("card.map.placeholder.provider"), index, displayTable.length),
					ref: focusBackSelect(providerBackRef, index),
					onChange: (event) => {
						const next = event.target.value;
						if (next === "__custom__") {
							providerEnterRef.current = index;
							patchRow(index, { providerCustom: true });
							return;
						}
						if (next !== "__keep__") patchRow(index, { provider: next });
					},
					children: [
						jsxRuntime.jsx("option", { value: "", children: t("card.map.placeholder.provider") }, ""),
						...ids.map((id) => jsxRuntime.jsx("option", { value: id, children: id }, id)),
						current !== "" && !ids.includes(current)
							? jsxRuntime.jsx("option", { value: "__keep__", children: current }, "__keep__")
							: null,
						jsxRuntime.jsx("option", { value: "__custom__", children: t("card.map.custom") }, "__custom__"),
					],
				});
			};
			/**
			 * 作用范围单元格：列名「作用范围」之下是匹配范围下拉，指定供应商时再堆叠供应商控件，
			 * 供应商控件单独使用“供应商 ID”作为名称。
			 * @param {object} row - 行状态。
			 * @param {number} index - 行号。
			 * @returns {object} 元素。
			 */
			const scopeCell = (row, index) => {
				const labelId = mapLabelId(index, "scope");
				const named = row.provider !== null;
				return cellOf(
					labelId,
					t("card.map.col.scope"),
					jsxRuntime.jsxs("div", {
						className: "dsafm_map_scope",
						children: [
							jsxRuntime.jsxs("select", {
								className: "dsafm_input dsafm_map_scope_mode",
								value: named ? "named" : "any",
								disabled: !writable,
								...tableAriaFor(labelId, t("card.map.col.scope"), index, displayTable.length),
								onChange: (event) =>
									event.target.value === "named"
										? patchRow(index, { provider: providerDefault(), providerCustom: false })
										: patchRow(index, { provider: null, providerCustom: false }),
								children: [
									jsxRuntime.jsx("option", { value: "any", children: t("option.scope.any") }, "any"),
									jsxRuntime.jsx("option", { value: "named", children: t("option.scope.named") }, "named"),
								],
							}),
							named ? providerCell(row, index) : null,
						],
					}),
				);
			};
			/**
			 * 执行助手模型列：回显由作用范围决定——任意 provider 显示纯模型 id；指定 provider 显示
			 * provider 与 id 的拼接（design §6.2）。指定 provider 时只列该 provider 的模型，选项值＝拼接值，
			 * 选择经目录键查回纯 id，不对选择文本做斜杠切分；任意 provider 时按完整纯 id 去重并附 provider
			 * 信息。目录不可读保留原值，「自定义…」与目录缺项值走手输（完整纯 id 原样入行，不切不剥）；
			 * 手输形态带「返回列表选择」按钮双向切换，进入聚焦文本框、返回聚焦下拉（design §10.2）。
			 */
			const agentModelCell = (row, index) => {
				const labelId = mapLabelId(index, "parent");
				if (row.modelCustom === true) {
					return cellOf(
						labelId,
						t("card.map.col.parent"),
						jsxRuntime.jsxs("div", {
							className: "dsafm_map_custom",
							children: [
								jsxRuntime.jsx("input", {
									className: "dsafm_input dsafm_map_parent",
									type: "text",
									value: row.model,
									title: row.model,
									placeholder: t("card.map.placeholder.parent"),
									disabled: !writable,
									...tableAriaFor(labelId, t("card.map.col.parent"), index, displayTable.length),
									onChange: (event) => typeRow(index, event.target.value),
									ref: focusCustomInput(parentEnterRef, index),
								}),
								jsxRuntime.jsx("button", {
									type: "button",
									className: "dsafm_button dsafm_map_back",
									disabled: !writable,
									onClick: () => {
										parentBackRef.current = index;
										patchRow(index, { modelCustom: false });
									},
									...backName(t("card.map.col.parent"), index, displayTable.length),
									children: t("card.map.backToList"),
								}),
							],
						}),
					);
				}
				const named = row.provider !== null && typeof row.provider === "string" && row.provider.length > 0;
				if (named) {
					const echo = row.model === "" ? "" : `${row.provider}/${row.model}`;
					const models = (catalog?.providers ?? []).find((entry) => entry.id === row.provider)?.models ?? [];
					const byEcho = new Map(models.map((model) => [`${row.provider}/${model.id}`, model.id]));
					return cellOf(
						labelId,
						t("card.map.col.parent"),
						jsxRuntime.jsxs("select", {
							className: "dsafm_input dsafm_map_parent",
							value: echo,
							title: echo,
							disabled: !writable,
							...tableAriaFor(labelId, t("card.map.col.parent"), index, displayTable.length),
							ref: focusBackSelect(parentBackRef, index),
							onChange: (event) => {
								const next = event.target.value;
								if (next === "__custom__") {
									parentEnterRef.current = index;
									patchRow(index, { modelCustom: true });
									return;
								}
								const id = byEcho.get(next);
								if (id !== undefined) patchRow(index, { model: id, modelCustom: false });
							},
							children: [
								jsxRuntime.jsx("option", { value: "", children: t("card.map.parent") }, ""),
								...[...byEcho.keys()].map((key) => jsxRuntime.jsx("option", { value: key, children: key }, key)),
								echo !== "" && !byEcho.has(echo) ? jsxRuntime.jsx("option", { value: echo, children: echo }, "__keep__") : null,
								jsxRuntime.jsx("option", { value: "__custom__", children: t("card.map.custom") }, "__custom__"),
							],
						}),
					);
				}
				const dedup = parentModelOptionsOf(catalog);
				return cellOf(
					labelId,
					t("card.map.col.parent"),
					jsxRuntime.jsxs("select", {
						className: "dsafm_input dsafm_map_parent",
						value: row.model,
						title: row.model,
						disabled: !writable,
						...tableAriaFor(labelId, t("card.map.col.parent"), index, displayTable.length),
						ref: focusBackSelect(parentBackRef, index),
						onChange: (event) => {
							const next = event.target.value;
							if (next === "__custom__") {
								parentEnterRef.current = index;
								patchRow(index, { modelCustom: true });
								return;
							}
							patchRow(index, { model: next, modelCustom: false });
						},
						children: [
							jsxRuntime.jsx("option", { value: "", children: t("card.map.parent") }, ""),
							...dedup.map((entry) =>
								jsxRuntime.jsx("option", { value: entry.id, children: `${entry.id} (${entry.providers.join(", ")})` }, entry.id),
							),
							row.model !== "" && !dedup.some((entry) => entry.id === row.model)
								? jsxRuntime.jsx("option", { value: row.model, children: row.model }, "__keep__")
								: null,
							jsxRuntime.jsx("option", { value: "__custom__", children: t("card.map.custom") }, "__custom__"),
						],
					}),
				);
			};
			/**
			 * 映射行：作用范围 → 执行助手模型 → 审查模型 → 推理强度 → 删除，五列布局由
			 * `.dsafm_map_row` 的 grid 定义；前四列各是一个 `.dsafm_cell` 单元格（列名＋控件，design §10.2），
			 * 删除按钮自带文字为名、不加列名。行级重复错误与 rule 作用域醒目提示挂在行网格下方
			 * （design §10.2）。
			 */
			// 资料用途的问号入口（design §10.2 INV-10）：只在默认审查模型行与每条规则行旁提供同一份
			// 资料说明与回退说明，不让选模前的用户找不到隐私组；展开状态与组详情共用 openGroupHelp 映射，
			// 纯展示、不保存。可见文字是 `?`，无障碍名按 requirements §6.4.2 第 601 行取本行字段名。
			// @param {string} key - 入口状态键与展开区 id 的后缀。
			// @param {string} label - 本行字段的可见名称，用于 `aria-label` 与展开区名。
			const datauseEntryOf = (key, label) => {
				const stateKey = `datause:${key}`;
				const helpId = `${NS}-datause-${key}`;
				const open = openGroupHelp[stateKey] === true;
				const nameOf = (isOpen) => {
					const word = t(isOpen ? "help.collapse" : "help.expand");
					return /[\u3400-\u9fff]/u.test(word) ? `${label}\uFF1A${word}` : `${word} for ${label}`;
				};
				const button = jsxRuntime.jsx("button", {
					type: "button",
					className: "dsafm_helpbtn dsafm_datause_help",
					"aria-label": nameOf(open),
					"aria-expanded": open,
					"aria-controls": helpId,
					onClick: () => setOpenGroupHelp((state) => ({ ...state, [stateKey]: state[stateKey] !== true })),
					children: "?",
				});
				const region = open
					? jsxRuntime.jsxs("div", {
						id: helpId,
						className: "dsafm_datause_region",
						role: "region",
						"aria-label": nameOf(true),
						children: [
							jsxRuntime.jsx("div", { className: "dsafm_datause_title", children: t("datause.title") }),
							jsxRuntime.jsx("div", { className: "dsafm_datause_body", children: t("datause.recommend") }),
							jsxRuntime.jsx("div", { className: "dsafm_datause_body", children: t("datause.body") }),
						],
					})
					: null;
				return [button, region];
			};
			const mapRows = displayTable.map((row, index) => {
				const [rowDatauseButton, rowDatauseRegion] = datauseEntryOf(`rule-${index}`, t("card.field.parentModelRules"));
				const reviewerLabelId = mapLabelId(index, "reviewer");
				const effortLabelId = mapLabelId(index, "effort");
				return jsxRuntime.jsxs(
					"div",
					{
						className: "dsafm_map_rowwrap",
						children: [
							jsxRuntime.jsxs("div", {
								className: "dsafm_map_row",
								children: [
									scopeCell(row, index),
									agentModelCell(row, index),
									cellOf(
										reviewerLabelId,
										t("card.map.col.reviewer"),
										modelSelect(row.ref, (ref) => chooseRowModel(index, ref), undefined, undefined, tableAriaFor(reviewerLabelId, t("card.map.col.reviewer"), index, displayTable.length)),
									),
									cellOf(
										effortLabelId,
										t("card.map.col.effort"),
										effortSelect(row.ref, row.effort, (effort) => patchRow(index, { effort }), undefined, tableAriaFor(effortLabelId, t("card.map.col.effort"), index, displayTable.length)),
									),
									jsxRuntime.jsx("button", {
										type: "button",
										className: "dsafm_button dsafm_map_del",
										disabled: !writable,
										...(displayTable.length > 1 ? { "aria-label": tableRemoveNameOf(index, displayTable.length) } : {}),
										onClick: () => updateRows(displayTable.filter((entry, position) => position !== index)),
										children: t("card.map.remove"),
									}),
								],
							}),
							jsxRuntime.jsxs("div", {
								className: "dsafm_datause_entry",
								children: [rowDatauseButton, rowDatauseRegion],
							}),
							missingProvider(row) ? jsxRuntime.jsxs("div", { className: "dsafm_map_dup", role: "alert", children: [errorIcon(), t("card.cmap.badRoute")] }) : null,
							duplicateRow(row)
								? jsxRuntime.jsxs("div", { className: "dsafm_map_dup", role: "alert", children: [errorIcon(), t("card.map.duplicate")] })
								: null,
								// 空条件行或审查模型引用不完整的行在保存计划里丢弃（persistableOf，设计内行为）——
								// 把「保存禁用/不落库」的原因亮在行上，与重复错误同位置渲染、非错误色。
								(typeof row.model !== "string" || row.model.trim().length === 0)
								? jsxRuntime.jsx("div", { className: "dsafm_map_note", children: t("card.map.incomplete") })
								: null,
								typeof row.model === "string" &&
								row.model.trim().length > 0 &&
								ruleTargetOf(row.ref) === null
								? jsxRuntime.jsx("div", { className: "dsafm_map_note", children: t("card.map.targetIncomplete") })
								: null,
							...rowIssuesOf(row).map((issue, position) => modelIssueLine(t, "warn.modelIssue.rule", issue)),
						],
					},
					String(index),
				);
			});

			/**
			 * 默认审查模型行：模型/档位选择即暂存，保存才写库。requirements §6.4.1 第 453–454 行给出
			 * 两控件各自的名称、常驻短句与展开说明：字段详情归入本组右侧问号，本行标签旁另按 INV-10
			 * 提供资料说明问号入口。推理强度在同外壳内单独渲染标签行、下拉框与常驻短句。
			 */
			const effortHintId = `${NS}-hint-reviewer-effort`;
			const effortDescribedby = effortHintId;
			const [modelDatauseButton, modelDatauseRegion] = datauseEntryOf("model", t("card.field.defaultModel"));
			const modelRow = () =>
				fieldShell({
					label: t("card.field.defaultModel"),
					labelExtra: modelDatauseButton,
					path: ["reviewer", "model"],
					hint: t("hint.reviewer.model"),
					note: issuesOf(issues, "global").some(isGlobalUnsetIssue)
						? jsxRuntime.jsx("p", { className: "dsafm_noteline", children: t("warn.modelIssue.globalUnset") })
						: null,
					onReset: () => stageClear(["reviewer", "model"]),
					control: (controlId, describedby) =>
						jsxRuntime.jsxs(react.Fragment, {
							children: [
								jsxRuntime.jsx("div", {
									className: "dsafm_ctl",
									children: modelSelect(displayChoice.model, chooseDefaultModel, controlId, describedby),
								}),
								jsxRuntime.jsx("p", { className: "dsafm_f_source", id: `${NS}-source-reviewer.model`, children: sourceLineOf("reviewer.model") }),
							],
						}),
					after: jsxRuntime.jsxs(react.Fragment, {
						children: [
							jsxRuntime.jsx("div", {
								className: "dsafm_f_head",
								children: jsxRuntime.jsxs("div", {
									className: "dsafm_labelgroup",
									children: [
										jsxRuntime.jsx("span", { className: "dsafm_effort_label", children: t("card.map.col.effort") }),
									],
								}),
							}),
							jsxRuntime.jsx("div", {
								className: "dsafm_ctl",
								children: effortSelect(displayChoice.model, displayChoice.effort, chooseDefaultEffort, effortDescribedby),
							}),
							jsxRuntime.jsx("p", { id: effortHintId, className: "dsafm_f_hint", children: t("hint.effort") }),
							modelDatauseRegion,
						],
					}),
				});

			/** 按执行助手模型映射行：全宽五列规则表，增删改只暂存、保存才写库；每行旁按 INV-10 提供资料说明问号入口。 */
			const mapRow = () =>
				fieldShell({
					label: t("card.field.parentModelRules"),
					path: RULES_PATH,
					hint: t("hint.reviewer.parentModelRules"),
					// 恢复默认：丢弃工作副本（编辑形态标记随行销毁）并暂存整表 clear（design §10.2）。
					onReset: () => {
						setTableState(null);
						stageClear(RULES_PATH);
					},
					control: (controlId, describedby) =>
						jsxRuntime.jsxs("div", {
							className: "dsafm_map",
							id: controlId,
							"aria-describedby": describedby,
							children: [
								jsxRuntime.jsxs("div", {
									className: "dsafm_map_head",
									children: [
										jsxRuntime.jsx("span", { children: t("card.map.col.scope") }),
										jsxRuntime.jsx("span", { children: t("card.map.col.parent") }),
										jsxRuntime.jsx("span", { children: t("card.map.col.reviewer") }),
										jsxRuntime.jsx("span", { children: t("card.map.col.effort") }),
										jsxRuntime.jsx("span", { children: t("card.map.col.action") }),
									],
								}),
								...mapRows,
								jsxRuntime.jsx("button", {
									type: "button",
									className: "dsafm_button dsafm_map_add",
									disabled: !writable,
									onClick: () => updateRows([...displayTable, { provider: null, model: "", ref: "", effort: "" }]),
									children: t("card.map.add"),
								}),
								jsxRuntime.jsx("p", { className: "dsafm_f_source", id: `${NS}-source-reviewer.parentModelRules`, children: sourceLineOf("reviewer.parentModelRules") }),
							],
						}),
				});

			/**
			 * 并发映射行内编辑补丁（design §12.4）：行草稿进工作副本，保存才写库。
			 * @param {number} index - 行号。
			 * @param {object} patch - 行字段补丁。
			 * @returns {void}
			 */
			const patchConcRow = (index, patch) =>
				updateConcRows(concDisplayRows.map((row, position) => (position === index ? { ...row, ...patch } : row)));

			/**
			 * 并发映射的模型单元格（design §10.2 复用规则表的行编辑模式）：目录下拉（完整路由，当前值不在
			 * 目录时保留为选项）＋「自定义…」文本输入双向切换；进入聚焦文本框、返回聚焦下拉，
			 * 形态标记与聚焦标记与父映射同一套语义。列名「审查模型」供列内输入／下拉 aria-labelledby 引用；
			 * 「返回列表选择」按钮以自身文字为名。
			 * @param {object} row - 行状态。
			 * @param {number} index - 行号。
			 * @returns {object} 元素。
			 */
			const concModelCell = (row, index) => {
				const labelId = cmapLabelId(index, "model");
				if (row.modelCustom === true) {
					return cellOf(
						labelId,
						t("card.cmap.col.model"),
						jsxRuntime.jsxs("div", {
							className: "dsafm_map_custom",
							children: [
								jsxRuntime.jsx("input", {
									type: "text",
									className: "dsafm_input",
									value: row.model,
									placeholder: t("card.cmap.placeholder"),
									...tableAriaFor(labelId, t("card.cmap.col.model"), index, concDisplayRows.length),
									disabled: !writable,
									onChange: (event) => patchConcRow(index, { model: event.target.value }),
									ref: focusCustomInput(concEnterRef, index),
								}),
								jsxRuntime.jsx("button", {
									type: "button",
									className: "dsafm_button dsafm_map_back",
									disabled: !writable,
									onClick: () => {
										concBackRef.current = index;
										patchConcRow(index, { modelCustom: false });
									},
									...backName(t("card.map.col.reviewer"), index, concDisplayRows.length),
									children: t("card.map.backToList"),
								}),
							],
						}),
					);
				}
				return cellOf(
					labelId,
					t("card.cmap.col.model"),
					jsxRuntime.jsxs("select", {
						className: "dsafm_input",
						value: row.model,
						disabled: !writable,
						...tableAriaFor(labelId, t("card.cmap.col.model"), index, concDisplayRows.length),
						ref: focusBackSelect(concBackRef, index),
						onChange: (event) => {
							const next = event.target.value;
							if (next === "__custom__") {
								concEnterRef.current = index;
								patchConcRow(index, { modelCustom: true });
								return;
							}
							patchConcRow(index, { model: next, modelCustom: false });
						},
						children: [
							jsxRuntime.jsx("option", { value: "", children: t("card.cmap.unset") }, ""),
							...modelRefsOf(catalog, row.model).map((ref) => jsxRuntime.jsx("option", { value: ref, children: ref }, ref)),
							jsxRuntime.jsx("option", { value: "__custom__", children: t("card.map.custom") }, "__custom__"),
						],
					}),
				);
			};

			/**
			 * 并发映射的上限单元格：数字文本（非负整数），行级校验与阻止保存在保存计划完成；
			 * 列名「并发上限」供输入 aria-labelledby 引用（design §10.2）。
			 * @param {object} row - 行状态。
			 * @param {number} index - 行号。
			 * @returns {object} 元素。
			 */
			const concMaxCell = (row, index) => {
				const labelId = cmapLabelId(index, "max");
				return cellOf(
					labelId,
					t("card.cmap.col.max"),
					jsxRuntime.jsx("input", {
						type: "text",
						inputMode: "numeric",
						className: "dsafm_input",
						value: row.max,
						...tableAriaFor(labelId, t("card.cmap.col.max"), index, concDisplayRows.length),
						disabled: !writable,
						onChange: (event) => {
							const raw = event.target.value;
							// 每行 max 必填正整数 ≥1：清空该格＝删除该行（不写 null/""；design §2.3）。
							if (raw.trim().length === 0) {
								updateConcRows(concDisplayRows.filter((entry, position) => position !== index));
								return;
							}
							patchConcRow(index, { max: raw });
						},
					}),
				);
			};

			// 并发映射行级判重（design §12.4）：按解析后的 provider 与 model 组键，与宿主三处同口径。
			const concRouteCounts = new Map();
			for (const row of concDisplayRows) {
				const parsed = parseConcurrencyRoute(row.model);
				if (parsed === null) continue;
				concRouteCounts.set(parsed.key, (concRouteCounts.get(parsed.key) ?? 0) + 1);
			}
			/**
			 * @param {object} row - 行状态。
			 * @returns {boolean} 行路由键在显示表中出现超过一次。
			 */
			const duplicateConcRow = (row) => {
				const parsed = parseConcurrencyRoute(row.model);
				return parsed !== null && concRouteCounts.get(parsed.key) > 1;
			};
			/**
			 * 已选模型的行，上限文本是否非法（空串或非非负整数）——已选模型必须填上限（design §12.4）。
			 * @param {object} row - 行状态。
			 * @returns {boolean} 上限非法为真。
			 */
			const concMaxInvalid = (row) => {
				const model = typeof row.model === "string" ? row.model.trim() : "";
				if (model.length === 0) return false;
				const raw = typeof row.max === "string" ? row.max.trim() : "";
				if (raw.length === 0) return true;
				const parsedMax = Number(raw);
				return !Number.isSafeInteger(parsedMax) || parsedMax < 1;
			};
			/**
			 * 并发映射行：审查模型 → 上限 → 删除，三列布局由 `.dsafm_cmap_row` 的 grid 定义；
			 * 前两列各是一个 `.dsafm_cell` 单元格（列名＋控件），删除按钮自带文字为名（design §10.2）。
			 * 行级错误（判重／路由不可解析／上限非法）与「保存时不保留」说明挂在行网格下方，
			 * 位置与配色沿用父模型映射的行级提示（design §10.2 复用同一行编辑模式）。
			 */
			const concMapRows = concDisplayRows.map((row, index) => {
				const model = typeof row.model === "string" ? row.model.trim() : "";
				return jsxRuntime.jsxs(
					"div",
					{
						className: "dsafm_map_rowwrap",
						children: [
							jsxRuntime.jsxs("div", {
								className: "dsafm_cmap_row",
								children: [
									concModelCell(row, index),
									concMaxCell(row, index),
									jsxRuntime.jsx("button", {
										type: "button",
										className: "dsafm_button dsafm_map_del",
										disabled: !writable,
										...(concDisplayRows.length > 1 ? { "aria-label": tableRemoveNameOf(index, concDisplayRows.length) } : {}),
										onClick: () => updateConcRows(concDisplayRows.filter((entry, position) => position !== index)),
										children: t("card.map.remove"),
									}),
								],
							}),
							duplicateConcRow(row)
								? jsxRuntime.jsxs("div", { className: "dsafm_map_dup", role: "alert", children: [errorIcon(), t("card.cmap.duplicate")] })
								: null,
							model.length > 0 && parseConcurrencyRoute(model) === null
								? jsxRuntime.jsxs("div", { className: "dsafm_map_dup", role: "alert", children: [errorIcon(), t("card.cmap.badRoute")] })
								: null,
							concMaxInvalid(row)
								? jsxRuntime.jsxs("div", { className: "dsafm_map_dup", role: "alert", children: [errorIcon(), fillLiteral(t("validate.positiveInt"), "{min}", "1")] })
								: null,
							model.length === 0
								? jsxRuntime.jsx("div", { className: "dsafm_map_note", children: t("card.cmap.incomplete") })
								: null,
						],
					},
					String(index),
				);
			});

			// 同任务并发（requirements §6.1/§5.3、design §2.1）：派生开关＋数字输入。
			// 开关开→暂存 2，关→暂存 1；开启时常驻黄色并发竞态风险块（定稿三句逐字）；数字 min 2。
			const PER_TASK_PATH = ["concurrency", "perTask"];
			const PER_TASK_KEY = PER_TASK_PATH.join(".");
			const perTaskStateOf = () => {
				const entry = staged[PER_TASK_KEY];
				if (entry === undefined) {
					const raw = getPath(value, PER_TASK_PATH);
					const n = typeof raw === "number" ? raw : 1;
					return { value: n, raw: String(n), valid: true };
				}
				if (entry.clear === true) {
					const raw = getPath(base, PER_TASK_PATH);
					const n = typeof raw === "number" ? raw : 1;
					return { value: n, raw: String(n), valid: true };
				}
				if (entry.raw !== undefined) {
					const text = String(entry.raw).trim();
					const n = Number(text);
					const valid = text.length > 0 && Number.isSafeInteger(n) && n >= 2;
					return { value: valid ? n : null, raw: entry.raw, valid };
				}
				const n = typeof entry.value === "number" ? entry.value : 1;
				return { value: n, raw: String(n), valid: true };
			};
			const perTaskState = perTaskStateOf();
			const perTaskOn = perTaskState.valid && perTaskState.value >= 2;
			const taskConcurrencyRow = () => {
				const invalidMessage = perTaskState.valid ? null : fillLiteral(t("validate.positiveInt"), "{min}", "2");
				// 已输入非法值（如 1）时并发数输入框保持在场：用户才能就地改成 ≥2，而不是被隐藏后只能重置开关。
				const countDraftOpen = staged["concurrency.perTask"]?.raw !== undefined;
				return fieldShell({
					label: t("field.concurrency.perTask"),
					path: PER_TASK_PATH,
					hint: t("hint.concurrency.perTask"),
					onReset: () => stageValue(PER_TASK_PATH, 1),
					note: perTaskOn
						? jsxRuntime.jsxs("div", {
							className: "dsafm_f_warn dsafm_riskline dsafm_risk_task",
							role: "note",
							children: [
								riskIcon(),
								jsxRuntime.jsxs("div", {
									children: [
										jsxRuntime.jsx("p", { className: "dsafm_risk_title", children: t("risk.taskConcurrency.title") }),
										jsxRuntime.jsx("p", { className: "dsafm_riskpart", children: t("risk.taskConcurrency.order") }),
										jsxRuntime.jsx("p", { className: "dsafm_riskpart", children: t("risk.taskConcurrency.duplicate") }),
									],
								}),
							],
						})
						: null,
					control: (controlId, describedby) =>
						jsxRuntime.jsxs("div", {
							className: "dsafm_taskconc",
							children: [
								jsxRuntime.jsx("button", {
									type: "button",
									id: controlId,
									role: "switch",
									className: "dsafm_switch",
									"aria-checked": perTaskOn,
									"aria-describedby": describedby,
									disabled: !writable,
									onClick: () => stageValue(PER_TASK_PATH, perTaskOn ? 1 : 2),
									children: t(perTaskOn ? "card.bool.on" : "card.bool.off"),
								}),
								perTaskOn || countDraftOpen
									? jsxRuntime.jsx("label", {
										className: "dsafm_taskconc_count",
										children: [
											jsxRuntime.jsx("span", { className: "dsafm_f_label", children: t("field.concurrency.perTaskCount") }),
											jsxRuntime.jsx("input", {
												type: "text",
												inputMode: "numeric",
												className: "dsafm_input",
												value: perTaskState.raw,
												"aria-label": t("field.concurrency.perTaskCount"),
												disabled: !writable,
												onChange: (event) => stageEntry(PER_TASK_KEY, { raw: event.target.value }),
											}),
										],
									})
									: null,
								invalidMessage === null
									? null
									: jsxRuntime.jsx("p", { className: "dsafm_field_error", role: "alert", children: invalidMessage }),
								jsxRuntime.jsx("p", { className: "dsafm_f_source", id: `${NS}-source-concurrency.perTask`, children: sourceLineOf("concurrency.perTask") }),
							],
						}),
				});
			};

			/** 模型并发映射行（需求增补 H6）：全宽三列行表，复用父映射行编辑模式；增删改只暂存、保存才写库。 */
			const concurrencyModelsRow = () =>
				fieldShell({
					label: t("card.field.concurrencyModels"),
					path: CONCURRENCY_MODELS_PATH,
					hint: t("hint.concurrency.models"),
					// 恢复默认：丢弃工作副本（编辑形态标记随行销毁）并暂存整表 clear。
					onReset: () => {
						setConcTableState(null);
						stageClear(CONCURRENCY_MODELS_PATH);
					},
					control: (controlId, describedby) =>
						jsxRuntime.jsxs("div", {
							className: "dsafm_map",
							id: controlId,
							"aria-describedby": describedby,
							children: [
								jsxRuntime.jsxs("div", {
									className: "dsafm_cmap_head",
									children: [
										jsxRuntime.jsx("span", { children: t("card.cmap.col.model") }),
										jsxRuntime.jsx("span", { children: t("card.cmap.col.max") }),
										jsxRuntime.jsx("span", { children: t("card.map.col.action") }),
									],
								}),
								...concMapRows,
								jsxRuntime.jsx("button", {
									type: "button",
									className: "dsafm_button dsafm_map_add",
									disabled: !writable,
									onClick: () => updateConcRows([...concDisplayRows, { model: "", max: "", modelCustom: false }]),
									children: t("card.map.add"),
								}),
								jsxRuntime.jsx("p", { className: "dsafm_f_source", id: `${NS}-source-concurrency.models`, children: sourceLineOf("concurrency.models") }),
							],
						}),
				});



			/** 接管预设行：多选 picker 勾选只暂存，保存才写库。 */
			const presetsRow = () =>
				fieldShell({
					label: t("card.presets.label"),
					path: ["trigger", "presets"],
					hint: t("hint.trigger.presets"),
					onReset: () => stageClear(["trigger", "presets"]),
					control: (controlId, describedby) =>
						jsxRuntime.jsxs(react.Fragment, {
							children: [
								PresetPicker({
									t,
									catalog: presetCatalogState ?? null,
									open: presetsOpen,
									setOpen: setPresetsOpen,
									id: controlId,
									describedby,
									selected: displayPresets,
									writable,
									onChange: (next) => stageValue(["trigger", "presets"], next),
								}),
								jsxRuntime.jsx("p", { className: "dsafm_f_source", id: `${NS}-source-trigger.presets`, children: sourceLineOf("trigger.presets") }),
							],
						}),
				});

			// 字段顺序（requirements §6.1 字段类目；FIELDS 与专用控件按八组放置）：
			// 八组按 design §9.1 排列：基本设置含默认审查模型行、审查时限、自动审查未允许时的处置；
			// 隐私组含资料用途常驻块与共享盘读取开关。
			// 插件标题/描述由宿主页面自己画。
			// global 作用域的醒目提示渲染在表单顶部、第一个字段之前（design §7.2）；
			// 空全局默认不是警告：移到「默认审查模型」字段内作中性说明；顶部只留真正的不可用条目。
			const globalWarns = issuesOf(issues, "global")
				.filter((issue) => !isGlobalUnsetIssue(issue))
				.map((issue) => modelIssueLine(t, "warn.modelIssue.global", issue));
			// 结构化校验结果：同一份结果驱动保存置灰（plan().invalid
			// 已并入 blocked）、字段/行旁提示（表内行级错误与 dsafm_f_warn 行）与组外提示＋定位。
			// 逐项采用保存计划里的合法修改。其他字段有错误时，保留这些修改的风险预告。
			const draftEffective = (path) => {
				const op = planNow.ops.find((item) => item.path.join(".") === path.join("."));
				if (!op) return getPath(value, path);
				return op.op === "unset" ? getPath(base, path) : op.value;
			};
			const riskLinesByField = new Map();
			const addRisk = (fieldId, keys, button = "field") => {
				const parts = keys.map((key) => t(key)).filter((part) => part.length > 0);
				if (parts.length === 0) return;
				const list = riskLinesByField.get(fieldId) ?? [];
				list.push({ parts, button });
				riskLinesByField.set(fieldId, list);
			};
			{
				// 接管扩大：开启接管、增列预设、未知预设改为审查或权限上限扩大；
				// 当前正常开启由基本设置摘要用中性状态标签展示，不再作为风险提示。
				const rank = { "workspace-write": 1, "danger-full-access": 2 };
				const modeEff = getPath(value, ["mode"]);
				const presetsEffRaw = getPath(value, ["trigger", "presets"]);
				const presetsEff = Array.isArray(presetsEffRaw) ? presetsEffRaw : [];
				const escEff = getPath(value, ["allowEscalationTo"]);
				const unknownEff = getPath(value, ["trigger", "unknown"]);
				const modeDraft = draftEffective(["mode"]);
				const presetsDraftRaw = draftEffective(["trigger", "presets"]);
				const presetList = Array.isArray(presetsDraftRaw) ? presetsDraftRaw.filter((name) => typeof name === "string" && name.length > 0) : [];
				const escDraft = draftEffective(["allowEscalationTo"]);
				const unknownDraft = draftEffective(["trigger", "unknown"]);
				const subagentsExpanded = getPath(value, ["trigger", "subagents"]) === "skip" && draftEffective(["trigger", "subagents"]) === "review";
				if (modeEff === "rules" && configState?.blocked === true) addRisk("mode", ["summary.takeover.blocked"], "scope");
				const expanded = modeDraft === "rules" && (
					modeEff === "off" || subagentsExpanded ||
					presetList.some((name) => name !== "auto" && !presetsEff.includes(name)) ||
					(unknownEff === "skip" && unknownDraft === "review") ||
					(rank[escDraft] ?? 0) > (rank[escEff] ?? 0)
				);
				if (expanded) addRisk("mode", ["risk.takeover.expanded"], "scope");
			}
			{
				// 全文采集：当前 full（拟关不撤）；有效草稿由非 full 变 full 才提「保存后采集全文」。
				const captureEff = getPath(value, ["ui", "trace", "capture"]);
				const captureDraft = draftEffective(["ui", "trace", "capture"]);
				if (captureEff === "full") addRisk("ui.trace.capture", ["risk.capture.current", "risk.capture.risk"], "records");
				if (captureEff !== "full" && captureDraft === "full") addRisk("ui.trace.capture", ["risk.capture.full", "risk.capture.risk"], "records");
			}
			// 组外提示与定位（design B）：闭组时按字段顺序列出阻止保存的错误、需处理的故障与必要
			// 风险；展开后由字段/行旁提示承接，不重复显示。定位按钮以已有字段标签命名，显式点击才
			// 展开、滚动并聚焦（控件禁用或行无法精确定位时聚焦 tabIndex=-1 的字段外壳）；普通校验、
			// 目录刷新和开组不主动移动焦点；没有结构化字段归属的失败不猜定位对象。
			const rowTag = (text, rowId) => `${text}${/[\u3400-\u9fff]/u.test(text) ? `（行 ${rowId + 1}）` : ` (row ${rowId + 1})`}`;
			const errorNotices = [];
			{
				const perTaskEntry = staged["concurrency.perTask"];
				if (perTaskEntry !== undefined && perTaskEntry.clear !== true && perTaskEntry.raw !== undefined) {
					const text = String(perTaskEntry.raw).trim();
					const n = Number(text);
					if (!(text.length > 0 && Number.isSafeInteger(n) && n >= 2)) {
						errorNotices.push({
							severity: "error",
							fieldId: "concurrency.perTask",
							node: fillLiteral(t("validate.positiveInt"), "{min}", "2"),
						});
					}
				}
			}
			for (const field of FIELDS) {
				if (field.kind !== "number") continue;
				const entry = staged[field.path.join(".")];
				if (entry === undefined || entry.clear === true) continue;
				const parsed = fromDraft(entry.text, field, t);
				if (parsed.ok !== true) {
					errorNotices.push({
						severity: "error",
						fieldId: field.path.join("."),
						node: parsed.error,
					});
				}
			}
			displayTable.forEach((row, index) => {
				if (missingProvider(row)) errorNotices.push({ severity: "error", fieldId: MAP_KEY, node: rowTag(t("card.cmap.badRoute"), index) });
				if (duplicateRow(row)) {
					errorNotices.push({ severity: "error", fieldId: RULES_PATH.join("."), node: rowTag(t("card.map.duplicate"), index) });
				}
			});
			concDisplayRows.forEach((row, index) => {
				const model = typeof row?.model === "string" ? row.model.trim() : "";
				if (model.length === 0) return;
				if (duplicateConcRow(row)) {
					errorNotices.push({ severity: "error", fieldId: CONCURRENCY_MODELS_PATH.join("."), node: rowTag(t("card.cmap.duplicate"), index) });
				}
				if (parseConcurrencyRoute(model) === null) {
					errorNotices.push({ severity: "error", fieldId: CONCURRENCY_MODELS_PATH.join("."), node: rowTag(t("card.cmap.badRoute"), index) });
				}
				if (concMaxInvalid(row)) {
					errorNotices.push({ severity: "error", fieldId: CONCURRENCY_MODELS_PATH.join("."), node: rowTag(fillLiteral(t("validate.positiveInt"), "{min}", "1"), index) });
				}
			});
			// 组外故障（design B §1「不随闭组消失」）：模型解析故障（rule 作用域）与预设目录／
			// 已配置预设故障——与对应字段行内提示同一数据源与文案，闭组时在组外并列；
			// 目录副本未取得（undefined）时不判预设故障，不猜「服务缺失」。
			const faultNotices = ruleIssues.map((issue) => ({
				severity: "fault",
				fieldId: RULES_PATH.join("."),
				node: modelIssueLine(t, "warn.modelIssue.rule", issue),
			}));
			if (presetCatalogState === null) {
				faultNotices.push({
					severity: "fault",
					fieldId: "trigger.presets",
					node: t("card.presets.unavailable"),
				});
			} else if (presetCatalogState !== undefined) {
				const presetRows = presetCatalogState?.presets ?? [];
				const presetConfigured = presetCatalogState?.configured ?? [];
				// 官方 `auto` 不计入缺席预设，由名单警示统一解释（design §10.2）：手改配置把 `auto` 写进名单而
				// 官方自动审查未启用时宿主目录里没有 `auto`，若按普通缺席项报故障，组外会同时出现“缺席预设”
				// 故障提示与 `auto` 警示两套互相矛盾的解释；与 PresetPicker 多选的排除口径一致。
				const presetMissing = presetConfigured.filter((id) => id !== "auto" && !presetRows.some((row) => row.id === id));
				if (presetRows.length === 0) {
					faultNotices.push({
						severity: "fault",
						fieldId: "trigger.presets",
						node: t("card.presets.unavailable"),
					});
				} else if (presetMissing.length > 0) {
					const head = t("card.presets.missing");
					faultNotices.push({
						severity: "fault",
						fieldId: "trigger.presets",
						node: fillLiteral(head, "{preset}", presetMissing.join(/[\u3400-\u9fff]/u.test(head) ? "、" : ", ")),
					});
				}
			}
			// 平台限制是共享盘开关无法消除的后果（requirements 第 442 行）：组收起时在组外与可定位处可见，
			// 组展开时由字段下的常驻提示承接。
			const riskNotices = [
				...[...riskLinesByField.entries()].flatMap(([fieldId, groups]) =>
					groups.map((group) => ({ severity: "risk", fieldId, node: group.parts, button: group.button })),
				),
				...(hostPlatform !== null && hostPlatform !== "win32"
					? [{ severity: "risk", fieldId: "reviewer.allowShareReads", node: [t("shareReads.platformLimit")] }]
					: []),
			];
			const formOrderIndex = new Map(FORM_FIELD_ORDER.map((fieldId, index) => [fieldId, index]));
			const closedNotices = [...errorNotices, ...faultNotices, ...riskNotices]
				.filter((notice) => {
					const groupId = FIELD_GROUP_OF.get(notice.fieldId);
					return groupId !== undefined && openGroups[groupId] !== true;
				})
				.sort((left, right) => (formOrderIndex.get(left.fieldId) ?? 0) - (formOrderIndex.get(right.fieldId) ?? 0));
			const [focusField, setFocusField] = react.useState(null);
			const locateOf = (fieldId) => {
				const groupId = FIELD_GROUP_OF.get(fieldId);
				// 字段都可定位：字段属于某组时先展开该组；模型行、时限与回退处置已归基本设置。
				if (groupId === undefined && FORM_FIELD_ORDER.includes(fieldId) !== true) return undefined;
				return () => {
					if (groupId !== undefined) setOpenGroups((state) => ({ ...state, [groupId]: true }));
					setFocusField(fieldId);
				};
			};
			// 组详情（requirements §6.1、§6.4、design §10.2）：按本组字段名称组织完整说明；字段行不再各挂说明按钮。
			const groupHelpEntriesOf = (group) => {
				const entries = [];
				for (const item of group.items) {
					if (item.special === "model") {
						entries.push([t("card.field.defaultModel"), t("help.reviewer.model")]);
						entries.push([t("card.map.col.effort"), t("help.effort")]);
						continue;
					}
					const fieldId = item.special !== undefined ? SPECIAL_FIELD_PATHS[item.special] : item.path.join(".");
					const labelKey = FIELD_LABEL_KEY_OF.get(fieldId);
					if (labelKey === undefined) continue;
					// 非 Windows 上共享盘开关不限制主动读取（requirements 第 441—442 行）：组详情不写“关闭后不再查询”，
					// 保留平台限制与仍为真的资料用途/权限说明；平台未知时保持旧服务端的原有说明。
					if (fieldId === "reviewer.allowShareReads" && hostPlatform !== null && hostPlatform !== "win32") {
						entries.push([t(labelKey), t("help.reviewer.allowShareReads.platform")]);
						continue;
					}
					entries.push([t(labelKey), t(`help.${fieldId}`)]);
				}
				return entries;
			};
			// 名单中的官方 `auto`（requirements §6.1 第 396 行、§6.4 第 609 行；design §10.2）：只看生效层，不看草稿。
			// 组收起或展开都在接管组标题下显示黄色警示；“移除该项”只暂存从草稿里去掉 `auto`，其他项不动，
			// 保存并回读确认生效层不含 `auto` 后才撤下；尚未保存的移除不撤下当前提醒。
			// 名单草稿恒从暂存读取，不随整体草稿非法退回生效层：保存计划从不把名单草稿判为非法，整体非法只可能
			// 来自别的字段；此时退回生效层会丢掉用户已在名单里暂存的新增或删除。
			const autoInListNow = triggerPresets !== null && triggerPresets.list.includes("auto");
			const removeAutoFromDraft = () => {
				const current = draftEffective(["trigger", "presets"]);
				const list = Array.isArray(current) ? current.filter((name) => name !== "auto") : [];
				stageValue(["trigger", "presets"], list);
			};
			const autoInListNotice = autoInListNow
				? jsxRuntime.jsxs("div", {
						key: "auto-in-list",
						className: "dsafm_f_warn dsafm_riskline dsafm_auto_notice",
						children: [
							riskIcon(),
							jsxRuntime.jsx("span", { className: "dsafm_riskpart", children: t("risk.autoInList") }),
							triggerPresets.readable === false ? jsxRuntime.jsx("span", { className: "dsafm_riskpart", children: t("card.presets.unavailable") }) : null,
							jsxRuntime.jsx("button", { type: "button", className: "dsafm_locate", onClick: locateOf("trigger.presets"), children: t("summary.takeover.scope") }),
							jsxRuntime.jsx("button", { type: "button", className: "dsafm_locate", disabled: !writable, onClick: removeAutoFromDraft, children: t("risk.autoInList.remove") }),
						],
					})
				: null;
			// 组摘要（requirements §6.1、§5.3；design §2.4）：每组标题下一行只读生效摘要，
			// 取生效快照（不读草稿）；缺字段按配置默认值呈现。
			const groupSummaryOf = (group) => {
				const pick = (path, fallback) => {
					const raw = getPath(value, path);
					return raw === undefined ? fallback : raw;
				};
				const fill = (key, vars) => {
					let text = t(key);
					for (const [name, val] of Object.entries(vars)) text = fillLiteral(text, `{${name}}`, val);
					return text;
				};
				let text = "";
				if (group.id === "core") {
					const enabled = getPath(value, ["enabled"]) !== false;
					const mode = pick(["mode"], "rules");
					const modelRaw = getPath(value, ["reviewer", "model"]);
					const modelRef = typeof modelRaw === "string" ? modelRaw : typeof modelRaw?.model === "string" ? modelRaw.model : "";
					const timeoutRaw = pick(["reviewer", "timeoutMs"], 180000);
					const seconds = typeof timeoutRaw === "number" && Number.isFinite(timeoutRaw) ? String(Math.round(timeoutRaw / 1000)) : "—";
					text = fill("summary.core", {
						on: t(enabled && mode !== "off" ? "summary.on" : "summary.off"),
						model: modelRef.length > 0 ? modelRef : t("summary.core.modelFollow"),
						limit: fillLiteral(t("summary.core.limit"), "{n}", seconds),
					});
				} else if (group.id === "safety") {
					const h2 = pick(["rules", "h2Mode"], "strict") === "recurse-and-autovar" ? "h2Recurse" : "h2Strict";
					const share = getPath(value, ["reviewer", "allowShareReads"]) === true;
					const card = pick(["ui", "cardStyleDuringReview"], "compact") === "expanded" ? "cardExpanded" : "cardCompact";
					const subagent = pick(["trigger", "subagents"], "review") === "skip" ? "subagentSkip" : "subagentReview";
					text = fill("summary.safety", {
						h2: t(`summary.safety.${h2}`),
						share: t(share ? "summary.on" : "summary.off"),
						card: t(`summary.safety.${card}`),
						subagent: t(`summary.safety.${subagent}`),
					});
				} else if (group.id === "concurrency") {
					const maxRaw = pick(["concurrency", "max"], 4);
					const maxText = maxRaw === "" || maxRaw === null ? t("option.unlimited") : typeof maxRaw === "number" ? String(maxRaw) : "—";
					const perTaskRaw = pick(["concurrency", "perTask"], 1);
					const perTask = typeof perTaskRaw === "number" && perTaskRaw > 1
						? fillLiteral(t("summary.concurrency.parallel"), "{n}", String(perTaskRaw))
						: t("summary.concurrency.serial");
					const rules = Array.isArray(getPath(value, ["reviewer", "parentModelRules"])) ? getPath(value, ["reviewer", "parentModelRules"]).length : 0;
					const limits = Array.isArray(getPath(value, ["concurrency", "models"])) ? getPath(value, ["concurrency", "models"]).length : 0;
					text = fill("summary.concurrency", { max: maxText, task: perTask, rules: String(rules), limits: String(limits) });
				} else if (group.id === "records") {
					const langRaw = pick(["language", "ui"], "auto");
					const langKey = langRaw === "zh" ? "langZh" : langRaw === "en" ? "langEn" : "langAuto";
					const captureRaw = pick(["ui", "trace", "capture"], "summary");
					const captureKey = captureRaw === "off" ? "captureOff" : captureRaw === "full" ? "captureFull" : "captureSummary";
					const keepRaw = pick(["ui", "trace", "diskKeepSessions"], "");
					const keepText = typeof keepRaw === "number" && keepRaw > 0 ? String(keepRaw) : t("option.unlimited");
					text = fill("summary.records", {
						lang: t(`summary.records.${langKey}`),
						capture: t(`summary.records.${captureKey}`),
						keep: keepText,
					});
				}
				return jsxRuntime.jsx("p", { className: "dsafm_group_summary", children: text });
			};
			const outsideNotices = closedNotices.map((notice, index) => {
				const labelKey = FIELD_LABEL_KEY_OF.get(notice.fieldId);
				const locate = labelKey === undefined ? undefined : locateOf(notice.fieldId);
				const locateLabel = labelKey === undefined
					? null
					: notice.button === "records"
						? t("risk.records.view")
						: notice.button === "scope"
							? t("summary.takeover.scope")
							: fillLiteral(t("risk.locate"), "{field}", t(labelKey));
				const parts = Array.isArray(notice.node) ? notice.node : [notice.node];
				// key 带字段 id：同一字段的多条提示按字段内序号稳定；别的字段的提示增减不会让这一条的
				// DOM 被顶替重建（纯序号时前一条消失会让后一条的定位按钮被删、焦点掉 body）。
				const sameFieldIndex = closedNotices.slice(0, index).filter((other) => other.fieldId === notice.fieldId).length;
				return jsxRuntime.jsxs("p", {
					key: `notice:${notice.fieldId}:${notice.severity}:${sameFieldIndex}`,
					className: `dsafm_out_notice dsafm_out_${notice.severity}`,
					children: [
						notice.severity === "risk" ? riskIcon() : notice.severity === "fault" ? faultIcon() : errorIcon(),
						jsxRuntime.jsx("span", {
							className: "dsafm_out_text",
							children: parts.map((part, partIndex) => jsxRuntime.jsx("span", { className: "dsafm_riskpart", children: part }, `part:${partIndex}`)),
						}),
						locate === undefined || locateLabel === null
							? null
							: jsxRuntime.jsx("button", { type: "button", className: "dsafm_locate", onClick: locate, children: locateLabel }),
					],
				});
			});
			// 安装视图与本地文件服务（requirements §6.4 第 607–608 行；design §10.3、§4.7）：来源是
			// `getState.install`，不再经退役的迁移状态。安装未完成／失败／未知时显示最小说明；服务端已确认
			// `fileService.status='unavailable'` 时显示实际影响原句，`install.status` 仍可为 complete。
			// 只提示，不提供补装或恢复按钮（没有验证过的恢复办法）。旧服务端无该字段时不显示。
			const installNotice = (() => {
				if (getStatePhase === "loading") {
					return jsxRuntime.jsx("div", {
						key: "install",
						className: "dsafm_native_notice dsafm_install_notice",
						role: "status",
						children: jsxRuntime.jsx("p", { className: "dsafm_f_hint", children: t("install.loading") }),
					});
				}
				const view = installState;
				const knownRestartRequired = view?.status === "restart-required";
				if (getStateRestartHint || presetCatalogRestartHint || knownRestartRequired) {
					return jsxRuntime.jsxs("div", {
						key: "install",
						className: "dsafm_native_notice dsafm_install_notice",
						role: "status",
						children: [
							...(knownRestartRequired ? [] : [jsxRuntime.jsx("p", { className: "dsafm_f_hint", children: t("install.unknown") }, "unknown")]),
							jsxRuntime.jsx("p", { className: "dsafm_f_hint", children: t("restartRequired.service") }, "restart"),
						],
					});
				}
				const failedRead = getStatePhase === "failed" && loadedOnceRef.current !== true && view === null;
				const configBlockedState = configState?.blocked === true
					|| configState?.reason === "config-blocked" || configState?.reason === "config-invalid";
				if (view === null && failedRead !== true && !configBlockedState) return null;
				const status = view === null ? (configBlockedState ? "failed" : "unknown") : typeof view.status === "string" ? view.status : "unknown";
				const issueKey = status === "restart-required"
					? "presetRepair.restart"
					: status === "incomplete" || status === "pending"
						? "install.incomplete"
						: status === "failed"
							? "install.failed"
							: status === "unknown"
								? "install.unknown"
								: null;
				const rawDetail = view !== null && typeof view.detail === "string" && view.detail.length > 0
					? view.detail.slice(0, 200)
					: "";
				const rawReason = view !== null && typeof view.reason === "string"
					? view.reason.slice(0, 200)
					: configBlockedState ? "config-invalid" : "";
				// 旧服务端可能在 detail 中夹带配置原文。只显示可核实的字段路径。
				const configInvalid = (status === "failed" && rawReason === "config-invalid") || configBlockedState;
				const knownPath = FIELDS.some((field) => field.path.join(".") === rawDetail)
					|| /^(?:enabled|trigger|reviewer|human|concurrency|context|audit|ui|ui\.trace|language|reviewer\.model(?:\.(?:model|effort))?|(?:trigger\.presets|context\.redactPatterns)(?:\[\d+\])?|concurrency\.models(?:\[\d+\](?:\.(?:provider|model|max))?)?|reviewer\.parentModelRules(?:\[\d+\](?:\.(?:(?:match|target)\.(?:provider|model)|effort))?)?)$/u.test(rawDetail);
				const reasonSource = knownPath ? rawDetail : "";
				let issueText = "";
				if (status === "restart-required") {
					issueText = t("presetRepair.restart");
				} else if (status === "incomplete" || status === "pending") {
					issueText = t("install.incomplete");
				} else if (status === "failed") {
					const reasonText = reasonSource.length > 0
						? fillLiteral(t("install.detail"), "{detail}", reasonSource)
						: "";
					issueText = reasonText ? `${t("install.failed")} · ${reasonText}` : t("install.failed");
				} else if (status === "unknown") {
					issueText = getStateRestartHint
						? `${t("install.unknown")}${/[\u3400-\u9fff]/u.test(t("install.unknown")) ? "" : " "}${t("presetRepair.restart")}`
						: t("install.unknown");
				}
				if (configInvalid && issueText.length === 0) issueText = t("install.failed");
				const fileServiceText = view !== null && view.fileService?.status === "unavailable" ? t("install.fileServiceUnavailable") : "";
				if (issueText.length === 0 && fileServiceText.length === 0 && configInvalid !== true) return null;
				return jsxRuntime.jsxs("div", {
					key: "install",
					className: "dsafm_native_notice dsafm_install_notice",
					role: "status",
					children: [
						issueText.length > 0 ? jsxRuntime.jsx("p", { className: "dsafm_f_hint", children: issueText }) : null,
						configInvalid
							? jsxRuntime.jsx("p", { className: "dsafm_f_hint dsafm_takeover_blocked", children: t("summary.takeover.blocked") })
							: null,
						fileServiceText.length > 0 ? jsxRuntime.jsx("p", { className: "dsafm_f_hint dsafm_fileservice_hint", children: fileServiceText }) : null,
					],
				});
			})();
			// 模型调用健康行（design §10.2、7.4）：来自 getState.concurrency。数字缺失时不报 0；
			// N=0、无暂停路由且无保留位时不显示。健康行没有可定位字段，不给定位链接。
			// 行序：未确认计数行 → 熔断行（逐路由）→ 恢复条件 → 保留位行 → 恢复条件。上限句
			// “供应商实际处理的请求数可能暂时超过你设置的上限。”只出现一次：跟在未确认计数行后，
			// 或（未确认计数行没有显示时）跟在保留位行后。
			const healthNotice = (() => {
				const concurrency = concurrencyState;
				if (concurrency === null || typeof concurrency !== "object") return null;
				const totalRaw = concurrency.unconfirmedStreams;
				const total = typeof totalRaw === "number" && Number.isFinite(totalRaw) && totalRaw > 0 ? Math.floor(totalRaw) : null;
				const thresholdRaw = concurrency.streamSuspendThreshold;
				const threshold = typeof thresholdRaw === "number" && Number.isFinite(thresholdRaw) && thresholdRaw > 0 ? Math.floor(thresholdRaw) : 2;
				const routes = Array.isArray(concurrency.routeSuspended)
					? concurrency.routeSuspended.filter((route) => route !== null && typeof route === "object"
						&& typeof route.provider === "string" && typeof route.model === "string"
						&& typeof route.unconfirmedOutstanding === "number" && Number.isFinite(route.unconfirmedOutstanding))
					: [];
				// 保留位（design §10.2“排队与并发”行、7.4）：停用实例留下的在途审查仍占着路由、全局与会话位，
				// 不计入未确认数。总数优先取服务端下发的 globalReserved；服务端没有该字段时按 reservedSlots[].count 求和。
				const reservedSlots = Array.isArray(concurrency.reservedSlots)
					? concurrency.reservedSlots.filter((slot) => slot !== null && typeof slot === "object"
						&& typeof slot.count === "number" && Number.isFinite(slot.count) && slot.count > 0)
					: [];
				const globalReservedRaw = concurrency.globalReserved;
				const reserved = typeof globalReservedRaw === "number" && Number.isFinite(globalReservedRaw) && globalReservedRaw > 0
					? Math.floor(globalReservedRaw)
					: (reservedSlots.length > 0 ? reservedSlots.reduce((sum, slot) => sum + Math.floor(slot.count), 0) : null);
				const lines = [];
				const limitText = t("health.limitExceeded");
				let limitShown = false;
				if (total !== null) {
					lines.push(jsxRuntime.jsx("p", { className: "dsafm_health_line", children: fillLiteral(t("health.unconfirmedTotal"), "{n}", String(total)) }, "health:total"));
					lines.push(jsxRuntime.jsx("p", { className: "dsafm_health_line dsafm_health_limit", children: limitText }, "health:limit"));
					limitShown = true;
				}
				if (routes.length > 0) {
					routes.forEach((route, index) => {
						let text = t("health.routeSuspended");
						text = fillLiteral(text, "{provider}", route.provider);
						text = fillLiteral(text, "{model}", route.model);
						text = fillLiteral(text, "{n}", String(Math.floor(route.unconfirmedOutstanding)));
						lines.push(jsxRuntime.jsx("p", { className: "dsafm_health_line dsafm_health_route", children: text }, `health:route:${index}`));
					});
					lines.push(jsxRuntime.jsx("p", { className: "dsafm_health_line dsafm_health_recovery", children: fillLiteral(t("health.recovery"), "{threshold}", String(threshold)) }, "health:recovery"));
					if (!limitShown) {
						lines.push(jsxRuntime.jsx("p", { className: "dsafm_health_line dsafm_health_limit", children: limitText }, "health:limit"));
						limitShown = true;
					}
				}
				if (reserved !== null) {
					lines.push(jsxRuntime.jsx("p", { className: "dsafm_health_line dsafm_health_reserved", children: fillLiteral(t("health.reservedTotal"), "{n}", String(reserved)) }, "health:reserved"));
					// 仅有 model-wait 的保留位等待本次退出核对；有非模型工作占用时另附建议句（design §7.4、15.1 第 10 项 2a）。
					// 原因缺失不能推测为模型等待；保留位本身不触发供应商超限或重启句。
					const nonModel = reservedSlots.some((slot) => {
						const counts = slot.reasonCounts;
						if (counts === null || typeof counts !== "object") return false;
						return ["investigation", "host-read", "other-work"].some((reason) => {
							const value = counts[reason];
							return typeof value === "number" && Number.isFinite(value) && value > 0;
						});
					});
					if (nonModel) {
						lines.push(jsxRuntime.jsx("p", { className: "dsafm_health_line dsafm_health_reserved_recovery", children: t("health.reservedRecovery") }, "health:reserved-recovery"));
					}
				}
				if (lines.length === 0) return null;
				return jsxRuntime.jsx("div", { key: "health", className: "dsafm_health", children: lines });
			})();
			const fieldNamesOf = (paths) => {

				const sep = /[\u3400-\u9fff]/u.test(t("save.status.mismatch")) ? "、" : ", ";
				// 专用户段不在 FIELDS（例如 reviewer.model 由模型行单独渲染），但 {field} 仍须显示
				// 可见名称而不是内部路径。
				const extraLabelKeyOf = new Map([
					["reviewer.model", "card.field.defaultModel"],
					["trigger.presets", "card.presets.label"],
					["concurrency.perTask", "field.concurrency.perTask"],
					["concurrency.models", "card.field.concurrencyModels"],
					["reviewer.parentModelRules", "card.field.parentModelRules"],
				]);
				return paths.map((pathKey) => {
					const field = FIELDS.find((item) => item.path.join(".") === pathKey);
					if (field !== undefined) return t(field.labelKey);
					const extra = extraLabelKeyOf.get(pathKey);
					return extra === undefined ? pathKey : t(extra);
				}).join(sep);
			};
			const saveStatusParts = [];
			const saveStatusTone = (() => {
				const kinds = new Set(notices.map((fact) => fact.kind));
				if (kinds.has("mismatch") || kinds.has("unreset") || (phase === "failed" && notices.length === 0)) {
					return "dsafm_savestat dsafm_failed";
				}
				if (kinds.has("unconfirmed") || kinds.has("effectiveMismatch")) return "dsafm_savestat dsafm_savestat_primary";
				if (kinds.has("noResponse")) return "dsafm_savestat dsafm_savestat_primary";
				return "dsafm_savestat";
			})();
			// 固定顺序（设计 §10.2）：同一批只落定最靠前的一类事实；仍按顺序渲染，避免将来并行提示错位。
			const NOTICE_ORDER = ["noResponse", "mismatch", "effectiveMismatch", "unreset", "unconfirmed", "saved"];
			const orderedNotices = notices
				.map((fact, index) => ({ fact, index }))
				.sort((left, right) => NOTICE_ORDER.indexOf(left.fact.kind) - NOTICE_ORDER.indexOf(right.fact.kind) || left.index - right.index)
				.map((entry) => entry.fact);
			for (const fact of orderedNotices) {
				if (fact.kind === "noResponse") {
					saveStatusParts.push(t("save.status.noResponse"));
				} else if (fact.kind === "mismatch") {
					saveStatusParts.push(fillLiteral(t("save.status.mismatch"), "{field}", fieldNamesOf(fact.fields)));
				} else if (fact.kind === "effectiveMismatch") {
					saveStatusParts.push(fillLiteral(t("save.status.effectiveMismatch"), "{field}", fieldNamesOf(fact.fields)));
				} else if (fact.kind === "unreset") {
					saveStatusParts.push(fillLiteral(t("save.status.unreset"), "{field}", fieldNamesOf(fact.fields)));
					saveStatusParts.push(t("save.status.unresetNext"));
				} else if (fact.kind === "unconfirmed") {
					saveStatusParts.push(t("save.status.unconfirmed"));
				} else if (fact.kind === "saved") {
					saveStatusParts.push(t("save.status.saved"));
				}
			}
			// 失败状态（design §10.2 表）：保存被宿主拒绝或写入后回读不符时，唯一状态行显示
			// 「未能保存。」或带原因的失败句（phase === "failed"）。回读事实说明（mismatch /
			// effectiveMismatch / unreset / unconfirmed / noResponse）已给出各自句子时不再另加
			// 笼统失败句。
			if (saveStatusParts.length === 0 && phase === "failed") {
				const base = t("card.failed");
				// 真因前缀（design §7.5）：失败句原文在前，后接语言冒号（中文全角、英文半角加空格）与原因原文。
				// 宿主拒绝（error 为空）只显示原句。
				saveStatusParts.push(error === "" ? base : `${base}${/[\u3400-\u9fff]/u.test(base) ? "：" : ": "}${error}`);
			}
			if (rereading) {
				saveStatusParts.length = 0;
				saveStatusParts.push(t("save.status.rereadLoading"));
			} else if (getStatePhase === "failed") {
				saveStatusParts.length = 0;
				saveStatusParts.push(t("save.status.rereadFailed"));
			}
			const configBlockedState = configState?.blocked === true
				|| configState?.reason === "config-blocked" || configState?.reason === "config-invalid"
				|| configHealth?.takeover === "blocked" || configHealth?.reason === "config-invalid"
				|| (installState?.status === "failed" && (installState?.reason === "config-invalid" || installState?.reason === "config-blocked"));
			// 只读配置错误块（requirements §5.3、§6.1；design §2.3）：从 getState 的
			// configHealth.detail／install.detail／configError 收集失效字段路径，按路径给出恢复办法；
			// 提供不了任何字段路径时退回配置受阻短句。
			const configErrorPaths = [];
			const addConfigErrorPath = (raw) => {
				if (typeof raw !== "string" || raw.length === 0) return;
				const pattern = /(?:concurrency\.(?:models(?:\[\d+\])?(?:\.[A-Za-z]+)?|max|perTask)|reviewer\.[A-Za-z.]+|trigger\.[A-Za-z.]+|rules\.[A-Za-z.]+|ui\.[A-Za-z.]+|language\.[A-Za-z.]+|human\.[A-Za-z]+|context\.[A-Za-z.]+|audit\.[A-Za-z.]+|enabled|mode|fallback|allowEscalationTo)/u;
				const match = raw.match(pattern);
				if (match === null) return;
				const found = match[0];
				if (!configErrorPaths.includes(found)) configErrorPaths.push(found);
			};
			addConfigErrorPath(configHealth?.detail);
			addConfigErrorPath(installState?.detail);
			addConfigErrorPath(configErrorState);
			const configInvalid = configBlockedState || configErrorPaths.length > 0;
			const configErrorMessageOf = (path) => {
				if (/^concurrency\.max$/u.test(path)) return t("configFix.concurrency.max");
				if (/^concurrency\.models(?:\[\d+\])?(?:\.max)?$/u.test(path)) return t("configFix.concurrency.models.max");
				return fillLiteral(t("configError.other"), "{path}", path);
			};
			const configErrorBlock = configInvalid
				? jsxRuntime.jsxs("div", {
					key: "config-error",
					className: "dsafm_native_notice dsafm_install_notice dsafm_config_error",
					role: "alert",
					children: [
						jsxRuntime.jsx("p", { className: "dsafm_f_hint", children: t("configError.title") }),
						...(configErrorPaths.length === 0
							? [jsxRuntime.jsx("p", { className: "dsafm_f_hint", children: t("summary.takeover.blocked") }, "config:generic")]
							: configErrorPaths.map((path) => jsxRuntime.jsxs("p", {
								className: "dsafm_f_hint dsafm_config_error_item",
								children: [
									jsxRuntime.jsx("code", { children: path }),
									" ",
									configErrorMessageOf(path),
								],
							}, `config:${path}`))),
					],
				})
				: null;
			const getStateFailedBlocking = getStatePhase === "failed" && (loadedOnceRef.current !== true || getStateRestartHint);
			const serviceRestartBlocking = getStateRestartHint || presetCatalogRestartHint || installState?.status === "restart-required";
			const installBlocking = serviceRestartBlocking || getStateFailedBlocking || configInvalid || installState?.status === "failed" || installState?.status === "unknown";
			// 加载和安装失败时不渲染表单，但每次渲染必须按相同顺序调用 Hook。
			const [presetsOpen, setPresetsOpen] = react.useState(false);
			const formVisible = getStatePhase !== "loading" && !installBlocking;
			react.useEffect(() => {
				if (!formVisible || rpcCall === null) return undefined;
				let alive = true;
				Promise.resolve()
					.then(() => rpcCall("approveForMe/presetCatalog", {}))
					.then((response) => {
						if (!alive) return;
						if (response?.ok === true) {
							setPresetCatalogRestartHint(false);
							setPresetCatalogState(response.value ?? null);
							return;
						}
						setPresetCatalogState(null);
						setPresetCatalogRestartHint(isRestartRequiredServiceError(response));
					})
					.catch((failure) => {
						if (!alive) return;
						setPresetCatalogState(null);
						setPresetCatalogRestartHint(isRestartRequiredServiceError(failure));
					});
				return () => { alive = false; };
			}, [formVisible, rpcCall]);
			// 只读状态在表单可见时取一次；失败或旧宿主没有该端点时保持 undefined，不渲染补入口。
			react.useEffect(() => {
				if (!formVisible || rpcCall === null) return undefined;
				let alive = true;
				Promise.resolve()
					.then(() => rpcCall("approveForMe/presetRepairState", {}))
					.then((response) => {
						if (!alive) return;
						setPresetRepairState(response?.ok === true ? response.value ?? null : null);
						setPresetRepairPhase("idle");
					})
					.catch(() => {
						if (!alive) return;
						setPresetRepairState(null);
						setPresetRepairPhase("idle");
					});
				return () => { alive = false; };
			}, [formVisible, rpcCall]);
			// 离开设置页时注销尚未确认的预览；若预览回包晚到，也在回包处立即取消。
			react.useEffect(() => {
				if (rpcCall === null) return undefined;
				return () => {
					const ids = presetRepairIdsRef.current;
					presetRepairIdsRef.current = { pageId: null, operationId: null };
					if (typeof ids.operationId === "string") {
						try {
							Promise.resolve(rpcCall("approveForMe/presetRepairCancel", { pageId: ids.pageId, operationId: ids.operationId })).catch(() => {});
						} catch { /* 页面销毁时取消失败不阻断退出 */ }
					}
				};
			}, [rpcCall]);
			// 表单挂载后才取走跨页请求。组展开并提交到 DOM 后再滚动和聚焦。
			react.useEffect(() => {
				if (!formVisible) return;
				const fieldId = props.takeLocateField?.();
				if (typeof fieldId === "string") locateOf(fieldId)?.();
			}, [formVisible, props.takeLocateField]);
			react.useEffect(() => {
				if (!formVisible || !focusField || typeof document === "undefined") return;
				const suffix = focusField.split(".").join("-");
				const shell = document.getElementById(NS + "-field-" + suffix);
				if (!shell) return;
				const fold = typeof shell.closest === "function" ? shell.closest("details") : null;
				if (fold !== null && "open" in fold) fold.open = true;
				shell.scrollIntoView?.({ block: "center" });
				const control = document.getElementById(NS + "-ctl-" + suffix);
				if (control && !control.disabled && control.tabIndex >= 0) control.focus();
				else shell.focus();
				setFocusField(null);
			}, [formVisible, focusField]);
			// 重新读取在确有可复核票据（等待收单超时/保存确认超时/仅生效层待复核）或设置/安装状态读取失败、
			// 安装失败/未知时提供；首次读取尚未返回时只等待，不提供无效按钮（design §10.2 保存确认表）。
			const showReread = rereading
				|| getStatePhase === "failed"
				|| installBlocking
				|| notices.some((fact) => fact.kind === "noResponse" || fact.kind === "unconfirmed" || fact.kind === "effectiveMismatch")
				|| pendingVerify !== null;
			const statusEntries = [];
			if (dirty) {
				statusEntries.push({ className: "dsafm_savestat_line dsafm_unsaved", text: t("card.unsaved") });
				statusEntries.push({ className: "dsafm_savestat_line dsafm_leavewarn", text: t("card.leaveWarning") });
			}
			for (const text of saveStatusParts) {
				statusEntries.push({ className: "dsafm_savestat_line", text });
			}
			const statusLine = jsxRuntime.jsx("p", {
				key: "status",
				id: `${NS}-save-status`,
				className: saveStatusTone,
				role: "status",
				children: statusEntries.length === 0
					? null
					: statusEntries.map((entry, index) => jsxRuntime.jsx("span", { className: entry.className, children: entry.text }, `status:${index}`)),
			});
			const rereadButton = showReread
				? jsxRuntime.jsx("button", {
					key: "reread",
					type: "button",
					className: "dsafm_button",
					disabled: rereading,
					onClick: reread,
					children: t("save.reread"),
				})
				: null;
			if (getStatePhase === "loading") {
				return jsxRuntime.jsxs("div", {
					className: "dsafm_form dsafm_form_blocked",
					children: [installNotice],
				});
			}
			if (installBlocking) {
				return jsxRuntime.jsxs("div", {
					className: "dsafm_form dsafm_form_blocked",
					children: [
						serviceRestartBlocking ? installNotice : (configInvalid ? configErrorBlock : installNotice),
						serviceRestartBlocking ? null : (savedAutoListed ? jsxRuntime.jsxs("div", {
							className: "dsafm_f_warn dsafm_riskline dsafm_auto_notice",
							role: "status",
							children: [
								riskIcon(),
								jsxRuntime.jsx("span", { className: "dsafm_riskpart", children: t("risk.autoInList") }),
								jsxRuntime.jsx("code", { className: "dsafm_riskpart", children: "trigger.presets" }),
								jsxRuntime.jsx("span", { className: "dsafm_riskpart", children: t("limit.actionReadonly") }),
							],
						}) : null),
						serviceRestartBlocking ? null : healthNotice,
						jsxRuntime.jsxs("div", {
							key: "footer",
							className: "dsafm_footer",
							children: [statusLine, rereadButton],
						}),
					],
				});
			}
			const autoInListShort = autoInListNow && openGroups.safety !== true
				? jsxRuntime.jsxs("button", {
					type: "button",
					className: "dsafm_locate dsafm_auto_short",
					onClick: locateOf("trigger.presets"),
					children: [riskIcon(), jsxRuntime.jsx("span", { children: t("summary.autoInList") })],
				})
				: null;
			const renderItem = (item, index) => {
				if (item.special !== undefined) return specialOf[item.special]();
				return fieldRow(FIELDS.find((field) => field.path.join(".") === item.path.join(".")));
			};
			const specialOf = { model: modelRow, presets: presetsRow, map: mapRow, concurrencyModels: concurrencyModelsRow, taskConcurrency: taskConcurrencyRow };
			return jsxRuntime.jsxs("div", {
				className: "dsafm_form",
				children: [
					writable ? null : jsxRuntime.jsx("p", { className: "dsafm_readonly", role: "status", children: t("card.readonly") }),
					...globalWarns,
					installNotice,
					healthNotice,
					...outsideNotices,
					presetRepairPanel(),
					// 渐进式披露（requirements §6.1、§5.3；design §2.4）：四组按序排列，初次只展开
					// 第 1 组「核心设置」。组头是原生 button，aria-expanded/aria-controls 关联具名面板；面板 hidden
					// 保持挂载（fieldShell 钩子调用序列不变；开合是纯展示状态，不保存、不清草稿与行表编辑）。
					...GROUPS.map((group) => {
						const panelId = `dsafm-group-${group.id}`;
						const groupHelpId = `dsafm-group-help-${group.id}`;
						const groupHelpOpen = openGroupHelp[group.id] === true;
						const [groupHelpButton, groupHelpRegion] = helpToggleOf({
							label: t(group.titleKey),
							helpId: groupHelpId,
							open: groupHelpOpen,
							setOpen: (updater) => setOpenGroupHelp((state) => ({
								...state,
								[group.id]: typeof updater === "function" ? updater(state[group.id] === true) : updater,
							})),
							helpText: jsxRuntime.jsx("div", {
								className: "dsafm_group_helplist",
								children: groupHelpEntriesOf(group).map(([label, text], index) =>
									jsxRuntime.jsxs("div", { className: "dsafm_group_helpitem", children: [
										jsxRuntime.jsx("div", { className: "dsafm_group_helpname", children: label }),
										jsxRuntime.jsx("p", { children: text }),
									] }, `help:${index}`),
								),
							}),
						});
						// 组内二级折叠（原生 details，默认收起）：连续且 fold 相同的项收进同一折叠块。
						const panelChildren = [];
						let cursor = 0;
						while (cursor < group.items.length) {
							const item = group.items[cursor];
							if (typeof item.fold !== "string") {
								panelChildren.push(renderItem(item, cursor));
								cursor += 1;
								continue;
							}
							const foldKey = item.fold;
							const foldItems = [];
							while (cursor < group.items.length && group.items[cursor].fold === foldKey) {
								foldItems.push(group.items[cursor]);
								cursor += 1;
							}
							panelChildren.push(jsxRuntime.jsxs("details", {
								key: `fold:${foldKey}`,
								className: "dsafm_subfold",
								children: [
									jsxRuntime.jsx("summary", { className: "dsafm_subfold_head", children: t(`option.${foldKey}`) }),
									foldKey === "safety.advanced" && autoInListNotice ? autoInListNotice : null,
									...foldItems.map((foldItem) => renderItem(foldItem, cursor)),
								],
							}));
						}
						return jsxRuntime.jsxs("section", {
							// 稳定 key：组外提示增减不改变分组身份，标题按钮节点不被位置复用（见 fieldShell 注）。
							key: `group:${group.id}`,
							className: "dsafm_group",
							children: [
								jsxRuntime.jsxs("div", {
									className: "dsafm_group_bar",
									children: [
										jsxRuntime.jsx("button", {
											type: "button",
											className: "dsafm_group_head",
											"aria-expanded": openGroups[group.id] === true,
											"aria-controls": panelId,
											"aria-label": fillLiteral(t(openGroups[group.id] === true ? "a11y.collapseGroup" : "a11y.expandGroup"), "{group}", t(group.titleKey)),
											onClick: () => setOpenGroups((state) => ({ ...state, [group.id]: state[group.id] !== true })),
											children: t(group.titleKey),
										}),
										group.id === "safety" ? autoInListShort : null,
										groupHelpButton,
									],
								}),
								groupHelpRegion,
								jsxRuntime.jsx("p", { className: "dsafm_group_hint", children: t(group.hintKey) }),
								groupSummaryOf(group),
								group.id === "core" && getPath(value, ["enabled"]) === false
									? jsxRuntime.jsx("p", { className: "dsafm_noteline", children: t("summary.enabled.off") })
									: null,
								jsxRuntime.jsx("div", {
									id: panelId,
									className: "dsafm_group_panel",
									hidden: openGroups[group.id] !== true,
									children: panelChildren,
								}),
							],
						});
					}),
					jsxRuntime.jsxs("div", {
						key: "footer",
						className: "dsafm_footer",
						children: [
							// 唯一实时状态行：内容为空时仍挂载，不出现第二个 role=status。
							statusLine,
							rereadButton,
							// 唯一「保存」：无改动/有非法值/保存中/确认中置灰（requirements §6.1；置灰条件与官方 blocked 字段同款）。
							jsxRuntime.jsx("button", {
								key: "save",
								type: "button",
								className: "dsafm_save",
								disabled: !writable || blocked || rereading || flightPending,
								onClick: save,
								children: phase === "saving" || flightPending ? t("card.saving") : t("card.save"),
							}),
						],
					}),
				],
			});
		}

		/** 需要的客户端服务：slot 注册表、字典、RPC 载体、设置表单（configForms）、会话列表。 */
		const inject = ["slots", "locale", "connection", "configForms", "sessions", "uiSession"];

		/**
		 * 注册挂点：设置卡、composer 下拉、接管审批卡、宿主审批卡关联命令、审查记录视图；另按需注册记录表近似行（默认关）。
		 * @param {object} ctx - 客户端根上下文。
		 * @returns {void}
		 */
		function apply(ctx) {
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "approve-for-me: dictionaries");

			// 跨槽位待重启信号（ISS-702）：每次 apply 一份，composer 短提示与 dock 全宽横条共用；
			// 插件停用/卸载后随作用域消失，重新启用时按新状态重新判定。
			const restartNotice = createRestartNotice();

			// 绑定到本命名空间的翻译（页签 label 与近似行文案用；宿主 locale 服务没有 `bind` 时退回键名）。
			const translate =
				typeof ctx.locale?.bind === "function" ? ctx.locale.bind(NS) : (key) => key;

			// 用户文案语言档（design §7.5）：`auto`＝宿主界面语言（沿用 `translate`，现状行为）；
			// `zh`/`en`＝强制直查本命名空间字典——不经宿主 setLocale（那会写全局语言）。缺键抛错，不静默回退。
			/** @type {(lang: string, key: string) => string} */
			const localT = (lang, key) => {
				const dict = lang === "en" ? en : zh;
				const text = dict[key];
				if (typeof text !== "string") throw new Error(`approve-for-me: dict missing "${key}" in "${lang}"`);
				return text;
			};
			/** 宿主是否已服务本命名空间（由 whileServed 回调置位）；未服务时不触碰控制器。 */
			let namespaceServed = false;
			/** 语言上报回调（服务就绪后补报一次）。 */
			let reportUiLanguage = null;
			/** 控制器；未服务或读取异常时返回 undefined（此时按 auto 处理）。 */
			const controllerOf = () => {
				if (!namespaceServed) return undefined;
				try {
					return ctx.configForms?.get?.(NS);
				} catch {
					return undefined;
				}
			};
			/** 当前语言档：每次读快照现取（热生效）；非法/缺失值回落 auto。 */
			const uiLangOf = () => {
				try {
					const ui = controllerOf()?.getSnapshot?.()?.value?.language?.ui;
					return ui === "zh" || ui === "en" ? ui : "auto";
				} catch {
					return "auto";
				}
			};
			const subscribeUi = (listener) => {
				try {
					return controllerOf()?.subscribe?.(listener) ?? (() => {});
				} catch {
					return () => {};
				}
			};
			/**
			 * 组件取词 hook：订阅控制器快照，切换语言档即重画；auto 用宿主绑定，强制档直查字典。
			 * 宿主 react 缺 `useSyncExternalStore`（旧版/测试替身）时退化为渲染期现取，行为仍正确、只少一次主动重画。
			 * @param {(key: string) => string} [hostT] - 槽位标准 prop 传入的宿主绑定。
			 * @returns {(key: string) => string} 取词函数。
			 */
			const useNsT = (hostT) => {
				const fallback = typeof hostT === "function" ? hostT : (key) => key;
				const lang = typeof react.useSyncExternalStore === "function"
					? react.useSyncExternalStore(subscribeUi, uiLangOf, () => "auto")
					: uiLangOf();
				return lang === "auto" ? fallback : (key) => localT(lang, key);
			};
			/** 非组件路径取词（记录表近似行等）：无订阅，按当前快照现取。 */
			const nsT = (key) => {
				const lang = uiLangOf();
				return lang === "auto" ? translate(key) : localT(lang, key);
			};

			/**
			 * 按本页面实际插件 UI 语言解析 LocalizedText（design §12.5 升权理由 union）：字面串
			 * 原样返回；对象在 auto 档交给宿主 locale 服务的 resolveText（宿主当前 locale 及其
			 * 回退链，`??` 语义——键缺席回退 en、空串原样保留），强制 zh/en 档直取对应键、键缺席
			 * 按宿主 resolveText 规则回退 en。旧宿主没有 resolveText 时 auto 取 en 回退值（与宿主
			 * FALLBACK_LOCALE 同源、不猜页面语言）。同一审批在不同 UI 语言的页面各自解析各自的
			 * 分支，共用 approvalId、截止与唯一应答状态。
			 * @param {string | object} text - LocalizedText（字符串或语言分支对象）。
			 * @returns {string | undefined} 解析结果；无可用分支时 undefined。
			 */
			const resolveLocalized = (text) => {
				if (typeof text === "string") return text;
				if (text === null || typeof text !== "object") return undefined;
				const terminal = typeof text.en === "string" ? text.en : typeof text.zh === "string" ? text.zh : undefined;
				const lang = uiLangOf();
				if (lang !== "auto") {
					const picked = text[lang] ?? text.en;
					return typeof picked === "string" ? picked : terminal;
				}
				if (typeof ctx.locale?.resolveText === "function") {
					try {
						const resolved = ctx.locale.resolveText(text);
						return typeof resolved === "string" ? resolved : terminal;
					} catch {
						return terminal;
					}
				}
				return terminal;
			};

			/**
			 * 调一个插件 RPC 端点。
			 * @param {string} endpoint - `approveForMe/` 后的端点名。
			 * @param {object} args - 端点参数。
			 * @returns {Promise<object | undefined>} 应答；调用失败时抛错。
			 */
			const call = (endpoint, args) => ctx.connection.rpc.call(RPC_CHANNEL, endpoint, { args });

		/**
		 * 解析当前页面实际使用的界面语言（requirements §5.4；design §6.3）：强制档直接取 `zh`/`en`；
		 * `auto` 档经宿主 locale 服务按其回退链解析（与 `resolveLocalized` 同一函数），宿主 locale 不可读时返回 null。
		 * @returns {"zh" | "en" | null} 解析结果。
		 */
		const resolveUiLang = () => {
			const forced = uiLangOf();
			if (forced !== "auto") return forced;
			try {
				const locale = ctx.locale;
				if (locale !== null && typeof locale === "object") {
					if (typeof locale.resolveText === "function") {
						const resolved = locale.resolveText({ zh: "zh", en: "en" });
						if (resolved === "zh" || resolved === "en") return resolved;
					}
					const snapshot = typeof locale.getSnapshot === "function"
						? locale.getSnapshot()
						: typeof locale.getLocale === "function" ? locale.getLocale() : null;
					const active = typeof snapshot?.active === "string" ? snapshot.active.toLowerCase() : "";
					if (active.length > 0) return active.startsWith("zh") ? "zh" : "en";
				}
			} catch {
				// 宿主 locale 不可读：不上报（服务端按未上报回退）。
			}
			return null;
		};
		/**
		 * 界面语言上报（design §6.3）：服务端产出的判断理由、规则与故障提示跟随插件界面语言，
		 * `auto` 档下服务端无从得知宿主当前语言，由前端在挂载时与解析值变化时调 `approveForMe/setUiLanguage`。
		 * 与上次上报值去重（宿主 `en-US`→`en-GB` 这类解析值不变的切换不触发）；RPC 失败静默，下次变化再试。
		 * 放在 apply 级订阅而不在 composer：非接管预设时 composer 不渲染，上报不能随之中断。
		 */
		ctx.effect(() => {
			let reported = null;
			const report = () => {
				const lang = resolveUiLang();
				if (lang === null || lang === reported) return;
				reported = lang;
				Promise.resolve()
					.then(() => call("approveForMe/setUiLanguage", { language: lang }))
					.catch(() => {
						// 失败静默：服务端按未上报回退；下一次解析值变化再试。
					});
			};
			report();
			reportUiLanguage = report;
			const stops = [];
			try {
				if (typeof ctx.locale?.subscribe === "function") stops.push(ctx.locale.subscribe(report));
			} catch {
				// 宿主 locale 无订阅：只随插件语言设置变化。
			}
			stops.push(subscribeUi(report));
			return () => {
				for (const stop of stops) {
					try {
						stop?.();
					} catch {
						// 退订幂等。
					}
				}
			};
		}, "approve-for-me: ui language report");

			/**
			 * 读当前会话 id。
			 *
			 * 依次回退：slot 的标准 prop `sessionId`（`dsh-client-ui-slots` 标准 props，如 `client-ui-cordis:741` 的会话面板）
			 * → `sessions` 服务快照的 `current` → `ctx.sessions.current`；都取不到时返回空串，composer 控件与审批
			 * 卡片状态条因此静默不渲染。宿主侧另有面板以 `byId` + `retainedBy.mainView` 现推当前会话——那是宿主
			 * 组件的取法，本 helper 不做该推导、不猜测默认会话。
			 * @param {unknown} [explicit] - 组件拿到的标准 prop `sessionId`。
			 * @returns {string} 会话 id；读不到时返回空串，组件因此不渲染。
			 */
			const sessionIdOf = (explicit) => {
				if (typeof explicit === "string" && explicit.length > 0) return explicit;
				try {
					const snapshot = ctx.sessions?.list?.getSnapshot?.();
					if (typeof snapshot?.current === "string" && snapshot.current.length > 0) return snapshot.current;
					if (typeof ctx.sessions?.current === "string" && ctx.sessions.current.length > 0) return ctx.sessions.current;
					return "";
				} catch {
					return "";
				}
			};

			/**
			 * @param {() => void} listener - 回调。
			 * @returns {(() => void) | undefined} 取消订阅函数；服务不可用时 undefined（调用方按无变化处理）。
			 */
			const subscribeSessions = (listener) => {
				try {
					return ctx.sessions?.list?.subscribe?.(listener);
				} catch {
					return undefined;
				}
			};

			/**
			 * 会话列表快照（只读；读不到或服务缺失时 null）：供 composer 判定委派子代理与徽标管理器枚举侧栏会话。
			 * @returns {object | null} `sessions.list` 快照（`ids`／`byId`／`phase`）。
			 */
			const sessionListSnapshotOf = () => {
				try {
					const snapshot = ctx.sessions?.list?.getSnapshot?.();
					return snapshot !== null && typeof snapshot === "object" ? snapshot : null;
				} catch {
					return null;
				}
			};

			/**
			 * 会话显示标题（只读）：`sessions.list` 快照的 `byId[sessionId].displayTitle`，非空字符串才取，
			 * 否则 null（来源行退回显示子会话 id）。
			 * @param {string} sessionId - 会话 id。
			 * @returns {string | null} 显示标题或 null。
			 */
			const sessionTitleOf = (sessionId) => {
				const snapshot = sessionListSnapshotOf();
				const byId = snapshot?.byId;
				const row = byId !== null && typeof byId === "object" ? byId[sessionId] : undefined;
				return typeof row?.displayTitle === "string" && row.displayTitle.length > 0 ? row.displayTitle : null;
			};

			/**
			 * 会话来源：`{ origin, parentId, rootId }`；读不到行时 origin 为 null。委派链根会话按
			 * `parentId` 逐级上溯到非子代理行为止（环或断链时停在已知最上层）。
			 * @param {string} sessionId - 会话 id。
			 * @returns {{origin: string | null, parentId: string, rootId: string}} 来源事实。
			 */
			const sessionOriginOf = (sessionId) => {
				const snapshot = sessionListSnapshotOf();
				const byId = snapshot?.byId;
				const row = byId !== null && typeof byId === "object" ? byId[sessionId] : undefined;
				const origin = typeof row?.origin === "string" ? row.origin : null;
				const parentId = typeof row?.parentId === "string" ? row.parentId : "";
				let rootId = sessionId;
				if (origin === "subagent") {
					const seen = new Set([sessionId]);
					let cursor = parentId;
					while (cursor.length > 0 && !seen.has(cursor)) {
						seen.add(cursor);
						const ancestor = byId[cursor];
						rootId = cursor;
						if (ancestor?.origin !== "subagent" || typeof ancestor.parentId !== "string") break;
						cursor = ancestor.parentId;
					}
				}
				return { origin, parentId, rootId };
			};

			/**
			 * 侧栏当前会话 id 全集（徽标跟踪）：取 `ids`（宿主列表顺序，即侧栏会显示的会话），剔除
			 * 委派子代理行（侧栏不显示它们，`origin==='subagent'`）；旧宿主无 `ids` 时退回 `byId` 键集。列表
			 * 未就绪（`phase==='pending'`）或读不到时返回 null——调用方不得据此清空跟踪。
			 * @returns {string[] | null} 会话 id 全集。
			 */
			const listedSessionIdsOf = () => {
				const snapshot = sessionListSnapshotOf();
				if (snapshot === null || snapshot.phase === "pending") return null;
				const byId = snapshot.byId !== null && typeof snapshot.byId === "object" ? snapshot.byId : {};
				const source = Array.isArray(snapshot.ids) ? snapshot.ids : Object.keys(byId);
				const ids = [];
				for (const id of source) {
					if (typeof id !== "string" || id.length === 0 || byId[id]?.origin === "subagent") continue;
					if (!ids.includes(id)) ids.push(id);
				}
				return ids;
			};

			/**
			 * 生效配置快照（只读；读不到、未就绪或服务缺失时 null）：供 composer 判定委派覆盖与接管卡判定只读页。
			 * @returns {object | null} `configForms.get(NS)` 控制器快照。
			 */
			const configSnapshotOf = () => {
				try {
					const snapshot = ctx.configForms?.get?.(NS)?.getSnapshot?.();
					return snapshot?.status === "ready" && snapshot.value !== null && typeof snapshot.value === "object" ? snapshot : null;
				} catch {
					return null;
				}
			};

			/**
			 * 委派子代理覆盖设置（`trigger.subagents`）：只读生效配置快照，缺省按 schema 默认 `review`；
			 * 快照读不到或未就绪时返回 null（不能确认覆盖，控件不得宣称自动审查）。
			 * @returns {"review" | "skip" | null} 覆盖取值。
			 */
			const subagentCoverageOf = () => {
				const snapshot = configSnapshotOf();
				if (snapshot === null) return null;
				return snapshot.value.trigger?.subagents === "skip" ? "skip" : "review";
			};

			/**
			 * 设置页是否可写（只读时）：保存须从本机回环地址访问；读不到快照按可写（不凭未知改写说明）。
			 * @returns {boolean} 可写为 true。
			 */
			const settingsWritableOf = () => configSnapshotOf()?.writable !== false;

			/** 审查中卡片默认样式（`ui.cardStyleDuringReview`）：读不到快照按 compact。 */
			const cardStyleOf = () => configSnapshotOf()?.value?.ui?.cardStyleDuringReview === "expanded" ? "expanded" : "compact";

			// 「查看「{field}」设置」的定位请求：接管卡／记录详情先登记字段，再经宿主 `pluginNavigation`
			// 打开本包设置页（旧宿主无该服务时只登记）；设置页挂载时取走请求，展开所在组并定位到字段。
			let pendingLocateField = null;
			/**
			 * 登记定位请求并打开插件设置页。
			 * @param {string} fieldId - 设置字段路径（如 `reviewer.timeoutMs`）。
			 * @returns {void}
			 */
			const requestLocateField = (fieldId) => {
				pendingLocateField = typeof fieldId === "string" && fieldId.length > 0 ? fieldId : null;
				try {
					const navigation = typeof ctx.get === "function" ? ctx.get("pluginNavigation") : undefined;
					if (typeof navigation?.openBundle === "function") navigation.openBundle(PACKAGE_NAME);
				} catch {
					// 宿主无插件导航服务：设置页打开后仍按登记定位。
				}
			};
			/**
			 * 取走待定位字段（设置页挂载时调用，一次性）。
			 * @returns {string | null} 字段路径；无请求时 null。
			 */
			const takeLocateField = () => {
				const fieldId = pendingLocateField;
				pendingLocateField = null;
				return fieldId;
			};

			// 设置表单（requirements §6.1／design §7.2）：本包详情页 `plugins.bundle.config`（keyed，键＝包名），生命周期由 `whileServed` 管理——
			// 宿主没服务本命名空间（或行被停用）时不挂表单，避免读不到控制器的空卡；宿主恢复服务时自动重挂。
			// 数据源是 `configForms.get(行id)` 控制器（getSnapshot/subscribe/mutate）；组件自取控制器，
			// bundle 级槽的 owner props 只有 `view:'page'`（不注入 form），不注册 `plugins.row.config`（落点唯一）。
			ctx.effect(
				() =>
					ctx.configForms.whileServed([NS], () => {
						namespaceServed = true;
						try {
							reportUiLanguage?.();
						} catch {
							// 语言上报失败静默（下次变化再试）。
						}
						return ctx.slots.inject("plugins.bundle.config", () =>
							ctx.slots.register(
								{
									name: "plugins.bundle.config",
									key: PACKAGE_NAME,
									locale: NS,
									inject: () => ({
										takeLocateField,
										scope: ctx.configForms.get(NS),
										rpcCall: call,
										useNsT,
									}),
								},
								SettingsCard,
							),
						)
					},
				),
				"approve-for-me: settings form",
			);

			// composer 的审查模型下拉；非接管预设、拿不到会话 id 或 RPC 不可用时组件自己不渲染（design §7.3）。
			ctx.slots.inject("conversation.input.left", () =>
				ctx.slots.register(
					{
						name: "conversation.input.left",
						id: NS,
						locale: NS,
						inject: () => ({ rpcCall: call, sessionIdOf, subscribeSessions, useNsT, sessionOriginOf, subagentCoverageOf, openSettings: requestLocateField, restartNotice }),
					},
					ComposerModelSelect,
				),
			);

			// 接管审批卡（需求增补 H7，design §12.5）：挂在 conversation.input.dock（输入条上方）。
			// `list` 座位按 `order` 升序排：10 位于宿主待办条（0）与排队条（20）之间。
			// 待决交互发布器（precedence −1，低于宿主审批域 0 与问题域 1/2）：宿主投影按
			// sessionId 取优先级最高的一条、同值时后注册域覆盖——插件域后装载，取 0 会顶掉
			// 同会话并存的宿主 PendingApproval（透传的非接管审批失去应答面板）；取 −1 时宿主
			// 审批与问题域恒胜出，双 Esc 抑制由投影胜出者承载（其在场即抑制），插件卡渲染
			// 不依赖投影。旧宿主无 uiSession 服务时不发布（卡片照常，仅快捷键抑制不生效）。
			const publishPending =
				typeof ctx.uiSession?.registerPendingInteraction === "function"
					? ctx.uiSession.registerPendingInteraction(() => -1)
					: null;
			// 跨会话待决徽标管理器（侧栏待审批标记）：状态点按会话各自发布/撤销，用户切走后由后台
			// 探询维持（结算或读失败即撤——未确认不亮），插件停用撤下全部。发布器缺失（旧宿主）
			// 时管理器为空操作。
			const pendingBadges = createPendingBadgeManager({ publish: publishPending, call });
			if (publishPending !== null) {
				ctx.effect(() => () => pendingBadges.dispose(), "approve-for-me: pending badge manager");
				// 侧栏会话全集跟踪：发现待审批不以前台访问该会话为前提——列表里每个会话都进入后台
				// 确认，未打开的会话新建待答同样点亮；列表变化（新增／删除会话）即同步跟踪集合。列表未就绪
				// （phase=pending）或读不到时传 null，管理器不动既有跟踪。
				ctx.effect(() => {
					const syncList = () => pendingBadges.track(listedSessionIdsOf());
					syncList();
					const stop = subscribeSessions(syncList);
					return () => {
						if (typeof stop === "function") stop();
					};
				}, "approve-for-me: pending badge session list");
			}
			ctx.slots.inject("conversation.input.dock", () =>
				ctx.slots.register(
					{
						name: "conversation.input.dock",
						id: NS,
						order: 10,
						locale: NS,
						inject: () => ({ rpcCall: call, sessionIdOf, subscribeSessions, useNsT, pendingBadges, resolveLocalized, openSettings: requestLocateField, settingsWritable: settingsWritableOf, cardStyle: cardStyleOf, restartNotice }),
					},
					ApprovalDockCard,
				),
			);

			// 宿主审批卡片 body 的关联命令（design §7.1/§12.5）：接管请求不再产生宿主卡片，
			// 该 seat 只服务仍走宿主瀑布的非接管审批——组件渲染关联命令，观感与原生一致。
			// 该 seat 是 `single`：`ApprovalCommand` 未写 priority（即 0），这里必须给负数才能成为 `entriesOfSlot[0]`。
			ctx.slots.inject("conversation.approval.detail", () =>
				ctx.slots.register(
					{
						name: "conversation.approval.detail",
						priority: -1,
						locale: NS,
						inject: () => ({ rpcCall: call, sessionIdOf, useNsT, openSettings: requestLocateField, settingsWritable: settingsWritableOf }),
					},
					ApprovalDetail,
				),
			);

			// 会话视图「审查记录」（design §8.5 呈现层第一落点）：与「对话」（order 0）、「轨迹」（order 10）并列的
			// 第三个页签，`list` 座位按 `priority` 再 `order` 升序排，20 恰好排在其后。
			// owner props 是 `{ viewRequest, openView, completeViewRequest }`；`useTrajectory` 等 hook 走标准 props。
			/** 页签当前投影所用文本：label thunk 每次被宿主读（＝一次真实投影）时现钉；未投影过为 null（未知）。 */
			let viewTabLabel = null;
			/** 当前页签条目的注销器（最近一次 register 返回值）。 */
			let viewTabDispose = null;
			/** label thunk：现读语言档并把基线钉到本次投影文本。 */
			const reviewViewLabel = () => {
				const text = nsT("view.review");
				viewTabLabel = text;
				return text;
			};
			/** 注册会话视图页签。宿主 list 槽对同 id＋同 priority 的再注册直接抛错（无 keyed 替换——
			 *  rc.5 SlotCore 碰撞检查实证；换词须先注销旧条目再注册，见下方对表效果），故本函数只做
			 *  首次注册；换词路径走 reconcile 的 dispose→register。返回注销器（inject 把它当声明效果的
			 *  卸载器，宿主卸载该区域时自动注销条目）。 */
			const registerReviewView = () => {
				const dispose = ctx.slots.register(
					{
						name: "conversation.view",
						id: NS,
						order: 20,
						locale: NS,
						label: reviewViewLabel,
						inject: () => ({ rpcCall: call, sessionIdOf, subscribeSessions, useNsT, openSettings: requestLocateField, settingsWritable: settingsWritableOf, sessionTitleOf }),
					},
					ReviewView,
				);
				viewTabDispose = dispose;
				return dispose;
			};

			const ownViewEnabled = () => {
				try {
					const own = controllerOf()?.getSnapshot?.()?.value?.ui?.trace?.ownView;
					return own !== false;
				} catch {
					return true;
				}
			};
			ctx.slots.inject("conversation.view", registerReviewView);

			// 页签标签随插件界面语言换词（design §7.5 页签合同），显示开关关闭时注销页签、重新打开时再按需注册：
			// 宿主 viewTabs/refreshViews 只在 slots.subscribe、ctx.locale、开发者工具开关三类触发上重投影
			//（rc.5 实码），插件语言档不在其中——label thunk 虽然每次投影现读，但没人触发投影就永远不重读。
			// 这里在设置行被服务期间（其挂载由宿主设置镜像 hydration 驱动，与是否打开设置页无关）订阅控制器快照：
			// nsT 文本与**页签当前投影文本**（viewTabLabel）不同时——保存换档，或受服务挂点对表
			//（语言档可能早已是强制档而页签仍停在 auto 投影，如整页重载后）——先注销旧条目再按同 id
			// 重注册：两次条目表变更各自触发 slots.subscribe（宿主微任务批量合并），refreshViews 现读
			// 新 thunk 换词；直接同 id 重注册会被宿主碰撞检查抛错，必须先注销旧条目再按同 id 重注册。
			// 文本未变、保存失败（快照不变）、auto 档（文本由宿主 locale 决定，宿主自己会触发）都不动条目。
			ctx.effect(
				() =>
					ctx.configForms.whileServed([NS], () => {
						const controller = controllerOf();
						if (typeof controller?.subscribe !== "function") return () => {};
						/** 快照变更与受服务挂点共用的对表：显示关闭即注销页签（不读历史）；重新打开时注册并
						 *  等用户打开页签按需加载。文本未变且仍显示时不换词。 */
						const reconcile = () => {
							if (ownViewEnabled() !== true) {
								const oldDispose = viewTabDispose;
								viewTabDispose = null;
								viewTabLabel = null;
								try {
									oldDispose?.();
								} catch {
									// 注销器宿主侧幂等；失败不影响关闭显示。
								}
								return;
							}
							const next = nsT("view.review");
							if (viewTabDispose === null) {
								try {
									registerReviewView();
								} catch {
									viewTabLabel = null;
									return;
								}
								viewTabLabel = next;
								return;
							}
							if (next === viewTabLabel) return;
							if (viewTabLabel === null) {
								viewTabLabel = next;
								return;
							}
							const oldDispose = viewTabDispose;
							viewTabDispose = null;
							try {
								oldDispose?.();
							} catch {
								// 注销器宿主侧幂等；失败不阻断换词主链。
							}
							try {
								registerReviewView();
							} catch {
								// 注册失败＝页签条目缺；基线回 null，下一次对表或宿主触发源重走全链。
								viewTabLabel = null;
								return;
							}
							viewTabLabel = next;
						};
						const disposeConfig = controller.subscribe(reconcile);
						// 受服务挂点即对表一次：覆盖「语言档早已换而页签从未跟随」的存量错位
						//（整页重载后、或换档保存发生在设置行从未被服务的会话里），以及显示开关恢复默认。
						reconcile();
						return () => {
							disposeConfig();
						};
					}),
				"approve-for-me: view tab label refresh",
			);


		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
