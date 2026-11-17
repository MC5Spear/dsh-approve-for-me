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
		 * 判定侧写入原因原文的两个固定前缀（design §7.4.1 组成规则 2）：重试进度前缀与调度失败
		 * 前缀。归类前各剥一次，只影响显示，记录与审计保留原文。
		 */
		const ATTEMPT_PREFIX = /^attempt \d+\/\d+: /u;
		// 调度失败前缀两语（需求 §5.4：判定侧自产说明随 language.agent 渲染）——归类前各剥
		// 一次，只影响显示，记录与审计保留原文。
		const NOT_RUN_PREFIX = /^(?:审查未执行：|review not run: )/u;

		/**
		 * 原因原文归入显示类别（design §7.4.1）：先剥两个固定前缀，再按固定标记归类。
		 *
		 * 只做展示归类，不改判定、`cause`、记录字段或通知文本（design §7.4.1 边界）。返回的
		 * `value` 是括号内的原值；空串表示该键文案已含标记（`degraded.*` 与 `cardcause.modelUnavailable`、
		 * `cardcause.timeout`），或原文为空、按规则 1 省去整个括号单元。
		 * @param {string} reason - 判定侧写入的原因原文。
		 * @returns {{key: string, value: string}} 类别字典键与括号内原值。
		 */
		const displayClassOf = (reason) => {
			const raw = typeof reason === "string" ? reason : "";
			const body = raw.replace(ATTEMPT_PREFIX, "").replace(NOT_RUN_PREFIX, "");
			if (body.startsWith("model unavailable")) return { key: "cardcause.modelUnavailable", value: "" };
			if (body.startsWith("queue-overflow")) return { key: "degraded.queue-overflow", value: "" };
			if (body.startsWith("queue-timeout")) return { key: "degraded.queue-timeout", value: "" };
			if (body.startsWith("breaker-open")) return { key: "degraded.breaker-open", value: "" };
			if (body.startsWith("empty payload")) return { key: "degraded.output-empty", value: "" };
			if (body.startsWith("output truncated")) return { key: "degraded.output-truncated", value: "" };
			if (body.startsWith("not valid JSON") || body.startsWith("invalid outcome:")) {
				return { key: "cardcause.outputInvalid", value: body };
			}
			// `review timeout` 只出现在记录侧的理由里（审查记录与其结算记录带同一串）；卡片侧的超时由 cause=timeout 承担（design §7.4.1 超时行）。
			if (body.startsWith("review timeout")) return { key: "cardcause.timeout", value: "" };
			return { key: "cardcause.other", value: body };
		};

		/**
		 * 渲染显示类别（design §7.4.1 规则 1）：原值为空时删去整个括号单元，不留悬空括号。
		 * @param {Function} t - 本命名空间的翻译函数。
		 * @param {{key: string, value: string}} unit - `displayClassOf` 的结果。
		 * @returns {string} 类别文案。
		 */
		const displayClassText = (t, unit) => {
			const template = t(unit.key);
			if (unit.value.length === 0) {
				return template.replace(/（\{v\}）/u, "").replace(/ \(\{v\}\)/u, "");
			}
			// 函数式替换：原值可能含 `$&` 一类替换模式（供应商或模型文本），按字面插入。
			return template.replace("{v}", () => unit.value);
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
		/** 包名；Plugins 页 keyed 槽的键＝包名（design §7.1；行级槽才是 `<包名>#<行id>`）。 */
		const PACKAGE_NAME = "dsh-approve-for-me";
		/** RPC 端点前缀；全部 RPC 共用同一份 TYPERT 清单（design §7.1）。 */
		const RPC_CHANNEL = "/api";
		// `approveForMe/setSessionModel` 失败返回 → 字典键（design §7.5）：桥接层给稳定错误码，
		// 界面按当前语言解释。两个已知旧版中文整句精确映射到同一解释（旧后端配新客户端不落回中文）。
		// 用 Map 精确匹配：表外返回值（含 "constructor"/"toString" 等原型名）按原文字符串显示。
		const SESSION_MODEL_ERROR_KEYS = new Map([
			["invalid-model-ref", "composer.error.invalidModelRef"],
			["session-store-unwritable", "composer.error.storeUnwritable"],
			["session-store-backup-failed", "composer.error.storeBackupFailed"],
			["模型引用不合法，应形如 provider/model", "composer.error.invalidModelRef"],
			["会话级选择写入失败：本地存储不可写。", "composer.error.storeUnwritable"],
		]);

		const zh = {
			"card.unset": "未设置",
			"card.map.parent": "执行助手模型",
			"card.map.add": "添加一行",
			"card.map.remove": "删除",
			"card.map.col.scope": "作用范围",
			"card.map.col.parent": "执行助手模型",
			"card.map.col.reviewer": "审查模型",
			"card.map.col.effort": "推理强度",
			"card.map.col.action": "操作",
			"card.map.custom": "自定义…",
			"card.map.placeholder.parent": "执行助手模型 id",
			"card.map.placeholder.provider": "provider id",
			"card.map.duplicate": "匹配条件重复：同一作用范围与执行助手模型只能有一条规则。",
			"card.map.incomplete": "本行未选执行助手模型，保存时不保留该行。",
			"card.map.legacy.title": "旧键含斜杠，请确认原意。",
			"option.legacy.any": "任意 provider，模型 id 为 {id}",
			"option.legacy.named": "指定 provider {provider}，模型 id 为 {id}",
			"card.map.legacy.pending": "确认前按兼容规则读取，原值保留。",
			"card.map.backToList": "返回列表选择",
			"option.scope.any": "任意 provider",
			"option.scope.named": "指定 provider",
			"warn.modelIssue.global": "默认审查模型不可用：{reason}。实际使用：{effective}。",
			"warn.modelIssue.rule": "此规则选择的审查模型不可用：{reason}。实际使用：{effective}。",
			"warn.modelIssue.session": "本会话选择的审查模型 {configured} 不可用：{reason}。实际使用：{effective}。",
			"warn.modelIssue.globalUnset": "默认审查模型未设置：仅当解析实际落到全局默认层时，审查跟随执行助手的当前模型，独立于执行助手会话发起审查调用。落到该层有两种情况：没有有效会话选择且没有有效映射；或上层选出的目标无法使用，直接回退全局默认、不继续尝试其他中间层。",
			"warn.modelIssue.followParent": "本会话未单独选择审查模型，按未设置的全局默认跟随执行助手的当前模型，独立于执行助手会话发起审查调用。实际使用：{effective}。",
			"warn.modelIssue.globalUnsetShadowed": "默认审查模型未设置：仅当解析落到全局默认层时，审查才跟随执行助手的当前模型，独立于执行助手会话发起审查调用。实际使用：{effective}。",
			"warn.modelIssue.layer": "当前生效：{layer}。",
			"card.field.defaultModel": "默认审查模型",
			"card.field.parentModelRules": "按执行助手的模型选择审查模型",
			"card.field.concurrencyModels": "模型并发上限",
			"card.cmap.unset": "未选择",
			"card.cmap.col.model": "审查模型",
			"card.cmap.col.max": "上限",
			"card.cmap.placeholder": "provider/model",
			"card.cmap.duplicate": "模型路由重复：同一路由只能有一行，不能保存。",
			"card.cmap.badRoute": "模型须为完整路由 provider/模型 id；无 provider 段的行不能保存。",
			"card.cmap.badMax": "上限须为非负整数；已选模型的行不能留空保存。",
			"card.cmap.incomplete": "本行未选模型，保存时不保留该行。",
			"breaker.badgeFront": "审查冷却中，约",
			"breaker.badgeSeconds": "{s} 秒后自动恢复",
			"breaker.clear": "立即解除",
			"breaker.clearFailed": "解除失败，冷却状态不变",
			"card.effort.unsupported": "（模型不支持）",
			"effort.default": "自动选择",
			"card.override": "已单独设置",
			"card.resetField": "恢复默认",
			"card.save": "保存",
			"card.saving": "保存中…",
			"card.failed": "保存失败（草稿已保留，可修改后重试）",
			"card.invalidNumber": "请填数字；留空表示使用默认值。",
			"seconds.resolved": "生效：{v}",
			"seconds.draft": "草稿：{v}",
			"seconds.unit": "秒",
			"card.readonly": "当前页面不可写入设置：保存须从本机回环地址（如 127.0.0.1 或 localhost）访问；要改配置，请编辑本实例的用户配置（profile patch）。",
			"help.expand": "说明",
			"help.collapse": "收起说明",
			"help.trigger.presets": "是否接管逐次按会话当前使用的预设判定：命中清单内条目时，由本插件接管升权审批——做规则检查、独立模型审查并留审查记录；未命中的预设保持宿主原流程。清单为空时任何已知预设都不接管；预设无法识别（如服务缺失、读取失败或没有可用预设信息）时改按「无法识别权限预设时」字段的设置处置：默认保持宿主原审批流程，选择「继续自动审查」才接管。选项、说明与默认标记来自宿主目录。",
			"help.trigger.unknown": "读不到会话权限预设时的处置。保持宿主原审批流程＝不接管；继续自动审查＝视为命中接管范围。可能原因包括服务缺失、读取失败或没有可用预设信息。",
			"help.trigger.auditEverySkip": "开启后，每次因预设不匹配而跳过的审批都逐条记录；关闭时同一会话同一原因只记录一条。只改变跳过记录的数量，不影响接管与审批本身。",
			"help.reviewer.parentModelRules": "按执行助手的模型选择审查模型：每条规则含作用范围（任意 provider，或指定 provider 下的完整模型 id）与审查模型、推理强度。会话选择更优先；命中时先于全局默认；未命中按其余层解析。同一作用范围与执行助手模型只能有一条规则，重复的行不能保存。旧字典继续参与匹配：纯模型 id 键按任意 provider 读取；含斜杠的旧键会在表中请求确认原意，确认前按原值读取，不自动改写。",
			"help.reviewer.model": "全局默认的审查模型与推理强度。模型引用形如 provider/model；推理强度留空表示自动选择：模型支持 `low` 就使用 `low`，否则不指定、由模型默认值决定；各模型是否支持 `low`、默认强度以所用模型为准。解析顺序为会话选择 → 按执行助手的模型映射 → 全局默认；全局默认未设置时使用执行助手的当前模型，独立于执行助手会话发起一次审查调用。",
			"help.reviewer.timeoutMs": "自动审查的等待上限（毫秒），涵盖装配与等待本次审查结论的全过程，内部重试不另获时限。装配是发起审查前的准备：读取配置、解析审查模型、回查本次操作、采集送审证据。排队是否消耗本预算由「排队计入审查时限」开关决定：默认关闭，排队等待不消耗本预算，取得执行许可后仅使用扣除装配耗时的剩余预算，不重新给予完整时限；开启后从请求进入起连续计时，排队等待可耗尽本预算并按超时结算。超时按拒绝处理并说明发生环节，不是危险判定。0 立即超时；需要较长等待时设较大的值。",
			// 「没有有效结论」内嵌 \u2060 词连接符：中文逐字换行会把「有效」拆开（如「没有有／效结论」），
			// 连接符把该短语钉成不可断整体；此处是转义写法，运行时等价于不可见连接符，词义不变。
			"help.reviewer.maxTokens": "token 是模型计量文本的单位。本项设置审查输出的 token 上限。0 不向模型传输出上限，由模型或供应商默认值决定。推理模型可能先把额度用于推理，上限过小可能导致没\u2060有\u2060有\u2060效\u2060结\u2060论（正文为空，按审查故障处理）；具体数值因模型与推理强度而异。",
			"help.human.timeoutMs": "人工作答等待上限（毫秒），仅在「自动审查未允许时＝交给人工决定」时使用。0 表示立即拒绝，不是无限等待。到点按拒绝结算，原因写明人工作答超时。",
			"help.human.timeoutFrom": "人工作答计时的起点：从审批请求起算＝交人工只使用剩余时间；从交人工起算＝交人工时重新开始计时。",
			"help.mode": "总开关：规则检查＋LLM 审查＝正常接管。切换为「完全不接管」后，新的升权请求不再由插件接管、按宿主原审批流程处理；已在审查或排队中的请求按开始时的规则走完；此前写入委派子会话的审批策略与身份、审查记录和会话模型选择都保留。",
			"help.allowEscalationTo": "可自动批准的最高权限，只限制可送审或允许的升权范围；范围内仍须通过规则检查与模型审查，不等于自动批准全部操作。完全访问（默认）＝最宽；工作区内修改＝超出工作区写入的升权不放行。",
			"help.unknownSubject": "无法辨认本次实际操作（如回查不到命令或参数）时的处置。直接拒绝＝不调用模型、立即拒绝；带缺失说明继续审查＝携带已取得的参数与上下文继续审查，缺失明确标记，不把缺失当作安全。",
			"help.fallback": "自动审查未允许（拒绝、超时或故障）时的处置。直接拒绝＝按拒绝结算；通知按「给执行助手的审批通知」的设置发送，选择「不发送」时不发任何通知。交给人工决定＝显示人工审批卡片等待你作答，人工作答等待上限到点按拒绝结算。仍被接管的委派子代理没有人工通道：未允许一律拒绝；根会话不再命中接管预设后，升权交宿主其他应答者处理。分叉会话按主会话对待，人工通道在场。",
			"help.ui.inject": "发给执行助手（发起工具操作的 Agent）的审批通知范围：允许、拒绝、超时和故障＝四类都发送；仅拒绝、超时和故障＝允许不发送；选择「不发送」＝一条都不发送。审查记录视图的显示不受本开关影响。",
			"help.ui.injectMaxBytes": "发给执行助手的单条通知的字节上限，超出截断并附截断标记；0 不裁剪。限制对象只是通知，审查记录按会话独立保留，与该上限无关。",
			"help.tools": "纳入自动审批的工具名单，每行一个工具名。空清单覆盖所有工具的升权审批；填写后只处理名单内工具的升权请求，其余工具保持宿主原流程。",
			"help.denyPatterns": "文本拒绝规则，每行一条正则表达式（正则表达式是文本匹配规则，不是完整命令语义分析）。匹配对象是受支持深度内的全部字符串参数值，不只命令字段；包含危险词的说明文本也可能命中。普通正则默认忽略大小写；写成 /source/flags 形式时按所填标志匹配，未写标志时与普通正则一样忽略大小写。命中即直接拒绝：不调用模型、不交人工，模型和人工都不能推翻。空清单只关闭这层文本匹配，可自动批准的最高权限、无法识别操作等其他检查不受影响；不可编译的行跳过，不构成有效保护。",
			"composer.label": "审查模型",
			"composer.followGlobal": "跟随全局（清除本会话选择）",
			"composer.followGlobalShort": "跟随全局",
			"composer.title": "本会话的审查模型；独立于执行助手调用，点开可只给这个会话指定",
			"composer.empty": "没有可选模型",
			"composer.failed": "切换失败",
			"composer.error.invalidModelRef": "模型引用不合法，应形如 provider/model",
			"composer.error.storeUnwritable": "会话级选择写入失败：本地存储不可写。",
			"composer.error.storeBackupFailed": "保存未完成：本地选择文件已损坏，备份原文件失败，原文件已保留；请检查本机存储后重试。",
			"composer.storeCorrupt": "本地会话模型选择文件已损坏，原有会话选择已失效；下次保存会先把原文件备份，再从空表开始，之后需重新设置各会话的选择。",
			"composer.storeRecovered": "已从损坏的选择文件恢复：原文件已备份为 {file}，本次保存从空表开始；原有会话选择已失效，需重新设置。",
			"composer.fallbackBadge": "已回退",
			"composer.pendingSession": "会话尚未开始；现在设置的值会在会话开始后生效",
			"composer.section.model": "模型",
			"composer.section.effort": "推理强度",
			"card.presets.label": "启用自动审批的权限预设",
			"card.presets.empty": "未选择任何预设",
			"card.presets.count": "已选 {n} 个",
			"card.presets.default": "默认",
			"card.presets.none": "清单为空时，已知预设都不会接管审批；无法识别的预设按「无法识别权限预设时」的设置处置。",
			"card.presets.missing": "配置中存在但当前预设表里没有：",
			"card.presets.missing.remedy": "该预设不在宿主当前预设表中。可依次检查：插件是否已停用、宿主版本是否兼容、预设是否为自定义。重新启用插件或重启宿主可能恢复；仍未恢复时按上述原因逐项排查。插件已卸载且配置仍选择该预设时，可改选标准权限档，彻底清理按使用说明的卸载一节手工处理；插件不解析、不改写用户 YAML。",
			"card.presets.unavailable": "读不到预设目录。可能原因：服务缺失、读取失败或没有可用预设信息；可确认权限预设服务可用后重试。",
			"card.bool.on": "开启（true）",
			"card.bool.off": "关闭（false）",
			"card.value.unset": "未设置（跟随默认）",
			"option.trigger.unknown.skip": "保持宿主原审批流程",
			"option.trigger.unknown.review": "继续自动审查",
			"option.human.timeoutFrom.request": "从审批请求起算",
			"option.human.timeoutFrom.handoff": "从交人工起算",
			"option.mode.rules": "规则检查 + LLM 审查",
			"option.mode.off": "完全不接管",
			"option.allowEscalationTo.workspace-write": "工作区内修改",
			"option.allowEscalationTo.danger-full-access": "完全访问",
			"option.unknownSubject.reject": "直接拒绝",
			"option.unknownSubject.review": "带缺失说明继续审查",
			"option.fallback.reject": "直接拒绝",
			"option.fallback.ask": "交给人工决定",
			"option.ui.inject.all": "允许、拒绝、超时和故障",
			"option.ui.inject.reject": "仅拒绝、超时和故障",
			"option.ui.inject.off": "不发送",
			"help.ui.humanCardDuringReview": "开启时，自动审查进行中即显示人工审批卡片：你可以在审批未完成时抢先作答，人工结果优先；已完成的结果不能由迟到点击推翻。关闭时，仅在确实交给人工后显示卡片。",
			"cardstate.reviewing": "正在自动审批",
			"cardstate.waiting": "等待你决定",
			"cardstate.waiting.deny": "自动审查结论为拒绝：{reason}",
			"cardstate.waiting.timeout": "自动审查超时，未取得有效结论",
			"cardstate.waiting.queueTimeout": "排队等待超时，未进入模型审查",
			"cardstate.waiting.error": "自动审查未取得有效结论：{reason}",
			"countdown.seconds": "剩余 {n} 秒后自动拒绝",
			"countdown.minutes": "剩余 {m} 分 {s} 秒后自动拒绝",
			"countdown.review": "审查时限剩余 {n} 秒",
			"dock.title": "等待审批",
			"dock.reasonFallback": "工具 {toolName} 请求越权执行",
			"dock.command": "关联命令",
			"dock.expand": "展开",
			"dock.collapse": "收起",
			"dock.reject": "拒绝",
			"dock.allowOnce": "允许一次",
			"dock.answerFailed": "应答提交失败，可重试或等待自动结算",
			"dock.refreshFailed": "状态刷新失败，显示最后一次成功结果",
			// 常驻安全边界说明（design §7.4 就近最小集合）：固定／排队／未审查转人工三态
			// ＋三态共有的停止途径，另为旧服务端条目（材料状态未投影）保留只含停止途径的保守
			// 分支；不折叠进帮助、不用弹窗，卡片在场即常驻可见。
			"dock.notice.queued": "本次材料将在取得执行位、开始审查时固定；固定前发送的消息、更正或撤销仍会影响本次判断，排队发送不是紧急停止。",
			"dock.notice.fixed": "本次自动判断以审查开始时固定的材料为准；此后发送的消息、更正或撤销不改变本次自动判断。",
			"dock.notice.unreviewed": "本次请求未进入模型审查，未固定审查材料；现在等待你在本卡上的决定。",
			"dock.notice.stop": "需要阻止时：在自动结算前点本卡「拒绝」（先于自动结算作答即生效，已结算不能改判）；或使用宿主确实能取消原始工具请求的操作并确认取消结果。双 Esc 在等待期间被抑制，不能取消；关闭页面、刷新或断连也不取消。",
			"view.review": "审查记录",
			"view.needSession": "请先打开一个会话",
			"view.empty": "本会话还没有自动审批记录",
			"view.loading": "读取中…",
			"view.loadFailed": "读取审查记录失败",
			"view.detailLoadFailed": "详情读取失败",
			"view.detailMissing": "未找到该记录：可能已随轮转清理，或不在当前回读窗口内",
			"view.retry": "重试",
			"view.count": "共 {n} 条",
			"view.count.one": "共 {n} 条",
			"view.refresh": "刷新",
			"view.disabled": "审查记录视图已关闭（ui.trace.ownView = false）",
			"view.readFailed": "记录读取失败或不完整，列表可能缺少条目",
			"view.writeFailed": "部分记录未持久化，插件重启后会丢失",
			"view.recordUnpersisted": "该条记录或其中一部分未持久化，插件重启后对应内容会丢失",
			"view.retention": "记录跟随产生它的会话。界面每次回读最近一个窗口（默认 200 条，随 ui.trace.maxRecords 可配置）；单会话文件超过窗口四倍时轮转，只保留最近一个窗口，超出窗口的更早记录随之删除；会话文件数超过上限时删除最旧的会话文件。需长期留存请在轮转前备份；减少采集不删除已有记录。",
			"list.outcome": "最终审批：{v}",
			"list.decision": "模型结论：{v}",
			"view.noOutcome": "未记录最终审批结果",
			"view.reasonDefaulted": "审查器未提供理由",
			"decision.allow": "放行（allow）",
			"decision.allowed-once": "放行（allowed-once）",
			"decision.deny": "拒绝（deny）",
			"decision.rejected": "拒绝（rejected）",
			"decision.timed-out": "超时（timed-out）",
			"decision.error": "失败（error）",
			"decision.cancelled": "取消（cancelled）",
			"time.total": "工具总计 {x} = 执行 {y} + 审批 {z}",
			"time.approvalOnly": "审批 {z}",
			"time.unmatched": "未匹配到工具行",
			"time.queue": "排队 {n}",
			"time.review": "审查 {n}",
			"time.human": "人工 {n}",
			"detail.outcome": "最终审批结果",
			"detail.decision": "模型结论",
			"detail.source": "决定方式",
			"detail.stage": "环节",
			"detail.model": "模型",
			"detail.effort": "推理强度",
			"detail.layer": "模型选择来源",
			"detail.attempts": "尝试次数",
			"detail.tokens": "推理 token 用量",
			"detail.risk": "风险",
			"detail.auth": "授权",
			"detail.fieldsDefaulted": "自动补全的字段",
			"detail.degraded": "缺失或异常情况",
			"detail.trusted": "可信上下文摘要",
			"detail.backfill": "历史补取结果",
			"detail.authorizationMode": "授权模式",
			"detail.evidenceSources": "来源与轮次",
			"detail.authorizationBasis": "允许依据",
			"detail.revalidated": "允许前复核",
			"detail.revalidateBaseline": "复核基线",
			"detail.revalidateFailed": "复核失败",
			"detail.budgetUsage": "资源用量",
			"detail.tools": "取证工具调用",
			"detail.preset": "接管预设",
			"detail.origin": "归属",
			"detail.escalation": "升权目标",
			"detail.configTag": "配置标识",
			"detail.policyTag": "策略标识",
			"detail.evidence": "上下文证据",
			"detail.probes": "只读取证",
			"detail.reason": "理由",
			"detail.prompt": "提示词",
			"detail.input": "输入",
			"detail.reasoning": "模型返回的推理文本",
			"detail.output": "输出",
			"detail.truncated": "已截断",
			"absent.noContext": "未取上下文",
			"absent.noProbes": "未调用取证工具",
			"absent.modelNotProvided": "模型未提供",
			"absent.notFullCapture": "未开启全文采集",
			"absent.unknown": "本次未记录此项",
			"layer.session": "会话选择（session）",
			"layer.parent-map": "按执行助手的模型映射（parent-map）",
			"layer.global": "全局默认（global）",
			"layer.follow-parent": "全局默认未设置，使用执行助手当前模型（follow-parent）",
			"layer.unavailable": "无可用审查模型（unavailable）",
			"fieldsDefaulted.risk": "风险分级（risk）",
			"fieldsDefaulted.auth": "授权分级（auth）",
			"fieldsDefaulted.reason": "理由（reason）",
			"degraded.command": "无法辨认本次操作（command）",
			"degraded.cwd": "工作目录缺失（cwd）",
			"degraded.session-cwd": "会话目录缺失（session-cwd）",
			"degraded.transcript": "上下文读取失败或截断（transcript）",
			"degraded.transcript-read-failed": "上下文读取失败（transcript-read-failed）",
			"degraded.transcript-truncated": "上下文截断（transcript-truncated）",
			"degraded.entry": "单条证据截断（entry:…）",
			"degraded.redaction-failed": "字段脱敏失败，原文未呈现（redaction-failed）",
			"degraded.redaction-ambiguous": "字段脱敏边界歧义，原文未呈现且不可补齐（redaction-ambiguous）",
			"degraded.all": "审查模型解析无可用结果（all）",
			"degraded.output-truncated": "输出截断（output-truncated）",
			"degraded.output-empty": "空输出（output-empty）",
			"degraded.superseded": "已被其他路径先结算（superseded）",
			"degraded.queue-overflow": "队列已满（queue-overflow）",
			"degraded.queue-timeout": "排队超时（queue-timeout）",
			"degraded.breaker-open": "冷却中未执行（breaker-open）",
			"degraded.inject-fail": "通知失败（inject-fail）",
			"degraded.entries-omitted": "执行块条数省略（entries-omitted）",
			"degraded.transcript-disabled": "上下文采集已主动关闭（transcript-disabled）",
			"degraded.trusted-entries-omitted": "可信上下文条数省略（trusted-entries-omitted）",
			"degraded.trusted-entry": "可信单条截断（trusted-entry:…）",
			"degraded.trusted-bytes-truncated": "可信上下文字节淘汰（trusted-bytes-truncated）",
			"degraded.trusted-disabled": "可信采集已主动关闭（trusted-disabled）",
			"degraded.backfill-failed": "历史补取失败（backfill-failed）",
			// §8.2/§8.5.1 状态词——专用历史工具与旧补取迁移（§6.1）：旧键零值迁移为历史关闭、
			// 事实面不可用、旧返回事件上限到界与共享账本到界（budget-exhausted:〈项〉前缀族）。
			"degraded.legacy-history-disabled": "旧补取配置关闭历史工具（legacy-history-disabled）",
			"degraded.history-unavailable": "无法读取获准会话的历史（history-unavailable）",
			"degraded.history-exhausted": "已达到本次历史返回数量上限（history-exhausted）",
			"degraded.budget-exhausted": "资源预算到界：{item}",
			"degraded.ref-bindings-omitted": "引用绑定超防御上限省略（ref-bindings-omitted）",
			"degraded.evidence-queries-omitted": "取证查询超防御上限省略（evidence-queries-omitted）",
			// 待处理输入投影（§3.2.2 queue 行）：条数省略与单条截断标记（同 entry/trusted-entry 前缀族）。
			"degraded.pending-entries-omitted": "待处理输入条数省略（pending-entries-omitted）",
			"degraded.pending-entry": "待处理单条截断（pending-entry:…）",
			// §8.2 登记的其余稳定状态码（本地取证根、历史范围、版本与依据缺口）：逐码双语含义，
			// 括号保留原码；未知回落只用于真正未登记的值（design §7.5 生产码集反例核对）。
			"degraded.source-unverified": "该证据行的来源识别未核验（source-unverified）",
			"degraded.turn-unverified": "事件所属轮次无法核验（turn-unverified）",
			"degraded.workspace-unavailable": "发起会话无已确认工作目录，本地取证无获准根（workspace-unavailable）",
			"degraded.root-changed": "获准根身份改变或句柄失效，同名替换不当作新授权（root-changed）",
			"degraded.root-rejected": "获准根命中敏感围栏，该根不可用（root-rejected）",
			"degraded.history-partial": "历史读取只完成部分范围（history-partial）",
			"degraded.delegation-brief": "委派会话的上级派单来源，可检索但不是授权来源（delegation-brief）",
			"degraded.fixed-version-unavailable": "无法取得封存固定版本，仅旧记录兼容（fixed-version-unavailable）",
			"degraded.pending-unavailable": "已接受待处理输入无法核验，旧宿主形态兼容（pending-unavailable）",
			"degraded.material-scope-incomplete": "固定材料范围不完整（material-scope-incomplete）",
			"degraded.external-condition-unverified": "允许前外部条件未能再核验（external-condition-unverified）",
			"degraded.authorization-basis-missing": "无可采纳的授权依据，属缺证而非用户未授权（authorization-basis-missing）",
			"backfill.none": "受限历史补取：未触发（none）",
			"backfill.ok": "受限历史补取：已补齐（ok）",
			"backfill.no-match": "受限历史补取：在已扫描范围未找到可信事件（no-match）",
			"backfill.failed": "受限历史补取：失败（failed）",
			"backfill.exhausted": "受限历史补取：边界耗尽（exhausted）",
			"backfill.disabled": "受限历史补取：已按配置关闭（disabled）",
			"backfill.omittedNone": "省略：无",
			"backfill.rangeKnown": "剩余省略：seq {range}",
			"backfill.rangeUnknown": "剩余省略范围未知",
			// 可复盘最小集的格式片段（design §8.2）：资格四值、依据形态、登记方与预算计量项
			// 按含义优先显示（括号保留协议枚举原码），未知值保留原串并声明含义未知。
			"authzMode.crossOn": "跨轮授权开启（{name}）",
			"authzMode.crossOff": "跨轮授权关闭（{name}）",
			"evidenceSources.currentTurn": "当前轮次 {n}",
			"evidenceSources.noTurn": "当前轮次未知",
			"eligibility.current-turn": "本轮可信（current-turn）×{n}",
			"eligibility.cross-turn-enabled": "跨轮可采用（cross-turn-enabled）×{n}",
			"eligibility.history-only": "仅历史参考（history-only）×{n}",
			"eligibility.unverified": "未核验（unverified）×{n}",
			"evidenceSources.trustedDisabled": "可信采集已主动关闭",
			"evidenceSources.historyOn": "历史工具开放（scope {scopes}，委派链 {chain}）",
			"evidenceSources.historyOff": "历史工具未开放",
			"evidenceSources.insufficient": "委派链不足（{at}）",
			"authzBasis.refs": "引用 {n} 条",
			"authzBasis.basis.risk-rule": "风险规则（risk-rule）",
			"authzBasis.basis.trusted-original": "可信原文（trusted-original）",
			"authzBasis.effect.routine-read": "例行只读（routine-read）",
			"authzBasis.effect.substantive": "实质操作（substantive）",
			"authzBasis.effect.unknown": "未归类（unknown）",
			"authzBasis.registeredBy.model": "模型登记（model）",
			"authzBasis.registeredBy.json-field": "模型答复字段登记（json-field）",
			"authzBasis.registeredBy.program": "程序登记（program）",
			"authzBasis.registeredBy": "{v} 登记",
			"authzBasis.missing": "缺依据（{v}）",
			// §8.2 引用身份绑定／取证查询／覆盖／材料范围／结算检查的格式片段：协议值（ref
			// token、seq、版本串、稳定码）按原文呈现，枚举含义按界面语言本地化（括号保留原码）；
			// 旧记录的 refs 计数形态走 legacy 行，不冒充绑定清单。
			"authzBasis.refsLegacy": "引用 {n} 条（旧记录未保存引用身份）",
			"authzBasis.refsBindings": "引用绑定 {n} 条",
			"authzBasis.refsOmitted": "另有 {n} 条超防御上限省略",
			"absent.unrecordedUnknown": "本次未记录该项，原因未知",
			"detail.bindings": "引用身份绑定",
			"detail.evidenceQueries": "取证查询",
			"detail.coverage": "查询覆盖",
			"detail.materialScope": "材料范围",
			"detail.settlementChecks": "结算检查",
			"detail.evidenceQueriesOmitted": "取证查询省略",
			"binding.ref": "ref {v}",
			"binding.seqRef": "seq {n}（初始可信行）",
			"binding.inputIndex": "逐输入条目 {n}",
			"binding.session": "会话 {v}",
			"binding.sessionUnknown": "会话未知",
			"binding.origin.this-session": "本会话（this-session）",
			"binding.origin.unknown": "来源未知",
			// 四种已知委派边形态（lib/history-sources.js proveEdge 的闭集；origin 生成处
			// lib/review-arguments.js）：含义先给出、原码随括号保留；未登记来源仍走 unknownEnumText。
			"binding.origin.delegated:tool-call": "委派父会话：工具调用创建（delegated:tool-call）",
			"binding.origin.delegated:async-job": "委派父会话：异步作业创建（delegated:async-job）",
			"binding.origin.delegated:catalog": "委派父会话：目录登记创建（delegated:catalog）",
			"binding.origin.delegated:relay": "委派父会话：中继投递（delegated:relay）",
			"binding.version": "证据版本 {v}",
			"binding.versionUnknown": "证据版本未知",
			"binding.turn": "轮次 {n}",
			"binding.turnUnknown": "轮次未知",
			"binding.provenTurn": "派出轮 {n}",
			"binding.eligibility.current-turn": "本轮可信（current-turn）",
			"binding.eligibility.cross-turn-enabled": "跨轮可采用（cross-turn-enabled）",
			"binding.eligibility.history-only": "仅历史参考（history-only）",
			"binding.eligibility.unverified": "未核验（unverified）",
			"binding.sourceVerified": "识别已核",
			"binding.sourceUnverified": "识别未核",
			"binding.hash": "哈希 {v}",
			"binding.hashUnavailable": "哈希缺席（hashUnavailable）",
			"binding.delivered": "送达 {v}",
			"binding.totalBytes": "共 {n} 字节",
			"binding.deliveredComplete": "采集行完整送达",
			"binding.deliveredIncomplete": "采集行不完整",
			"binding.segment": "片段 {n}（{path}）",
			"binding.designated": "指定关联 localRef={local} 父={parent}（{source}）",
			"binding.designated.model": "模型自附",
			"binding.designated.program": "程序锚定",
			"binding.excerpt": "摘录：{v}",
			"binding.excerptTruncated": "（截断）",
			// 授权引文（design §4.6）：摘记与核对结果码；新格式记录无 quote 字段按「未保存、原因未知」说明，
			// 不据缺席断言记录版本（design §7.4.1）。
			"binding.quote": "引文：{v}",
			"binding.quoteCheck.ok": "引文核对通过（ok）",
			"binding.quoteCheck.quote-not-in-row": "引文不是所引行正文的连续子串（quote-not-in-row）",
			// quote-not-in-segment：§8.2 前瞻枚举成员——当前该失败不落记录面，未来落盘按本键
			// 成词，不走 unknownEnumText 原值回显；quote-no-granting-wording 已退役（仅旧记录兼容）。
			"binding.quoteCheck.quote-not-in-segment": "引文未落在所引片段自身正文内（quote-not-in-segment）",
			"binding.quoteCheck.quote-no-granting-wording": "引文无许可语标记（quote-no-granting-wording）",
			"binding.quoteUnrecorded": "引文：本次未保存，原因未知",
			"binding.unresolved": "投影时点不可解析（unresolved）",
			"query.status.ok": "成功",
			"query.status.partial": "部分结果（partial）",
			"query.status.stale": "证据版本过期（stale）",
			"query.status.exhausted": "到界（exhausted）",
			"query.status.failed": "失败",
			"query.status.disabled": "未开放（disabled）",
			"query.query": "检索「{v}」",
			"query.cursorOpen": "续查游标未走完",
			"query.code": "码 {v}",
			"query.redactionSkipped": "脱敏跳过 {v}",
			"query.skips": "跳过分族 {v}",
			"queries.omitted": "另有 {n} 条超防御上限省略",
			"queries.none": "未发起取证查询",
			"coverage.scanned": "已扫描 seq {v}",
			"coverage.unscanned": "未扫描 seq {v}",
			"coverage.range": "{start}-{end}",
			"coverage.rangeOpen": "{start}-末尾",
			"coverage.reachedStart": "已到最早事件",
			"coverage.reachedEnd": "已到最新事件",
			"coverage.notQueried": "该范围未查询",
			"coverage.citationsComplete": "被引事件全部完整送达",
			"coverage.citationsIncomplete": "被引事件 {bad}/{n} 条不完整送达",
			// citationsComplete 缺席（绑定被防御上限裁剪时不落全称汇总）时的如实口径：
			// 承认未汇总/未知，不把可见子集全完整当全称结论，也不表述为失败。
			"coverage.citationsUnsummarized": "引用完整性未汇总：可见被引事件 {n} 条均完整送达",
			"coverage.citationsOmitted": "另有 {n} 条引用被防御上限裁剪、未进清单",
			"coverage.scopeHead": "{origin} · 会话 {session}",
			"coverage.scopeUnknownSession": "{origin} · 会话未知",
			"ms.coverage.complete": "覆盖完整",
			"ms.coverage.incomplete": "覆盖不完整",
			"ms.coverage.unavailable": "覆盖不可得",
			"ms.sealedAt": "封存于 {v}",
			"ms.sourceLine": "{order}：{origin} · 会话 {session} · 事件 {events} 条 · 版本 {ver}",
			"ms.sourceCoverageUnavailable": "（该来源覆盖不可得）",
			"ms.retentionKept": "固定版本保留",
			"ms.retentionUnavailable": "固定版本未保留",
			"ms.note": "注：{v}",
			"ms.chain": "委派链 {n} 层",
			"ms.insufficient": "关系证明不足（{at}）",
			"ms.pendingDigest": "已接受待处理输入摘要 {v}",
			"ms.pendingUnavailable": "待处理输入摘要不可得",
			"check.passed": "通过",
			"check.failed": "未通过",
			"check.basis": "依据",
			"check.basis.reason.authorization-basis-missing": "缺依据标记在场",
			"check.basis.reason.basis-status-not-ok": "依据结论非 ok",
			"check.budget": "预算",
			"check.budget.items": "（到界：{items}）",
			"check.cancel": "取消",
			"check.identity": "身份",
			"check.fixedVersion": "固定版本",
			"check.fixedVersion.reason.fixed-version-unavailable": "固定版本不可得",
			"check.fixedVersion.reason.material-scope-incomplete": "材料范围不完整",
			"check.designated": "指定再核",
			"check.designated.allPassed": "全部通过（{n} 个 token）",
			"check.designated.tokenFailed": "{token}：未通过（{reason}）",
			// 结算再核失败原因逐码解释（design §4.5 步骤 4）：稳定码含义分键、原码随行；
			// 闭集外的值显示「含义未知」并保留原值（design §7.5 不冒充可解）。
			"check.designated.reason.ok": "通过",
			"check.designated.reason.token-missing": "token-missing——记录表中已无该 token 的登记（登记关系不在）",
			"check.designated.reason.superseded": "superseded——该 token 已被新代次读取作废",
			"check.designated.reason.recheck-unavailable": "recheck-unavailable——再核接口不可用（未提供或无法调用）",
			"check.designated.reason.recheck-failed": "recheck-failed——再核调用抛错（不猜原因）",
			"check.designated.reason.unavailable": "unavailable——文件当前无法打开，或路径绑定读取不可用",
			"check.designated.reason.identity-changed": "identity-changed——文件对象身份与登记时不一致（同名替换为新对象）",
			"check.designated.reason.generation-changed": "generation-changed——整读内容哈希与登记代次不一致（内容已变）",
			"check.designated.reason.root-changed": "root-changed——该路径此刻不再映射到签发时的授权根",
			"check.designated.reason.fence-rejected": "fence-rejected——对象落在敏感围栏内，被拒绝",
			"check.designated.reason.limit": "limit——整文件超出固定整读上限，无法再核",
			"check.designated.reason.budget": "budget——扫描预算余量不足，再核未执行",
			"check.designated.reason.budget-exceeded": "budget-exceeded——读取间隙文件增长导致扫描越界，本次再核失败",
			"check.designated.reason.unknown": "含义未知（{v}）",
			"check.designated.pending-integration": "结果待接入（pending-integration）",
			"check.designated.not-applicable": "不适用（无指定引用）",
			"check.designated.external-condition-unverified": "外部条件未核验",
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
			"budgetUsage.exceeded": "到界：{items}",
			"budgetUsage.unfinished": "未完成：{v}",
			"revalidate.baseline": "（基线回退）",
			"revalidate.failed.observe": "复核观察失败",
			"revalidate.failed.unstable": "复核观察不稳定",
			"cardcause.modelUnavailable": "审查模型不可用（model unavailable）",
			"cardcause.outputInvalid": "输出无有效结论（{v}）",
			"cardcause.other": "其他通道故障（{v}）",
			"cardcause.timeout": "审查超时（review timeout）",
			"enum.unknown": "{v}（含义未知）",
			"source.rule": "规则（rule）",
			"source.hard": "硬性拦截（hard）",
			"source.llm": "审查（llm）",
			"source.human": "人工（human）",
			"source.timeout": "超时（timeout）",
			"source.gateway": "人工通道关闭（gateway）",
			"source.signal": "取消（signal）",
			"source.error": "异常（error）",
			"stage.assembly": "装配（assembly）",
			"stage.queue": "排队（queue）",
			"stage.review": "审查（review）",
			"stage.human": "人工（human）",
			"origin.main": "主会话（main）",
			"origin.subagent": "子代理（subagent）",
			"legacy.row": "【自动审批】{tool} · {decision} · 耗时 {duration}",
			"legacy.outcome.allowed-once": "放行",
			"legacy.outcome.rejected": "拒绝",
			"legacy.outcome.cancelled": "取消",
			"legacy.outcome.unavailable": "不可用",
			"field.trigger.unknown": "无法识别权限预设时",
			"field.trigger.auditEverySkip": "逐条记录预设不匹配的审批",
			"field.reviewer.timeoutMs": "自动审查等待上限（毫秒）",
			"field.reviewer.maxTokens": "审查输出上限（token）",
			"field.ui.humanCardDuringReview": "审查期间显示人工审批卡片",
			"field.human.timeoutMs": "人工作答等待上限（毫秒）",
			"field.human.timeoutFrom": "人工作答等待起算点",
			"field.mode": "模式",
			"field.allowEscalationTo": "可自动批准的最高权限",
			"field.unknownSubject": "无法识别本次操作时",
			"field.fallback": "自动审查未允许时",
			"field.ui.inject": "给执行助手的审批通知",
			"field.ui.injectMaxBytes": "通知长度上限（字节）",
			"field.tools": "纳入自动审批的工具",
			"field.denyPatterns": "文本拒绝规则（每行一条正则表达式）",
			"field.concurrency.max": "全局并发上限",
			"field.concurrency.perSession": "单会话并发上限",
			"field.concurrency.queueMax": "排队容量",
			"field.concurrency.queueTimeoutMs": "排队等待上限（毫秒）",
			"field.concurrency.queueCountsTowardReview": "排队计入审查时限",
			// 可信上下文与历史补取五键（design §3.2.2）：名称沿需求 3.1「可信任务与授权上下文」口径。
			"field.context.trustedMaxEntries": "可信上下文条数上限",
			"field.context.trustedMaxBytes": "可信上下文字节预算",
			"field.context.backfillMaxCalls": "历史补取分页次数上限",
			"field.context.backfillMaxScanEvents": "历史补取扫描事件上限",
			"field.context.backfillMaxEntries": "历史补取纳入条数上限",
			// 取证与授权三新键（design §3.2.4/§6.1/§7.2.1）：专用历史工具、跨轮持续授权与
			// 额外取证目录行表（行表标签见 card.field.extraDirectories）。
			"field.evidence.history.enabled": "允许审查使用会话历史工具",
			"field.authorization.allowCrossTurn": "允许沿用跨轮次任务授权",
			// 预算时限与轮次（design §3.6）＋上下文采集四键（design §3.2）。
			"field.reviewer.toolTimeoutMs": "只读工具单次调用时限",
			"field.reviewer.maxToolSteps": "审查工具轮次上限",
			"field.reviewer.interpreterHints": "解释器核对提示",
			"field.context.maxTranscriptBytes": "会话上下文总字节预算",
			"field.context.maxEntryBytes": "会话上下文单条字节预算",
			"field.context.maxEntries": "会话上下文取事件条数",
			"field.context.includeToolResults": "会话上下文并入工具结果",
			// 证据预算 14 键（design §3.6 共享账本，§7.2 设置页控件）。
			"field.evidence.maxToolCalls": "取证工具调用上限",
			"field.evidence.maxModelCalls": "审查模型流次数上限",
			"field.evidence.maxCapturedEvents": "捕获事件上限",
			"field.evidence.maxScannedEvents": "扫描事件上限",
			"field.evidence.maxCapturedBytes": "捕获字节上限",
			"field.evidence.maxScannedBytes": "扫描字节上限",
			"field.evidence.maxDirectories": "遍历目录上限",
			"field.evidence.maxFileCandidates": "文件候选上限",
			"field.evidence.maxModelOutputBytes": "单流输出字节上限",
			"field.evidence.maxCumulativeModelOutputBytes": "累计输出字节上限",
			"field.evidence.maxResultBytes": "单次工具返回字节上限",
			"field.evidence.maxReturnedBytes": "累计返回字节上限",
			"field.evidence.maxModelInputBytes": "单流输入字节上限",
			"field.evidence.maxCumulativeModelInputBytes": "累计输入字节上限",
			"field.language.ui": "插件界面语言",
			"field.language.agent": "发送给模型的文本语言",
			"validate.number": "{label} 需要非负整数",
			"validate.numberMs": "{label} 不能超过 2147483647",
			"validate.option": "{label} 取值非法",
			"option.language.ui.auto": "跟随界面",
			"option.language.ui.zh": "中文",
			"option.language.ui.en": "英文",
			"option.language.agent.zh": "中文",
			"option.language.agent.en": "英文",
			"help.language.ui": "插件界面文案的语言：跟随宿主界面（auto）或强制中文／英文。保存后下一次渲染生效，不改变发送给模型的文本语言。",
			"help.language.agent": "发给模型的全部文本的语言（系统提示、策略、工具说明、轮次指引）与给执行助手的通知语言。默认英文。与插件界面语言互不影响。",
			"hint.trigger.presets": "会话使用清单内权限预设时，由本插件接管升权审批；其他预设保持宿主原流程，接管范围并非额外授权；清单为空时不接管任何已知预设。",
			"hint.trigger.unknown": "读不到会话权限预设时的处置。",
			"hint.trigger.auditEverySkip": "因预设不匹配跳过的审批是否逐条记录。",
			"hint.reviewer.model": "全局默认的审查模型与推理强度；未设置时使用执行助手的当前模型。",
			"hint.reviewer.parentModelRules": "按执行助手模型匹配的规则表：命中时先于全局默认，会话选择更优先。",
			"hint.language.ui": "插件界面文案的语言。",
			"hint.language.agent": "发给审查模型的文本与给执行助手的通知，两者使用的语言。",
			"hint.reviewer.timeoutMs": "自动审查的等待上限（毫秒）；0 立即超时。",
			"hint.reviewer.toolTimeoutMs": "单次只读取证工具调用的等待上限（毫秒）；0 立即超时；缺省 5000。",
			"hint.reviewer.maxToolSteps": "一次审批内允许的工具轮次；到界后模型只收尾作答；缺省 6。",
			"hint.reviewer.interpreterHints": "送审提示附带实际解释器语义核对提醒；缺省开启。",
			// 同 help.reviewer.maxTokens：「没有有效结论」内嵌 \u2060 词连接符防中文逐字换行拆词。
			"hint.reviewer.maxTokens": "审查输出的 token 上限（token 是模型计量文本的单位）；0 不向模型传输出上限，由模型或供应商默认值决定；推理模型可能先把额度用于推理，上限过小可能导致没\u2060有\u2060有\u2060效\u2060结\u2060论。",
			"hint.ui.humanCardDuringReview": "审查期间是否提前显示人工审批卡片。",
			"hint.human.timeoutMs": "人工作答的等待上限（毫秒），仅在「自动审查未允许时＝交给人工决定」时使用；此时 0 立即拒绝。",
			"hint.human.timeoutFrom": "人工作答从何时开始计时：审批请求发出时，或交人工时。",
			"hint.mode": "总开关；关闭后插件完全不接管。",
			"hint.allowEscalationTo": "插件可自动授予的最高权限档；更高的升权不会被自动批准。",
			"hint.unknownSubject": "无法辨认本次实际操作时的处置。",
			"hint.fallback": "自动审查未允许时的处置。",
			"hint.ui.inject": "发给执行助手的审批通知范围。",
			"hint.ui.injectMaxBytes": "单条通知的字节上限；0 不裁剪。",
			"hint.tools": "纳入自动审批的工具，每行一个；空清单覆盖全部工具。",
			"hint.denyPatterns": "每行一条正则表达式；命中即直接拒绝，模型与人工都不能推翻。",
			"hint.concurrency.models": "按审查模型完整路由设置并发上限；未列出的模型不设模型级限制。",
			"hint.concurrency.max": "同时进行的审查总数上限；0 表示不再启动新审查。",
			"hint.concurrency.perSession": "同一会话同时进行的审查数上限；0 表示该会话不再启动新审查。",
			"hint.concurrency.queueMax": "并发窗满员时新请求排队等待的全局上限，跨会话合计；0 表示不排队，本次不进入模型审查，按「自动审查未允许时」的设置处理。",
			"hint.concurrency.queueTimeoutMs": "排队等待上限（毫秒）；0 表示需要排队即按排队超时结束等待，本次不进入模型审查。",
			"hint.concurrency.queueCountsTowardReview": "排队等待是否消耗自动审查的等待预算。",
			// 「补取」内嵌 \u2060 词连接符（同 help.reviewer.maxTokens 手法）：中文逐字换行不把术语拆成
			// 「补／取」孤字（可信上下文与补取各说明句在窄栏下实测发生过句末拆词）。
			"hint.context.trustedMaxEntries": "可信任务与授权上下文初始窗口的事件条数；更早可信事件由受限历史补\u2060取翻页找回，没有「本值＋固定条数」的总量上界，总量另受可信字节预算约束。0 主动关闭可信采集与历史补\u2060取。",
			"hint.context.trustedMaxBytes": "可信上下文块的总字节预算，按整条淘汰最旧；至少保留最新一条，单条仍受单条字节上限（默认 4096）约束，实际字节因此可超过本预算。0 不按字节裁剪，条数与单条预算仍生效。",
			"hint.context.backfillMaxCalls": "可信条数不足时向前翻页补\u2060取的最大分页调用次数；0 关闭补\u2060取。显式保存过的旧值还会按较小值收紧全审批共享的取证调用预算（本地只读取证与授权依据登记同受限）；未单独设置过时不作为上限生效。",
			"hint.context.backfillMaxScanEvents": "历史补\u2060取最多翻阅的事件条数（含非可信事件）；0 关闭补\u2060取。显式保存过的旧值还会按较小值收紧全审批共享的扫描事件预算（初始捕获、补\u2060取与历史查询共用）；未单独设置过时不作为上限生效。",
			"hint.context.backfillMaxEntries": "历史补\u2060取最多并入可信块的可信事件条数；0 关闭补\u2060取。未单独设置过时不作为上限生效。",
			"hint.context.maxTranscriptBytes": "近期执行证据的总字节预算；0 不裁总量。缺省 24576。",
			"hint.context.maxEntryBytes": "单条事件的字节预算；0 不裁单条。缺省 4096。",
			"hint.context.maxEntries": "取最近 N 条执行事件进上下文；0 关闭全部会话上下文——近期执行证据、可信初始采集与历史工具一起关闭，仅本次操作的参数仍独立送审。缺省 40。",
			"hint.context.includeToolResults": "是否把工具结果并入会话上下文；缺省并入。",
			// 证据预算 14 键的常驻说明（design §3.6/§7.2）：单位、生效缺省与 0 值语义。
			"hint.evidence.maxToolCalls": "一次审批的取证工具调用次数；超额调用回喂配对错误。0 不开放取证工具。缺省 64。",
			"hint.evidence.maxModelCalls": "审查模型流次数（含重试与复核）；到界不开新流。0 不启动模型。缺省 32。",
			"hint.evidence.maxCapturedEvents": "历史工具最多捕获的事件条数；预扣被拒即不捕获。0 不捕获。缺省 100000。",
			"hint.evidence.maxScannedEvents": "历史与补取合计最多扫描的事件条数；到界停止扫描。0 关闭扫描。缺省 200000。",
			"hint.evidence.maxCapturedBytes": "历史工具捕获的总字节（UTF-8）；到界不再捕获。0 不捕获。缺省 64 MiB。",
			"hint.evidence.maxScannedBytes": "历史与本地合计扫描的总字节（UTF-8）；到界停止新增扫描。0 关闭扫描。缺省 64 MiB。",
			"hint.evidence.maxDirectories": "本地取证最多遍历的目录数；到界停止遍历。0 不遍历。缺省 16000。",
			"hint.evidence.maxFileCandidates": "本地取证展开的文件候选数；到界停止展开。0 不展开候选。缺省 3200。",
			"hint.evidence.maxModelOutputBytes": "单次模型流的输出字节（UTF-8）；流中按块累计对照，一旦将超上限即中止该流。0 不接受任何输出。缺省 128 KiB。",
			"hint.evidence.maxCumulativeModelOutputBytes": "一次审批累计输出字节（UTF-8）；剩余额度不足时不开启新流。0 不接受任何输出。缺省 512 KiB。",
			"hint.evidence.maxResultBytes": "单次工具返回正文的字节（UTF-8）；剩余额度不足时正文零返回、换有界封装。0 不返回正文。缺省 64 KiB。",
			"hint.evidence.maxReturnedBytes": "一次审批累计返回正文字节（UTF-8）；越界条目换封装。0 不返回正文。缺省 1 MiB。",
			"hint.evidence.maxModelInputBytes": "单次模型流的输入字节（UTF-8，按序列化估取）；预扣被拒不开流。0 不开流。缺省 384 KiB。",
			"hint.evidence.maxCumulativeModelInputBytes": "一次审批累计输入字节（UTF-8）；到界不开新流。0 不开流。缺省 4 MiB。",
			"help.concurrency.models": "模型并发映射表：每行填一个审查模型的完整路由（provider/模型 id）与该模型同时进行的审查上限。同一路由只能一行，重复不能保存；未选模型的行保存时不保留；上限 0 表示该模型不再启动新审查；未列出的模型不设模型级限制。保存后对之后的入队与许可判定生效，在途请求不抢占。",
			"help.concurrency.max": "全局并发窗：所有会话合计同时进行的审查总数上限。收紧不抢占在飞请求，只让新到请求排队或被拒；放宽后已排队请求立即按新值放行。0 表示不再启动任何新审查。",
			"help.concurrency.perSession": "会话并发窗：同一会话同时进行的审查数上限，默认 1 即逐条串行。实际并发不超过全局、会话、模型三个上限的最小值。",
			"help.concurrency.queueMax": "排队容量：并发窗满员时新请求全局合计最多排队这么多条，超过时不排队、本次不进入模型审查，按「自动审查未允许时」的设置处理：直接拒绝，或交人工决定（交人工时人仍可允许）。0 同样不排队。",
			"help.concurrency.queueTimeoutMs": "排队等待上限（毫秒）：排队超过该时长仍未取得执行许可的请求结束等待，通知写明排队环节与实际等待时长，后续按「自动审查未允许时」的设置处理。每条请求按发起时的取值计时；0 表示需要排队即按排队超时同步结束等待、不创建排队项；排队容量 0 则不入队、按队列已满结束等待——两者发生环节不同，当刻同样不进入模型审查。",
			"help.concurrency.queueCountsTowardReview": "排队是否计入自动审查的等待预算：默认关闭，排队等待不消耗审查预算（审查计时在取得许可后开始）；开启后从请求进入起连续计时，等待可耗尽预算并按超时结算。每条请求按进入时的开关取值执行。",
			"help.context.trustedMaxEntries": "可信上下文条数上限：真人任务说明与授权（含后续更正、限缩、撤销）单独计数，不与近期执行证据共用名额。本值限定初始采集窗口（默认 20 条），不是本次可信总量上限：被窗口排除的更早可信事件由受限历史补\u2060取翻页找回，未显式设置过旧补\u2060取上限时翻页量不按旧默认钳制，只受页推进、审查预算与共享扫描计量约束；显式保存过的旧补\u2060取正数作为兼容上限与新预算取较小值。找回后的可信块总量按「可信上下文字节预算」从最旧整条淘汰。0 表示主动关闭可信采集与补\u2060取，送审材料会标注可信上下文已关闭。",
			"help.context.trustedMaxBytes": "可信上下文字节预算：可信块的总字节数，超出时从最旧一行开始按整条淘汰并标注剩余可能缺少更早的条件或撤销。至少保留最新一条；单条长度另受单条字节上限（context.maxEntryBytes，默认 4096）约束，因此最新单条自身超预算时可信块的实际字节会超过本值——本值不是严格总上限。0 不按字节裁剪（条数与单条预算仍限制总量）。",
			"help.context.backfillMaxCalls": "历史补\u2060取分页次数上限：初始窗口排除较早可信事件时，向前翻页读取宿主事件的最多次数；与扫描事件数、纳入条数任一到界即停。0 关闭补\u2060取。这是兼容覆盖项：只有显式保存过的值才生效——它按较小值收紧全审批共享的取证调用预算（evidence.maxToolCalls），不只限历史翻页：本地只读取证工具与授权依据登记的调用计入同一共享预算，可能连带受限；未单独设置过时不限制新预算。要解除收紧，用「恢复默认」保存 unset 清除显式旧值，并核对取证调用上限等是否另有显式来源；不要改 0——0 会关闭历史补\u2060取。",
			"help.context.backfillMaxScanEvents": "历史补\u2060取扫描事件上限：补\u2060取过程中最多翻阅的事件条数（含非可信事件），防止一次审批翻遍整个会话日志。0 关闭补\u2060取。这是兼容覆盖项：只有显式保存过的值才生效——它按较小值收紧全审批共享的扫描事件预算（evidence.maxScannedEvents，初始捕获、受限补\u2060取与历史查询翻阅共用同一预算）；未单独设置过时不限制新预算。要解除收紧，用「恢复默认」保存 unset 清除显式旧值，并核对扫描事件上限是否另有显式来源；不要改 0——0 会关闭历史补\u2060取。",
			"help.context.backfillMaxEntries": "历史补\u2060取纳入条数上限：补\u2060取最多并入可信块的可信事件条数；补满即停，剩余省略范围在送审材料与记录中如实标注。0 关闭补\u2060取。这是兼容覆盖项：只有显式保存过的值才作为共享返回事件上限与新预算取较小值生效，未单独设置过时不限制新预算。",
			// 预算、时限与轮次的展开帮助（design §3.6/§7.2）：生效值来源（未显式设置＝生效缺省）、
			// 单位、合法区间（非负整数；毫秒键上界 2147483647）、0 值语义与到界后果；
			// 帮助只陈述当前生效缺省、显式覆盖、恢复默认与下一请求生效（design §7.2）。
			"help.reviewer.toolTimeoutMs": "只读取证工具单次调用的等待上限（毫秒，0～2147483647 的非负整数）：超时按工具失败（未取得证据）回喂审查器，审查继续判断，不整次失败。0 立即超时：该次调用立即按超时失败说明回喂。缺省 5000（未显式设置时生效；单位毫秒，保存即对下一次审批生效）。",
			"help.reviewer.maxToolSteps": "一次审批（全部尝试合计）允许的工具轮次上限：到界后向模型追加一条「请直接给出结论」的指令再请求一次，且不再提供工具表。缺省 6，未显式设置时生效；显式设置的值优先，「恢复默认」保存 unset 后回到缺省。保存后对下一次审批生效，在途审批不变。0 表示没有工具轮——首轮即收尾作答。",
			"help.reviewer.interpreterHints": "是否在送审模型的提示里附带解释器核对提醒：按实际解释器（如 PowerShell、cmd）提醒核对赋值是否真正成功、路径展开、切换目录与出错后是否继续执行；实际解释器无法确认时改为一条中性提醒。缺省开启。关闭只移除这两段提醒文本：不关闭基本安全判断与硬性危险检查，也不授予或解除任何权限、不改变审批范围。保存后下一次审批生效，在途审批不变。",
			"help.context.maxTranscriptBytes": "近期执行证据（会话上下文）的总字节预算（UTF-8 字节）：执行块先按单条预算逐条裁剪，拼接后超出本预算时整体保留首尾、中段标注省略。0 不裁总量（单条预算仍生效）。缺省 24576 字节，未显式设置时生效；显式设置的值优先，「恢复默认」保存 unset 后回到缺省。保存后下一次审批生效，在途审批不变。",
			"help.context.maxEntryBytes": "单条事件进入上下文的字节预算（UTF-8 字节）：执行、可信与待处理事件逐条适用本预算——超出时保留该条首尾、中段以省略标记替代并标注截断；可信块在逐条裁剪后汇总，超出可信上下文字节预算（context.trustedMaxBytes）时从最旧整条淘汰（至少保留最新一条）。被裁原文不是完整原文：引用须待历史工具继续读取补齐完整后才可登记为授权依据。0 不裁单条（总量预算仍生效）。缺省 4096 字节，未显式设置时生效；显式设置的值优先，「恢复默认」保存 unset 后回到缺省。保存后下一次审批生效，在途审批不变。",
			"help.context.maxEntries": "取最近 N 条执行事件进入上下文：0 关闭全部会话上下文——近期执行证据、可信初始采集与历史工具一起关闭；本次操作的真实参数仍独立送审，本地只读取证不受本值影响、仍按独立目录与预算约束可用，送审材料会标注上下文已主动关闭。缺省 40 条，未显式设置时生效。恢复方法：改回正数并保存即恢复；若 0 来自旧「上下文条数」条目，「恢复默认」保存 unset 后同样恢复（保存前关闭状态不变）。保存只影响之后的审批，在途审批不变。",
			"help.context.includeToolResults": "是否把工具结果并入会话上下文：关闭后执行证据只含事件头部（工具名与参数），工具返回正文不进入送审材料。缺省并入。保存后下一次审批生效。",
			"help.evidence.maxToolCalls": "一次审批内取证工具的调用次数上限（共享账本，单位次）：到界后超额调用不再执行、按配对错误结果回喂模型，后续流不再提供工具表；到界标记随降级清单可观测。0 表示不开放取证工具。缺省 64 次（未显式设置时生效，下同）。保存后下一次审批生效。",
			"help.evidence.maxModelCalls": "审查模型流次数上限（含内部重试与允许前复核重判，单位次）：剩余次数不足时不开启新流，本次按 error 收敛（fail-closed，不裁成成功）；恰好用满仍可完成正常结论。0 表示不启动模型（全部按无模型路径处置）。缺省 32 次。",
			"help.evidence.maxCapturedEvents": "历史工具最多捕获进入观察面的事件条数（单位条）：按预扣判定，预扣被拒即不捕获、历史工具按协议状态回喂；0 表示不捕获事件。缺省 100000 条。",
			"help.evidence.maxScannedEvents": "历史扫描与受限补取合计最多翻阅的事件条数（单位条）：到界停止新增扫描（补取止步、历史工具按 exhausted 拦截）并按项登记到界标记；0 关闭扫描。缺省 200000 条。",
			"help.evidence.maxCapturedBytes": "历史工具捕获事件的总字节上限（UTF-8）：到界不再捕获新事件、按协议状态回喂；0 表示不捕获。缺省 67108864 字节（64 MiB）。",
			"help.evidence.maxScannedBytes": "历史扫描与本地取证合计扫描的总字节上限（UTF-8）：到界停止新增扫描、只读工具按稳定码拒读；0 关闭扫描。缺省 67108864 字节（64 MiB）。",
			"help.evidence.maxDirectories": "本地取证遍历目录的个数上限：到界停止遍历、按稳定码回喂；0 不遍历目录。缺省 16000 个。",
			"help.evidence.maxFileCandidates": "本地取证展开文件候选的个数上限：到界停止展开、按稳定码回喂；0 不展开候选。缺省 3200 个。",
			"help.evidence.maxModelOutputBytes": "单次模型流的输出字节上限（UTF-8，按每次流单独计窗）：流中把每个输出块的 JSON 封装与转义字节保守累计对照——估计含封装开销、可能先于正文同值到界，正文恰好用满也可能因此中止该流（已收半截输出不采信，整次按 error 收敛）；流正常收尾后改按实际输出文本结清，「恰好用满不中止」只在该结清口径下成立。0 不接受任何输出（首轮即中止）。缺省 131072 字节（128 KiB）。",
			"help.evidence.maxCumulativeModelOutputBytes": "一次审批累计输出字节上限（UTF-8，多流合计）：流中与单流上限用同一保守估计（含块的 JSON 封装与转义开销）对照累计——估计越界即中止该流，已收半截输出不采信，整次按 error 收敛；每流正常收尾后改按实际输出文本结清，该口径下恰好用满不中止、仍可完成正常结论。0 不接受任何输出。缺省 524288 字节（512 KiB）。模型类预算实际越界时已形成的允许不兑现（结算前守卫复核）。",
			"help.evidence.maxResultBytes": "单次工具返回正文的字节上限（UTF-8，单窗）：剩余额度不足时该次正文零返回、换固定有界封装（错误结果形态），配对关系保持；0 表示一律零返回。缺省 65536 字节（64 KiB）。",
			"help.evidence.maxReturnedBytes": "一次审批累计返回正文的字节上限（UTF-8）：剩余额度不足的返回换固定有界封装、同轮后续调用不再执行；0 表示一律零返回。缺省 1048576 字节（1 MiB）。",
			"help.evidence.maxModelInputBytes": "单次模型流的输入字节上限（UTF-8，按系统提示＋会话序列化＋在表工具 schema 估取，单窗）：预扣被拒不开新流，本次按 error 收敛；0 不开流。缺省 393216 字节（384 KiB）。",
			"help.evidence.maxCumulativeModelInputBytes": "一次审批累计输入字节上限（UTF-8，多流合计）：剩余额度不足时不开启新流、本次按 error 收敛，恰好用满仍可完成正常结论；0 不开流。缺省 4194304 字节（4 MiB）。模型类预算实际越界时已形成的允许不兑现（结算前守卫复核）。",
			// 取证与授权三新键（design §3.2.4/§6.1/§7.2.1）：历史工具开关、跨轮持续授权与
			// 额外取证目录。旧补取零值经 §6.1 迁移关闭历史工具——开关不能越过它，常驻提示见
			// evidence.history.legacyBlocked；跨轮授权开启的常驻风险提示见 auth.warnOn。
			"hint.evidence.history.enabled": "审查中可查询发起会话的历史记录；委派任务还可查询经宿主核验、与本次委派相关的上级来源（专用只读工具，仅本次审查内可用；不含任意父会话、旁支或其他会话）。查得的原文可能随审查发送给模型供应商。",
			"help.evidence.history.enabled": "允许审查用专用历史工具查询历史：除发起会话外，委派任务还可查询经宿主核验、与本次委派相关的上级来源；任意父会话、旁支或其他会话不在范围内。查询为字面搜索、分段读取与邻域上下文，全程只读、逐项脱敏并计入资源预算；查得的原文可能随审查发送给模型供应商。开关为何关闭、怎样恢复：旧「历史补取」配置写有 0 值（分页次数／扫描事件／纳入条数任一）时按兼容迁移保持关闭，需清除对应旧值或改回正数后保存；可信上下文条数上限或上下文取事件条数为 0 时同样连带关闭，改回正数并保存后恢复。跨轮授权开关只控制能否采用较早轮次的允许，不控制历史读取；无论其开关状态，审查都会读取仍然适用的限制与撤销。",
			"evidence.history.legacyBlocked": "旧「历史补取」配置写有关闭值（0），历史工具保持关闭；改开需先清除对应旧条目。",
			"evidence.history.contextBlocked": "旧「上下文条数」配置写有关闭值（0）（context.maxEntries／context.trustedMaxEntries），条数关闭连带历史工具保持关闭；改开需先清除对应旧条目或改回正数。",
			"hint.authorization.allowCrossTurn": "允许沿用跨轮次任务授权：默认关闭，每轮审批独立判定；关闭时连早前轮次里明确写有「整项任务期间有效」的持续允许也不采用，旧授权只用于理解任务与核对仍然适用的限制、撤销。",
			"help.authorization.allowCrossTurn": "默认关闭：早前轮次的授权（含明确写有「整项任务期间有效」的持续允许）只用于理解任务与核对仍然适用的限制和撤销，不能作为本轮允许依据。本开关只控制能否采用较早轮次的允许，不控制历史读取——无论开关状态，审查都会读取仍然适用的限制与撤销。开启后，早前轮次里真人给出的授权可以继续支撑后续轮次的允许判定：采用前由审查模型重新核实任务关联、目标、副作用、有效期及后续更正与撤销，不自动延伸到新任务，也不扩大「仅本轮」等原有限制。旧版本的持续授权文本不会自动迁移为开启。采用是否得当依赖所选模型的判断，判断失误可能放行不应允许的操作；难以可靠核实这些条件的模型应保持关闭。",
			"auth.warnOn": "允许沿用跨轮次任务授权已开启：早前轮次授权是否适用由所选模型核实任务关联、有效期及后续变化，判断失误可能放行不应允许的操作；难以可靠核实的模型应关闭本开关。",
			"card.field.extraDirectories": "按工作区的额外取证目录",
			"hint.evidence.local.extraDirectories": "按工作区补充审查可读取证的额外目录。每条目录须为绝对路径，一条目录一个输入控件。这里的「工作区」是创建会话时记录的目录（会话头中的 cwd），不是执行助手后来切换到的工作目录，也不是单次工具调用的 workdir。仅扩大取证读取范围，不授予操作许可，也不解除敏感名称拒读。",
			"help.evidence.local.extraDirectories": "每行一个工作区，行内目录逐条填写：一条目录一个输入控件，可增删，目录均为绝对路径。审查发生在该工作区下的审批时，只读取证工具除常规范围外还可读取这些目录。填写前先核对会话创建目录，再把它填入本行工作区列。行中的「工作区」是创建会话时记录的目录（会话头中的 cwd），取证装配时一次解析，不随后续切换的工作目录或单次调用的 workdir 改变。要以另一个目录为工作区，先在那个目录新建会话，再为它配置对应行。切换执行目录不会扩大读取范围，workdir 也不是目录授权。保存时只校验形态（绝对路径、同一工作区不重复、目录非空），目录的真实存在与可读在首次取证时才逐个打开核验，无法核验的目录不进入生效范围并记录原因。目录授权仅扩大取证读取范围，不授予操作许可，也不解除敏感名称拒读。同一工作区只能一行，大小写或分隔符不同的写法视为同一工作区。未填工作区的行保存时不保留。",
			"card.edir.col.workspace": "工作区",
			"card.edir.col.directories": "额外目录（每条一个绝对路径）",
			"card.edir.placeholder.workspace": "工作区路径",
			"card.edir.placeholder.directories": "D:\\dir",
			"card.edir.directoryAria": "目录（绝对路径）",
			"card.edir.addDirectory": "添加目录",
			"card.edir.dupWorkspace": "同一工作区只能一行。大小写或分隔符不同的写法视为同一工作区，重复不能保存。",
			"card.edir.badDirectories": "目录必须是绝对路径（如 D:\\dir 或 /dir）。",
			"card.edir.workspaceNotAbsolute": "工作区必须是绝对路径。",
			"card.edir.incomplete": "本行未填工作区，保存时不保留该行。",
		};
		const en = {
			"card.unset": "Not set",
			"card.map.parent": "Agent's model",
			"card.map.add": "Add row",
			"card.map.remove": "Remove",
			"card.map.col.scope": "Scope",
			"card.map.col.parent": "Agent's model",
			"card.map.col.reviewer": "Reviewer model",
			"card.map.col.effort": "Effort",
			"card.map.col.action": "Actions",
			"card.map.custom": "Custom…",
			"card.map.placeholder.parent": "Agent model id",
			"card.map.placeholder.provider": "Provider id",
			"card.map.duplicate": "Duplicate match condition: one rule per scope and agent model.",
			"card.map.incomplete": "No agent model chosen on this row; it is not kept when saving.",
			"card.map.legacy.title": "This legacy key contains a slash; confirm its original meaning.",
			"option.legacy.any": "Any provider, model id {id}",
			"option.legacy.named": "Provider {provider}, model id {id}",
			"card.map.legacy.pending": "Until confirmed, the key keeps its value and is read per the compatibility rules.",
			"card.map.backToList": "Back to list",
			"option.scope.any": "Any provider",
			"option.scope.named": "Specific provider",
			"warn.modelIssue.global": "The default reviewer model is unavailable: {reason}. Currently using: {effective}.",
			"warn.modelIssue.rule": "The reviewer model picked by this rule is unavailable: {reason}. Currently using: {effective}.",
			"warn.modelIssue.session": "This session's reviewer model {configured} is unavailable: {reason}. Currently using: {effective}.",
			"warn.modelIssue.globalUnset": "The default reviewer model is not set: only when resolution actually falls through to the global default do reviews follow the agent's current model as an independent call, separate from the agent's session. Resolution reaches that layer in two cases: there is no effective session choice and no effective rule; or the target chosen by an upper layer cannot be used and resolution falls back to the global default directly, without trying other middle layers.",
			"warn.modelIssue.followParent": "This session has no reviewer of its own and the global default is unset, so reviews follow the agent's current model in an independent call, separate from the agent's session. Currently using: {effective}.",
			"warn.modelIssue.globalUnsetShadowed": "The default reviewer model is not set: only when resolution falls through to the global default do reviews follow the agent's current model in an independent call, separate from the agent's session. Currently using: {effective}.",
			"warn.modelIssue.layer": "Currently effective: {layer}.",
			"card.field.defaultModel": "Default reviewer model",
			"card.field.parentModelRules": "Reviewer model by the agent's model",
			"card.field.concurrencyModels": "Per-model concurrency",
			"card.cmap.unset": "Not set",
			"card.cmap.col.model": "Reviewer model",
			"card.cmap.col.max": "Limit",
			"card.cmap.placeholder": "provider/model",
			"card.cmap.duplicate": "Duplicate model route: one row per route; duplicates cannot be saved.",
			"card.cmap.badRoute": "The model must be a full route provider/model-id; rows without a provider part cannot be saved.",
			"card.cmap.badMax": "The limit must be a non-negative integer; a row with a model cannot be saved with it blank.",
			"card.cmap.incomplete": "No model chosen on this row; it is not kept when saving.",
			"breaker.badgeFront": "Review cooling down, auto-resumes in",
			"breaker.badgeSeconds": "~{s}s",
			"breaker.clear": "Clear now",
			"breaker.clearFailed": "Clear failed; cooldown unchanged",
			"card.effort.unsupported": " (unsupported by this model)",
			"effort.default": "Automatic",
			"card.override": "Set individually",
			"card.resetField": "Reset to default",
			"card.save": "Save",
			"card.saving": "Saving…",
			"card.failed": "Save failed (draft kept; edit and retry)",
			"card.invalidNumber": "Enter a number, or leave blank to use the default.",
			"seconds.resolved": "Effective: {v}",
			"seconds.draft": "Draft: {v}",
			"seconds.unit": "s",
			"card.readonly": "Settings are read-only on this page: saving requires visiting it from a host-local loopback address such as 127.0.0.1 or localhost; to change settings, edit this profile's user configuration (the profile patch).",
			"help.expand": "Details",
			"help.collapse": "Hide details",
			"help.trigger.presets": "Sessions on a listed preset hand escalation approvals to this plugin: it then applies the rule checks, runs an independent model review, and creates the review record. Whether a session matches is judged per request from its current preset; known presets outside the list keep the host flow. An empty list takes over no known preset; a preset that cannot be identified (for example the service is missing, the read fails, or no preset information is available) is not judged against the list — it follows the \"When the preset cannot be identified\" setting: by default the host approval flow stays, and only \"Continue with automatic review\" takes over. Options, descriptions, and default markers come from the host catalog.",
			"help.trigger.unknown": "What to do when the session preset cannot be read: keep the host flow means no take-over; continue means treat it as covered. Causes include a missing service, a read failure, or no preset information.",
			"help.trigger.auditEverySkip": "On: every preset-mismatch skip is logged; off: one line per session and reason. This only changes the number of skip lines, never the take-over itself.",
			"help.reviewer.parentModelRules": "Picks the reviewer by the model the acting agent uses: each rule carries a scope (any provider, or a specific one) plus the agent's full model id, mapped to a reviewer model and effort. A session choice outranks a hit; a hit outranks the global default; misses fall through to the remaining layers. One rule per scope and agent model — duplicates cannot be saved. The legacy dictionary still matches: plain-id keys read as any-provider; slash-containing keys ask you to confirm their meaning, are read as-is until confirmed, and are never rewritten automatically.",
			"help.reviewer.model": "Global default reviewer model and effort. The reference reads provider/model; an empty effort is automatic: use `low` when the model supports it, otherwise let the model default decide; whether a model supports `low` and what default effort applies depend on the model in use. Resolution: session choice, by the agent's model, global default; an unset default reviews on the agent's current model in an independent call, separate from the agent's session.",
			"help.reviewer.timeoutMs": "Auto-review wait limit (ms), covering assembly and the whole wait for this review's conclusion; internal retries get no fresh time budget. Assembly is the preparation before a review starts: reading the config, resolving the reviewer model, locating the operation and collecting the evidence for review. Whether queue waiting consumes this budget follows the \"Queueing counts toward review budget\" switch: off by default — queue waiting does not consume this budget, and once a permit is granted only the remainder left after assembly time is used, with no fresh full limit; when on, timing runs continuously from request entry, and queue waiting alone can exhaust this budget and settle as a timeout. A timeout rejects with its stage named — not a danger verdict. 0 times out immediately; set a larger value for longer waits.",
			"help.reviewer.maxTokens": "A token is the unit models use to measure text. This sets the review output cap in tokens. 0 sends no cap, leaving the model or provider default. Reasoning models may spend the budget on reasoning first — too small a cap can leave no usable conclusion (empty body, treated as a review failure); the threshold varies by model and effort.",
			"help.human.timeoutMs": "Human-answer wait limit (ms), used only when the fallback is Ask. 0 rejects immediately, not an endless wait. Expiry settles as a rejection citing the human timeout.",
			"help.human.timeoutFrom": "Where the human timer starts: from the approval request (the handoff only gets the remainder), or from the handoff itself.",
			"help.mode": "Master switch: rule check plus LLM review takes over as configured. Switch to \"Do not take over\" and new escalation requests are no longer handled by this plugin — they follow the host's original approval flow; requests already reviewing or queued finish under the rules in force when they started; approval policies and identities already written to delegated subagent sessions, review records, and session model choices are all kept.",
			"help.allowEscalationTo": "The widest permission auto-approval may grant. It bounds what may be reviewed or allowed; everything in range still passes the rule checks and the review — it is not a blanket approval. Full access (default) is widest; workspace write rejects wider escalations.",
			"help.unknownSubject": "When the actual action cannot be identified (say, no command or arguments could be recovered): reject refuses at once without the model; keep reviewing submits what was recovered with explicit missing-action marks — missing never counts as safe.",
			"help.fallback": "What happens when the review does not approve (deny, timeout or failure): reject settles as a rejection; notices follow the \"Approval notices to the agent\" setting — send none sends nothing. Ask shows the human card until you answer or the human limit rejects. Delegated subagents still covered have no human channel — not allowed always means rejected; once the root no longer matches a take-over preset, escalations go to other host answerers; forked sessions are treated as main sessions and keep the human channel.",
			"help.ui.inject": "Which approval notices reach the acting agent: allow, deny, timeout and failures sends all four; deny, timeout and failures skips allow notices; send none sends no notices. The review-log view is unaffected by this switch.",
			"help.ui.injectMaxBytes": "Byte cap for one notice to the agent; longer text is trimmed with a marker, 0 does not trim. Only notices are capped — review records are kept per session and ignore this limit.",
			"help.tools": "Tools under auto-approval, one name per line. Empty covers every tool's escalations; once filled, only listed tools are handled and the rest keep the host flow.",
			"help.denyPatterns": "Text deny rules, one regex per line (a regex is a text-matching rule, not command semantics). Every string argument within the supported depth is matched, not just the command; harmless prose containing a dangerous word can hit too. Plain patterns are case-insensitive by default; in /source/flags form the given flags apply, and with no flags given it stays case-insensitive like a plain pattern. A hit rejects outright — no model, no human, no override. An empty list disables only this text check; the escalation ceiling and unknown-action handling stay. Uncompilable lines are skipped and protect nothing.",
			"composer.label": "Reviewer model",
			"composer.followGlobal": "Follow global (clear this session)",
			"composer.followGlobalShort": "Follow global",
			"composer.title": "This session's reviewer model — called independently of the agent; pick one to override it for this session only",
			"composer.empty": "No selectable model",
			"composer.failed": "Switch failed",
			"composer.error.invalidModelRef": "Invalid model reference; it should look like provider/model",
			"composer.error.storeUnwritable": "Failed to save the session-level choice: local storage is not writable.",
			"composer.error.storeBackupFailed": "Save not completed: the local selection file is corrupt and backing it up failed; the original file is kept. Check local storage and retry.",
			"composer.storeCorrupt": "The local session model selection file is corrupt and earlier session choices no longer apply; the next save backs the file up first and starts from an empty table — set session choices again afterwards.",
			"composer.storeRecovered": "Recovered from a corrupt selection file: the original was backed up as {file}; this save started from an empty table. Earlier session choices no longer apply and need to be set again.",
			"composer.fallbackBadge": "Fallback",
			"composer.pendingSession": "This session has not started yet; the value applies once it does",
			"composer.section.model": "Model",
			"composer.section.effort": "Effort",
			"card.presets.label": "Presets that enable auto-approval",
			"card.presets.empty": "No preset selected",
			"card.presets.count": "{n} selected",
			"card.presets.default": "default",
			"card.presets.none": "With an empty list no known preset is taken over; presets that cannot be identified follow \"When the preset cannot be identified\".",
			"card.presets.missing": "Configured but absent from the current preset table: ",
			"card.presets.missing.remedy": "The preset is absent from the host's current table. Check in turn: a disabled plugin, an incompatible host version, or a custom preset. Re-enabling or restarting may restore it; if it is still absent, work through the checks above one by one. If the plugin is uninstalled while the config still selects it, pick a standard tier, and follow the uninstall section of the manual for full cleanup; the plugin never parses or rewrites user YAML.",
			"card.presets.unavailable": "The preset catalog is unavailable. Possible causes: a missing service, a read failure, or no preset information; check the permission preset service and retry.",
			"card.bool.on": "On (true)",
			"card.bool.off": "Off (false)",
			"card.value.unset": "Not set (follows the default)",
			"option.trigger.unknown.skip": "Keep the host approval flow",
			"option.trigger.unknown.review": "Continue with automatic review",
			"option.human.timeoutFrom.request": "From the approval request",
			"option.human.timeoutFrom.handoff": "From the handoff to the human",
			"option.mode.rules": "Rule check + LLM review",
			"option.mode.off": "Do not take over",
			"option.allowEscalationTo.workspace-write": "Workspace write",
			"option.allowEscalationTo.danger-full-access": "Full access",
			"option.unknownSubject.reject": "Reject",
			"option.unknownSubject.review": "Keep reviewing with missing-action notes",
			"option.fallback.reject": "Reject directly",
			"option.fallback.ask": "Ask the human",
			"option.ui.inject.all": "Allow, deny, timeout and failures",
			"option.ui.inject.reject": "Deny, timeout and failures only",
			"option.ui.inject.off": "Send none",
			"help.ui.humanCardDuringReview": "On: the human card shows while the review runs — you may answer first and the human answer wins; a settled result cannot be overturned by a late click. Off: the card appears only once the request is truly handed over.",
			"cardstate.reviewing": "Auto-reviewing",
			"cardstate.waiting": "Waiting for your decision",
			"cardstate.waiting.deny": "The review concluded deny: {reason}",
			"cardstate.waiting.timeout": "The review timed out without a conclusion",
			"cardstate.waiting.queueTimeout": "The queue wait timed out; the request never reached model review",
			"cardstate.waiting.error": "The review failed without a conclusion: {reason}",
			"countdown.seconds": "Auto-rejects in {n}s",
			"countdown.minutes": "Auto-rejects in {m}m {s}s",
			"countdown.review": "Review deadline in {n}s",
			"dock.title": "Waiting for approval",
			"dock.reasonFallback": "Tool {toolName} requests privileged execution",
			"dock.command": "Command",
			"dock.expand": "Expand",
			"dock.collapse": "Collapse",
			"dock.reject": "Reject",
			"dock.allowOnce": "Allow once",
			"dock.answerFailed": "Failed to submit the answer; retry or wait for automatic settlement",
			"dock.refreshFailed": "State refresh failed; showing the last successful result",
			// Standing safety-boundary notices (design §7.4): three states (queued, not yet
			// sealed / fixed after review start / handed to the human without review) plus
			// the stop path shared by all, with a conservative stop-only branch for old server
			// entries whose material state is not projected; always visible.
			"dock.notice.queued": "Material is fixed once the execution slot is acquired and review starts; messages, corrections, or revocations sent before that still affect this decision, and queued sends are not an emergency stop.",
			"dock.notice.fixed": "This automatic decision uses the material fixed when review started; messages, corrections, or revocations sent afterwards do not change it.",
			"dock.notice.unreviewed": "This request never entered model review, so no review material was fixed; it now waits for your decision on this card.",
			"dock.notice.stop": "To stop it: Reject on this card before automatic settlement (an answer before settlement takes effect; a settled approval cannot change); or use a host action that actually cancels the original tool request and confirm the cancellation. Double-Esc is suppressed while approval is pending and cannot cancel; closing, refreshing, or disconnecting does not cancel either.",
			"view.review": "Review log",
			"view.needSession": "Open a session first",
			"view.empty": "No auto-approval records in this session yet",
			"view.loading": "Loading…",
			"view.loadFailed": "Failed to load review records",
			"view.detailLoadFailed": "Failed to load details",
			"view.detailMissing": "Record not found: it may have been removed by rotation or is outside the current read-back window",
			"view.retry": "Retry",
			"view.count": "{n} records",
			"view.count.one": "{n} record",
			"view.refresh": "Refresh",
			"view.disabled": "The review-log view is disabled (ui.trace.ownView = false)",
			"view.readFailed": "Record read failed or incomplete; entries may be missing",
			"view.writeFailed": "Some records are not persisted; they will be lost if the plugin restarts",
			"view.recordUnpersisted": "This record or part of it is not persisted; the corresponding content will be lost if the plugin restarts",
			"view.retention": "Records follow the session that produced them. Each read-back shows the most recent window (200 entries by default, configurable via ui.trace.maxRecords); when a session file exceeds four times the window it is rewritten to keep only the latest one, deleting older entries; the oldest session files are deleted when the file cap is exceeded. Back up before rotation if you need long-term retention; reducing capture never deletes existing records.",
			"list.outcome": "Final approval: {v}",
			"list.decision": "Model conclusion: {v}",
			"view.noOutcome": "No final outcome recorded",
			"view.reasonDefaulted": "No rationale provided by the reviewer.",
			"decision.allow": "Allowed (allow)",
			"decision.allowed-once": "Allowed (allowed-once)",
			"decision.deny": "Denied (deny)",
			"decision.rejected": "Denied (rejected)",
			"decision.timed-out": "Timed out (timed-out)",
			"decision.error": "Failed (error)",
			"decision.cancelled": "Cancelled (cancelled)",
			"time.total": "Tool total {x} = exec {y} + approval {z}",
			"time.approvalOnly": "Approval {z}",
			"time.unmatched": "no matching tool row",
			"time.queue": "queue {n}",
			"time.review": "review {n}",
			"time.human": "human {n}",
			"detail.outcome": "Final approval",
			"detail.decision": "Model conclusion",
			"detail.source": "Decided by",
			"detail.stage": "Stage",
			"detail.model": "Model",
			"detail.effort": "Effort",
			"detail.layer": "Model selection source",
			"detail.attempts": "Attempts",
			"detail.tokens": "Reasoning tokens",
			"detail.risk": "Risk",
			"detail.auth": "Authorization",
			"detail.fieldsDefaulted": "Auto-filled fields",
			"detail.degraded": "Missing or degraded conditions",
			"detail.trusted": "Trusted context",
			"detail.backfill": "Backfill result",
			"detail.authorizationMode": "Authorization mode",
			"detail.evidenceSources": "Sources & turns",
			"detail.authorizationBasis": "Allow basis",
			"detail.revalidated": "Pre-allow rechecks",
			"detail.revalidateBaseline": "Recheck baseline",
			"detail.revalidateFailed": "Recheck failure",
			"detail.budgetUsage": "Resource usage",
			"detail.tools": "Evidence-tool calls",
			"detail.preset": "Take-over preset",
			"detail.origin": "Origin",
			"detail.escalation": "Escalation target",
			"detail.configTag": "Config tag",
			"detail.policyTag": "Policy tag",
			"detail.evidence": "Context evidence",
			"detail.probes": "Read-only probes",
			"detail.reason": "Reason",
			"detail.prompt": "Prompt",
			"detail.input": "Input",
			"detail.reasoning": "Model-returned reasoning",
			"detail.output": "Output",
			"detail.truncated": "truncated",
			"absent.noContext": "No context collected",
			"absent.noProbes": "No evidence tools called",
			"absent.modelNotProvided": "Not provided by the model",
			"absent.notFullCapture": "Full-text capture was off",
			"absent.unknown": "Not recorded for this approval",
			"layer.session": "Session choice (session)",
			"layer.parent-map": "By the agent's model (parent-map)",
			"layer.global": "Global default (global)",
			"layer.follow-parent": "Global default unset; using the agent's current model (follow-parent)",
			"layer.unavailable": "No usable reviewer model (unavailable)",
			"fieldsDefaulted.risk": "Risk level (risk)",
			"fieldsDefaulted.auth": "Authorization level (auth)",
			"fieldsDefaulted.reason": "Rationale (reason)",
			"degraded.command": "Action cannot be identified (command)",
			"degraded.cwd": "Working directory missing (cwd)",
			"degraded.session-cwd": "Session directory missing (session-cwd)",
			"degraded.transcript": "Context read failure or truncation (transcript)",
			"degraded.transcript-read-failed": "Context read failure (transcript-read-failed)",
			"degraded.transcript-truncated": "Context truncated (transcript-truncated)",
			"degraded.entry": "Single evidence entry truncated (entry:…)",
			"degraded.redaction-failed": "Field redaction failed; original text not shown (redaction-failed)",
			"degraded.redaction-ambiguous": "Field redaction boundary ambiguity; original text not shown and not recoverable (redaction-ambiguous)",
			"degraded.all": "No usable reviewer model (all)",
			"degraded.output-truncated": "Output truncated (output-truncated)",
			"degraded.output-empty": "Empty output (output-empty)",
			"degraded.superseded": "Settled first by another path (superseded)",
			"degraded.queue-overflow": "Queue full (queue-overflow)",
			"degraded.queue-timeout": "Queue wait timeout (queue-timeout)",
			"degraded.breaker-open": "Skipped during cooldown (breaker-open)",
			"degraded.inject-fail": "Notice delivery failure (inject-fail)",
			"degraded.entries-omitted": "Execution entries omitted (entries-omitted)",
			"degraded.transcript-disabled": "Context collection explicitly off (transcript-disabled)",
			"degraded.trusted-entries-omitted": "Trusted-context entries omitted (trusted-entries-omitted)",
			"degraded.trusted-entry": "Trusted single entry truncated (trusted-entry:…)",
			"degraded.trusted-bytes-truncated": "Trusted-context byte eviction (trusted-bytes-truncated)",
			"degraded.trusted-disabled": "Trusted collection explicitly off (trusted-disabled)",
			"degraded.backfill-failed": "History backfill failed (backfill-failed)",
			// §8.2/§8.5.1 status tokens — dedicated history tools and legacy backfill migration (§6.1).
			"degraded.legacy-history-disabled": "History tools closed by legacy backfill config (legacy-history-disabled)",
			"degraded.history-unavailable": "Cannot read history of approved sessions (history-unavailable)",
			"degraded.history-exhausted": "History return limit reached for this request (history-exhausted)",
			"degraded.budget-exhausted": "Resource budget reached: {item}",
			"degraded.ref-bindings-omitted": "Reference bindings omitted over defense cap (ref-bindings-omitted)",
			"degraded.evidence-queries-omitted": "Evidence queries omitted over defense cap (evidence-queries-omitted)",
			// Pending-input projection (§3.2.2 queue rows): count omission and per-entry clipping.
			"degraded.pending-entries-omitted": "Pending inputs omitted (pending-entries-omitted)",
			"degraded.pending-entry": "Pending single entry truncated (pending-entry:…)",
			// Remaining §8.2 stable status codes (local evidence roots, history scope, versions,
			// basis gaps): one bilingual meaning per code, original code kept in parentheses;
			// the unknown fallback is reserved for genuinely unregistered values (design §7.5).
			"degraded.source-unverified": "The row's source identity was not verified (source-unverified)",
			"degraded.turn-unverified": "The event's turn could not be verified (turn-unverified)",
			"degraded.workspace-unavailable": "The originating session has no confirmed working directory, so local evidence holds no granted root (workspace-unavailable)",
			"degraded.root-changed": "A granted root changed identity or its handle is no longer valid; a same-name replacement is not a new grant (root-changed)",
			"degraded.root-rejected": "The granted root falls inside a sensitive fence and is unavailable (root-rejected)",
			"degraded.history-partial": "History reading completed only part of its scope (history-partial)",
			"degraded.delegation-brief": "The parent agent's dispatch brief — searchable, but not an authorization source (delegation-brief)",
			"degraded.fixed-version-unavailable": "The sealed fixed version could not be obtained (legacy rows only) (fixed-version-unavailable)",
			"degraded.pending-unavailable": "Accepted pending inputs could not be verified (legacy host shapes only) (pending-unavailable)",
			"degraded.material-scope-incomplete": "The fixed material scope is incomplete (material-scope-incomplete)",
			"degraded.external-condition-unverified": "An external condition could not be re-verified before allowing (external-condition-unverified)",
			"degraded.authorization-basis-missing": "No admissible authorization basis — evidence missing, not proof the user never authorized (authorization-basis-missing)",
			"backfill.none": "Limited backfill: not triggered (none)",
			"backfill.ok": "Limited backfill: completed (ok)",
			"backfill.no-match": "Limited backfill: no trusted events in the scanned range (no-match)",
			"backfill.failed": "Limited backfill: failed (failed)",
			"backfill.exhausted": "Limited backfill: limits reached (exhausted)",
			"backfill.disabled": "Limited backfill: disabled by config (disabled)",
			"backfill.omittedNone": "omissions: none",
			"backfill.rangeKnown": "remaining omissions: seq {range}",
			"backfill.rangeUnknown": "remaining omission range unknown",
			// Minimal replayable-summary format fragments (design §8.2): protocol enums such as the
			// four eligibility values are shown as data, mirroring risk/auth record enums.
			"authzMode.crossOn": "cross-turn authorization on ({name})",
			"authzMode.crossOff": "cross-turn authorization off ({name})",
			"evidenceSources.currentTurn": "current turn {n}",
			"evidenceSources.noTurn": "current turn unknown",
			"eligibility.current-turn": "usable this turn (current-turn) ×{n}",
			"eligibility.cross-turn-enabled": "usable across turns (cross-turn-enabled) ×{n}",
			"eligibility.history-only": "history reference only (history-only) ×{n}",
			"eligibility.unverified": "unverified (unverified) ×{n}",
			"evidenceSources.trustedDisabled": "trusted collection disabled",
			"evidenceSources.historyOn": "history tools on ({scopes} scope(s), chain {chain})",
			"evidenceSources.historyOff": "history tools off",
			"evidenceSources.insufficient": "delegation chain insufficient ({at})",
			"authzBasis.refs": "{n} ref(s)",
			"authzBasis.basis.risk-rule": "risk rule (risk-rule)",
			"authzBasis.basis.trusted-original": "trusted original (trusted-original)",
			"authzBasis.effect.routine-read": "routine read (routine-read)",
			"authzBasis.effect.substantive": "substantive action (substantive)",
			"authzBasis.effect.unknown": "unclassified (unknown)",
			"authzBasis.registeredBy.model": "registered by the model (model)",
			"authzBasis.registeredBy.json-field": "registered via the model's JSON reply field (json-field)",
			"authzBasis.registeredBy.program": "registered by the plugin (program)",
			"authzBasis.registeredBy": "registered by {v}",
			"authzBasis.missing": "missing ({v})",
			// §8.2 identity bindings / evidence queries / coverage / material scope / settlement
			// checks fragments: protocol values (ref tokens, seq, versions, stable codes) shown
			// verbatim, enum meanings localized; legacy refs counts render as the legacy line.
			"authzBasis.refsLegacy": "{n} ref(s) (legacy row: identity not saved)",
			"authzBasis.refsBindings": "{n} reference binding(s)",
			"authzBasis.refsOmitted": "{n} more omitted (defense cap)",
			"absent.unrecordedUnknown": "Not recorded for this approval; the reason is unknown",
			"detail.bindings": "Reference identity bindings",
			"detail.evidenceQueries": "Evidence queries",
			"detail.coverage": "Query coverage",
			"detail.materialScope": "Material scope",
			"detail.settlementChecks": "Settlement checks",
			"detail.evidenceQueriesOmitted": "Evidence queries omitted",
			"binding.ref": "ref {v}",
			"binding.seqRef": "seq {n} (initial trusted row)",
			"binding.inputIndex": "per-input entry {n}",
			"binding.session": "session {v}",
			"binding.sessionUnknown": "session unknown",
			"binding.origin.this-session": "this session (this-session)",
			"binding.origin.unknown": "origin unknown",
			// Four known delegation edge forms (closed set of proveEdge in lib/history-sources.js;
			// origins are minted in lib/review-arguments.js): meaning first, code kept in
			// parentheses; unregistered origins still fall back to unknownEnumText.
			"binding.origin.delegated:tool-call": "delegated parent session: created by tool call (delegated:tool-call)",
			"binding.origin.delegated:async-job": "delegated parent session: created by async job (delegated:async-job)",
			"binding.origin.delegated:catalog": "delegated parent session: created by catalog registration (delegated:catalog)",
			"binding.origin.delegated:relay": "delegated parent session: delivered via relay (delegated:relay)",
			"binding.version": "evidence version {v}",
			"binding.versionUnknown": "evidence version unknown",
			"binding.turn": "turn {n}",
			"binding.turnUnknown": "turn unknown",
			"binding.provenTurn": "proven turn {n}",
			"binding.eligibility.current-turn": "usable this turn (current-turn)",
			"binding.eligibility.cross-turn-enabled": "usable across turns (cross-turn-enabled)",
			"binding.eligibility.history-only": "history reference only (history-only)",
			"binding.eligibility.unverified": "unverified (unverified)",
			"binding.sourceVerified": "source verified",
			"binding.sourceUnverified": "source unverified",
			"binding.hash": "hash {v}",
			"binding.hashUnavailable": "hash unavailable (hashUnavailable)",
			"binding.delivered": "delivered {v}",
			"binding.totalBytes": "{n} bytes total",
			"binding.deliveredComplete": "trusted row fully delivered",
			"binding.deliveredIncomplete": "trusted row incomplete",
			"binding.segment": "segment {n} ({path})",
			"binding.designated": "designated localRef={local} parent={parent} ({source})",
			"binding.designated.model": "model-attached",
			"binding.designated.program": "program-anchored",
			"binding.excerpt": "excerpt: {v}",
			"binding.excerptTruncated": " (truncated)",
			// 授权引文（design §4.6）：摘记与核对结果码；新格式记录无 quote 字段按「未保存、原因未知」说明，
			// 不据缺席断言记录版本（design §7.4.1）。
			"binding.quote": "granting quote: {v}",
			"binding.quoteCheck.ok": "quote verified (ok)",
			"binding.quoteCheck.quote-not-in-row": "quote not a contiguous substring of the cited row (quote-not-in-row)",
			// quote-not-in-segment: forward-looking §8.2 enum member — the failure does not reach
			// records today; when it does, this key renders it instead of the unknown fallback.
			// quote-no-granting-wording is retired (legacy rows only).
			"binding.quoteCheck.quote-not-in-segment": "quote is not within the cited segment's own text (quote-not-in-segment)",
			"binding.quoteCheck.quote-no-granting-wording": "quote carries no granting wording (quote-no-granting-wording)",
			"binding.quoteUnrecorded": "granting quote: none saved for this record; the reason is unknown",
			"binding.unresolved": "unresolved at projection time (unresolved)",
			"query.status.ok": "ok",
			"query.status.partial": "partial",
			"query.status.stale": "stale",
			"query.status.exhausted": "exhausted",
			"query.status.failed": "failed",
			"query.status.disabled": "disabled",
			"query.query": "query \u201c{v}\u201d",
			"query.cursorOpen": "cursor open",
			"query.code": "code {v}",
			"query.redactionSkipped": "redaction skipped {v}",
			"query.skips": "skip families {v}",
			"queries.omitted": "{n} more omitted (defense cap)",
			"queries.none": "no evidence queries issued",
			"coverage.scanned": "scanned seq {v}",
			"coverage.unscanned": "unscanned seq {v}",
			"coverage.range": "{start}-{end}",
			"coverage.rangeOpen": "{start}-end",
			"coverage.reachedStart": "reached earliest event",
			"coverage.reachedEnd": "reached latest event",
			"coverage.notQueried": "scope not queried",
			"coverage.citationsComplete": "all cited events fully delivered",
			"coverage.citationsIncomplete": "{bad}/{n} cited event(s) incompletely delivered",
			// When citationsComplete is absent (bindings capped by the defense limit), state the
			// visible subset as not summarized — neither a full-coverage claim nor a failure.
			"coverage.citationsUnsummarized": "citation completeness not summarized: all {n} cited event(s) in the visible list fully delivered",
			"coverage.citationsOmitted": "{n} more citation(s) omitted from the list by the defense cap",
			"coverage.scopeHead": "{origin} · session {session}",
			"coverage.scopeUnknownSession": "{origin} · session unknown",
			"ms.coverage.complete": "coverage complete",
			"ms.coverage.incomplete": "coverage incomplete",
			"ms.coverage.unavailable": "coverage unavailable",
			"ms.sealedAt": "sealed at {v}",
			"ms.sourceLine": "{order}: {origin} · session {session} · {events} event(s) · version {ver}",
			"ms.sourceCoverageUnavailable": " (source coverage unavailable)",
			"ms.retentionKept": "fixed version kept",
			"ms.retentionUnavailable": "fixed version not kept",
			"ms.note": "note: {v}",
			"ms.chain": "delegation chain {n} deep",
			"ms.insufficient": "relation proof insufficient ({at})",
			"ms.pendingDigest": "accepted pending-input digest {v}",
			"ms.pendingUnavailable": "pending-input digest unavailable",
			"check.passed": "passed",
			"check.failed": "failed",
			"check.basis": "basis",
			"check.basis.reason.authorization-basis-missing": "missing-basis marker present",
			"check.basis.reason.basis-status-not-ok": "basis status not ok",
			"check.budget": "budget",
			"check.budget.items": " (exceeded: {items})",
			"check.cancel": "cancel",
			"check.identity": "identity",
			"check.fixedVersion": "fixed version",
			"check.fixedVersion.reason.fixed-version-unavailable": "fixed version unavailable",
			"check.fixedVersion.reason.material-scope-incomplete": "material scope incomplete",
			"check.designated": "designated recheck",
			"check.designated.allPassed": "all passed ({n} token(s))",
			"check.designated.tokenFailed": "{token}: failed ({reason})",
			// 结算再核失败原因逐码解释（design §4.5 步骤 4）：稳定码含义分键、原码随行；
			// 闭集外的值显示「含义未知」并保留原值（design §7.5 不冒充可解）。
			"check.designated.reason.ok": "passed",
			"check.designated.reason.token-missing": "token-missing — the token's registration is no longer in the record table",
			"check.designated.reason.superseded": "superseded — the token was invalidated by a newer read generation",
			"check.designated.reason.recheck-unavailable": "recheck-unavailable — the recheck interface is unavailable (not provided or not callable)",
			"check.designated.reason.recheck-failed": "recheck-failed — the reverify call threw (cause not guessed)",
			"check.designated.reason.unavailable": "unavailable — the file cannot be opened right now, or the restricted-reader binding is unavailable",
			"check.designated.reason.identity-changed": "identity-changed — the file object's identity differs from registration (replaced under the same name)",
			"check.designated.reason.generation-changed": "generation-changed — the whole-read content hash differs from the registered generation (content changed)",
			"check.designated.reason.root-changed": "root-changed — the path no longer maps to the granted root it was issued under",
			"check.designated.reason.fence-rejected": "fence-rejected — the object falls inside a sensitive fence and was rejected",
			"check.designated.reason.limit": "limit — the whole file exceeds the fixed whole-read limit, so it cannot be reverified",
			"check.designated.reason.budget": "budget — the scan budget has no room left; the recheck did not run",
			"check.designated.reason.budget-exceeded": "budget-exceeded — the file grew during the read and the scan went over; this recheck failed",
			"check.designated.reason.unknown": "meaning unknown ({v})",
			"check.designated.pending-integration": "pending integration (pending-integration)",
			"check.designated.not-applicable": "not applicable (no designated references)",
			"check.designated.external-condition-unverified": "external conditions unverified",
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
			"budgetUsage.exceeded": "exceeded: {items}",
			"budgetUsage.unfinished": "unfinished: {v}",
			"revalidate.baseline": " (baseline fallback)",
			"revalidate.failed.observe": "recheck observation failed",
			"revalidate.failed.unstable": "recheck observation unstable",
			"cardcause.modelUnavailable": "Reviewer model unavailable (model unavailable)",
			"cardcause.outputInvalid": "No valid conclusion in the output ({v})",
			"cardcause.other": "Other channel failure ({v})",
			"cardcause.timeout": "Review timed out (review timeout)",
			"enum.unknown": "{v} (unknown meaning)",
			"source.rule": "rule",
			"source.hard": "hard",
			"source.llm": "review (llm)",
			"source.human": "human",
			"source.timeout": "timeout",
			"source.gateway": "human channel closed (gateway)",
			"source.signal": "cancelled (signal)",
			"source.error": "error",
			"stage.assembly": "assembly",
			"stage.queue": "queue",
			"stage.review": "review",
			"stage.human": "human",
			"origin.main": "main session",
			"origin.subagent": "subagent",
			"legacy.row": "[auto-approval] {tool} · {decision} · took {duration}",
			"legacy.outcome.allowed-once": "allowed",
			"legacy.outcome.rejected": "rejected",
			"legacy.outcome.cancelled": "cancelled",
			"legacy.outcome.unavailable": "unavailable",
			"field.trigger.unknown": "When the preset cannot be identified",
			"field.trigger.auditEverySkip": "Log every preset-mismatch skip",
			"field.reviewer.timeoutMs": "Auto-review wait limit (ms)",
			"field.reviewer.maxTokens": "Review output cap (tokens)",
			"field.ui.humanCardDuringReview": "Human card during review",
			"field.human.timeoutMs": "Human-answer wait limit (ms)",
			"field.human.timeoutFrom": "Human timer starts",
			"field.mode": "Mode",
			"field.allowEscalationTo": "Highest auto-approvable permission",
			"field.unknownSubject": "When the action cannot be identified",
			"field.fallback": "When the review does not approve",
			"field.ui.inject": "Approval notices to the agent",
			"field.ui.injectMaxBytes": "Notice length cap (bytes)",
			"field.tools": "Tools under auto-approval",
			"field.denyPatterns": "Text deny rules (one regex per line)",
			"field.concurrency.max": "Global concurrency limit",
			"field.concurrency.perSession": "Per-session concurrency limit",
			"field.concurrency.queueMax": "Queue capacity",
			"field.concurrency.queueTimeoutMs": "Queue wait limit (ms)",
			"field.concurrency.queueCountsTowardReview": "Queueing counts toward review budget",
			// Trusted context & limited history backfill (design §3.2.2); wording mirrors the zh pair.
			"field.context.trustedMaxEntries": "Trusted-context entry limit",
			"field.context.trustedMaxBytes": "Trusted-context byte budget",
			"field.context.backfillMaxCalls": "Backfill page-call limit",
			"field.context.backfillMaxScanEvents": "Backfill scan-event limit",
			"field.context.backfillMaxEntries": "Backfill entry limit",
			// Evidence & authorization fields (design §3.2.4/§6.1/§7.2.1); the extra-dirs table label
			// lives under card.field.extraDirectories.
			"field.evidence.history.enabled": "Allow session-history tools in review",
			"field.authorization.allowCrossTurn": "Allow reusing cross-turn task authorizations",
			// Budget timeout & steps (design §3.6) plus four context-collection keys (design §3.2).
			"field.reviewer.toolTimeoutMs": "Per-call timeout of read-only evidence tools",
			"field.reviewer.maxToolSteps": "Review tool-step limit",
			"field.reviewer.interpreterHints": "Interpreter semantics hints",
			"field.context.maxTranscriptBytes": "Session-context total byte budget",
			"field.context.maxEntryBytes": "Session-context per-entry byte budget",
			"field.context.maxEntries": "Session-context event count",
			"field.context.includeToolResults": "Include tool results in session context",
			// Fourteen shared-budget keys (design §3.6 ledger; §7.2 settings controls).
			"field.evidence.maxToolCalls": "Evidence tool-call limit",
			"field.evidence.maxModelCalls": "Reviewer model-stream limit",
			"field.evidence.maxCapturedEvents": "Captured-event limit",
			"field.evidence.maxScannedEvents": "Scanned-event limit",
			"field.evidence.maxCapturedBytes": "Captured-byte limit",
			"field.evidence.maxScannedBytes": "Scanned-byte limit",
			"field.evidence.maxDirectories": "Directory-traversal limit",
			"field.evidence.maxFileCandidates": "File-candidate limit",
			"field.evidence.maxModelOutputBytes": "Per-stream output byte limit",
			"field.evidence.maxCumulativeModelOutputBytes": "Cumulative output byte limit",
			"field.evidence.maxResultBytes": "Per-call tool-result byte limit",
			"field.evidence.maxReturnedBytes": "Cumulative returned-byte limit",
			"field.evidence.maxModelInputBytes": "Per-stream input byte limit",
			"field.evidence.maxCumulativeModelInputBytes": "Cumulative input byte limit",
			"field.language.ui": "Plugin UI language",
			"field.language.agent": "Language of model-facing texts",
			"validate.number": "{label} requires a non-negative integer",
			"validate.numberMs": "{label} cannot exceed 2147483647",
			"validate.option": "{label} has an invalid value",
			"option.language.ui.auto": "Follow UI",
			"option.language.ui.zh": "Chinese",
			"option.language.ui.en": "English",
			"option.language.agent.zh": "Chinese",
			"option.language.agent.en": "English",
			"help.language.ui": "Language of the plugin's own UI copy: follow the host (auto) or force zh/en. Takes effect on the next render and never touches model-facing texts.",
			"help.language.agent": "Language of every model-facing text (system prompt, policy, tool descriptions, round instructions) and of the notices to the agent. Defaults to English. The plugin UI language is independent.",
			"hint.trigger.presets": "Sessions on a listed permission preset hand escalations to this plugin; other presets keep the host flow, and the take-over range adds no extra permission; with an empty list, no known preset is taken over.",
			"hint.trigger.unknown": "What happens when the session preset cannot be read.",
			"hint.trigger.auditEverySkip": "Whether approvals skipped for a preset mismatch are each logged.",
			"hint.reviewer.model": "Global default reviewer model and effort; unset means the agent's current model.",
			"hint.reviewer.parentModelRules": "Rules matching the agent's model; a hit beats the global default, a session choice beats both.",
			"hint.language.ui": "Language of the plugin's UI copy.",
			"hint.language.agent": "Language shared by the texts sent to the reviewer and the notices sent to the agent.",
			"hint.reviewer.timeoutMs": "Auto-review wait limit (ms); 0 times out immediately.",
			"hint.reviewer.toolTimeoutMs": "Per-call wait limit of read-only evidence tools (ms); 0 times out immediately; default 5000.",
			"hint.reviewer.maxToolSteps": "Tool rounds allowed per approval; at the limit the model must answer directly; default 6.",
			"hint.reviewer.interpreterHints": "Review prompts carry interpreter-semantics checks; on by default.",
			"hint.reviewer.maxTokens": "Review output cap in tokens (a token is the unit models use to measure text); 0 sends no cap, leaving the model or provider default; reasoning models may spend the budget on reasoning first — too small a cap can leave no usable conclusion.",
			"hint.ui.humanCardDuringReview": "Whether the human card appears early during review.",
			"hint.human.timeoutMs": "Human-answer wait limit (ms), used only when the fallback is Ask; then 0 rejects immediately.",
			"hint.human.timeoutFrom": "Where the human-answer timing starts: at the approval request, or at the handoff.",
			"hint.mode": "Master switch; off means no take-over at all.",
			"hint.allowEscalationTo": "The highest permission tier auto-approval may grant; wider escalations are never auto-approved.",
			"hint.unknownSubject": "What happens when the action cannot be identified.",
			"hint.fallback": "What happens when the review does not approve.",
			"hint.ui.inject": "Which approval notices reach the agent.",
			"hint.ui.injectMaxBytes": "Byte cap per notice; 0 does not trim.",
			"hint.tools": "Tools under auto-approval, one per line; empty covers all.",
			"hint.denyPatterns": "One regex per line; a hit rejects outright, beyond model or human.",
			"hint.concurrency.models": "Per-route concurrency limits for reviewer models; unlisted models have no model-level limit.",
			"hint.concurrency.max": "Total concurrent reviews across all sessions; 0 starts no new reviews.",
			"hint.concurrency.perSession": "Concurrent reviews within one session; 0 starts none for that session.",
			"hint.concurrency.queueMax": "Global cap on queued requests across sessions when the concurrency limit is reached; 0 skips queueing — the request never reaches model review and follows the \"When the review does not approve\" setting.",
			"hint.concurrency.queueTimeoutMs": "Queue wait limit (ms); 0 ends the wait as soon as a request would queue, without model review.",
			"hint.concurrency.queueCountsTowardReview": "Whether queue waiting consumes the review time budget.",
			"hint.context.trustedMaxEntries": "Events kept in the initial trusted task/authorization window; older trusted events are paged back by limited history backfill — there is no 'this value plus a fixed count' total ceiling, and the total is still bounded by the trusted byte budget. 0 disables trusted collection and backfill.",
			"hint.context.trustedMaxBytes": "Total byte budget of the trusted block, evicting whole oldest entries first; at least the newest entry is kept and each entry is still bounded by the per-entry limit (4096 by default), so actual bytes can exceed this budget. 0 skips byte trimming; entry and per-line budgets still apply.",
			"hint.context.backfillMaxCalls": "Most page calls when paging back for older trusted events; 0 disables backfill. An explicitly saved legacy value also tightens the approval-wide shared evidence-call budget (local read-only evidence and basis registration included) by the smaller value; a value never explicitly set does not act as a limit.",
			"hint.context.backfillMaxScanEvents": "Most events paged through during backfill (trusted or not); 0 disables backfill. An explicitly saved legacy value also tightens the approval-wide shared scan-event budget (initial capture, backfill and history queries share it) by the smaller value; a value never explicitly set does not act as a limit.",
			"hint.context.backfillMaxEntries": "Most trusted events backfill may add to the block; 0 disables backfill. A value never explicitly set does not act as a limit.",
			"hint.context.maxTranscriptBytes": "Total byte budget of recent execution evidence; 0 means no total clipping. Default 24576.",
			"hint.context.maxEntryBytes": "Per-entry byte budget; 0 means no per-entry clipping. Default 4096.",
			"hint.context.maxEntries": "Take the latest N execution events into context; 0 turns off all session context — recent execution evidence, the trusted initial window, and history tools together; only this action's own parameters still go to review. Default 40.",
			"hint.context.includeToolResults": "Whether tool results join the session context; included by default.",
			// Standing hints for the fourteen shared-budget keys (design §3.6/§7.2): unit, effective
			// default and zero-value semantics.
			"hint.evidence.maxToolCalls": "Evidence tool calls per approval; over-limit calls get paired error results. 0 disables evidence tools. Default 64.",
			"hint.evidence.maxModelCalls": "Reviewer model streams (retries and re-reviews included); at the limit no new stream opens. 0 starts no model. Default 32.",
			"hint.evidence.maxCapturedEvents": "Most events history tools may capture; a refused reservation captures nothing. 0 captures none. Default 100000.",
			"hint.evidence.maxScannedEvents": "Most events scanned by history tools and backfill combined; at the limit scanning stops. 0 disables scanning. Default 200000.",
			"hint.evidence.maxCapturedBytes": "Total bytes history tools may capture (UTF-8); at the limit no further capture. 0 captures none. Default 64 MiB.",
			"hint.evidence.maxScannedBytes": "Total bytes scanned by history and local evidence combined (UTF-8); at the limit no new scanning. 0 disables scanning. Default 64 MiB.",
			"hint.evidence.maxDirectories": "Directory traversal cap for local evidence; at the limit traversal stops. 0 traverses none. Default 16000.",
			"hint.evidence.maxFileCandidates": "File candidates local evidence may expand; at the limit expansion stops. 0 expands none. Default 3200.",
			"hint.evidence.maxModelOutputBytes": "Output bytes per model stream (UTF-8); checked chunk by chunk mid-stream — a stream that would pass the cap is aborted. 0 accepts no output. Default 128 KiB.",
			"hint.evidence.maxCumulativeModelOutputBytes": "Cumulative output bytes per approval (UTF-8); when the remaining quota cannot fit another stream, no new stream opens. 0 accepts no output. Default 512 KiB.",
			"hint.evidence.maxResultBytes": "Body bytes per tool result (UTF-8); when the remaining quota cannot fit the body, it is replaced by a fixed bounded wrapper. 0 returns no body. Default 64 KiB.",
			"hint.evidence.maxReturnedBytes": "Cumulative returned body bytes per approval (UTF-8); over-limit entries get the bounded wrapper. 0 returns no body. Default 1 MiB.",
			"hint.evidence.maxModelInputBytes": "Input bytes per model stream (UTF-8, serialized estimate); a refused reservation opens no stream. 0 opens none. Default 384 KiB.",
			"hint.evidence.maxCumulativeModelInputBytes": "Cumulative input bytes per approval (UTF-8); at the limit no new stream opens. 0 opens none. Default 4 MiB.",
			"help.concurrency.models": "The per-model concurrency map: each row takes one reviewer model's full route (provider/model-id) and its concurrent review limit. One row per route — duplicates cannot be saved; rows without a model are not kept when saving; limit 0 starts no new reviews for that model; unlisted models have no model-level limit. Saving applies to admissions and enqueues that follow; in-flight requests are not preempted.",
			"help.concurrency.max": "The global window: the total number of concurrent reviews across all sessions. Tightening never preempts in-flight reviews — new arrivals queue or get rejected; after loosening, queued requests admit under the new value immediately. 0 starts no new reviews at all.",
			"help.concurrency.perSession": "The session window: how many reviews one session may run concurrently; the default 1 serializes a session. Actual concurrency never exceeds the smallest of the global, session, and model limits.",
			"help.concurrency.queueMax": "Queue capacity: when the concurrency limit is reached, at most this many requests queue globally across sessions; beyond that, arrivals skip the queue — the request never reaches model review and follows the \"When the review does not approve\" setting (reject directly, or ask the human, who may still allow). 0 behaves the same.",
			"help.concurrency.queueTimeoutMs": "Queue wait limit (ms): a request still waiting for a permit after this long ends its wait; the notification names the queue stage and the actual wait, and what follows is decided by the \"When the review does not approve\" setting. Each request is timed by the value in force when it was made; 0 means a would-queue request settles as a queue timeout at once, synchronously, without creating a queue entry — while capacity 0 never queues and settles as queue overflow: these are different stages, and with a full window neither path reaches model review.",
			"help.concurrency.queueCountsTowardReview": "Whether queue waiting consumes the review time budget: off by default — queue waiting never eats the review budget (review timing starts once a permit is granted). When on, timing runs continuously from request entry, so waiting alone can exhaust the budget and settle as a timeout. Each request follows the switch value in force when it entered.",
			"help.context.trustedMaxEntries": "Trusted-context entry limit: human task statements and authorizations (with later corrections, narrowings, and revocations) are counted separately and never share quota with recent execution evidence. This value bounds the initial collection window (20 by default), not the per-review trusted total: older trusted events it excludes are paged back by limited history backfill. Without a legacy backfill limit explicitly saved, paging is not clamped by old defaults — it is bounded only by page stepping, the review budget, and shared scan accounting; an explicitly saved legacy positive value acts as a compatibility cap taking the smaller value with the new budgets. After recovery, the trusted block's total is trimmed whole-entry-from-oldest by the 'trusted-context byte budget'. 0 explicitly disables trusted collection and backfill; review material then states that trusted context is off.",
			"help.context.trustedMaxBytes": "Trusted-context byte budget: the total byte size of the trusted block; when exceeded, the oldest lines are dropped as whole entries and the omission is flagged. At least the newest entry is kept, and each entry's length is separately bounded by the per-entry limit (context.maxEntryBytes, 4096 by default) — so when the newest single entry alone exceeds the budget, the block's actual bytes go over this value; it is not a strict total cap. 0 skips byte trimming (entry and per-line budgets still bound the total).",
			"help.context.backfillMaxCalls": "Backfill page-call limit: the most page reads of host events paging backwards when the initial window excluded older trusted events; backfill stops when any of the call, scan, or entry limits is reached. 0 disables backfill. This is a compatibility override: only a value explicitly saved takes effect — it tightens the approval-wide shared evidence-call budget (evidence.maxToolCalls) by the smaller value, and not history paging alone: local read-only evidence tools and authorization-basis registration draw on the same shared budget and tighten with it; one never set imposes no limit. To lift the tightening, clear the explicit legacy value via Reset (save unset) and check whether the evidence-call limit has other explicit sources; do not set 0 — 0 disables backfill altogether.",
			"help.context.backfillMaxScanEvents": "Backfill scan-event limit: the most events paged through during backfill (trusted or not), so one approval never walks the whole session log. 0 disables backfill. This is a compatibility override: only a value explicitly saved takes effect — it tightens the approval-wide shared scan-event budget (evidence.maxScannedEvents, shared by initial capture, restricted backfill and history-query paging) by the smaller value; one never set imposes no limit. To lift the tightening, clear the explicit legacy value via Reset (save unset) and check whether the scan-event limit has other explicit sources; do not set 0 — 0 disables backfill altogether.",
			"help.context.backfillMaxEntries": "Backfill entry limit: the most trusted events backfill may add to the trusted block; it stops when full, and any remaining omission is reported honestly in review material and records. 0 disables backfill. This is a compatibility override: only a value explicitly saved acts as the shared returned-entry cap (taking the smaller value with the new budgets); one never set imposes no limit.",
			// Expanded help for budget, timeout and step keys (design §3.6/§7.2): where the effective
			// value comes from (unset = effective default), unit, legal range (non-negative integers;
			// ms keys capped at 2147483647), zero-value semantics and on-limit consequences; help
			// states only the current default, explicit override, reset, and next-request effect.
			"help.reviewer.toolTimeoutMs": "Per-call wait limit of read-only evidence tools (ms, non-negative integer up to 2147483647): a timeout returns the call as a tool failure (no evidence gained) and the review continues — it does not fail the whole review. 0 times out immediately: the call returns a timeout failure note at once. Default 5000 (effective when not explicitly set; unit ms; saving applies to the next approval).",
			"help.reviewer.maxToolSteps": "Tool-round limit per approval (all attempts combined): at the limit one extra user message asks the model to answer directly, and no further tool tables are provided. Default 6, effective when not explicitly set; an explicit value takes precedence, and Reset saves unset to return to the default. Saving applies to the next approval; in-flight approvals keep their limits. 0 means no tool rounds — the first stream must answer directly.",
			"help.reviewer.interpreterHints": "Whether review prompts carry interpreter-semantics reminders: for the actual interpreter (e.g. PowerShell, cmd) they remind the model to verify that assignments truly succeeded, path expansion, directory changes, and whether execution continues after an error; when the actual interpreter cannot be confirmed, a single neutral reminder is used instead. On by default. Turning this off only removes these two reminder texts — it does not disable base safety judgment or hard safety checks, grants or removes no permissions, and changes no approval scope. Applies to the next approval after saving; in-flight approvals are unaffected.",
			"help.context.maxTranscriptBytes": "Total byte budget of recent execution evidence in the session context (UTF-8 bytes): execution entries are clipped per entry first, joined, and the joined block beyond this budget keeps its head and tail with the middle marked as omitted. 0 means no total clipping (the per-entry budget still applies). Default 24576 bytes, effective when not explicitly set; an explicit value takes precedence, and Reset saves unset to return to the default. Applies to the next approval after saving; in-flight approvals keep their scope.",
			"help.context.maxEntryBytes": "Per-entry byte budget for context events (UTF-8 bytes): execution, trusted, and pending entries each pass under this budget — beyond it an entry keeps head and tail with an omission marker and a truncation flag; the trusted block is then summed, and beyond the trusted byte budget (context.trustedMaxBytes) its oldest entries are dropped whole (the newest one is always kept). A clipped entry is not the full original: a citation may be registered as an authorization basis only after history tools have read the full text. 0 means no per-entry clipping (the total budget still applies). Default 4096 bytes, effective when not explicitly set; an explicit value takes precedence, and Reset saves unset to return to the default. Applies to the next approval after saving; in-flight approvals keep their scope.",
			"help.context.maxEntries": "Take the latest N execution events into context: 0 turns off all session context — recent execution evidence, the trusted initial window, and history tools together; this action's own real parameters still go to review independently, and local read-only evidence is unaffected by this value and stays available under its own directory and budget limits, while the review material notes that context was explicitly turned off. Default 40 entries, effective when not explicitly set. To recover: set a positive number and save; if the 0 comes from a legacy context-entry entry, Reset (saving unset) recovers as well (the closed state stays until saved). Saving affects only approvals that follow; in-flight approvals keep their scope.",
			"help.context.includeToolResults": "Whether tool results join the session context: when off, execution evidence keeps only event headers (tool name and arguments); tool bodies never enter review material. Included by default. Applies to the next approval after saving.",
			"help.evidence.maxToolCalls": "Evidence tool-call cap per approval (shared ledger, unit calls): past the limit, over-limit calls are not executed and get paired error results fed back to the model; later streams carry no tool tables; the on-limit marker is observable in the degraded list. 0 disables evidence tools. Default 64 calls (effective when unset; likewise below). Saving applies to the next approval.",
			"help.evidence.maxModelCalls": "Reviewer model-stream cap (internal retries and pre-allow re-reviews included, unit streams): with no room left for another stream, no new stream opens and the review settles as error (fail-closed, never trimmed into success); exactly reaching the limit still completes a normal conclusion. 0 starts no model (everything follows the no-model paths). Default 32.",
			"help.evidence.maxCapturedEvents": "Most events history tools may capture into view (unit events): decided by reservation — a refused reservation captures nothing and the history tool replies with its protocol status; 0 captures no events. Default 100000.",
			"help.evidence.maxScannedEvents": "Most events scanned across history tools and limited backfill combined (unit events): at the limit new scanning stops (backfill stops stepping; history tools refuse with exhausted) and the per-item marker is logged; 0 disables scanning. Default 200000.",
			"help.evidence.maxCapturedBytes": "Total capture byte cap of history tools (UTF-8): at the limit no further events are captured and the tool replies with its protocol status; 0 captures nothing. Default 67108864 bytes (64 MiB).",
			"help.evidence.maxScannedBytes": "Total scanned byte cap across history and local evidence (UTF-8): at the limit new scanning stops and read-only tools refuse reads with a stable code; 0 disables scanning. Default 67108864 bytes (64 MiB).",
			"help.evidence.maxDirectories": "Directory count cap for local-evidence traversal: at the limit traversal stops with a stable-code reply; 0 traverses no directories. Default 16000.",
			"help.evidence.maxFileCandidates": "File-candidate count cap for local evidence: at the limit expansion stops with a stable-code reply; 0 expands no candidates. Default 3200.",
			"help.evidence.maxModelOutputBytes": "Output byte cap per model stream (UTF-8, windowed per stream): mid-stream the JSON wrapper and escaping bytes of every chunk are accumulated as a conservative estimate and checked against the cap — the estimate includes wrapper overhead and may pass the cap before the raw text would, so a stream whose text would exactly fit may still be aborted (partial output received is not trusted and the attempt settles as error); after the stream finishes normally the actual output text is metered and settled, and under that metering exactly reaching the cap does not abort. 0 accepts no output (the first stream aborts immediately). Default 131072 bytes (128 KiB).",
			"help.evidence.maxCumulativeModelOutputBytes": "Cumulative output byte cap per approval (UTF-8, summed over streams): mid-stream the same conservative estimate as the per-stream cap (JSON wrapper and escaping included) is checked against the cumulative total — passing it aborts the stream (partial output not trusted, the attempt settles as error); each stream that finishes normally is settled by its actual output text instead, and under that metering exactly reaching the limit still completes a normal conclusion. 0 accepts no output. Default 524288 bytes (512 KiB). When a model-class budget is actually over the limit, an already-formed allow is not honored (checked again before settlement).",
			"help.evidence.maxResultBytes": "Body byte cap per tool result (UTF-8, per-call window): when the remaining quota cannot fit the body, it is replaced by a fixed bounded wrapper (error-result shape) while the pairing stays intact; 0 always returns no body. Default 65536 bytes (64 KiB).",
			"help.evidence.maxReturnedBytes": "Cumulative returned-body byte cap per approval (UTF-8): entries the remaining quota cannot fit get the fixed bounded wrapper, and later calls in the same round are not executed; 0 always returns no body. Default 1048576 bytes (1 MiB).",
			"help.evidence.maxModelInputBytes": "Input byte cap per model stream (UTF-8; estimated from system prompt + serialized conversation + tool schemas in the table, per-stream window): a refused reservation opens no stream and the review settles as error; 0 opens no stream. Default 393216 bytes (384 KiB).",
			"help.evidence.maxCumulativeModelInputBytes": "Cumulative input byte cap per approval (UTF-8, summed over streams): when the remaining quota cannot fit another stream, no new stream opens and the review settles as error; exactly reaching the limit still completes a normal conclusion. 0 opens no stream. Default 4194304 bytes (4 MiB). When a model-class budget is actually over the limit, an already-formed allow is not honored (checked again before settlement).",
			// Evidence & authorization fields (design §3.2.4/§6.1/§7.2.1); wording mirrors the zh pair.
			"hint.evidence.history.enabled": "During review the originating session's history can be queried; for delegated work, upstream sources the host verified as related to this delegation are also reachable (dedicated read-only tools, valid only within that review; arbitrary parent sessions, sibling branches, and other sessions are out of scope). Retrieved text may be sent to the model provider.",
			"help.evidence.history.enabled": "Allows the review to query history with dedicated tools: besides the originating session, delegated work may also query upstream sources the host verified as related to this delegation — arbitrary parent sessions, sibling branches, and other sessions are out of scope. Queries are literal search, segmented reads, and surrounding context — read-only, redacted item by item, and counted against the resource budget; retrieved text may be sent to the model provider. Why the switch stays off and how to recover: a legacy backfill limit set to 0 (any of page calls, scanned events, or entries) keeps history closed under the compatibility migration — clear those legacy entries or set positive limits and save; a trusted-context entry limit or a session-context event count of 0 closes this switch as well, and setting a positive number and saving restores it. The cross-turn authorization switch only controls whether earlier-turn allows can be adopted — it never controls history reading; in both states the review still reads still-applicable restrictions and revocations.",
			"evidence.history.legacyBlocked": "A legacy backfill config carries a closing value (0); history tools stay closed — clear the legacy entries before enabling.",
			"evidence.history.contextBlocked": "A legacy context-entry cap carries a closing value (0) (context.maxEntries / context.trustedMaxEntries); with entry caps closed, history tools stay closed — clear the legacy entries or set a positive limit before enabling.",
			"hint.authorization.allowCrossTurn": "Allow reusing cross-turn task authorizations: off by default, and each approval round is judged independently; while off, even an earlier-turn authorization explicitly valid for the whole task is never adopted — old authorizations only inform understanding and checks for still-applicable restrictions and revocations.",
			"help.authorization.allowCrossTurn": "Off by default: authorizations from earlier turns, including ones explicitly valid for the whole task, only help the reviewer understand the task and check still-applicable restrictions and revocations; they never justify an allow in this round. This switch only controls whether earlier-turn allows can be adopted — it never controls history reading; in both states the review still reads still-applicable restrictions and revocations. When on, human authorizations given in earlier turns can support allow decisions in later turns: before adopting one, the reviewer re-verifies task relevance, target, side effects, validity, and later corrections and revocations; nothing extends automatically to a new task, and a 'this turn only' restriction is never widened. Persistent-authorization texts from older versions are never migrated to on. Whether an adoption is sound depends on the chosen model's judgment — a mistake can allow an operation that should be denied; keep this off for models that cannot verify these conditions reliably.",
			"auth.warnOn": "Reusing cross-turn task authorizations is on: whether an earlier authorization applies is judged by the chosen model from task relevance, validity, and later changes — a misjudgment can allow what should be denied; keep this off for models that cannot verify these reliably.",
			"card.field.extraDirectories": "Extra evidence directories per workspace",
			"hint.evidence.local.extraDirectories": "Extra evidence directories per workspace for reviews. Each directory must be an absolute path, with one directory per entry. The \"workspace\" here is the directory recorded when the session was created (the session header's cwd) — not a directory the agent switched to later, and not a single tool call's workdir. They only widen evidence reading — no operation permission, and sensitive-name deny rules stay in force.",
			"help.evidence.local.extraDirectories": "One row per workspace, with each directory in its own input control that can be added or removed, and every directory must be an absolute path. When a review happens under that workspace, the read-only evidence tools may also read these directories. Check the session's creation directory first, then put it in the row's workspace column. The \"workspace\" in a row is the directory recorded when the session was created (the session header's cwd), resolved once when evidence is assembled. It does not change when the working directory is switched later, nor with a single call's workdir. To work from another directory as your workspace, create a session there and add a row for it. Switching the execution directory never widens what can be read, and workdir is not a directory grant. Saving validates shape only (absolute paths, one row per workspace, non-empty list). Each directory is actually opened and verified at first evidence use, and a directory that cannot be verified stays out of the effective scope with the reason recorded. Directory authorization only widens evidence reading. It grants no operation permission and never lifts sensitive-name deny rules. One row per workspace, and spellings that differ only in case or separators count as the same workspace. Rows without a workspace are not kept when saving.",
			"card.edir.col.workspace": "Workspace",
			"card.edir.col.directories": "Extra directories (one absolute path per entry)",
			"card.edir.placeholder.workspace": "Workspace path",
			"card.edir.placeholder.directories": "D:\\dir",
			"card.edir.directoryAria": "Directory (absolute path)",
			"card.edir.addDirectory": "Add directory",
			"card.edir.dupWorkspace": "One row per workspace. Spellings that differ only in case or separators count as the same workspace, and duplicates cannot be saved.",
			"card.edir.badDirectories": "Directories must be absolute paths (e.g. D:\\dir or /dir).",
			"card.edir.workspaceNotAbsolute": "The workspace must be an absolute path.",
			"card.edir.incomplete": "No workspace on this row, so it is not kept when saving.",
		};

		/** 字段按 FIELDS 的 section 标记（trigger/concurrency/context/evidence/advanced）分组排序；触发区「接管预设」、审查模型两行（默认模型、映射）、并发区模型并发映射表与取证区额外目录行表共五个专用控件；不渲染分区标题（requirements §6.1）。 */

		/**
		 * 普通字段行；触发区的「接管预设」（多选下拉，requirements §6.1）、审查模型分区的两行（默认模型行＝模型/档位合一、映射行）与并发区的模型并发映射表（concurrencyModelsRow）由专用控件渲染（design §7.2），不在本表内。
		 * path 指向命名空间分节内的路径；标签与校验文案走字典（键 `field.<path.join('.')>`），helpKey 由 path 推导；
		 * `optionLabels` 走字典，键为 `option.<path.join('.')>.<值>`（design §7.2）。
		 */
		const FIELDS = [
			{ section: "trigger", path: ["trigger", "unknown"], labelKey: "field.trigger.unknown", kind: "select", options: ["skip", "review"] },
			{ section: "trigger", path: ["trigger", "auditEverySkip"], labelKey: "field.trigger.auditEverySkip", kind: "bool" },
			{ section: "advanced", path: ["language", "ui"], labelKey: "field.language.ui", kind: "select", options: ["auto", "zh", "en"] },
			{ section: "advanced", path: ["language", "agent"], labelKey: "field.language.agent", kind: "select", options: ["zh", "en"] },
			{ section: "advanced", path: ["reviewer", "timeoutMs"], labelKey: "field.reviewer.timeoutMs", kind: "number", unit: "ms" },
			{ section: "advanced", path: ["reviewer", "maxTokens"], labelKey: "field.reviewer.maxTokens", kind: "number" },
			// 预算时限与轮次两键（design §3.6/§7.2）：单次只读工具超时与工具轮次上限——生效缺省
			// 与常量同源（toolTimeoutMs 5000；maxToolSteps 6）。
			{ section: "advanced", path: ["reviewer", "toolTimeoutMs"], labelKey: "field.reviewer.toolTimeoutMs", kind: "number", unit: "ms" },
			{ section: "advanced", path: ["reviewer", "maxToolSteps"], labelKey: "field.reviewer.maxToolSteps", kind: "number" },
			// 解释器核对提示（design §3.8.1，2026-11-15 批准、缺省开启）：只控制解释器增强提醒与
			// 未知解释器中性提醒两段可选文本；关闭不关闭基本安全判断与既有检查（§7.2 文案口径）。
			{ section: "advanced", path: ["reviewer", "interpreterHints"], labelKey: "field.reviewer.interpreterHints", kind: "bool" },
			{ section: "advanced", path: ["ui", "humanCardDuringReview"], labelKey: "field.ui.humanCardDuringReview", kind: "bool" },
			{ section: "advanced", path: ["human", "timeoutMs"], labelKey: "field.human.timeoutMs", kind: "number", unit: "ms" },
			{ section: "advanced", path: ["human", "timeoutFrom"], labelKey: "field.human.timeoutFrom", kind: "select", options: ["request", "handoff"] },
			{ section: "advanced", path: ["mode"], labelKey: "field.mode", kind: "select", options: ["rules", "off"] },
			{ section: "advanced", path: ["allowEscalationTo"], labelKey: "field.allowEscalationTo", kind: "select", options: ["workspace-write", "danger-full-access"] },
			{ section: "advanced", path: ["unknownSubject"], labelKey: "field.unknownSubject", kind: "select", options: ["reject", "review"] },
			{ section: "advanced", path: ["fallback"], labelKey: "field.fallback", kind: "select", options: ["reject", "ask"] },
			{ section: "advanced", path: ["ui", "inject"], labelKey: "field.ui.inject", kind: "select", options: ["all", "reject", "off"] },
			{ section: "advanced", path: ["ui", "injectMaxBytes"], labelKey: "field.ui.injectMaxBytes", kind: "number" },
			{ section: "advanced", path: ["tools"], labelKey: "field.tools", kind: "lines" },
			{ section: "advanced", path: ["denyPatterns"], labelKey: "field.denyPatterns", kind: "lines" },
			// 并发与排队（需求增补 H6，design §12.4）：五项简单字段 + 模型并发映射表（结构化行表，
			// 渲染见 concurrencyModelsRow）。数字口径与配置读取层一致：非负整数（毫秒字段上界由宿主
			// schema 在保存时校验，与既有 timeoutMs 字段同一先例）；空文本＝未设置（保存时 unset 回落默认）。
			{ section: "concurrency", path: ["concurrency", "max"], labelKey: "field.concurrency.max", kind: "number" },
			{ section: "concurrency", path: ["concurrency", "perSession"], labelKey: "field.concurrency.perSession", kind: "number" },
			{ section: "concurrency", path: ["concurrency", "queueMax"], labelKey: "field.concurrency.queueMax", kind: "number" },
			{ section: "concurrency", path: ["concurrency", "queueTimeoutMs"], labelKey: "field.concurrency.queueTimeoutMs", kind: "number", unit: "ms" },
			{ section: "concurrency", path: ["concurrency", "queueCountsTowardReview"], labelKey: "field.concurrency.queueCountsTowardReview", kind: "bool" },
			// 上下文采集四键（design §3.2/§3.6/§7.2）：总字节／单条字节／条数／是否并入工具结果；
			// volatile 字段：与可信五键同批生效语义（保存后下一审批请求生效）。
			{ section: "context", path: ["context", "maxTranscriptBytes"], labelKey: "field.context.maxTranscriptBytes", kind: "number", unit: "bytes" },
			{ section: "context", path: ["context", "maxEntryBytes"], labelKey: "field.context.maxEntryBytes", kind: "number", unit: "bytes" },
			{ section: "context", path: ["context", "maxEntries"], labelKey: "field.context.maxEntries", kind: "number" },
			{ section: "context", path: ["context", "includeToolResults"], labelKey: "field.context.includeToolResults", kind: "bool" },
			// 可信上下文与历史补取五键（design §3.2.2）：volatile 字段（宿主设置通道只承载 volatile
			// 字段），设置页保存后下一审批请求生效；数字口径一致——非负整数，空文本＝未设置（保存时
			// unset 回落默认）。
			{ section: "context", path: ["context", "trustedMaxEntries"], labelKey: "field.context.trustedMaxEntries", kind: "number" },
			{ section: "context", path: ["context", "trustedMaxBytes"], labelKey: "field.context.trustedMaxBytes", kind: "number", unit: "bytes" },
			{ section: "context", path: ["context", "backfillMaxCalls"], labelKey: "field.context.backfillMaxCalls", kind: "number" },
			{ section: "context", path: ["context", "backfillMaxScanEvents"], labelKey: "field.context.backfillMaxScanEvents", kind: "number" },
			{ section: "context", path: ["context", "backfillMaxEntries"], labelKey: "field.context.backfillMaxEntries", kind: "number" },
			// 取证与授权新键（design §3.2.4/§6.1/§7.2.1）：专用历史工具开关与跨轮持续授权两个
			// 布尔走普通字段行（空＝未设置回落默认：历史默认开、跨轮默认关）；额外取证目录是
			// 结构化行表，由专用控件渲染（extraDirsRow）。生效值含 §6.1 迁移折算——旧补取零值
			// 关闭历史时该行显示的生效值为关，开启旧覆盖的常驻提示见 fieldRow 的 warn 分支。
			{ section: "evidence", path: ["evidence", "history", "enabled"], labelKey: "field.evidence.history.enabled", kind: "bool" },
			{ section: "evidence", path: ["authorization", "allowCrossTurn"], labelKey: "field.authorization.allowCrossTurn", kind: "bool" },
			// 证据预算 14 键（design §3.6/§7.2 共享账本控件）：volatile 数值字段（默认来源＝生效
			// 配置缺项时的生效缺省，schema 同源常量）；数字口径与并发区一致——非负整数，空文本＝
			// 未设置（保存时 unset 回落默认）。
			{ section: "evidence", path: ["evidence", "maxToolCalls"], labelKey: "field.evidence.maxToolCalls", kind: "number" },
			{ section: "evidence", path: ["evidence", "maxModelCalls"], labelKey: "field.evidence.maxModelCalls", kind: "number" },
			{ section: "evidence", path: ["evidence", "maxCapturedEvents"], labelKey: "field.evidence.maxCapturedEvents", kind: "number" },
			{ section: "evidence", path: ["evidence", "maxScannedEvents"], labelKey: "field.evidence.maxScannedEvents", kind: "number" },
			{ section: "evidence", path: ["evidence", "maxCapturedBytes"], labelKey: "field.evidence.maxCapturedBytes", kind: "number", unit: "bytes" },
			{ section: "evidence", path: ["evidence", "maxScannedBytes"], labelKey: "field.evidence.maxScannedBytes", kind: "number", unit: "bytes" },
			{ section: "evidence", path: ["evidence", "maxDirectories"], labelKey: "field.evidence.maxDirectories", kind: "number" },
			{ section: "evidence", path: ["evidence", "maxFileCandidates"], labelKey: "field.evidence.maxFileCandidates", kind: "number" },
			{ section: "evidence", path: ["evidence", "maxModelOutputBytes"], labelKey: "field.evidence.maxModelOutputBytes", kind: "number", unit: "bytes" },
			{ section: "evidence", path: ["evidence", "maxCumulativeModelOutputBytes"], labelKey: "field.evidence.maxCumulativeModelOutputBytes", kind: "number", unit: "bytes" },
			{ section: "evidence", path: ["evidence", "maxResultBytes"], labelKey: "field.evidence.maxResultBytes", kind: "number", unit: "bytes" },
			{ section: "evidence", path: ["evidence", "maxReturnedBytes"], labelKey: "field.evidence.maxReturnedBytes", kind: "number", unit: "bytes" },
			{ section: "evidence", path: ["evidence", "maxModelInputBytes"], labelKey: "field.evidence.maxModelInputBytes", kind: "number", unit: "bytes" },
			{ section: "evidence", path: ["evidence", "maxCumulativeModelInputBytes"], labelKey: "field.evidence.maxCumulativeModelInputBytes", kind: "number", unit: "bytes" },
		];

		/** 注入样式；同一 tagId 只插入一次，避免重复挂载时样式叠加。 */
		const CSS = [
			// 设置界面按官方设置表单规格实现（规格来源见 docs/design.md）；失效令牌的零命中
			// 由测试的负向样本钉住，取色理由见各规则注释。
			// 外壳：无卡片边框/圆角/底色，只做纵向布局。
			".dsafm_form{display:flex;flex-direction:column;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}",
			".dsafm_readonly{margin:0 0 12px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}",
			// 字段：竖排，标签行 → 控件 → 常驻说明；相邻字段 0.5px 分隔线（见官方 fields.module.css）。
			".dsafm_field{display:flex;flex-direction:column;gap:6px;padding:12px 0}",
			".dsafm_field + .dsafm_field{border-top:.5px solid var(--dsw-alias-border-l2)}",
			".dsafm_f_head{display:flex;align-items:center;gap:8px}",
			".dsafm_labelgroup{display:flex;align-items:center;gap:4px;flex:1;min-width:0}",
			".dsafm_f_label{font-size:13px;font-weight:500;line-height:1.5;color:var(--dsw-alias-label-primary)}",
			// 说明按钮（design §7.2.1）：图标＋可见文字「说明／收起说明」，命中区不小于 24×24，
			// 依 label-secondary→primary 取色（官方 .helpButton:hover 引用的底色别名在现行宿主令牌表不存在，不得照抄）。
			".dsafm_helpbtn{display:inline-flex;align-items:center;gap:4px;justify-content:center;flex:none;min-width:24px;min-height:24px;padding:0 8px;border:0;border-radius:6px;background:none;color:var(--dsw-alias-label-secondary);cursor:pointer;font-family:inherit;font-size:12px;line-height:1.5}",
			".dsafm_helpbtn:hover,.dsafm_helpbtn[aria-expanded='true']{color:var(--dsw-alias-label-primary)}",
			".dsafm_helpbtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}",
			".dsafm_helpregion{padding:10px 0 0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			// 覆盖组：胶囊「已单独设置」（primitives.Tag 自带样式）＋「恢复默认」文本按钮。
			".dsafm_badges{display:inline-flex;align-items:center;gap:8px}",
			".dsafm_reset{border:none;background:none;padding:0;font:inherit;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);cursor:pointer}",
			".dsafm_reset:hover:not(:disabled){color:var(--dsw-alias-label-primary)}",
			".dsafm_reset:disabled{cursor:default}",
			// 正文类小字一律 secondary 色阶：tertiary 在浅色主题实测对比度 3.71:1（< AA 4.5），
			// 命中元素族含字段提示、秒数读数、审批卡倒计时副文本与命令文本。
			".dsafm_f_hint{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			// 毫秒字段的秒数读数行——自绘在官方组件之外（官方 hint 在字段非法时被非法文案顶掉）。
			// 负 margin 抵 numhost 与读数行之间的外壳 gap（6px），使读数行紧贴官方校验文案行（视觉归属该字段）。
			".dsafm_f_sec{margin:-6px 0 0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			// 数字字段承载规则（design §7.2.1）之一：官方根容器内边距归零——官方 .field 自带 padding:12px 0
			//（与插件外壳同规格），嵌进外壳后不归零会使「标签行→输入框」间距 18px 且每字段加高约 24px；
			// 归零后官方根内部 gap:6px 保留，纵向间距回到外壳节奏。
			".dsafm_numhost > div{padding:0}",
			// 承载规则之二：收起官方组件不传 label 时残留的空标签行——官方根 div 的第一个子 div 即标签行，
			// 结构假设由真页巡检与 DOM dump 断言钉住，不依赖随宿主版本变化的 CSS 模块哈希类名。
			".dsafm_numhost > div > div:first-child{display:none}",
			".dsafm_sec_invalid{color:var(--dsw-alias-state-error-primary)}",
			".dsafm_sec_warn{display:block;margin-top:2px;color:#92400e}",
			"body[data-ds-dark-theme] .dsafm_sec_warn{color:var(--dsw-alias-state-warn-primary,#b8860b)}",
			// 控件本体：官方输入规格（34px/0 12px/0.5px border-l4/8px/bg-layer-3；聚焦与非法边框）。
			// 盒模型统一 border-box（design §7.2）：下拉与文本框共用本类，两者的浏览器默认计宽口径不同
			//（文本框 content-box、下拉 border-box），不归一时文本框的 width:100%＋左右内边距＋边框必超列轨道。
			".dsafm_input{box-sizing:border-box;flex:1;min-width:0;width:100%;height:34px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l4);border-radius:8px;background:var(--dsw-alias-bg-layer-3);font-family:inherit;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary)}",
			".dsafm_input:focus-visible{outline:none;border-color:var(--dsw-alias-brand-primary)}",
			".dsafm_input[aria-invalid='true']{border-color:var(--dsw-alias-state-error-primary)}",
			".dsafm_input:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}",
			".dsafm_area{min-height:64px;height:auto;padding:8px 12px;white-space:pre;overflow:auto;box-sizing:border-box}",
			// 底部：唯一「保存」（实心，不可保存置灰）；失败文案用现行错误别名（官方 .failed 笔误不照抄）。
			".dsafm_footer{display:flex;align-items:center;gap:8px;padding-top:16px}",
			".dsafm_failed{flex:1;min-width:0;margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary)}",
			".dsafm_save{appearance:none;border:1px solid transparent;border-radius:8px;padding:5px 14px;font-family:inherit;font-size:13px;line-height:1.5;cursor:pointer;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}",
			".dsafm_save:disabled{opacity:.4;cursor:default}",
			".dsafm_save:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}",
			".dsafm_chevron{flex:0 0 auto;color:var(--dsw-alias-label-tertiary)}",
			".dsafm_ctl{display:flex;gap:6px;min-width:0}",
			// 分置醒目提示行（design §7.2.0）：行背景取 warn-tertiary（宿主连接指示器同款），圆角与内边距沿用字段说明区规格。
			// 文字与图标分主题取色（design §7.2.0 分主题定稿）：requirements §6.5 的两主题 ≥4.5:1 优先于
			// 宿主别名令牌取值——浅色下 warn-label 解析为 amber-600 #dd8629，对 warn-tertiary 浅色值 #fef5e7
			// 仅 2.585:1，改取插件内声明的深琥珀 #92400e（约 6.6:1；宿主静态令牌族无 amber-800，amber 序列为
			// 100/400/500/600/900）；深色按宿主主题机制（body[data-ds-dark-theme] 属性选择器）回到 warn-label
			// （约 5.5:1）。背景两主题均维持 warn-tertiary 不动。
			".dsafm_warnline{display:flex;align-items:flex-start;gap:6px;padding:6px 10px;border-radius:8px;background:var(--dsw-alias-state-warn-tertiary);color:#92400e;font-size:12px;line-height:1.5;overflow-wrap:anywhere}",
			".dsafm_warnline svg{flex:none;color:#92400e}",
			"body[data-ds-dark-theme] .dsafm_warnline,body[data-ds-dark-theme] .dsafm_warnline svg{color:var(--dsw-alias-state-warn-label)}",
			// 结构化规则表（design §7.2）：作用范围／执行助手模型／审查模型／推理强度／操作五列；
			// 操作列 56px 下限——auto 收缩时删除按钮会紧贴字段右缘。
			".dsafm_map{display:flex;flex-direction:column;gap:6px}",
			".dsafm_map_head,.dsafm_map_row{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,1.5fr) minmax(0,1.5fr) minmax(96px,.8fr) minmax(56px,auto);gap:8px;align-items:center;min-width:0}",
			".dsafm_map_head{font-size:12px;color:var(--dsw-alias-label-tertiary)}",
			".dsafm_map_row select{width:100%;min-width:0}",
			".dsafm_map_rowwrap{display:flex;flex-direction:column;gap:4px;min-width:0}",
			// 作用范围列与自定义输入单元格用单列 grid 纵向堆叠（design §7.2）：`.dsafm_input` 带 flex:1，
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
			".dsafm_map_pending_title{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}",
			".dsafm_map_pending{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}",
			// 模型并发映射表（需求增补 H6，design §12.4）：审查模型／上限／操作三列；列距与行编辑
			// 规格沿用父模型映射（.dsafm_map_rowwrap 外壳与 .dsafm_map_del 删除键复用，本处只定义三列轨道）。
			".dsafm_cmap_head{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(96px,.8fr) minmax(56px,auto);gap:8px;align-items:center;min-width:0;font-size:12px;color:var(--dsw-alias-label-tertiary)}",
			".dsafm_cmap_row{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(96px,.8fr) minmax(56px,auto);gap:8px;align-items:center;min-width:0}",
			// 额外取证目录行表（design §7.2）：工作区／额外目录／操作三列；轨道与行编辑规格沿用
			// 模型并发映射。目录列承载一目录一控件的子控件列（每个目录一个输入＋删除键，
			// 行尾「添加目录」追加空白子控件，纵向堆叠占较宽的 2fr）。
			".dsafm_edir_head{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,2fr) minmax(56px,auto);gap:8px;align-items:center;min-width:0;font-size:12px;color:var(--dsw-alias-label-tertiary)}",
			".dsafm_edir_row{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,2fr) minmax(56px,auto);gap:8px;align-items:center;min-width:0}",
			".dsafm_edir_dirs{display:flex;flex-direction:column;gap:4px;min-width:0}",
			".dsafm_edir_dir{display:grid;grid-template-columns:minmax(0,1fr) minmax(56px,auto);gap:8px;align-items:center;min-width:0}",
			".dsafm_edir_adddir{align-self:flex-start;padding:0 10px}",
			// 字段级常驻醒目行（design §7.2/§7.2.1）：跨轮持续授权开启的常驻风险提示、历史工具字段
			// 的旧补取零值覆盖提示——条件出现即常驻，不藏折叠帮助；取色沿用行级错误别名。
			".dsafm_f_warn{margin:0;font-size:12px;line-height:1.6;font-weight:600;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}",
			// 冷却徽标（需求增补 H5，design §7.3.3）：输入区座位旁的告警胶囊，与模型控件同一挂点、
			// 同一显隐依据。取色沿用分置醒目提示的两主题对比度方案（浅色深琥珀、深色 warn-label、背景 warn-tertiary）。
			".dsafm_breakrow{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%}",
			// 冷却徽标：nowrap 防逐字断行的竖排窄列，但不用 max-content＋不收缩——那在挂点行剩余空间
			// 不足时整体外溢输入卡右缘（en 文案两主题实测溢出 18–24px）。改为 min-width:0＋
			// max-width:100% 允许收缩：状态句首段省略、秒数段与解除按钮恒完整（en 秒数在句尾，
			// 若与首段同层省略会在已测最宽档就丢失剩余时间——违反需求 H5「显示剩余自动解除时间」）；
			// 失败提示另占一行、可断行。
			".dsafm_breaker{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;white-space:nowrap;overflow:hidden;height:28px;padding:0 4px 0 10px;border:none;border-radius:14px;background:var(--dsw-alias-state-warn-tertiary);color:#92400e;font-family:inherit;font-size:12px;line-height:1.5}",
			"body[data-ds-dark-theme] .dsafm_breaker{color:var(--dsw-alias-state-warn-label)}",
			".dsafm_breaker_label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dsafm_breaker_secs{flex:none;white-space:nowrap}",
			".dsafm_breaker_clear{flex:none;border:none;background:none;padding:0 6px;font:inherit;font-size:12px;line-height:1.5;color:inherit;text-decoration:underline;cursor:pointer}",
			".dsafm_breaker_clear:disabled{cursor:default;opacity:.6}",
			".dsafm_breaker_clear:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}",
			".dsafm_breaker_err{font-size:12px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}",
			// 接管审批卡（需求增补 H7，design §12.5）：挂在 conversation.input.dock（输入条上方）。
			// 卡片整体限高：标题／理由／命令／状态收进内容区（内容超出时仅内容区滚动），按钮行是
			// 卡片直接子元素、位于滚动区外——较矮视口下按钮恒可达、不与正文重叠（sticky 透明底压字
			// 的旧形态已废弃）；长命令块默认限高可展开，展开后命令块内部滚动；样式只用宿主设计令牌。
			".dsafm_dock{display:flex;flex-direction:column;gap:6px;min-width:0}",
			".dsafm_dockcard{display:flex;flex-direction:column;gap:6px;max-width:100%;max-height:min(320px,40vh);border:.5px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-2);padding:10px 12px;font-family:var(--dsh-font-family-base,inherit)}",
			".dsafm_dock_scroll{display:flex;flex-direction:column;gap:6px;min-height:0;overflow-y:auto}",
			".dsafm_dock_title{font-size:13px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary)}",
			".dsafm_dock_reason{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);word-break:normal;overflow-wrap:break-word}",
			".dsafm_dock_cmdwrap{display:flex;flex-direction:column;gap:2px;min-width:0}",
			".dsafm_dock_cmdlabel{font-size:11px;color:var(--dsw-alias-label-tertiary)}",
			// 命令块行高 1.5×12px＝18px、上下内边距 6px；pre 浏览器默认 content-box（实测
			// clientHeight 108＝96+12）——显式 border-box 归一后，折叠限高 84px＝整 4 行不露半行；
			// 展开上限 min(240px,30vh)，超限内容在块内滚动（视口取整行的残差随滚动可达）。
			".dsafm_dock_cmd{box-sizing:border-box;margin:0;padding:6px 8px;border-radius:8px;background:var(--dsw-alias-bg-module-platform);font-family:var(--dsh-font-family-mono,ui-monospace,Consolas,monospace);font-size:12px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;overflow-y:auto;max-height:84px}",
			".dsafm_dock_cmd_open{max-height:min(240px,30vh)}",
			".dsafm_dock_actions{display:flex;align-items:center;gap:8px;flex:none;padding-top:2px}",
			".dsafm_dock_btn{display:inline-flex;align-items:center;height:28px;padding:0 14px;border:.5px solid var(--dsw-alias-border-l4);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:12px;line-height:1.5;cursor:pointer}",
			".dsafm_dock_btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
			".dsafm_dock_btn:disabled{cursor:default;opacity:.6}",
			".dsafm_dock_btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}",
			".dsafm_dock_btn_allow{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-layer-1)}",
			".dsafm_dock_btn_allow:hover:not(:disabled){filter:brightness(1.05)}",
			".dsafm_dock_err{font-size:12px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}",
			".dsafm_dock_stale{font-size:11px;color:var(--dsw-alias-label-tertiary)}",
			// 常驻安全边界说明（design §7.4）：与刷新失败行同级的三级文字，进滚动区、逐条断行。
			".dsafm_dock_notice{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);word-break:normal;overflow-wrap:break-word}",
			".dsafm_button{border:none;background:none;padding:0;font:inherit;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);cursor:pointer}",
			".dsafm_button:hover:not(:disabled){color:var(--dsw-alias-label-primary)}",
			".dsafm_button:disabled{cursor:default}",
			// 空态「添加一行」做成可见的边框按钮（纯文本居中可点性弱，窄窗无表头时更难识别为可点）；
			// 与表头左缘对齐——居中悬空不像表格动作。
			// 层叠顺序：必须排在 .dsafm_button 之后——同为单类选择器，靠后的规则胜出，
			// 排在前面会被 .dsafm_button 的 border:none/background:none/padding:0 覆盖回纯文本形态。
			".dsafm_map_add{align-self:flex-start;display:inline-flex;align-items:center;padding:4px 14px;border:.5px solid var(--dsw-alias-border-l4);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary)}",
			".dsafm_map_add:hover:not(:disabled){color:var(--dsw-alias-label-primary)}",
			".dsafm_badge{flex:none;font-size:11px;color:#92400e;margin-left:6px}",
			"body[data-ds-dark-theme] .dsafm_badge{color:var(--dsw-alias-state-warn-primary)}",
			".dsafm_hint{color:var(--dsw-alias-label-tertiary);font-size:12px;overflow-wrap:anywhere}",
			// 座位按内容取宽，窄视口下会越出视口（不加上限时 375 英文档右缘 378）；上限取「容器宽」与
			// 「视口宽减 156（左邻接约 124 与右缘留白约 32 的预算）」的较小值，模型段随省略号收缩、档位段保持完整。
			// 宿主布局变化时重核该预算。
			".dsafm_seat{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 8px;border:none;border-radius:14px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;cursor:pointer;min-width:0;max-width:min(100%, calc(100vw - 156px))}",
			// 触发器两段（design §7.3.2）：模型段可收缩并省略自身文本，档位段不参与省略。
			".dsafm_seat_model{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dsafm_seat_effort{flex:none;white-space:nowrap}",
			".dsafm_item{display:flex;flex-direction:column}",
			".dsafm_item_group{font-size:11px;color:var(--dsw-alias-label-tertiary)}",
			".dsafm_seat_pending{flex:0 1 auto;min-width:0;font-size:11px;color:#92400e;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			"body[data-ds-dark-theme] .dsafm_seat_pending{color:var(--dsw-alias-state-warn-primary)}",
			// 会话控件的分置提示挂在座位下方（design §7.2.0/§7.3）：纵向堆叠，不挤压输入行高度。
			".dsafm_seatwrap{display:inline-flex;flex-direction:column;align-items:flex-start;gap:4px;min-width:0}",
			// 带提示时宿主在包裹层里再套一层锚点（min-width:auto），其内容宽度可超出包裹层；
			// 允许包裹层的直接子元素收缩，座位才按包裹层宽度收窄（否则 375 下座位会越过宿主容器右缘）。
			// 按位置命中宿主锚点根，不依赖宿主类名；包裹层之外的元素不受影响。
			".dsafm_seatwrap>*{min-width:0;max-width:100%}",
			// 前置宿主控件避让（design §7.3.2 避让条，全视口恒定）：窄视口宿主把模式行压缩后其预设
			// 触发器向右溢出、叠在提示行上（量测帧：触发器盒右缘 198、提示行左缘 140.44）；宽视口
			//（1416 量测帧）宿主模式标签延伸到 x≈640，提示行左缘 587 仍压其上（en 侵入 52.3px、
			// zh 33.8px）。缩进 78＝74（198−最左座位左缘 124）＋4px 间隙，同时覆盖窄带触发器与
			// 宽带模式标签两种形态、任意视口宽度下生效。只加插件自身左边距：不提升层级、不改宿主
			// 布局；提示行收窄后按 anywhere 断行吸收。
			".dsafm_seatwrap .dsafm_warnline{margin-left:78px}",
			".dsafm_stack{display:flex;flex-direction:column;gap:6px;min-width:0}",
			".dsafm_picker{display:flex;align-items:center;gap:8px;width:100%;text-align:left;cursor:pointer}",
			".dsafm_picker_text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dsafm_picker_meta{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary)}",
			".dsafm_popover{display:flex;flex-direction:column;gap:2px;border:.5px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-2);padding:6px;max-height:240px;overflow:auto}",
			".dsafm_option{display:flex;align-items:flex-start;gap:8px;padding:6px 8px;border-radius:8px;cursor:pointer}",
			".dsafm_option:hover{background:var(--dsw-alias-interactive-bg-hover)}",
			".dsafm_option_text{display:flex;flex-direction:column;gap:2px;min-width:0}",
			".dsafm_option_title{display:flex;align-items:center;gap:6px}",
			".dsafm_option_sub{font-size:11px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}",
			".dsafm_tag{font-size:10px;line-height:14px;padding:0 6px;border-radius:7px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}",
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
			".dsafm_review_bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
			".dsafm_review_count{flex:1;min-width:0;color:var(--dsw-alias-label-tertiary);font-size:12px}",
			".dsafm_review_list{display:flex;flex-direction:column;gap:6px}",
			".dsafm_review_item{display:flex;flex-direction:column;gap:2px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-module-platform);padding:8px 10px;min-width:0}",
			".dsafm_review_head{display:flex;align-items:baseline;gap:8px;min-width:0;flex-wrap:wrap;border:none;background:none;cursor:pointer;font-family:inherit;color:inherit;text-align:left;padding:0}",
			".dsafm_review_head:hover{color:var(--dsw-alias-label-primary)}",
			".dsafm_review_tool{font-weight:500;overflow-wrap:anywhere}",
			".dsafm_review_subject{font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1}",
			".dsafm_review_decision{font-size:12px;color:var(--dsw-alias-label-secondary)}",
			".dsafm_review_decision_allow{color:var(--dsw-alias-state-business-primary)}",
			".dsafm_review_decision_deny{color:var(--dsw-alias-state-error-primary)}",
			".dsafm_review_decision_sub{font-size:11px;color:var(--dsw-alias-label-tertiary)}",
			".dsafm_review_meta{font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;margin-left:auto}",
			".dsafm_review_z{font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}",
			// 降级提示（11px 小字）：浅色主题宿主 warn-primary 令牌为琥珀色（#F59E0B 级），白底对比约
			// 对比 2.2:1 不达标——浅色改用深棕（与告警行浅色文字同源），深色回退宿主令牌。
			".dsafm_review_degraded{font-size:11px;color:#92400e}",
			"body[data-ds-dark-theme] .dsafm_review_degraded{color:var(--dsw-alias-state-warn-primary,#b8860b)}",
			".dsafm_review_equation{font-size:12px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}",
			".dsafm_review_unmatched{color:var(--dsw-alias-label-tertiary)}",
			".dsafm_review_detail{display:flex;flex-direction:column;gap:8px;margin-top:6px;border-top:.5px solid var(--dsw-alias-border-l2);padding-top:8px}",
			".dsafm_review_section{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}",
			".dsafm_review_text{font-family:var(--ds-font-family-code);font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto;background:var(--dsw-alias-bg-module-platform);border-radius:8px;padding:8px 10px;color:var(--dsw-alias-label-primary)}",
			".dsafm_review_absent{color:var(--dsw-alias-label-tertiary);font-size:12px}",
			".dsafm_review_hint{color:var(--dsw-alias-label-tertiary);font-size:12px;overflow-wrap:anywhere}",
			// 窄窗（≤520px）：规则表收单列、表头隐藏（五列放不下）；标签行整体换行——标签组独占一行，
			// 「① 说明／已单独设置／恢复默认」右组换行到下一行（右组不收缩会把长标签挤成两三行、
			// 断点落在括号内，如「自动审查等待上限（毫秒）」折三行）。
			"@media (max-width:520px){.dsafm_map_head{display:none}.dsafm_map_row{grid-template-columns:minmax(0,1fr)}.dsafm_f_head{flex-wrap:wrap}.dsafm_labelgroup{min-width:100%}}",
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
		 * @param {unknown} value - 字段当前值。
		 * @param {object} field - 字段定义。
		 * @returns {string} 编辑框文本。
		 */
		function toDraft(value, field) {
			if (value === undefined || value === null) return "";
			if (field.kind === "lines") return Array.isArray(value) ? value.join("\n") : String(value);
			return String(value);
		}

		/**
		 * 把编辑框文本解析成写入值。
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
				if (raw.trim().length === 0) return { ok: true, value: undefined };
				const value = Number(raw);
				if (!Number.isFinite(value) || value < 0 || Math.floor(value) !== value) {
					return { ok: false, error: t("validate.number").replace("{label}", label) };
				}
				if (field.unit === "ms" && value > 2147483647) {
					return { ok: false, error: t("validate.numberMs").replace("{label}", label) };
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

		/**
		 * 含斜杠旧键的兼容读取条件：去掉首个斜杠后的完整纯模型 id（design §6.2 兼容链）。
		 * 首斜杠在首位或末位的坏键不做猜测恢复，按整键参与比较——与宿主侧 `modelIssues` 的同款口径。
		 * @param {string} key - 旧字典键。
		 * @returns {string} 兼容读取条件里的完整纯模型 id。
		 */
		function legacyPlainIdOf(key) {
			const at = key.indexOf("/");
			return at > 0 && at < key.length - 1 ? key.slice(at + 1) : key;
		}

		/**
		 * 映射表的行条件键（design §7.2 重复条件防线）：结构化行与纯 id 旧键行按其四字段条件；
		 * 待确认含斜杠旧键行按兼容读取条件（任意 provider＋去首斜杠 id）。条件未填的行不参与比较。
		 * @param {object} row - 行状态。
		 * @returns {string | null} 条件键；条件为空时 null。
		 */
		function rowConditionKeyOf(row) {
			if (row.kind === "pending") return conditionKeyOf(null, legacyPlainIdOf(row.key));
			if (typeof row.model !== "string" || row.model.trim().length === 0) return null;
			return conditionKeyOf(row.provider, row.model);
		}

		/**
		 * 读映射表两路输入，得到统一的行状态表（design §7.2）。
		 * `reviewer.parentModelRules` 的每条规则是一行；旧 `reviewer.byParentModel` 字典按键形分流：
		 * 不含斜杠（或首斜杠在首位/末位）的键呈现为「任意 provider＋该 id」的规则行（`kind: "legacy"`，
		 * 未编辑时保留在旧字典），其余呈现为待确认行（`kind: "pending"`）。
		 * @param {unknown} rules - `reviewer.parentModelRules`。
		 * @param {unknown} legacy - `reviewer.byParentModel`。
		 * @returns {{kind: string, provider: string | null, model: string, ref: string, effort: string, key?: string}[]} 行状态表。
		 */
		function tableOf(rules, legacy) {
			const rows = [];
			if (Array.isArray(rules)) {
				for (const rule of rules) {
					const parent = rule !== null && typeof rule === "object" && !Array.isArray(rule) ? rule.parent : undefined;
					const choice = choiceOf(rule !== null && typeof rule === "object" ? rule.choice : undefined);
					rows.push({
						kind: "rule",
						provider: parent !== null && typeof parent === "object" && typeof parent.provider === "string" && parent.provider.trim().length > 0 ? parent.provider : null,
						model: parent !== null && typeof parent === "object" && typeof parent.model === "string" ? parent.model : "",
						ref: choice.model,
						effort: choice.effort,
					});
				}
			}
			if (legacy !== null && typeof legacy === "object" && !Array.isArray(legacy)) {
				for (const key of Object.keys(legacy)) {
					const choice = choiceOf(legacy[key]);
					if (key.indexOf("/") > 0 && key.indexOf("/") < key.length - 1) {
						rows.push({ kind: "pending", provider: null, model: "", ref: choice.model, effort: choice.effort, key });
						continue;
					}
					rows.push({ kind: "legacy", provider: null, model: key, ref: choice.model, effort: choice.effort, key });
				}
			}
			return rows;
		}

		/**
		 * 行状态表的持久化形状（design §7.2 保存计划）：结构化行（新建、确认或编辑转来）写入
		 * `parentModelRules` 全量；未编辑的旧键（纯 id 键与未确认含斜杠键）留在 `byParentModel`，只减不增。
		 * 只去首尾空白，不切斜杠、不剥前缀（design §6.2）；条件未填的行丢弃。
		 * @param {object[]} rows - 行状态表。
		 * @returns {{rules: object[], legacyKeys: string[]}} 新结构规则清单与保留的旧键清单。
		 */
		function persistableOf(rows) {
			const rules = [];
			const legacyKeys = [];
			for (const row of rows) {
				if (row.kind === "legacy" || row.kind === "pending") {
					legacyKeys.push(row.key);
					continue;
				}
				if (typeof row.model !== "string" || row.model.trim().length === 0) continue;
				rules.push({
					parent: {
						provider: typeof row.provider === "string" && row.provider.trim().length > 0 ? row.provider.trim() : null,
						model: row.model.trim(),
					},
					choice: { model: typeof row.ref === "string" ? row.ref.trim() : "", effort: typeof row.effort === "string" ? row.effort : "" },
				});
			}
			return { rules, legacyKeys };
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
		 * 额外目录工作区的规范身份键（design §7.2/§6.1）：与宿主读取归一层
		 * `lib/config-migration.mjs` 的 `extraWorkspaceKey`（即运行匹配 containmentKey 语义）
		 * 同判据的浏览器词法复刻——无 node:path、无 IO：分隔符统一 `\`、`.`／`..` 折叠、
		 * 尾分隔符剥除（盘根保留单分隔符）加小写折叠。同一工作区的不同 Windows 拼写
		 * （大小写、正反斜杠、尾分隔符）判为重复；词法层不可核验的别名（符号链接、联结点、
		 * 8.3 短名、subst 盘符）不猜同一或不同，对象同一性由首次取证的句柄核验。POSIX 根
		 * 形态宿主两层按进程 cwd 盘符折算，客户端复刻以字面根承接（宿主为权威判定）。
		 * @param {string} text - 工作区路径文本。
		 * @returns {string} 规范身份键。
		 */
		function edirWorkspaceKey(text) {
			const raw = typeof text === "string" ? text : "";
			const lower = raw.replaceAll("/", "\\").toLowerCase();
			const driveRoot = /^([a-z]:)\\*$/u.exec(lower);
			if (driveRoot) return `${driveRoot[1]}\\`;
			const unc = /^\\\\([^\\]+)\\+([^\\]+)(?:\\+(.*))?$/u.exec(lower);
			const drive = /^([a-z]:)\\+(.*)$/u.exec(lower);
			let prefix = "";
			let rest = lower;
			if (unc !== null) {
				prefix = `\\\\${unc[1]}\\${unc[2]}\\`;
				rest = unc[3] ?? "";
			} else if (drive !== null) {
				prefix = `${drive[1]}\\`;
				rest = drive[2];
			} else if (lower.startsWith("\\\\")) {
				// UNC 只写主机无共享段的退化形态：保留双前导分隔符（resolve 同款），段折叠照常。
				prefix = "\\\\";
				rest = lower.slice(2);
			} else if (lower.startsWith("\\")) {
				prefix = "\\";
				rest = lower.slice(1);
			}
			const segments = [];
			for (const segment of rest.split("\\")) {
				if (segment === "" || segment === ".") continue;
				if (segment === "..") {
					// 根处的 `..` 折叠丢弃（resolve 同款钳制，不越过盘根/共享根）。
					if (segments.length > 0) segments.pop();
					continue;
				}
				segments.push(segment);
			}
			const joined = prefix + segments.join("\\");
			return joined.replace(/\\+$/u, "");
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
			if (typeof rpcCall !== "function" || parts.model.length === 0) return Promise.resolve({ efforts: [] });
			return Promise.resolve()
				.then(() => rpcCall("approveForMe/modelEfforts", parts))
				.then((response) =>
					response?.ok === true && Array.isArray(response.value?.efforts)
						? { efforts: response.value.efforts.filter((item) => typeof item?.id === "string") }
						: { efforts: [] },
				)
				.catch(() => ({ efforts: [] }));
		}

		/** 空串省略后需以层含义句承接回退结果的不可用键与空默认遮蔽键（design §7.2.0；globalUnsetShadowed 空串时以层含义句承接）。 */
		const WARN_LAYER_SENTENCE_KEYS = new Set(["warn.modelIssue.global", "warn.modelIssue.rule", "warn.modelIssue.session", "warn.modelIssue.globalUnsetShadowed"]);

		/**
		 * 审查模型分置醒目提示行（design §7.2.0）：警告图标＋原因＋实际回退结果。
		 * `effectiveModel` 有值时按「实际使用：层含义：引用」呈现（层文案取 §8.5.1 枚举词）；
		 * 为空串时省略「实际使用」句，三类不可用键与 `globalUnsetShadowed` 键其后以 `warn.modelIssue.layer`
		 * 层含义独立成句承接（不丢实际生效层），空全局默认键（`globalUnset`／`followParent`）不补层句——首句已承载层含义。
		 * 取词只呈现可见性，不改变解析行为。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {string} key - 提示键（`warn.modelIssue.*`）。
		 * @param {object} issue - `modelIssues` 条目。
		 * @returns {object} React 元素。
		 */
		function modelIssueLine(t, key, issue) {
			const layerKey = `layer.${issue?.effectiveLayer}`;
			const rawLayer = t(layerKey);
			const layerText = rawLayer === layerKey ? t("enum.unknown").replace("{v}", String(issue?.effectiveLayer)) : rawLayer;
			const model = typeof issue?.effectiveModel === "string" ? issue.effectiveModel : "";
			// 所配引用占位符（design §7.2.2 定稿）：仅 session 键携带——该提示渲染在 composer 会话
			// 控件附近、无相邻控件显示所配模型；global/rule 键的提示在设置页对应控件旁，所配值已是
			// 相邻控件显示内容，键值不含该占位符（替换为无占位符时的空操作）。
			const template = t(key)
				.replace("{configured}", String(issue?.configured ?? ""))
				.replace("{reason}", String(issue?.reason ?? ""));
			const stripped = template.replace(/\s*(?:实际使用：|Currently using:)\s*\{effective\}[。.]\s*$/u, "");
			// 空串形态以层含义句承接（design §7.2.0）；句间连接随界面语言（design §7.5）：
			// 中文句号分隔不加空格，英文句点后补一个半角空格——按层含义句字典值是否含 CJK 判定。
			const layerSentence = WARN_LAYER_SENTENCE_KEYS.has(key) ? t("warn.modelIssue.layer").replace("{layer}", layerText) : "";
			const text =
				model.length > 0
					? template.replace("{effective}", `${layerText}${/[\u3400-\u9fff]/u.test(layerText) ? "：" : ": "}${model}`)
					: layerSentence === "" ? stripped : `${stripped}${/[\u3400-\u9fff]/u.test(layerSentence) ? "" : " "}${layerSentence}`;
			return jsxRuntime.jsxs("div", {
				className: "dsafm_warnline",
				children: [
					jsxRuntime.jsx(primitives.IconWarningOutlineRegular, { size: 12 }),
					jsxRuntime.jsx("span", { children: text }),
				],
			});
		}

		/**
		 * `modelIssues` 里按作用域取条目（design §7.2.0）；结果缺字段或非数组时不产生条目。
		 * @param {unknown} issues - `getState` 的 `modelIssues`。
		 * @param {"global" | "rule" | "session"} scope - 作用域。
		 * @returns {object[]} 条目。
		 */
		function issuesOf(issues, scope) {
			if (!Array.isArray(issues)) return [];
			return issues.filter((issue) => issue !== null && typeof issue === "object" && issue.scope === scope);
		}

		/**
		 * 条目是否为空全局默认条目（design §7.2.0/§10.2 判据）：`configured` 为空串
		 * （区别于不可用条目的非空配置目标）。宿主按 `reviewer.model` 为空追加，中英与位置无关。
		 * @param {object} issue - `modelIssues` 条目。
		 * @returns {boolean} 是否空全局默认条目。
		 */
		function isGlobalUnsetIssue(issue) {
			return typeof issue?.configured === "string" && issue.configured === "";
		}

		/**
		 * 把毫秒时长格式化成短文本：一秒内用整数毫秒，否则秒带一位小数（与记录表「21.3 s」口径一致）。
		 * @param {unknown} ms - 毫秒数。
		 * @returns {string} 文本；不可用时 `-`。
		 */
		function formatMillis(ms) {
			if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "-";
			if (ms < 1000) return `${Math.round(ms)} ms`;
			return `${(ms / 1000).toFixed(1)} s`;
		}

		/**
		 * 把毫秒换算成秒数读数的数字部分——整数秒不带小数点，非整数秒四舍五入到一位小数
		 * （`1500`→`1.5`、`1501`→`1.5`、`999`→`1.0`、`0`→`0`）。与 formatMillis 的「≥1000 ms 一位
		 * 小数」口径不同，不得混用（requirements §6.1）。入参须与毫秒字段同一口径：有限、0–2147483647、整数。
		 * @param {unknown} ms - 毫秒数。
		 * @returns {string | null} 秒数文本；入参不在合法毫秒整数域时 null（占位由调用方出）。
		 */
		function secondsNumberText(ms) {
			if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > 2147483647 || Math.floor(ms) !== ms) return null;
			const seconds = ms / 1000;
			return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1);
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
		 * @returns {string} 文本。
		 */
		function segmentText(ms) {
			return typeof ms === "number" && Number.isFinite(ms) ? formatMillis(ms) : "—";
		}

		/**
		 * 审批耗时 Z（design §8.5）：结算记录携带起止时间时＝起止之差（含装配差值——装配段
		 * 不落独立分段字段，其耗时按「起止差−在场分段之和」归入审批一侧，起止差即审批跨度）；
		 * 起止缺失（旧记录）时退回在场分段之和，缺失段不按 0 计。
		 * @param {object | null | undefined} record - 记录（摘要或合并详情）。
		 * @returns {number} 毫秒。
		 */
		function approvalMsOf(record) {
			const segments = [record?.queueMs, record?.reviewMs, record?.humanWaitMs].reduce(
				(sum, value) => (typeof value === "number" && Number.isFinite(value) ? sum + value : sum),
				0,
			);
			const { startedAt, endedAt } = record ?? {};
			if (
				typeof startedAt === "number" && Number.isFinite(startedAt)
				&& typeof endedAt === "number" && Number.isFinite(endedAt)
				&& endedAt >= startedAt
			) {
				return endedAt - startedAt;
			}
			return segments;
		}

		/**
		 * 判定文案的字典键：兼容 verdict 词汇（allow/deny/error，现行 host 落盘值）与
		 * 结局词汇（allowed-once/rejected/cancelled，design §8.2/§8.4 的字段口径；timed-out
		 * 为防御性兼容显示）；其余原样返回 null。
		 * @param {unknown} decision - 判定值。
		 * @returns {string | null} 字典键。
		 */
		function decisionKeyOf(decision) {
			if (typeof decision !== "string" || decision.length === 0) return null;
			if (["allow", "allowed-once", "deny", "rejected", "timed-out", "error", "cancelled"].includes(decision)) return `decision.${decision}`;
			return null;
		}

		/**
		 * 双标注方向谓词（design §8.5.1）：allow 系（allow/allowed-once）与 deny 系（deny/rejected）同向；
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
		 * 在记录表快照里按 `callId` 找该工具调用的总时长 X（毫秒）。
		 *
		 * 口径复刻宿主 `dsh-client-ui-trajectory` 的 `durationSeconds(node.time, node.callTime)`：
		 * 结算行 = `time − callTime`、下限 0；`callTime` 缺失（窗口截断）或调用在飞时**没有总时长**，
		 * 返回 `null`（绝不猜 X，design §8.5）。根调用（`kind: 'tool-result'` 节点）与 PTC 子调用
		 * （`subCalls` 里的结算行，审批的 `callId` 多为 `…:ptc:N` 子调用）都在扫描范围。
		 * @param {object | null | undefined} snapshot - `useTrajectory` 选择器返回的记录表快照。
		 * @param {string | null | undefined} callId - 审批请求的 `callId`。
		 * @returns {number | null} 总时长毫秒；匹配不上或时间戳不可用时 `null`。
		 */
		function trajectoryToolMs(snapshot, callId) {
			if (typeof callId !== "string" || callId.length === 0) return null;
			const nodes = Array.isArray(snapshot?.eventNodes) ? snapshot.eventNodes : [];
			const ownMs = (block) => {
				const later = block?.time;
				const earlier = block?.callTime;
				if (earlier === null || !Number.isFinite(later) || !Number.isFinite(earlier)) return null;
				return Math.max(0, later - earlier);
			};
			const scan = (block) => {
				if (block === null || typeof block !== "object") return null;
				if (block.kind === "tool-result" && block.callId === callId) {
					const hit = ownMs(block);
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
			const [state, setState] = react.useState(null);
			const [catalog, setCatalog] = react.useState(null);
			const [effortTable, setEffortTable] = react.useState(null);
			const [open, setOpen] = react.useState(false);
			const [busy, setBusy] = react.useState(false);
			const [error, setError] = react.useState("");
			// 损坏文件「备份后重建」的一次性恢复提示（requirements §5.1）：内容＝备份文件名，随
			// 本次保存结果设置；不持久化——错过（下次保存或卸载）后不再重现，属已接受的取舍。
			const [recovered, setRecovered] = react.useState("");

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
			// storeCorrupt、modelIssues——found 供 pendingSession 徽标与座位无障碍描述（非活会话经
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
							JSON.stringify(Array.isArray(value.modelIssues) ? value.modelIssues : []),
						].join("|");
			const lastSignatureRef = react.useRef(null);
			const aliveRef = react.useRef(true);
			/**
			 * 拉一次状态；`active` 决定控件显隐，所以预设被切换后必须重新拉（design §7.3）。
			 * @returns {void}
			 */
			const refreshState = () => {
				if (typeof props.rpcCall !== "function") return;
				if (typeof sessionId !== "string" || sessionId.length === 0) return;
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/getState", { sessionId }))
					.then((response) => {
						if (aliveRef.current !== true || response?.ok !== true) return;
						const next = signatureOf(response.value);
						if (next === lastSignatureRef.current) return;
						lastSignatureRef.current = next;
						setState(response.value);
					})
					.catch(() => {});
			};

			react.useEffect(() => {
				if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
				if (typeof props.rpcCall !== "function") return undefined;
				aliveRef.current = true;
				refreshState();
				// 回退轮询：投影不可用（旧宿主 / 未注册）时才靠它；间隔 10 s，正常路径不吃这个延迟。
				const poll = setInterval(refreshState, 10000);
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/modelCatalog", {}))
					.then((response) => {
						if (aliveRef.current === true && response?.ok === true) setCatalog(response.value);
					})
					.catch(() => {});
				return () => {
					aliveRef.current = false;
					clearInterval(poll);
				};
			}, [sessionId]);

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

			// 档位段的数据源：对当前生效模型调一次 `modelEfforts`；失败时该段只留「自动选择」（design §7.3）。
			react.useEffect(() => {
				const ref = typeof state?.effective === "string" ? state.effective : "";
				if (ref.length === 0) return undefined;
				let alive = true;
				fetchEfforts(props.rpcCall, ref).then((entry) => {
					if (alive) setEffortTable((previous) => (previous?.ref === ref ? previous : { ref, efforts: entry.efforts }));
				});
				return () => {
					alive = false;
				};
			}, [state?.effective]);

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
			if (state === null) {
				noteComposerGate({ gate: "state-null", sessionId });
				return null;
			}
			// 显隐只看宿主的接管结论（design §7.3）：非接管预设下不占位。
			// 旧宿主（部署里 client 比 host 新）没有 `active` 字段：此时按「照常显示」处理，宁可多显示也不要让控件消失。
			if (state.active !== undefined && state.active !== true) {
				noteComposerGate({ gate: "not-active", sessionId, active: state.active, preset: state.preset ?? null, layer: state.layer ?? null });
				return null;
			}

			// `found=false` 只是「宿主里没有这个活会话」，不是禁用理由：写入按会话 id 落文件载体，
			// 会话开始后生效（requirements §6.2）。
			const pendingSession = state.found === false;
			const model = typeof state.effective === "string" ? state.effective : "";
			// 档位随生效层取值（design §7.3.2）：会话层生效（`layer === 'session'`，即会话选择被实际采用）
			// 取会话档位原值——未指定即「自动选择」，显式不被支持仍显示所选原值；回退与未单独选择形态
			// 取生效档位原值（解析器实际采用的档位：未指定且模型支持 low 即 low，空串即「自动选择」）。
			// 档位段显隐跟随所取来源：所取来源为 undefined 即不显示档位段（另一字段有值不补显）；
			// 旧宿主无 `layer` 字段按生效档位。
			const effortSource = state.layer === "session" ? state.sessionEffort : state.effectiveEffort;
			const effort = typeof effortSource === "string" ? effortSource : undefined;
			// 触发器两段（design §7.3.2）：模型段承载 `composer.label` 与模型引用，档位段承载
			// 分隔符与档位文案。两段文本直接相连必须与单段写法逐字相同；没有生效模型时只有
			// 模型段（跟随全局），不显示档位段。模型引用不改写取值，只由样式省略。
			// 拼接冒号随界面语言（design §7.5）：按同源本地化片段的汉字字符类判定，不新增字典键。
			const labelModel =
				model.length === 0
					? t("composer.followGlobalShort")
					: `${t("composer.label")}${/[\u3400-\u9fff]/u.test(t("composer.label")) ? "：" : ": "}${model}`;
			const labelEffort =
				model.length === 0 || effort === undefined
					? null
					: ` · ${effort.length === 0 ? t("effort.default") : effort}`;
			const visibleLabel = labelModel + (labelEffort ?? "");
			// 分隔符随界面语言取中文「；」或英文「; 」（design §7.3.2 无障碍）：不新增字典键，
			// 按渲染语言的标签文本判定——中文标签含汉字，英文标签不含。
			const labelSeparator = /[\u3400-\u9fff]/u.test(t("composer.label")) ? "；" : "; ";
			const failedColon = /[\u3400-\u9fff]/u.test(t("composer.failed")) ? "：" : ": ";
			const seatDescription = pendingSession
				? t("composer.pendingSession")
				: error === ""
					? t("composer.title")
					: `${t("composer.failed")}${failedColon}${error}`;

			const modelItems = [];
			for (const provider of catalog?.providers ?? []) {
				for (const item of provider.models ?? []) {
					const ref = `${provider.id}/${item.id}`;
					modelItems.push({
						id: ref,
						label: jsxRuntime.jsxs("span", {
							className: "dsafm_item",
							children: [
								jsxRuntime.jsx("span", { children: item.id }),
								jsxRuntime.jsx("span", { className: "dsafm_item_group", children: provider.id }),
							],
						}),
					});
				}
			}
			const effortItemColon = /[\u3400-\u9fff]/u.test(t("composer.section.effort")) ? "：" : ": ";
			const effortItems =
				model.length === 0
					? []
					: [
						{ id: "__effort__", label: `${t("composer.section.effort")}${effortItemColon}${t("effort.default")}` },
						...(effortTable?.ref === model ? effortTable.efforts : []).map((item) => ({
							id: `__effort__:${item.id}`,
							label: `${t("composer.section.effort")}${effortItemColon}${item.id}`,
						})),
					];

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
							// 备份重建的成功结果附备份文件名：提示一次备份位置（requirements §5.1）。
							const backupFile = typeof value.backupFile === "string" && value.backupFile.length > 0 ? value.backupFile : "";
							if (backupFile !== "") setRecovered(t("composer.storeRecovered").replaceAll("{file}", backupFile));
							return props.rpcCall("approveForMe/getState", { sessionId }).then((next) => {
								if (next?.ok === true) setState(next.value);
							});
						})
						.catch((failure) => {
							setError(failure instanceof Error ? failure.message : String(failure));
						})
						.finally(() => setBusy(false));
				});
			};

			// 回退形态（design §7.3.2）：会话已单独选择且 `modelIssues` 含 `scope='session'` 条目
			// （与 §7.2.0 会话指定不可用提示同一数据源，外加 `sessionModel` 非空的条件）。座位在档位段
			// 之后追加回退标识段；会话层生效与未单独选择两种形态都不得出现，不常挂「已回退」。
			const sessionModelRef = typeof state?.sessionModel === "string" ? state.sessionModel : "";
			const sessionIssues = issuesOf(state?.modelIssues, "session");
			const fallback = sessionModelRef.length > 0 && sessionIssues.length > 0;
			// 触发器（design §7.3.2）：无障碍名＝完整当前选择＋（回退形态时）空格与回退标识＋分号＋现行说明句，
			// 视觉可见文案只承担模型段与档位段（回退标识段只表达「当前显示的是回退结果」）；
			// `title` 保持现行说明句，不追加当前值。
			const seat = jsxRuntime.jsxs("button", {
				type: "button",
				className: "dsafm_seat",
				"aria-haspopup": "menu",
				"aria-expanded": open,
				"aria-label": `${visibleLabel}${fallback ? ` ${t("composer.fallbackBadge")}` : ""}${labelSeparator}${seatDescription}`,
				title: seatDescription,
				disabled: busy || modelItems.length === 0,
				onClick: () => setOpen((value) => !value),
				children: [
					jsxRuntime.jsx("span", { className: "dsafm_seat_model", children: labelModel }),
					labelEffort === null ? null : jsxRuntime.jsx("span", { className: "dsafm_seat_effort", children: labelEffort }),
					fallback ? jsxRuntime.jsx("span", { className: "dsafm_badge", children: t("composer.fallbackBadge") }) : null,
					pendingSession ? jsxRuntime.jsx("span", { className: "dsafm_seat_pending", children: t("composer.pendingSession") }) : null,
					error === "" ? null : jsxRuntime.jsx("span", { className: "dsafm_badge", children: t("composer.failed") }),
					jsxRuntime.jsx(ChevronDownIcon, { className: "dsafm_chevron" }),
				],
			});

			// 会话作用域的分置醒目提示（design §7.2.0/§7.3.1）：空全局默认条目在「全局默认为空且
			// 会话未单独选择审查模型」时渲染，按 `effectiveLayer` 选键——`follow-parent` 用
			// followParent 键声称当前跟随（此时为真）；被有效映射截住或父模型引用不可用（`unavailable`）
			// 用 globalUnsetShadowed 键，实际生效按真实解析呈现，不声称当前跟随。它与 session 不可用
			// 条目条件互斥（选择空 vs 已选择且不可用），控件附近至多一条；求值失败或旧宿主无
			// modelIssues 字段时不产生条目。
			const unsetIssue = issuesOf(state?.modelIssues, "global").find(isGlobalUnsetIssue) ?? null;
			const followParentIssue =
				sessionModelRef.length === 0 && sessionIssues.length === 0 && unsetIssue !== null ? unsetIssue : null;
			const sessionWarns = [
				// 载体损坏与恢复提示行（requirements §5.1）在最前，随后是模型提示行——损坏期间
				// 座位仍显示旧事件折叠或全局层来源的模型，「文件损坏」与「暂时读不到」同屏时按此序叠放。
				...(state?.storeCorrupt === true
					? [jsxRuntime.jsx("div", { className: "dsafm_warnline", children: t("composer.storeCorrupt") })]
					: []),
				...(recovered !== ""
					? [jsxRuntime.jsx("div", { className: "dsafm_warnline", children: recovered })]
					: []),
				...(followParentIssue !== null
					? [modelIssueLine(
						t,
						followParentIssue.effectiveLayer === "follow-parent" ? "warn.modelIssue.followParent" : "warn.modelIssue.globalUnsetShadowed",
						followParentIssue,
					)]
					: []),
				...sessionIssues.map((issue, index) => modelIssueLine(t, "warn.modelIssue.session", issue)),
			];

			const menu = jsxRuntime.jsx(primitives.Menu, {
				open,
				onClose: () => setOpen(false),
				items: [
					{ id: "__follow_global__", label: t("composer.followGlobal") },
					{ type: "label", id: "__label_model__", text: t("composer.section.model") },
					...(modelItems.length === 0 ? [{ id: "__empty__", label: t("composer.empty"), disabled: true }] : modelItems),
					...(effortItems.length === 0
						? []
						: [{ type: "label", id: "__label_effort__", text: t("composer.section.effort") }, ...effortItems]),
				],
				selectedId: model.length === 0 ? "__follow_global__" : model,
				selectedIds: effort === undefined || effortItems.length === 0 ? [] : [`__effort__${effort.length === 0 ? "" : `:${effort}`}`],
				onSelect: (id) => {
					if (id === "__empty__" || id === "__label_model__" || id === "__label_effort__") return;
					if (id === "__follow_global__") return choose(null, "");
					if (id === "__effort__") return choose(model, "");
					if (id.startsWith("__effort__:")) return choose(model, id.slice("__effort__:".length));
					choose(id, null);
				},
				align: "start",
				portal: true,
				anchor: seat,
			});
			// 冷却徽标（需求增补 H5，design §7.3.3）：与模型控件同一挂点、同一显隐依据——组件渲染至此即
			// 显隐判定已放行：`state.active` 为 true，或旧宿主（部署里 client 比 host 新）没有该字段的
			// 兼容形态按「照常显示」放行（见上文显隐分支）；徽标内部每秒查询 breakerState，读不到或未冷却时自行不显示。
			const composerCore = sessionWarns.length === 0
				? menu
				: jsxRuntime.jsxs("div", { className: "dsafm_seatwrap", children: [menu, ...sessionWarns] });
			return jsxRuntime.jsxs("div", {
				className: "dsafm_breakrow",
				children: [composerCore, jsxRuntime.jsx(BreakerBadge, { rpcCall: props.rpcCall, t })],
			});
		}

		/**
		 * 冷却徽标（需求增补 H5，design §7.3.3／§12.3）：接管会话的输入区告警胶囊。
		 *
		 * 每秒查询 `approveForMe/breakerState`，读不到（RPC 失败、旧宿主无此端点、形状异常）或未冷却
		 * 一律不显示，不凭空显示冷却；剩余自动解除时间按秒显示（服务端计算的 `remainingMs` 换算，
		 * 不叠加本地毫秒倒数，读数随下一秒轮询刷新）。「立即解除」直接调 `approveForMe/clearBreaker`，
		 * 不二次确认；成功后徽标随下一次状态刷新隐藏，失败时徽标处给出失败提示、冷却状态显示不变。
		 * 各会话徽标读同一实例的冷却状态，任一会话解除即全局解除。
		 * @param {object} props - `rpcCall` 与 `t`。
		 * @returns {object | null} React 元素；未冷却或读不到时为 null。
		 */
		function BreakerBadge(props) {
			const { rpcCall, t } = props;
			// null＝未冷却／读不到（不显示）；对象＝冷却在场的状态快照。
			const [cooling, setCooling] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const [failed, setFailed] = react.useState(false);

			react.useEffect(() => {
				if (typeof rpcCall !== "function") return undefined;
				let alive = true;
				/** 拉一次冷却状态；失败与形状异常按「读不到」处理（隐藏，不凭空显示）。 */
				const refresh = () => {
					Promise.resolve()
						.then(() => rpcCall("approveForMe/breakerState", {}))
						.then((response) => {
							if (alive !== true) return;
							const breaker = response?.ok === true ? response.value : undefined;
							setCooling(breaker !== undefined && breaker?.open === true ? breaker : null);
						})
						.catch(() => {
							if (alive === true) setCooling(null);
						});
				};
				refresh();
				const timer = setInterval(refresh, 1000);
				return () => {
					alive = false;
					clearInterval(timer);
				};
			}, []);

			if (cooling === null) return null;
			// 按秒显示（向上取整）：不叠加本地毫秒倒数；自然到期后徽标随下一次轮询消失。
			const seconds = Math.max(0, Math.ceil(Number(cooling.remainingMs ?? 0) / 1000));
			/** 「立即解除」：不二次确认；结果交给下一次轮询呈现，失败只亮提示（design §7.3.3）。 */
			const release = () => {
				setBusy(true);
				setFailed(false);
				Promise.resolve()
					.then(() => rpcCall("approveForMe/clearBreaker", {}))
					.then((response) => {
						if (response?.ok !== true) setFailed(true);
					})
					.catch(() => setFailed(true))
					.finally(() => setBusy(false));
			};
			return jsxRuntime.jsxs("span", {
				className: "dsafm_breaker",
				role: "status",
				children: [
					// 状态句外包收缩层：胶囊整体 overflow:hidden＋text-overflow 在 inline-flex 子项上不生效
				//（实测：解除按钮曾被裁到 22px、窄文案档整失）——解除按钮与秒数段 flex:none 恒完整，
				// 只由状态句首段收缩省略（秒数段独立成层，见样式注：en 秒数在句尾不得随省略丢失）。
				jsxRuntime.jsx("span", { className: "dsafm_breaker_label", children: t("breaker.badgeFront") }),
				jsxRuntime.jsx("span", { className: "dsafm_breaker_secs", children: t("breaker.badgeSeconds").replace("{s}", String(seconds)) }),
					jsxRuntime.jsx("button", {
						type: "button",
						className: "dsafm_breaker_clear",
						disabled: busy,
						onClick: release,
						children: t("breaker.clear"),
					}),
					failed ? jsxRuntime.jsx("span", { className: "dsafm_breaker_err", children: t("breaker.clearFailed") }) : null,
				],
			});
		}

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
			const { t, rpcCall, id, describedby, selected, onChange, writable } = props;
			const [catalog, setCatalog] = react.useState(null);
			const [open, setOpen] = react.useState(false);

			react.useEffect(() => {
				if (rpcCall === null) return undefined;
				let alive = true;
				Promise.resolve()
					.then(() => rpcCall("approveForMe/presetCatalog", {}))
					.then((response) => {
						if (alive && response?.ok === true) setCatalog(response.value);
					})
					.catch(() => {});
				return () => {
					alive = false;
				};
			}, []);

			/**
			 * 勾选/取消一个预设：只上抛新数组（暂存），不写库（只有保存才写）。
			 * @param {string} id - 预设 id。
			 * @returns {void}
			 */
			const toggle = (id) => {
				const next = selected.includes(id) ? selected.filter((entry) => entry !== id) : [...selected, id];
				onChange(next);
			};

			const rows = catalog?.presets ?? [];
			const configured = catalog?.configured ?? [];
			const missing = configured.filter((id) => !rows.some((row) => row.id === id));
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
														],
													}),
													jsxRuntime.jsxs("span", {
														className: "dsafm_option_sub",
														// 宿主没给展示名时 `label === id`，副标题里就不再重复一遍 id（只留说明）。
														children: row.label === row.id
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
					rows.length === 0 ? jsxRuntime.jsx("div", { className: "dsafm_hint", children: t("card.presets.unavailable") }) : null,
					missing.length === 0
						? null
						: jsxRuntime.jsx("div", { className: "dsafm_hint", children: `${t("card.presets.missing")}${missing.join(/[\u3400-\u9fff]/u.test(t("card.presets.missing")) ? "、" : ", ")}` }),
					// 缺失态附补救指引（requirements §6.1／design §9.2）——指引服务于缺失态，不是常驻文案。
					missing.length === 0 ? null : jsxRuntime.jsx("div", { className: "dsafm_hint", children: t("card.presets.missing.remedy") }),
				],
			});
		}

		/**
		 * 待决条目的状态行文本与色阶（design §7.4）：`reviewing` →「正在自动审批」；
		 * `waiting-human` →「等待你决定 · 原因子句」。原因子句明确归属自动审查
		 * （deny/timeout/error），不冠「最终」字样——人工未决不是最终拒绝；deny 且理由为空时
		 * 省略冒号与理由；cause 缺失或写错按 error（与 pending-state 归一化同向）。
		 * `cause=error` 的原因子句取显示类别（design §7.4.1）：中文类别在前、原值附后；
		 * `cause=deny` 的模型理由属模型数据，按原文显示，不改写。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {object} entry - 待决条目。
		 * @returns {{text: string, cls: string}} 状态行文本与类名。
		 */
		const pendingStatusOf = (t, entry) => {
			const cause =
				entry.cause === "deny" || entry.cause === "timeout" || entry.cause === "queue-timeout" ? entry.cause : "error";
			const causeText =
				entry.state === "waiting-human"
					? cause === "timeout"
						? t("cardstate.waiting.timeout")
						: cause === "queue-timeout"
							? t("cardstate.waiting.queueTimeout")
							: cause === "deny"
							? (entry.reason ?? "") === ""
								? t("cardstate.waiting.deny").replace(/[:：]\s*\{reason\}/u, "")
								: t("cardstate.waiting.deny").replace(
										"{reason}",
										// 协议回落值按界面语言改写，中文界面不出现英文行（与记录视图同一口径）。
										entry.reason === REASON_DEFAULTED ? t("view.reasonDefaulted") : entry.reason ?? "",
									)
							: t("cardstate.waiting.error").replace(
									"{reason}",
									entry.reason === REASON_DEFAULTED
										? t("view.reasonDefaulted")
										: displayClassText(t, displayClassOf(entry.reason)),
								)
					: null;
			return {
				text: entry.state === "waiting-human" ? `${t("cardstate.waiting")} · ${causeText}` : t("cardstate.reviewing"),
				// 色阶取拒绝警示色与弱警示色：cause=deny 用拒绝警示色，其余交人工态用弱警示色（等待你行动）。
				cls:
					entry.state === "waiting-human" && cause === "deny"
						? "dsafm_state dsafm_state_deny"
						: entry.state === "waiting-human"
							? "dsafm_state dsafm_state_warn"
							: "dsafm_state",
			};
		};

		/**
		 * 待决条目的常驻安全边界说明键（design §7.4 就近最小集合）：按服务端投影的
		 * materialFixed 严格判等分派三态——true＝材料已固定（此后发送的消息、更正或撤销
		 * 不改变本次自动判断；审查中与已固定转人工共用）；false＝排队段（材料尚未固定，
		 * 固定前发送的消息、更正或撤销仍会影响本次判断）或未进入审查即转人工（未固定
		 * 审查材料）；缺失／null／异常值＝未投影（旧服务端条目）——只保留停止途径说明，
		 * 保守呈现：宁可不说已固定，也不冒充排队或未审查。queue-timeout 特例退役：该
		 * 形态由服务端 materialFixed=false 统一覆盖，与队列已满／冷却未执行同呈现
		 * （unreviewed）。说明常驻可见，不折叠、不弹窗。客户端不推测（pending-state
		 * 模块头）：不再读 deadlineAt——截止只服务倒计时，不由截止时刻推断材料状态。
		 * @param {object} entry - 待决条目。
		 * @returns {string[]} 说明字典键（按渲染次序）。
		 */
		const pendingNoticeKeysOf = (entry) => {
			const stop = ["dock.notice.stop"];
			if (entry.materialFixed === true) return ["dock.notice.fixed", "dock.notice.stop"];
			if (entry.materialFixed !== false) return stop;
			return entry.state === "waiting-human"
				? ["dock.notice.unreviewed", "dock.notice.stop"]
				: ["dock.notice.queued", "dock.notice.stop"];
		};

		/**
		 * 待决条目的倒计时文本（design §7.4）：reviewing 状态读审查截止（review），waiting-human
		 * 读人工截止（human），两类时限不得互串——deadlineKind 与状态矛盾（如交人工却标
		 * review）属归一化错误，按状态锚定，不让倒计时整段消失或串显另一类时限。reviewing
		 * 排队段两态（design §7.4）：默认态（排队不消耗审查预算）不写截止、null 截止是合法
		 * 排队形态，出队回调才补写审查时限；开启态（排队计入审查预算）登记即携带入队时点的
		 * 预算绝对截止；deadlineKind 与状态矛盾的缺失形态同样按回退推断防御处理。人工阶段 null 截止不渲染
		 * 倒计时（零时限立即结算，无瞬态）。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {object} entry - 待决条目。
		 * @param {number} now - 当前时刻（毫秒）。
		 * @returns {string | null} 倒计时文本；无可渲染截止时 null。
		 */
		const pendingCountdownOf = (t, entry, now) => {
			const deadlineKind = entry.state === "waiting-human" ? "human" : "review";
			const remaining = entry.deadlineAt === null ? null : Math.max(0, Math.ceil((entry.deadlineAt - now) / 1000));
			if (deadlineKind === "review") {
				return remaining === null ? null : t("countdown.review").replace("{n}", String(remaining));
			}
			if (remaining === null) return null;
			return remaining >= 60
				? t("countdown.minutes").replace("{m}", String(Math.floor(remaining / 60))).replace("{s}", String(remaining % 60))
				: t("countdown.seconds").replace("{n}", String(remaining));
		};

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
		 * 输入条上方的接管审批卡（需求增补 H7，design §12.5）：轮询本会话待决条目逐条渲染。
		 *
		 * 每条卡片的组成：标题、升权申请理由（缺席按「工具 {toolName} 请求越权执行」模板回落）、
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
		 * `{ rpcCall, sessionIdOf, subscribeSessions, useNsT, publishPending }`。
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
			}, []);
			const [entries, setEntries] = react.useState([]);
			const [everRead, setEverRead] = react.useState(false);
			const [stale, setStale] = react.useState(false);
			const [now, setNow] = react.useState(() => Date.now());
			// 逐条目本地状态（approvalId 键，entryStateKey）：展开集合、提交中集合、已应答集合、错误文本表。
			const [expandedKeys, setExpandedKeys] = react.useState(() => new Set());
			const [answeringKeys, setAnsweringKeys] = react.useState(() => new Set());
			const [answeredKeys, setAnsweredKeys] = react.useState(() => new Set());
			const [errorMap, setErrorMap] = react.useState(() => new Map());

			// 状态来自宿主（`pendingState`）；失败时保留最后一次成功条目（stale 标注），从未成功不渲染。
			react.useEffect(() => {
				if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
				if (typeof props.rpcCall !== "function") return undefined;
				let alive = true;
				const poll = () => {
					Promise.resolve()
						.then(() => props.rpcCall("approveForMe/pendingState", { sessionId }))
						.then((response) => {
							if (alive !== true) return;
							if (response?.ok !== true) throw new Error("pendingState rpc failed");
							setEverRead(true);
							setStale(false);
							setEntries(Array.isArray(response.value?.entries) ? response.value.entries : []);
						})
						.catch(() => {
							if (alive === true) setStale(true);
						});
				};
				poll();
				const timer = setInterval(poll, 1000);
				return () => {
					alive = false;
					clearInterval(timer);
				};
			}, [sessionId]);

			// 本地倒数只在有条目带截止时跑（单一计时器），避免空转；刷新只改文本（design §12.5 焦点纪律）。
			// 出现带截止的条目时先按当前时刻刷新一帧（design §7.4 首帧）：`now` 是挂载时缓存，挂载久、
			// 条目晚到时沿用旧时刻会显示显著偏大的首帧剩余；250ms 间隔与其余行为不变。
			const hasDeadline = entries.some((entry) => entry.deadlineAt !== null);
			react.useEffect(() => {
				if (!hasDeadline) return undefined;
				setNow(Date.now());
				const timer = setInterval(() => setNow(Date.now()), 250);
				return () => clearInterval(timer);
			}, [hasDeadline]);

			// 待决交互登记（design §12.5）：有条目期间发布一个交互对象（sessionId 是投影键），
			// 条目清空即撤除；key 按会话限定——宿主以 key 做域内去重（重复即抛错），嵌入式
			// 会话视图与主视图并存时两会话的条目各自发布，key 必须不同。发布器缺失（旧宿主/
			// 直调测试）时静默降级——卡片照常渲染，只是停止快捷键抑制不生效。
			react.useEffect(() => {
				const publish = typeof props.publishPending === "function" ? props.publishPending : null;
				if (publish === null || sessionId.length === 0) return undefined;
				if (entries.length === 0) return undefined;
				const remove = publish({ kind: "dsh-approve-for-me-pending", key: `dsh-approve-for-me-pending:${sessionId}`, sessionId }, async () => {});
				return () => {
					remove?.();
				};
			}, [sessionId, entries.length > 0]);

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
				setErrorMap((map) => {
					let changed = false;
					const next = new Map();
					for (const [id, text] of map) {
						if (live.has(id)) next.set(id, text);
						else changed = true;
					}
					return changed ? next : map;
				});
			}, [entries]);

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
				if (typeof entry.approvalId !== "string" || entry.approvalId.length === 0) return;
				if (typeof props.rpcCall !== "function") return;
				setAnsweringKeys((keys) => new Set(keys).add(stateKey));
				setErrorMap((map) => {
					const next = new Map(map);
					next.delete(stateKey);
					return next;
				});
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/answerPending", { sessionId, approvalId: entry.approvalId, outcome }))
					.then((response) => {
						if (response?.ok === true) {
							// answered：兑现成功；no-pending：条目已由他路结算（迟到点击）——都不再可应答，
							// 卡片随下一次轮询消失（design §4.2 迟到结果不复活）。
							setAnsweredKeys((keys) => new Set(keys).add(stateKey));
						} else {
							// RPC 层失败：显示错误、按钮回到可重试（design §12.5 失败处理）。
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
				const callId = card?.dataset?.callId;
				const entry = entries.find((item) => item.callId === callId);
				if (entry === undefined) return;
				// 命中即消费（宿主面板同款次序：先占用按键，再作组合态与重复检查）。
				event.preventDefault();
				if (typeof event.stopPropagation === "function") event.stopPropagation();
				if (event.repeat === true || event.isComposing === true || event.keyCode === 229) return;
				answer(entry, event.key === "Enter" ? "allowed-once" : "rejected");
			};

			if (sessionId.length === 0 || !everRead || entries.length === 0) return null;

			/**
			 * 渲染单条卡片（纯渲染＋事件闭包，无钩子）。
			 * @param {object} entry - 待决条目。
			 * @returns {object} React 元素。
			 */
			const renderEntry = (entry) => {
				const stateKey = entryStateKey(entry);
				/** 可寻址的条目才渲染应答按钮（design §12.5 失败处理：无法寻址时不伪造可应答状态）。 */
				const addressable = typeof entry.approvalId === "string" && entry.approvalId.length > 0;
				const busy = answeringKeys.has(stateKey) || answeredKeys.has(stateKey);
				const expanded = expandedKeys.has(stateKey);
				const status = pendingStatusOf(t, entry);
				const countdown = pendingCountdownOf(t, entry, now);
				// 升权理由按页面语言解析（design §12.5 union）：解析出的空串（分支值为空）与
				// 理由缺席同观感——不渲染理由行，按「工具 {toolName} 请求越权执行」模板回落。
				const reasonText = resolveEscalationReason(props.resolveLocalized, entry.escalationReason);
				const reason =
					reasonText !== null && reasonText.length > 0
						? reasonText
						: typeof entry.toolName === "string" && entry.toolName.length > 0
							? t("dock.reasonFallback").replace("{toolName}", entry.toolName)
							: null;
			return jsxRuntime.jsxs("div", {
				className: "dsafm_dockcard",
				tabIndex: -1,
				// 键盘分派按 data-call-id 找回条目（dataset.callId 读取；React 写 data-call-id
				// 属性经 DOM 规范化后 dataset.callId 才能读到——写 data-callId 会变 data-callid）。
				"data-call-id": entry.callId,
				onKeyDown,
				children: [
					// 内容区（design §12.5）：标题／理由／命令／状态收进滚动区，超出只在区内滚动；
					// 按钮行留在卡片层、滚动区外，较矮视口下恒可达、不被滚动正文遮挡。
					jsxRuntime.jsxs("div", {
						className: "dsafm_dock_scroll",
						children: [
							jsxRuntime.jsx("div", { className: "dsafm_dock_title", children: t("dock.title") }),
							reason === null ? null : jsxRuntime.jsx("div", { className: "dsafm_dock_reason", children: reason }),
							typeof entry.command === "string" && entry.command.length > 0
								? jsxRuntime.jsxs("div", {
										className: "dsafm_dock_cmdwrap",
										children: [
											jsxRuntime.jsx("div", { className: "dsafm_dock_cmdlabel", children: t("dock.command") }),
											jsxRuntime.jsx("pre", {
												className: expanded ? "dsafm_dock_cmd dsafm_dock_cmd_open" : "dsafm_dock_cmd",
												children: entry.command,
											}),
										// 折叠态命令块上限 84px＝4 行×18px 行高（.dsafm_dock_cmd）。行数与折行
										// 长度都不超过它时省略展开键——常驻而点击无可见变化的键只是噪音；折叠块
										// 自身可滚动，阈值保守也不锁内容，真正放不下的长命令才出现「展开／收起」。
										entry.command.split("\n").length > 4 || entry.command.length > 240
											? jsxRuntime.jsx("button", {
												type: "button",
												className: "dsafm_button",
												onClick: () =>
													setExpandedKeys((keys) => {
														const next = new Set(keys);
														if (next.has(stateKey)) next.delete(stateKey);
														else next.add(stateKey);
														return next;
													}),
												children: expanded ? t("dock.collapse") : t("dock.expand"),
											})
											: null,
										],
									})
								: null,
							jsxRuntime.jsxs("span", {
								className: status.cls,
								children: [
									status.text,
									countdown === null ? null : jsxRuntime.jsx("span", { className: "dsafm_state_time", children: ` · ${countdown}` }),
								],
							}),
							// 常驻安全边界说明（design §7.4）：三态＋停止途径逐条渲染（材料状态未投影时只保留
							// 停止途径的保守说明），随状态行常驻可见。
						...pendingNoticeKeysOf(entry).map((key) => jsxRuntime.jsx("div", { className: "dsafm_dock_notice", children: t(key) }, key)),
						errorMap.has(stateKey) ? jsxRuntime.jsx("div", { className: "dsafm_dock_err", children: errorMap.get(stateKey) }) : null,
						],
					}),
					!addressable ? null : jsxRuntime.jsxs("div", {
						className: "dsafm_dock_actions",
						children: [
							jsxRuntime.jsx("button", {
								type: "button",
								className: "dsafm_dock_btn",
								disabled: busy,
								onClick: () => answer(entry, "rejected"),
								children: t("dock.reject"),
							}),
							jsxRuntime.jsx("button", {
								type: "button",
								className: "dsafm_dock_btn dsafm_dock_btn_allow",
								disabled: busy,
								onClick: () => answer(entry, "allowed-once"),
								children: t("dock.allowOnce"),
							}),
						],
					}),
				],
			}, entry.callId);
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
		 * 会话视图「审查记录」（design §8.5 呈现层第一落点）：本会话最近回读窗口内的自动审批记录（默认 200 条、随 ui.trace.maxRecords 可配置，更早记录或已按轮转规则删除）+ 单次详情 + 每轮耗时对照。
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
			// 该会话记录读取是否降级（读失败或末行撕裂）——列表可能不完整，必须可见、不伪装成「没有记录」
			const [readFailed, setReadFailed] = react.useState(false);
			// 会话内是否存在未持久化记录（写失败行暂存内存窗口）——重启即丢，必须可见；
			// 不宣称已持久化、不伪造历史（重启后状态与记录一并消失）。
			const [writeFailed, setWriteFailed] = react.useState(false);
			const [openId, setOpenId] = react.useState("");
			const [detail, setDetail] = react.useState(null);
			// 详情状态：loading 拉取中、missing 明确无记录、error 失败可重试、ready 已就绪；空串＝尚未展开。
			const [detailStatus, setDetailStatus] = react.useState("");
			// 重试计数：清详情键守卫并变化计数触发效果重拉。
			const [detailRetry, setDetailRetry] = react.useState(0);
			const [viewOff, setViewOff] = react.useState(false);
			// 会话键守卫：同一会话只做一次「重置 + 首拉」（效果对 sessionId 幂等，避免重渲染把已展开行冲掉）。
			const loadedRef = react.useRef("");
			// 详情键守卫：同一 (会话, reviewId) 只拉一次，关闭行时清空缓存；detailGenRef 记请求
			// 代次——键每次变化（关行／换行／换会话／重试）都递增，旧代的迟到响应按代次作废。
			const detailKeyRef = react.useRef("");
			const detailGenRef = react.useRef(0);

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
			 * 拉一次列表；失败保留旧列表并提示。
			 * @returns {void}
			 */
			const refresh = () => {
				if (typeof sessionId !== "string" || sessionId.length === 0) return;
				if (typeof props.rpcCall !== "function") return;
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/traceRecords", { sessionId }))
					.then((response) => {
						if (response?.ok !== true) {
							// 合法失败信封与 Promise 拒绝同观：提示失败、保留旧列表，不泄露信封内部细节。
							setError(t("view.loadFailed"));
							return;
						}
						setRecords(Array.isArray(response.value?.records) ? response.value.records : []);
						setReadFailed(response.value?.readFailed === true);
						setWriteFailed(response.value?.writeFailed === true);
						setError("");
					})
					.catch(() => setError(t("view.loadFailed")));
			};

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
				setReadFailed(false);
				setWriteFailed(false);
				setOpenId("");
				setDetail(null);
				setDetailStatus("");
				refresh();
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/getState", { sessionId }))
					.then((response) => {
						if (response?.ok === true && response.value?.trace?.ownView === false) setViewOff(true);
					})
					.catch(() => {});
				const poll = setInterval(refresh, 10000);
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
				const isCurrent = () => detailGenRef.current === generation;
				if (key === "" || typeof props.rpcCall !== "function") {
					setDetail(null);
					setDetailStatus("");
					return undefined;
				}
				setDetail(null);
				setDetailStatus("loading");
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/traceRecord", { sessionId, approvalId: openId }))
					.then((response) => {
						if (isCurrent() !== true) return; // 过期成功：详情已属新代次，不更新。
						if (response?.ok !== true) {
							// 失败信封：进错误态并给重试，不再停留「读取中」。
							setDetailStatus("error");
							return;
						}
						const record = response.value?.record ?? null;
						setDetail(record);
						setDetailStatus(record === null ? "missing" : "ready");
					})
					.catch(() => {
						if (isCurrent() !== true) return; // 过期错误同样不更新当前详情。
						setDetailStatus("error");
					});
				return undefined;
			}, [openId, sessionId, detailRetry]);
			// 重试：清详情键守卫＋计数变化触发效果重拉。
			const retryDetail = () => {
				detailKeyRef.current = "";
				setDetailRetry((value) => value + 1);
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

			const bar = jsxRuntime.jsxs("div", {
				className: "dsafm_review_bar",
				children: [
					jsxRuntime.jsx("span", {
						className: "dsafm_review_count",
						children: records === null
							? error === "" ? t("view.loading") : null
							: records.length === 1
								? t("view.count.one").replace("{n}", "1")
								: t("view.count").replace("{n}", String(records.length)),
					}),
					error === "" ? null : jsxRuntime.jsx("span", { className: "dsafm_hint dsafm_warn", children: error }),
					// 读取降级必须可见——「列表可能不完整」不是错误（数据仍在），用警示色而非错误文案。
					readFailed ? jsxRuntime.jsx("span", { className: "dsafm_review_degraded", children: t("view.readFailed") }) : null,
					// 未持久化横幅（写失败仍在内存窗口）：与读取降级同一提示位，点明重启后果、不宣称已持久化。
					writeFailed ? jsxRuntime.jsx("span", { className: "dsafm_review_degraded", children: t("view.writeFailed") }) : null,
					jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: refresh, children: t("view.refresh") }),
				],
			});
			// 保留范围说明（design §8.5.1）：列表条数行下方常驻，不因列表为空或读取降级消失。
			const retentionLine = jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.retention") });
			if (records === null) return jsxRuntime.jsxs("div", { className: "dsafm_review", children: [bar, retentionLine] });
			if (records.length === 0) {
				return jsxRuntime.jsxs("div", {
					className: "dsafm_review",
					children: [bar, retentionLine, jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.empty") })],
				});
			}

			/**
			 * 展开行的耗时等式（requirements §7.3）：`工具总计 X = 执行 Y + 审批 Z`；匹配不上或任何异常只显示 Z。
			 * @param {object} source - 详情记录（含 `humanWaitMs`，Z 才完整）。
			 * @returns {object} 等式元素。
			 */
			const equationOf = (source) => {
				const zMs = approvalMsOf(source);
				const zText = t("time.approvalOnly").replace("{z}", formatMillis(zMs));
				try {
					const xMs = trajectoryToolMs(trajectorySnapshot, source?.callId);
					if (xMs === null) throw new Error("no tool row");
					return jsxRuntime.jsx("div", {
						className: "dsafm_review_equation",
						children: t("time.total")
							.replace("{x}", formatMillis(xMs))
							.replace("{y}", formatMillis(Math.max(0, xMs - zMs)))
							.replace("{z}", formatMillis(zMs)),
					});
				} catch {
					return jsxRuntime.jsxs("div", {
						className: "dsafm_review_equation",
						children: [zText, jsxRuntime.jsx("span", { className: "dsafm_review_unmatched", children: ` · ${t("time.unmatched")}` })],
					});
				}
			};

			/**
			 * 详情的一段全文：缺段按分派出的 absent 键显示说明而不是空白；`truncated` 标注已截断。
			 * @param {string} titleKey - 段标题的字典键。
			 * @param {string} absentKey - 缺段说明的字典键（由 `absentKeyOf` 按 design §8.5.1 三级分派）。
			 * @param {unknown} value - 字段值（只有字符串算采到了）。
			 * @param {boolean} truncated - 记录级截断标记。
			 * @returns {object} 段元素。
			 */
			const sectionOf = (titleKey, absentKey, value, truncated) => {
				const present = typeof value === "string";
				return jsxRuntime.jsxs("div", {
					children: [
						jsxRuntime.jsxs("div", {
							className: "dsafm_review_section",
							children: [
								t(titleKey),
								present && truncated === true ? jsxRuntime.jsx("span", { className: "dsafm_tag", children: t("detail.truncated") }) : null,
							],
						}),
						present
							? jsxRuntime.jsx("div", { className: "dsafm_review_text", children: value })
							: jsxRuntime.jsx("div", { className: "dsafm_review_absent", children: t(absentKey) }),
					],
				});
			};

			// 旧在后 → 新在前展示。
			const rows = [...records].reverse().map((record) => {
				const open = record.approvalId === openId;
				// 双标注方向谓词（design §8.5.1）：allow 系（allow/allowed-once）与 deny 系（deny/rejected）同向；
				// decision=error、最终 cancelled 或两值方向相反 → 并列；decision 缺失不渲染次级标注。
				const hasOutcome = typeof record.outcome === "string" && record.outcome.length > 0;
				const hasDecision = typeof record.decision === "string" && record.decision.length > 0;
				const outcomeDir = hasOutcome ? directionOf(record.outcome) : undefined;
				const decisionDir = hasDecision ? directionOf(record.decision) : undefined;
				const decisionKey = decisionKeyOf(record.decision);
				const outcomeKey = decisionKeyOf(record.outcome);
				// 主位：有最终审批结果 →「最终审批：{v}」；旧格式行（outcome 缺失）→「模型结论：{v}」；
				// 两者都缺原样展示（不猜）。色阶跟随主位值。
				const primaryValue = hasOutcome ? record.outcome : record.decision;
				const primaryKey = decisionKeyOf(primaryValue);
				const primaryText = hasOutcome
					? t("list.outcome").replace("{v}", outcomeKey === null ? String(record.outcome) : t(outcomeKey))
					: hasDecision
						? t("list.decision").replace("{v}", decisionKey === null ? String(record.decision) : t(decisionKey))
						: String(primaryValue ?? "-");
				const decisionClass =
					primaryKey === "decision.allow" || primaryKey === "decision.allowed-once"
						? "dsafm_review_decision dsafm_review_decision_allow"
						: primaryKey === "decision.deny" || primaryKey === "decision.rejected" || primaryKey === "decision.error"
							? "dsafm_review_decision dsafm_review_decision_deny"
							: "dsafm_review_decision";
				const truncated = detail?.truncated === true;
				// prompt、input、output 任一字段为字符串即证实 capture=full（design §8.5.1 分派链第二级的依据）。
				const fullTextPresent =
					typeof detail?.prompt === "string" || typeof detail?.input === "string" || typeof detail?.output === "string";
				// 第二级反证依据（design §8.5.1）：degraded 多值拆分与 multiEnumText 同口径（逗号与 +
				// 分隔），token 属上下文采集异常标记（transcript-read-failed／transcript-truncated／
				// 既有记录的 transcript）即证实采集环节异常，evidence 缺失不归「未取上下文」；tools 缺失时无法反证「未调用」。
				const degradedHasTranscriptIssue =
					typeof detail?.degraded === "string" &&
					detail.degraded.split(/[,+]/u).some((token) => ["transcript-read-failed", "transcript-truncated", "transcript"].includes(token));
				const toolsCount = typeof detail?.tools === "number" ? detail.tools : undefined;
				// 记录级 capture 生效标记（design §8.2/§8.5.1）：写入时的全文采集档，旧记录缺失＝无法确认。
				const captureOfDetail = typeof detail?.capture === "string" ? detail.capture : undefined;
				/**
				 * 缺段说明的三级分派（design §8.5.1）：①读取失败在场 → 一律「本次未记录此项」；
				 * ②全文采集证实（prompt/input/output 任一字段为字符串）先查反证——evidence 缺且 degraded 含上下文采集异常
				 * 标记（读取失败或截断，具体原因由 degraded 段承载）、probes 缺且 tools 大于 0 或缺失
				 * （计数证伪「未调用」）时走「本次未记录此项」；无反证时 evidence→未取上下文、
				 * probes 缺且 tools 在场为 0→未调用取证工具、reasoning→模型未提供、output 缺且结算为
				 * 故障类（decision=error）→模型未提供、其余→「本次未记录此项」；
				 * ③prompt/input/output 均非字符串：以记录级 capture 标记为唯一可靠依据——审查已执行（decision 在场）
				 * 且 capture 为 summary/off（写入时确实未开启全文采集）时 prompt/input/output/reasoning
				 * 显示「未开启全文采集」；capture=full 但这三个字段均缺失（模型不可用早退、提示构建抛错，
				 * 全文未形成）与 capture 缺失（旧记录，无法确认）走「本次未记录此项」；审查未执行
				 * （decision 缺失）的全部缺段同样走「本次未记录此项」。
				 * @param {string} segment - 段名（reason/evidence/probes/prompt/input/reasoning/output）。
				 * @returns {string} absent 字典键。
				 */
				const absentKeyOf = (segment) => {
					if (readFailed) return "absent.unknown";
					if (fullTextPresent) {
						if (segment === "evidence") return degradedHasTranscriptIssue ? "absent.unknown" : "absent.noContext";
						if (segment === "probes") return toolsCount === 0 ? "absent.noProbes" : "absent.unknown";
						if (segment === "reasoning") return "absent.modelNotProvided";
						if (segment === "output" && record.decision === "error") return "absent.modelNotProvided";
						return "absent.unknown";
					}
					if ((segment === "prompt" || segment === "input" || segment === "output" || segment === "reasoning") && hasDecision) {
						// 记录级 capture 标记（design §8.5.1）是「未开启全文采集」的唯一可靠依据：
						// 从全文缺失反推配置会把 full 早退/抛错与旧记录误报为未开启，故仅 summary/off 判定。
						return captureOfDetail === "summary" || captureOfDetail === "off" ? "absent.notFullCapture" : "absent.unknown";
					}
					return "absent.unknown";
				};
				/**
				 * 枚举字段的文案（design §8.5.1 探测式取词）：键在字典则取，不在则用 `enum.unknown` 按
				 * 原值展示——强制语言档缺键会抛错使整条视图失败，先经 try/catch 探测，缺键不得外抛。
				 * @param {string} prefix - 字典键前缀（如 `layer`）。
				 * @param {unknown} value - 字段值。
				 * @returns {string | null} 文案。
				 */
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
					return text ?? t("enum.unknown").replace("{v}", value);
				};
				/**
				 * 多值枚举串（design §8.5.1）：存储为逗号连接（与 inject-fail 组合用 `+` 连接），
				 * 逐项按探测式取词后以顿号连接；`entry:<事件类型>` 是前缀族，不逐事件类型落键，
				 * 按前缀映射为「单条证据截断」并保留完整原值。
				 * @param {string} prefix - 字典键前缀（`fieldsDefaulted` / `degraded`）。
				 * @param {unknown} value - 字段值。
				 * @returns {string | null} 文案。
				 */
				const multiEnumText = (prefix, value) => {
					if (typeof value !== "string" || value.length === 0) return null;
					const parts = value
						.split(/[,+]/u)
						.filter((item) => item.length > 0)
						.map((item) => {
						if (item.startsWith("entry:")) return t("degraded.entry").replace("entry:…", item);
						// `trusted-entry:<事件类型>` 同为前缀族：按前缀取词并保留完整原值。
						if (item.startsWith("trusted-entry:")) return t("degraded.trusted-entry").replace("trusted-entry:…", item);
						// `pending-entry:<事件类型>`（待处理输入单条截断，§3.2.2 queue 行）同为前缀族。
						if (item.startsWith("pending-entry:")) return t("degraded.pending-entry").replace("pending-entry:…", item);
						// `budget-exhausted:<账本项>`（§3.6/§8.2 各资源耗尽项）同为前缀族：项名照原值保留。
						if (item.startsWith("budget-exhausted:")) {
							return t("degraded.budget-exhausted").replace("{item}", item.slice("budget-exhausted:".length));
						}
						return enumText(prefix, item);
					});
					// 并列连接随界面语言（design §7.5）：判定源取经枚举映射后的字典值拼接。
					return parts.join(/[\u3400-\u9fff]/u.test(parts.join("")) ? "、" : ", ");
				};
				/**
				 * 历史补取结果行（design §8.5.1）：记录里的结构串「结局；数值段…；omitted=…」——
				 * 结局枚举按语言映射（含义加原值），数值段照原文保留，省略段三态：无省略／数值与
				 * seq 界限／范围未知。
				 * @param {string} value - `backfill` 结构串。
				 * @returns {string | null} 文案。
				 */
				const backfillText = (value) => {
					if (typeof value !== "string" || value.length === 0) return null;
					const segments = value.split(";");
					const outcome = enumText("backfill", segments[0]);
					const rest = segments.slice(1).map((segment) => {
						if (segment === "omitted=none") return t("backfill.omittedNone");
						if (segment === "omitted=unknown") return t("backfill.rangeUnknown");
						const ranged = /^omitted=seq (\d+-\d+)$/u.exec(segment);
						if (ranged) return t("backfill.rangeKnown").replace("{range}", ranged[1]);
						return segment;
					});
					return [outcome, ...rest].join(/[\u3400-\u9fff]/u.test(outcome) ? "；" : "; ");
				};
				/**
				 * 记录视图的理由行（design §7.4.1）：判定次序固定，先排除、再归类。
				 *
				 * 排除项按原文显示——降级标记含 `superseded`、`decision='deny'` 的模型理由、
				 * `source` 为 rule/hard/human 的说明、装配超时与装配环节计时回调抛错（`source=timeout`
				 * 且 `stage=assembly`；`stage` 只在详情里）。其余行先剥固定前缀再按清单归类；已知通道
				 * 故障但未命中清单的套「其他通道故障」，非通道故障一律按原文显示（含理由被裁剪的情形）。
				 * @param {object} record - 合并后的记录行（列表字段，不含 stage）。
				 * @param {{reason?: string, degraded?: string, stage?: string} | undefined} detail - 详情补充字段。
				 * @returns {string | null | undefined} 理由文案；段缺失时返回原值交由缺段说明处理。
				 */
				const recordReasonText = (record, detail) => {
					const raw = detail?.reason;
					if (raw === REASON_DEFAULTED) return t("view.reasonDefaulted");
					if (typeof raw !== "string" || raw.length === 0) return raw;
					const degraded = typeof detail?.degraded === "string" ? detail.degraded.split(/[,+]/u) : [];
					const excluded =
						degraded.includes("superseded") ||
						record.decision === "deny" ||
						record.source === "rule" ||
						record.source === "hard" ||
						record.source === "human" ||
						(record.source === "timeout" && detail?.stage === "assembly");
					if (excluded) return raw;
					const channelFailure =
						record.decision === "error" || record.source === "error" || raw.startsWith("审查未执行：") || raw.startsWith("review not run: ");
					if (!channelFailure) return raw;
					return displayClassText(t, displayClassOf(raw));
				};
				// 详情元信息段：只列在场字段（design §8.4「取不到明确缺失」——缺失段不显示假占位）。
				const metaParts = [];
				const metaOf = (titleKey, value, formatter) => {
					if (value === undefined || value === null || value === "") return;
					// 标题—取值冒号随标题语言（design §7.5）：标题片段恒经字典本地化，中文标题接全角冒号。
					const colon = /[\u3400-\u9fff]/u.test(t(titleKey)) ? "：" : ": ";
					if (formatter !== undefined) {
						const text = formatter(value);
						if (text === null) return;
						metaParts.push(`${t(titleKey)}${colon}${text}`);
						return;
					}
					metaParts.push(`${t(titleKey)}${colon}${String(value)}`);
				};
				// 旧格式详情（有模型结论、无最终结果）按 design §8.5 同样说明结果缺失——outcome 缺失
				// 且 decision 在场时显式标注，不静默跳过；其余字段仍按 §8.4「取不到明确缺失」不设假占位。
				if ((record.outcome === undefined || record.outcome === null || record.outcome === "") && typeof record.decision === "string" && record.decision.length > 0) {
					// 与 metaOf 同口径：冒号随「detail.outcome」标题片段的语言（design §7.5）。
					metaParts.push(`${t("detail.outcome")}${/[\u3400-\u9fff]/u.test(t("detail.outcome")) ? "：" : ": "}${t("view.noOutcome")}`);
				} else {
					metaOf("detail.outcome", record.outcome, (value) => (decisionKeyOf(value) === null ? String(value) : t(decisionKeyOf(value))));
				}
				metaOf("detail.decision", record.decision, (value) => (decisionKey === null ? String(value) : t(decisionKey)));
				metaOf("detail.source", record.source, (value) => enumText("source", value));
				metaOf("detail.stage", detail?.stage, (value) => enumText("stage", value));
				metaOf("detail.origin", record.origin, (value) => enumText("origin", value));
				metaOf("detail.escalation", record.escalation);
				metaOf("detail.preset", detail?.preset);
				metaOf("detail.model", record.model);
				metaOf("detail.effort", record.effort);
				metaOf("detail.layer", detail?.layer, (value) => enumText("layer", value));
				metaOf("detail.attempts", detail?.attempts);
				// 取证工具调用计数行（design §8.5.1）：0 正常显示；作为 probes 摘要缺失时的反证依据，
				// 计数与摘要的矛盾对用户可见。
				metaOf("detail.tools", detail?.tools);
				metaOf("detail.tokens", detail?.tokens);
				metaOf("detail.risk", record.risk);
				metaOf("detail.auth", record.auth);
				// 可复盘最小集（design §8.2；requirements §7.1/§9）：落盘的结构化计数与枚举在
				// 详情行直接摘要呈现；资格四值、依据形态、登记方与预算计量项按含义优先显示，
				// 括号保留协议枚举原码，未知值保留原串并声明含义未知（不改协议与记录字段）。
				const probedText = (key) => {
					try {
						const candidate = t(key);
						return candidate === key ? null : candidate;
					} catch {
						// 强制语言档缺键：按含义未知展示，不中断视图。
						return null;
					}
				};
				const knownEnumText = (prefix, value) => probedText(`${prefix}.${value}`);
				const unknownEnumText = (value) => t("enum.unknown").replace("{v}", String(value));
				const budgetItemLabel = (item, count) => {
					const text = knownEnumText("budgetItem", item);
					return text === null ? unknownEnumText(`${String(item)}=${String(count)}`) : text.replace("{n}", String(count));
				};
				const budgetItemName = (item) => {
					const text = knownEnumText("budgetItem", item);
					if (text === null) return null;
					// 名称段＝模板截到 {n} 占位前并剥去数值分隔（全角＝用转义写法，源码不落全角字面量）。
					const at = text.indexOf("{n}");
					return at === -1 ? text : text.slice(0, at).replace(/\s*[\uFF1D=]\s*$/u, "");
				};
				const authorizationModeText = (mode) => {
					if (mode === null || typeof mode !== "object") return null;
					return t(mode.allowCrossTurn === true ? "authzMode.crossOn" : "authzMode.crossOff").replace(
						"{name}",
						typeof mode.name === "string" ? mode.name : "",
					);
				};
				const evidenceSourcesText = (sources) => {
					if (sources === null || typeof sources !== "object") return null;
					const parts = [
						Number.isFinite(sources.currentTurn)
							? t("evidenceSources.currentTurn").replace("{n}", String(sources.currentTurn))
							: t("evidenceSources.noTurn"),
					];
					if (sources.eligibility !== null && typeof sources.eligibility === "object") {
						const known = ["current-turn", "cross-turn-enabled", "history-only", "unverified"];
						const counted = (value) => Number.isFinite(sources.eligibility[value]) && sources.eligibility[value] > 0;
						const entries = [
							...known.filter(counted),
							...Object.keys(sources.eligibility).filter((value) => !known.includes(value) && counted(value)),
						];
						for (const value of entries) {
							const count = sources.eligibility[value];
							parts.push(
								known.includes(value)
									? (knownEnumText("eligibility", value) ?? unknownEnumText(value)).replace("{n}", String(count))
									: unknownEnumText(`${value}×${count}`),
							);
						}
					}
					if (sources.trustedDisabled === true) parts.push(t("evidenceSources.trustedDisabled"));
					if (sources.historyEnabled === true) {
						const onText = t("evidenceSources.historyOn")
							.replace("{scopes}", String(Number.isFinite(sources.historyScopes) ? sources.historyScopes : 0))
							.replace("{chain}", String(Number.isFinite(sources.historyChain) ? sources.historyChain : 0));
						parts.push(
							sources.insufficient !== null && typeof sources.insufficient === "object"
								? `${onText} ${t("evidenceSources.insufficient").replace("{at}", typeof sources.insufficient.at === "string" ? sources.insufficient.at : "")}`
								: onText,
						);
					} else {
						parts.push(t("evidenceSources.historyOff"));
					}
					return parts.join(" · ");
				};
				const authorizationBasisText = (basis) => {
					if (basis === null || typeof basis !== "object") return null;
					if (basis.status === "ok") {
						const head = [basis.basis, basis.effect]
							.filter((part) => typeof part === "string" && part.length > 0)
							.map((part) => {
								const mapped = knownEnumText("authzBasis.basis", part) ?? knownEnumText("authzBasis.effect", part);
								return mapped ?? unknownEnumText(part);
							});
						const parts = [head.length > 0 ? head.join(" · ") : basis.status];
						if (Number.isFinite(basis.refs)) {
						// refs 双形态（design §8.2）：新记录为绑定数组（条目在「引用身份绑定」段展开），
						// 旧记录只存计数——按旧形态说明，不冒充绑定清单；被防御上限裁剪的部分如实计数。
						parts.push(t("authzBasis.refsLegacy").replace("{n}", String(basis.refs)));
					} else if (Array.isArray(basis.refs)) {
						parts.push(t("authzBasis.refsBindings").replace("{n}", String(basis.refs.length)));
					}
					if (Number.isFinite(basis.refsOmitted)) {
						parts.push(t("authzBasis.refsOmitted").replace("{n}", String(basis.refsOmitted)));
					}
						if (typeof basis.registeredBy === "string" && basis.registeredBy.length > 0) {
							parts.push(
								knownEnumText("authzBasis.registeredBy", basis.registeredBy)
									?? unknownEnumText(t("authzBasis.registeredBy").replace("{v}", basis.registeredBy)),
							);
						}
						return parts.join(" · ");
					}
					return typeof basis.reason === "string" && basis.reason.length > 0
						? t("authzBasis.missing").replace("{v}", basis.reason)
						: String(basis.status);
				};
				const budgetUsageText = (usage) => {
					if (usage === null || typeof usage !== "object") return null;
					const parts = [];
					const used = Object.entries(usage.used ?? {}).filter(([, count]) => Number.isFinite(count));
					if (used.length > 0) {
						parts.push(
							used.map(([item, count]) => budgetItemLabel(item, count)).join(","),
						);
					}
					if (Array.isArray(usage.exceeded) && usage.exceeded.length > 0) {
						// 并列连接随界面语言（design §7.5，与 multiEnumText 同口径）。
						const labels = usage.exceeded.map((item) => budgetItemName(item) ?? unknownEnumText(String(item)));
						parts.push(t("budgetUsage.exceeded").replace("{items}", labels.join(/[\u3400-\u9fff]/u.test(labels.join("")) ? "、" : ", ")));
					}
					if (typeof usage.unfinishedReason === "string" && usage.unfinishedReason.length > 0) {
						parts.push(t("budgetUsage.unfinished").replace("{v}", usage.unfinishedReason));
					}
					return parts.length > 0 ? parts.join(" · ") : null;
				};
				metaOf("detail.authorizationMode", detail?.authorizationMode, authorizationModeText);
				// —— §8.2 结构化投影的行级格式片段（引用身份绑定／取证查询／覆盖／材料范围／结算检查）——
				// 协议值（ref token、seq、会话 id、版本串、稳定码、事件类别）按原文呈现，枚举含义经
				// knownEnumText 本地化（括号保留原码），未知枚举声明含义未知；多值并列连接随界面语言。
				const projectionJoin = (items) => items.join(/[\u3400-\u9fff]/u.test(items.join("")) ? "、" : ", ");
				const rangeListText = (ranges) => projectionJoin((Array.isArray(ranges) ? ranges : []).map((range) => {
					if (range === null || typeof range !== "object" || Number.isFinite(range?.start) !== true) return "-";
					return Number.isFinite(range.end)
						? t("coverage.range").replace("{start}", String(range.start)).replace("{end}", String(range.end))
						: t("coverage.rangeOpen").replace("{start}", String(range.start));
				}));
				/** 单条引用身份绑定：锚点、scope 身份、证据版本、seq 与类别、轮次与派出轮、资格、识别、
				 * 哈希或缺席、送达与总字节、片段、指定关联各占一段；excerpt 另起一行。 */
				const bindingLinesText = (binding) => {
					if (binding === null || typeof binding !== "object") return "-";
					const parts = [];
					const isSeqRef = binding.ref === null || binding.ref === undefined;
					parts.push(isSeqRef
						? t("binding.seqRef").replace("{n}", String(Number.isFinite(binding.seq) ? binding.seq : "-"))
						: t("binding.ref").replace("{v}", String(binding.ref)));
					const origin = typeof binding.origin === "string" && binding.origin.length > 0 ? binding.origin : "unknown";
					parts.push(knownEnumText("binding.origin", origin) ?? unknownEnumText(origin));
					parts.push(typeof binding.session === "string" && binding.session.length > 0
						? t("binding.session").replace("{v}", binding.session)
						: t("binding.sessionUnknown"));
					parts.push(typeof binding.evidenceVersion === "string" && binding.evidenceVersion.length > 0
						? t("binding.version").replace("{v}", binding.evidenceVersion)
						: t("binding.versionUnknown"));
					if (isSeqRef !== true && Number.isFinite(binding.seq)) parts.push(`seq ${String(binding.seq)}`);
					if (Number.isFinite(binding.inputIndex)) {
						parts.push(t("binding.inputIndex").replace("{n}", String(binding.inputIndex)));
					}
					if (typeof binding.kind === "string" && binding.kind.length > 0) parts.push(binding.kind);
					parts.push(Number.isFinite(binding.turn)
						? t("binding.turn").replace("{n}", String(binding.turn))
						: t("binding.turnUnknown"));
					if (isSeqRef !== true && Number.isFinite(binding.provenTurn)) {
						parts.push(t("binding.provenTurn").replace("{n}", String(binding.provenTurn)));
					}
					const eligibility = typeof binding.eligibility === "string" && binding.eligibility.length > 0 ? binding.eligibility : "unverified";
					parts.push(knownEnumText("binding.eligibility", eligibility) ?? unknownEnumText(eligibility));
					if (isSeqRef !== true) parts.push(binding.sourceVerified === true ? t("binding.sourceVerified") : t("binding.sourceUnverified"));
					if (typeof binding.hash === "string" && binding.hash.length > 0) {
						parts.push(t("binding.hash").replace("{v}", binding.hash));
					} else {
						parts.push(t("binding.hashUnavailable"));
					}
					if (isSeqRef !== true && Array.isArray(binding.delivered) && binding.delivered.length > 0) {
						parts.push(t("binding.delivered").replace("{v}", rangeListText(binding.delivered)));
					}
					if (isSeqRef !== true && Number.isFinite(binding.totalBytes)) {
						parts.push(t("binding.totalBytes").replace("{n}", String(binding.totalBytes)));
					}
					if (isSeqRef) parts.push(binding.deliveredComplete === true ? t("binding.deliveredComplete") : t("binding.deliveredIncomplete"));
					// 片段定位（§8.2）：ref 与 seq 的指令片段引用都携带 segment／originPath
				//（seq 转写随片段投影接入；旧 seq 记录缺字段不显示）。
				if (Number.isFinite(binding.segment)) {
						parts.push(t("binding.segment")
							.replace("{n}", String(binding.segment))
							.replace("{path}", typeof binding.originPath === "string" && binding.originPath.length > 0 ? binding.originPath : "-"));
					}
					// 指定关联（design §8.2 anchoredBy）：对象或数组（一引用锚定多 token 时逐 token
					// 各成关联记录）；缺 anchoredBy 的旧记录按 model 兼容解释（与落盘口径一致）。
					const designatedItems = Array.isArray(binding.designated)
						? binding.designated
						: binding.designated !== null && typeof binding.designated === "object" ? [binding.designated] : [];
					for (const item of designatedItems) {
						if (item === null || typeof item !== "object") continue;
						parts.push(t("binding.designated")
							.replace("{local}", typeof item.localRef === "string" ? item.localRef : "-")
							.replace("{parent}", typeof item.parentRef === "string" ? item.parentRef : "-")
							.replace("{source}", t(item.anchoredBy === "program" ? "binding.designated.program" : "binding.designated.model")));
					}
					if (binding.unresolved === true) parts.push(t("binding.unresolved"));
					const lines = [parts.join(" · ")];
					if (typeof binding.excerpt === "string" && binding.excerpt.length > 0) {
						lines.push(`  ${t("binding.excerpt").replace("{v}", binding.excerpt)}${binding.excerptTruncated === true ? t("binding.excerptTruncated") : ""}`);
					}
					// 授权引文（design §4.6）：摘记行内附核对结果码（枚举含义随界面语言、原码保留）；
					// 新格式记录无 quote 字段按「未保存、原因未知」说明，不据缺席断言记录版本、
					// 不冒充未核对（design §7.4.1）。
					if (typeof binding.quote === "string" && binding.quote.length > 0) {
						const check = typeof binding.quoteCheck === "string" && binding.quoteCheck.length > 0
							? knownEnumText("binding.quoteCheck", binding.quoteCheck) ?? unknownEnumText(binding.quoteCheck)
							: "";
						lines.push(`  ${t("binding.quote").replace("{v}", binding.quote)}${binding.quoteTruncated === true ? t("binding.excerptTruncated") : ""}${check.length > 0 ? ` · ${check}` : ""}`);
					} else {
						lines.push(`  ${t("binding.quoteUnrecorded")}`);
					}
					return lines.join("\n");
				};
				const bindingsSectionText = (basis) => {
					if (basis === null || typeof basis !== "object" || Array.isArray(basis.refs) !== true) return null;
					if (basis.refs.length === 0) return null;
					return basis.refs.map(bindingLinesText).join("\n");
				};
				/** 取证查询条目：工具名＋协议状态＋查询词（记录侧已脱敏并按固定字节界截断）＋游标与稳定码。 */
				const evidenceQueriesText = (queries) => {
					if (Array.isArray(queries) !== true) return null;
					if (queries.length === 0) return t("queries.none");
					return queries.map((query) => {
						if (query === null || typeof query !== "object") return "-";
						const parts = [];
						const status = typeof query.status === "string" && query.status.length > 0 ? query.status : "unknown";
						const toolText = typeof query.tool === "string" && query.tool.length > 0 ? query.tool : "-";
						const statusText = knownEnumText("query.status", status) ?? unknownEnumText(status);
						// 冒号随状态词语言（design §7.5）：中文全角、英文半角加空格。
						parts.push(`${toolText}${/[\u3400-\u9fff]/u.test(statusText) ? "：" : ": "}${statusText}`);
						if (typeof query.query === "string" && query.query.length > 0) parts.push(t("query.query").replace("{v}", query.query));
						if (query.queryTruncated === true) parts.push(t("binding.excerptTruncated").trim());
						if (query.cursorOpen === true) parts.push(t("query.cursorOpen"));
						if (typeof query.code === "string" && query.code.length > 0) parts.push(t("query.code").replace("{v}", query.code));
						// 跳过计数（docs/issues.md 部分查询记录项）：脱敏跳过总数与分族计数
						//（闭集 large/unverified/redaction/long，协议码不本地化）都随条目呈现——
						// 旧记录无分族不回填，只是不显示该段。
						if (typeof query.redactionSkipped === "number" && query.redactionSkipped > 0) {
							parts.push(t("query.redactionSkipped").replace("{v}", String(query.redactionSkipped)));
						}
						const skipFamilies = Array.isArray(query.skips) !== true && query.skips !== null && typeof query.skips === "object"
							? Object.entries(query.skips)
								.filter(([, count]) => typeof count === "number" && count > 0)
								.map(([family, count]) => `${family}:${count}`)
								.join(",")
							: "";
						if (skipFamilies.length > 0) parts.push(t("query.skips").replace("{v}", skipFamilies));
						return parts.join(" · ");
					}).join("\n");
				};
				/** 查询覆盖：按 scope 的扫描并集与到达标记（未查如实标未查、区间开尾如实），末行附被引事件完整性。 */
				const coverageText = (coverage) => {
					if (coverage === null || typeof coverage !== "object" || Array.isArray(coverage.scopes) !== true) return null;
					const lines = coverage.scopes.map((scope) => {
						if (scope === null || typeof scope !== "object") return "-";
						const origin = typeof scope.origin === "string" && scope.origin.length > 0 ? scope.origin : "unknown";
						// 来源种类与引用绑定同源解释（含四种已知委派边形态）；未知回退只用于真正未登记的来源。
						const originText = knownEnumText("binding.origin", origin) ?? unknownEnumText(origin);
						const head = (typeof scope.session === "string" && scope.session.length > 0
							? t("coverage.scopeHead")
							: t("coverage.scopeUnknownSession")
						).replace("{origin}", originText).replace("{session}", typeof scope.session === "string" ? scope.session : "-");
						const parts = [head];
						const queried = scope.scanned !== null && scope.scanned !== undefined || (scope.unscanned !== null && scope.unscanned !== undefined);
						if (queried !== true) {
							parts.push(t("coverage.notQueried"));
						} else {
							if (Array.isArray(scope.scanned) && scope.scanned.length > 0) parts.push(t("coverage.scanned").replace("{v}", rangeListText(scope.scanned)));
							if (Array.isArray(scope.unscanned)) {
								if (scope.unscanned.length > 0) parts.push(t("coverage.unscanned").replace("{v}", rangeListText(scope.unscanned)));
							} else {
								parts.push(t("coverage.unscanned").replace("{v}", "?"));
							}
						}
						if (scope.reachedStart === true) parts.push(t("coverage.reachedStart"));
						if (scope.reachedEnd === true) parts.push(t("coverage.reachedEnd"));
						if (typeof scope.reason === "string" && scope.reason.length > 0) parts.push(scope.reason);
						return parts.join(" · ");
					});
					if (Array.isArray(coverage.citations) && coverage.citations.length > 0) {
						// 全称汇总只信记录明确携带的 citationsComplete:true（投影仅在引用绑定未被防御
						// 上限裁剪时落该字段）；字段缺席＝未汇总/未知——可见子集全完整不是全称结论，
						// 也不表述为失败。refsOmitted 在场时如实附注省略数量。
						const bad = coverage.citations.filter((citation) => citation?.complete !== true).length;
						if (coverage.citationsComplete === true && bad === 0) {
							lines.push(t("coverage.citationsComplete"));
						} else {
							lines.push(bad === 0
								? t("coverage.citationsUnsummarized").replace("{n}", String(coverage.citations.length))
								: t("coverage.citationsIncomplete").replace("{bad}", String(bad)).replace("{n}", String(coverage.citations.length)));
							if (bad === 0 && Number.isFinite(coverage.refsOmitted) && coverage.refsOmitted > 0) {
								lines.push(t("coverage.citationsOmitted").replace("{n}", String(coverage.refsOmitted)));
							}
						}
					}
					return lines.length > 0 ? lines.join("\n") : null;
				};
				/** 材料范围：覆盖结论＋封存时刻＋逐来源有界摘要＋委派链与待处理输入摘要。 */
				const materialScopeText = (ms) => {
					if (ms === null || typeof ms !== "object") return null;
					const head = knownEnumText("ms.coverage", typeof ms.coverage === "string" && ms.coverage.length > 0 ? ms.coverage : "unknown") ?? unknownEnumText(String(ms.coverage ?? "-"));
					const parts = [head];
					if (Number.isFinite(ms.sealedAt)) parts.push(t("ms.sealedAt").replace("{v}", formatClock(ms.sealedAt)));
					if (typeof ms.reason === "string" && ms.reason.length > 0) parts.push(ms.reason);
					const lines = [parts.join(" · ")];
					for (const source of Array.isArray(ms.sources) ? ms.sources : []) {
						if (source === null || typeof source !== "object") continue;
						const origin = typeof source.origin === "string" && source.origin.length > 0 ? source.origin : "unknown";
						const line = t("ms.sourceLine")
							.replace("{order}", String(Number.isFinite(source.sealOrder) ? source.sealOrder : "-"))
							// 来源种类与引用绑定、查询覆盖同源解释；未知回退只用于真正未登记的来源。
							.replace("{origin}", knownEnumText("binding.origin", origin) ?? unknownEnumText(origin))
							.replace("{session}", typeof source.sessionId === "string" && source.sessionId.length > 0 ? source.sessionId : "-")
							.replace("{events}", String(Number.isFinite(source.capturedEvents) ? source.capturedEvents : "-"))
							.replace("{ver}", typeof source.evidenceVersion === "string" && source.evidenceVersion.length > 0 ? source.evidenceVersion : "-");
						const tail = [
							source.coverage === "complete" ? "" : t("ms.sourceCoverageUnavailable"),
							source.retention === "kept" ? t("ms.retentionKept") : t("ms.retentionUnavailable"),
							typeof source.note === "string" && source.note.length > 0 ? t("ms.note").replace("{v}", source.note) : "",
						].filter((part) => part.length > 0);
						lines.push(`  ${line}${tail.length > 0 ? ` ${tail.join(" ")}` : ""}`);
					}
					if (Number.isFinite(ms.chain)) lines.push(t("ms.chain").replace("{n}", String(ms.chain)));
					if (ms.insufficient !== null && typeof ms.insufficient === "object") {
						lines.push(t("ms.insufficient").replace("{at}", typeof ms.insufficient.at === "string" ? ms.insufficient.at : "-"));
					}
					if (typeof ms.pendingDigest === "string" && ms.pendingDigest.length > 0) lines.push(t("ms.pendingDigest").replace("{v}", ms.pendingDigest));
					if (ms.pendingUnavailable === true) lines.push(t("ms.pendingUnavailable"));
					return lines.join("\n");
				};
				/** 结算检查（design §4.5 五步＋designated 再核衔接）：紧凑单行进元信息段。 */
				const settlementChecksText = (checks) => {
					if (checks === null || typeof checks !== "object") return null;
					// 再核失败原因稳定码闭集（lib/readonly-tools.js 再核面＋lib/authorization-basis.js
					// 结算点包装）：闭集外不冒充可解——显示含义未知并保留原值。
					const designatedReasonCodes = new Set(["ok", "token-missing", "superseded", "recheck-unavailable", "recheck-failed", "unavailable", "identity-changed", "generation-changed", "root-changed", "fence-rejected", "limit", "budget", "budget-exceeded"]);
					// 拼接标点随界面语言（design §7.5）：以步骤名的语言档探测——中文全角、英文半角。
					const zh = /[\u3400-\u9fff]/u.test(t("check.basis"));
					const colon = zh ? "：" : ": ";
					const paren = (inner) => (zh ? `（${inner}）` : ` (${inner})`);
					const stepText = (name, passed, suffix = "") => `${t(name)}${colon}${passed === true ? t("check.passed") : t("check.failed")}${suffix}`;
					const reasonText = (prefix, raw) => knownEnumText(prefix, typeof raw === "string" ? raw : "") ?? String(raw ?? "-");
					const parts = [
						stepText("check.basis", checks.basis?.passed === true, checks.basis?.passed === true
							? ""
							: paren(reasonText("check.basis.reason", checks.basis?.reason))),
						stepText("check.budget", checks.budget?.passed === true, Array.isArray(checks.budget?.items) && checks.budget.items.length > 0
							? t("check.budget.items").replace("{items}", checks.budget.items.join(","))
							: ""),
						stepText("check.cancel", checks.cancel?.passed === true),
						stepText("check.identity", checks.identity?.passed === true),
						stepText("check.fixedVersion", checks.fixedVersion?.passed === true, checks.fixedVersion?.passed === true
							? ""
							: paren(reasonText("check.fixedVersion.reason", checks.fixedVersion?.reason))),
					];
					if (checks.designated !== null && typeof checks.designated === "object") {
						// 再核失败原因逐码成词（design §4.5/§7.5）：稳定码有本语言含义、原码随行；
						// 闭集外不冒充可解——显示含义未知并保留原值。
						const designatedReason = (raw) => {
							const code = typeof raw === "string" && raw.length > 0 ? raw : "-";
							// 先判闭集再取词：强制语言档（zh/en）对缺键直接抛错，未知码若先取词就到不了
							// 未知回退。闭集外（含缺席占位 -）保留原码并按 unknown 模板说明未知，不冒充可解。
							return designatedReasonCodes.has(code)
								? t(`check.designated.reason.${code}`).replace("{v}", code)
								: t("check.designated.reason.unknown").replace("{v}", code);
						};
						if (typeof checks.designated.status === "string") {
							parts.push(`${t("check.designated")}${colon}${knownEnumText("check.designated", checks.designated.status) ?? String(checks.designated.status)}`);
						} else {
							const failures = (Array.isArray(checks.designated.perToken) ? checks.designated.perToken : [])
								.filter((token) => token?.passed !== true)
								.map((token) => t("check.designated.tokenFailed").replace("{token}", String(token?.token ?? "-")).replace("{reason}", designatedReason(token?.reason)));
							const summary = checks.designated.allPassed === true
								? t("check.designated.allPassed").replace("{n}", String(Array.isArray(checks.designated.perToken) ? checks.designated.perToken.length : 0))
								: (failures.length > 0 ? failures.join("; ") : t("check.failed"));
							parts.push(`${t("check.designated")}${colon}${summary}`);
						}
					}
					return parts.join(" · ");
				};
				metaOf("detail.evidenceSources", detail?.evidenceSources, evidenceSourcesText);
				metaOf("detail.authorizationBasis", detail?.authorizationBasis, authorizationBasisText);
				metaOf("detail.revalidated", detail?.revalidated);
				metaOf("detail.revalidateBaseline", detail?.revalidateBaseline, (value) => (value === "fallback" ? t("revalidate.baseline").trim() : String(value)));
				metaOf("detail.revalidateFailed", detail?.revalidateFailed, (value) => {
					const key = `revalidate.failed.${value}`;
					const text = t(key);
					return text === key ? String(value) : text;
				});
				metaOf("detail.budgetUsage", detail?.budgetUsage, budgetUsageText);
				// 结算检查（design §4.5 五步＋designated 衔接）紧凑单行；被防御上限裁掉的查询条数同行。
				metaOf("detail.settlementChecks", detail?.settlementChecks, settlementChecksText);
				metaOf("detail.evidenceQueriesOmitted", detail?.evidenceQueriesOmitted, (value) => t("queries.omitted").replace("{n}", String(value)));
				metaOf("detail.fieldsDefaulted", detail?.fieldsDefaulted, (value) => multiEnumText("fieldsDefaulted", value));
				// degraded 的 `none` 是「无异常情况」标记（design §8.2）＝无标记：不列该段，与缺失同处置。
				metaOf("detail.degraded", detail?.degraded, (value) => (value === "none" ? null : multiEnumText("degraded", value)));
				// 可信上下文摘要与补取结果（design §8.5.1）：记录侧已脱敏并按单条预算裁剪，照原文呈现；
				// 补取结构串经 backfillText 映射结局枚举与省略三态。
				metaOf("detail.trusted", detail?.trusted);
				metaOf("detail.backfill", detail?.backfill, backfillText);
				metaOf("detail.configTag", detail?.configTag);
				metaOf("detail.policyTag", detail?.policyTag);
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
									jsxRuntime.jsx("span", { className: "dsafm_review_tool", children: typeof record.toolName === "string" && record.toolName.length > 0 ? record.toolName : "-" }),
									jsxRuntime.jsx("span", {
										className: decisionClass,
										children: primaryText,
									}),
									// 双标注（design §8.5.1）：模型结论与最终审批方向不一致（人工推翻、超时、取消、
									// 模型故障）时并列可分辨；同向（allow→allowed-once、deny→rejected）不重复标注。
									hasOutcome && hasDecision && !(decisionDir !== undefined && decisionDir === outcomeDir)
										? jsxRuntime.jsx("span", {
												className: "dsafm_review_decision_sub",
												children: t("list.decision").replace("{v}", decisionKey === null ? String(record.decision) : t(decisionKey)),
											})
										: null,
									// 旧格式行（无最终审批结果）：主位即模型结论，另附「未记录最终审批结果」。
									!hasOutcome && hasDecision
										? jsxRuntime.jsx("span", { className: "dsafm_review_decision_sub", children: t("view.noOutcome") })
										: null,
									jsxRuntime.jsx("span", { className: "dsafm_review_subject", children: typeof record.subject === "string" && record.subject.length > 0 ? record.subject : null }),
									jsxRuntime.jsx("span", { className: "dsafm_review_meta", children: formatClock(record.startedAt) }),
									jsxRuntime.jsx("span", { className: "dsafm_review_z", children: t("time.approvalOnly").replace("{z}", formatMillis(approvalMsOf(record))) }),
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
											: detailStatus === "missing"
												? jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.detailMissing") })
												: detail === null
													? jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.loading") })
													: jsxRuntime.jsxs(jsxRuntime.Fragment, {
												children: [
													// 行级未持久化标注（design §8.5）：详情按 approvalId 合并审查/结算两类行，
													// 任一未持久化即标注——重启后未持久化的部分会丢失（已持久化部分仍在），不宣称整条已持久化。
													detail.persisted === false
														? jsxRuntime.jsx("div", { className: "dsafm_review_degraded", children: t("view.recordUnpersisted") })
														: null,
													equationOf(detail),
													jsxRuntime.jsx("div", {
														className: "dsafm_review_equation",
														children: [
															// 缺失段显示 —，不按 0 计（design §8.5：缺失不是测量值）。
															t("time.queue").replace("{n}", segmentText(detail.queueMs)),
															` · ${t("time.review").replace("{n}", segmentText(detail.reviewMs))}`,
															` · ${t("time.human").replace("{n}", segmentText(detail.humanWaitMs))}`,
														].join(""),
													}),
													metaParts.length === 0 ? null : jsxRuntime.jsx("div", { className: "dsafm_review_meta", children: metaParts.join(" · ") }),
													// §8.2 结构化投影段（design §8.2 引用身份绑定／取证查询／覆盖／材料范围）：
													// 多行只读文本——协议值按原文、枚举含义随界面语言；有审查结论而分节缺席按
													//「未记录该项、原因未知」说明（缺席不推记录版本，design §7.4.1）、审查未执行
													// 的记录不渲染；自身截断行内另标（excerptTruncated），不套记录级截断标记。
													Array.isArray(detail?.authorizationBasis?.refs) && detail.authorizationBasis.refs.length > 0
														? sectionOf("detail.bindings", "absent.unrecordedUnknown", bindingsSectionText(detail.authorizationBasis), false)
														: null,
													detail?.evidenceQueries !== undefined
														? sectionOf("detail.evidenceQueries", "absent.unrecordedUnknown", evidenceQueriesText(detail.evidenceQueries), false)
														: hasDecision
															? sectionOf("detail.evidenceQueries", "absent.unrecordedUnknown", null, false)
															: null,
													detail?.coverage !== undefined
														? sectionOf("detail.coverage", "absent.unrecordedUnknown", coverageText(detail.coverage), false)
														: hasDecision
															? sectionOf("detail.coverage", "absent.unrecordedUnknown", null, false)
															: null,
													detail?.materialScope !== undefined
														? sectionOf("detail.materialScope", "absent.unrecordedUnknown", materialScopeText(detail.materialScope), false)
														: hasDecision
															? sectionOf("detail.materialScope", "absent.unrecordedUnknown", null, false)
															: null,
													// 协议回落值按界面语言改写，中文界面不出现英文行；通道故障行按显示类别
													// 呈现（design §7.4.1 记录视图的理由行：先排除、再归类）。
													sectionOf("detail.reason", absentKeyOf("reason"), recordReasonText(record, detail), truncated),
													sectionOf("detail.evidence", absentKeyOf("evidence"), detail.evidence, truncated),
													sectionOf("detail.probes", absentKeyOf("probes"), detail.probes, truncated),
													sectionOf("detail.prompt", absentKeyOf("prompt"), detail.prompt, truncated),
													sectionOf("detail.input", absentKeyOf("input"), detail.input, truncated),
													sectionOf("detail.reasoning", absentKeyOf("reasoning"), detail.reasoning, truncated),
													sectionOf("detail.output", absentKeyOf("output"), detail.output, truncated),
												],
											}),
									],
								})
								: null,
						],
					},
					record.approvalId,
				);
			});

			return jsxRuntime.jsxs("div", {
				className: "dsafm_review",
				children: [bar, retentionLine, jsxRuntime.jsx("div", { className: "dsafm_review_list", children: rows })],
			});
		}

		/**
		 * 记录表近似行的会话定义（design §8.5 第二落点，默认关）。
		 *
		 * `approval/asked` 开一个上下文、`approval/decided` 收尾（同一 `id` 配对），收尾后产出一行
		 * `kind: 'context'` 节点，文案含工具名、判定与耗时（两条审计事件的时间戳差）。
		 * 位置与时长条由内置视图决定（落在工具行之下、无时长条），本定义控制不了。
		 * @param {(key: string) => string} translate - 绑定到本命名空间的翻译函数。
		 * @returns {object} `ConversationNodeDefinition`。
		 */
		function legacyRowDefinition(translate) {
			/**
			 * 结局文案：`approval/decided` 的闭集词汇走字典，未知值原样返回。
			 * @param {unknown} outcome - 结局值。
			 * @returns {string} 文案。
			 */
			const outcomeLabel = (outcome) => {
				const key = `legacy.outcome.${outcome}`;
				const text = translate(key);
				return text === key ? String(outcome) : text;
			};
			return {
				kind: "approve-for-me-approval-row",
				target: "trajectory",
				match: (event) => {
					const type = event?.type;
					if (type !== "approval/asked" && type !== "approval/decided") return null;
					const id = typeof event.data?.id === "string" && event.data.id.length > 0 ? event.data.id : "";
					if (id === "") return null;
					return { id: `approval:${id}`, role: type === "approval/asked" ? "start" : "update" };
				},
				start: (_context, match) => ({ asked: match.event }),
				update: (context, match) => ({ asked: context.state?.asked ?? match.event, decided: match.event }),
				buildViewNode: (context) => {
					const state = context.state;
					const asked = state?.asked;
					const decided = state?.decided;
					// 只收尾了才成行（耗时需要两条事件的时间戳）。
					if (asked === undefined || decided === undefined) return null;
					const toolName = typeof asked.data?.toolName === "string" && asked.data.toolName.length > 0 ? asked.data.toolName : "-";
					const outcome = typeof decided.data?.outcome === "string" && decided.data.outcome.length > 0 ? decided.data.outcome : "-";
					const duration =
						Number.isFinite(decided.time) && Number.isFinite(asked.time)
							? formatMillis(Math.max(0, decided.time - asked.time))
							: "-";
					const text = translate("legacy.row")
						.replace("{tool}", toolName)
						.replace("{decision}", outcomeLabel(outcome))
						.replace("{duration}", duration);
					// 与宿主 `trajectoryNode` 同形的 target 包裹：data 是 `node` 贡献，节点本身是 ContextMessageNode 形状。
					return {
						key: context.key,
						kind: context.kind,
						id: context.id,
						target: "trajectory",
						anchorSeq: asked.seq,
						location: context.start?.location ?? { kind: "unresolved" },
						data: {
							kind: "node",
							node: {
								kind: "context",
								seq: asked.seq,
								time: asked.time,
								content: [{ type: "text", text }],
								source: { kind: "plugin", plugin: "dsh-approve-for-me" },
							},
						},
					};
				},
			};
		}

		/**
		 * 注册记录表近似行（可选，默认关）：`getState.trace.legacyRow === true` 时才等 `uiConversation` 服务并注册定义。
		 *
		 * 两条强制约束（违反会让整个客户端半部加载失败）：
		 * - `uiConversation` 在插件 `apply` 时还没注册——用**全局** `setTimeout` 轮询（500 ms，最多 20 次），拿到再注册；
		 * - 整个流程任何异常只写诊断对象 `window.__dsafmProbe`，绝不外抛；`legacyRow` 缺字段按关处理，不猜。
		 * @param {object} ctx - 客户端根上下文。
		 * @param {(endpoint: string, args: object) => Promise<object | undefined>} rpcCall - RPC 调用。
		 * @param {() => string} sessionIdOf - 读当前会话 id。
		 * @param {(key: string) => string} translate - 绑定到本命名空间的翻译函数。
		 * @returns {void}
		 */
		function registerLegacyRow(ctx, rpcCall, sessionIdOf, translate) {
			let timer;
			let disposer;
			let stopped = false;
			const probe = { stage: "off", tries: 0 };
			/**
			 * 写一行诊断；写不进去（无 window）就算了。
			 * @param {string} stage - 阶段名。
			 * @param {unknown} [failure] - 失败原因。
			 * @returns {void}
			 */
			const note = (stage, failure) => {
				probe.stage = stage;
				if (failure !== undefined) probe.error = String(failure);
				try {
					if (typeof window !== "undefined") window.__dsafmProbe = probe;
				} catch {
					// 诊断通道失败没有下一级承接，吞掉。
				}
			};
			// 卸载时停轮询并撤注册（`events.register` 返回幂等 disposer）。
			ctx.effect(
				() => () => {
					stopped = true;
					if (timer !== undefined) clearTimeout(timer);
					if (typeof disposer === "function") disposer();
				},
				"approve-for-me: legacy row",
			);
			try {
				Promise.resolve()
					.then(() => rpcCall("approveForMe/getState", { sessionId: sessionIdOf() }))
					.then((response) => {
						if (stopped || response?.ok !== true || response.value?.trace?.legacyRow !== true) {
							note("off");
							return;
						}
						const definition = legacyRowDefinition(translate);
						const attempt = (tries) => {
							if (stopped) return;
							probe.tries = tries;
							let service;
							try {
								service = ctx.get("uiConversation");
							} catch {
								service = undefined;
							}
							if (service === undefined || service === null || typeof service.events?.register !== "function") {
								if (tries >= 20) {
									note("service-missing");
									return;
								}
								timer = setTimeout(() => attempt(tries + 1), 500);
								return;
							}
							try {
								disposer = service.events.register(definition);
								note("registered");
							} catch (failure) {
								note("register-failed", failure);
							}
						};
						attempt(1);
					})
					.catch((failure) => note("state-failed", failure));
			} catch (failure) {
				note("state-failed", failure);
			}
		}

		/**
		 * 插件设置卡（挂 Plugins 页本包详情 `plugins.bundle.config`）：读 `configForms` 控制器快照（与旧 scope 同形）。
		 *
		 * 外观照官方设置表单重绘（规格与自绘落点见 docs/design.md）——无卡片外壳与分区标题、字段竖排、
		 * 覆盖＝胶囊「已单独设置」＋「恢复默认」、说明常驻＋帮助点击展开、底部唯一「保存」且无改动/非法/保存中置灰；
		 * 一切编辑（含接管预设、模型/档位、映射表）先暂存，只有「保存」写库，离开页面丢弃（requirements §6.1）。
		 * 嵌套路径沿用 `mutate` 的路径操作；数字字段的输入与校验走官方 `SettingsValueField`（外套字段外壳，标签行与覆盖组外置），其余控件按官方输入规格自绘。
		 * 写通道注意：控制器的 `mutate` 对「宿主拒绝」解析 `false` 而不抛错，保存后按返回值定相位并依赖订阅回读快照。
		 * @param {object} props - 注入的 `scope`（configForms 控制器）、`rpcCall`、`t` 与页面主的 `view`。
		 * @returns {object} React 元素。
		 */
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
			// 额外取证目录行表的工作副本（design §7.2.1）：与并发映射同套行编辑语义——增删改只暂存。
			const [edirTableState, setEdirTableState] = react.useState(null);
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
			const [catalog, setCatalog] = react.useState(null);
			const [efforts, setEfforts] = react.useState({});
			// 审查模型不可用诊断（design §7.2.0）：设置页以无会话状态求值，取 global 与 rule 两类条目；
			// 求值失败或旧宿主无 modelIssues 字段时不渲染提示，不影响表单本身。
			const [issues, setIssues] = react.useState(null);

			react.useEffect(() => scope.subscribe(() => setSnapshot(scope.getSnapshot())), [scope]);

			react.useEffect(() => {
				if (rpcCall === null) return undefined;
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
			}, []);

			// 诊断随配置修订重取：保存落库后提示与生效配置同步，不长期显示旧选择（design §6.2）。
			react.useEffect(() => {
				if (rpcCall === null) return undefined;
				let alive = true;
				Promise.resolve()
					.then(() => rpcCall("approveForMe/getState", { sessionId: "" }))
					.then((response) => {
						if (alive === true && response?.ok === true && Array.isArray(response.value?.modelIssues)) {
							setIssues(response.value.modelIssues);
						}
					})
					.catch(() => {});
				return () => {
					alive = false;
				};
			}, [snapshot?.revision]);

			/**
			 * 按需读档位表并写进缓存；同一引用只请求一次，失败时记空表（design §7.2）。
			 * @param {string} ref - 模型引用。
			 * @returns {void}
			 */
			const requestEfforts = (ref) => {
				if (rpcCall === null || splitRef(ref).model.length === 0 || efforts[ref] !== undefined) return;
				setEfforts((previous) => (previous[ref] === undefined ? { ...previous, [ref]: { efforts: [] } } : previous));
				fetchEfforts(rpcCall, ref).then((entry) => setEfforts((previous) => ({ ...previous, [ref]: entry })));
			};

			const user = snapshot?.user ?? {};
			const value = snapshot?.value ?? {};
			const base = snapshot?.base ?? {};
			const writable = snapshot?.writable === true;

			// 映射表（design §7.2）：一条暂存同时驱动两个配置路径——新结构规则清单与旧字典兼容输入；
			// 显示行状态由两路种子合成，保存计划按表差异分别落两路（见 plan）。
			const RULES_PATH = ["reviewer", "parentModelRules"];
			const LEGACY_PATH = ["reviewer", "byParentModel"];
			const MAP_KEY = RULES_PATH.join(".");
			const rulesSeedRaw = getPath(value, RULES_PATH);
			const rulesSeed = Array.isArray(rulesSeedRaw) ? rulesSeedRaw : [];
			const legacySeedRaw = getPath(value, LEGACY_PATH);
			const legacySeed =
				legacySeedRaw !== null && typeof legacySeedRaw === "object" && !Array.isArray(legacySeedRaw) ? legacySeedRaw : {};
			const rulesBaseRaw = getPath(base, RULES_PATH);
			const rulesBase = Array.isArray(rulesBaseRaw) ? rulesBaseRaw : [];
			const legacyBaseRaw = getPath(base, LEGACY_PATH);
			const legacyBase = legacyBaseRaw !== null && typeof legacyBaseRaw === "object" && !Array.isArray(legacyBaseRaw) ? legacyBaseRaw : {};
			const mapStaged = staged[MAP_KEY];
			/** 映射表的显示行状态：clear 回落组合层默认；其余取页面工作副本（未触碰时由快照种子现算）。 */
			const displayTable =
				mapStaged !== undefined && mapStaged.clear === true
					? tableOf(rulesBase, legacyBase)
					: tableState ?? tableOf(rulesSeed, legacySeed);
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
			// rule 作用域的醒目提示按行条件配对（design §7.2.0）：条件键同一比较口径。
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
			const stageClear = (path) => stageEntry(path.join("."), { clear: true });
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
				const entry = staged[field.path.join(".")];
				if (entry === undefined) return toDraft(getPath(value, field.path), field);
				if (entry.clear === true) return toDraft(getPath(base, field.path), field);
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
			const specialOf = (path, normalize) => {
				const key = path.join(".");
				const norm = typeof normalize === "function" ? normalize : (raw) => raw;
				return {
					display: stagedSpecial(key, norm(getPath(value, path)), norm(getPath(base, path))),
					set: (next) => stageValue(path, next),
				};
			};

			/** 结构化字段的保存规格（与 FIELDS 同一条暂存 → 保存路径）；映射表双路径单独处理（见 plan 内）。 */
			const SPECIAL_PLAN = [
				{ path: ["reviewer", "model"], toValue: (val) => val },
				{ path: ["trigger", "presets"], toValue: (val) => (Array.isArray(val) ? val : []) },
			];

			/**
			 * 行表的持久化差异（design §7.2）：经 `persistableOf` 投影后与快照种子比较两路写入值。
			 * @param {object[]} rows - 行状态表。
			 * @returns {{rules: object[], legacy: object, changed: boolean}} 两路写入值与是否产生差异。
			 */
			const mapOpsFor = (rows) => {
				const { rules, legacyKeys } = persistableOf(rows);
				const legacy = {};
				for (const key of legacyKeys) if (Object.prototype.hasOwnProperty.call(legacySeed, key)) legacy[key] = legacySeed[key];
				return {
					rules,
					legacy,
					changed:
						JSON.stringify(rules) !== JSON.stringify(rulesSeed) || JSON.stringify(legacy) !== JSON.stringify(legacySeed),
				};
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
				if (mapOpsFor(next).changed) {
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
			// 行状态 `{model 文本, max 文本, modelCustom 形态标记}`；保存计划投影成 `{model, max}` 行数组，
			// 未选模型的行不入保存计划，其余行的路由可解析、上限非负整数、路由不重复由保存计划校验。
			const CONCURRENCY_MODELS_PATH = ["concurrency", "models"];
			const CONCURRENCY_MODELS_KEY = CONCURRENCY_MODELS_PATH.join(".");
			/**
			 * 种子行归一：配置值 → 编辑行（上限转文本，空/坏值转空串）。
			 * @param {unknown} raw - `concurrency.models` 配置值。
			 * @returns {{model: string, max: string}[]} 编辑行。
			 */
			const concRowsOf = (raw) =>
				(Array.isArray(raw) ? raw : [])
					.filter((row) => row !== null && typeof row === "object")
					.map((row) => ({
						model: typeof row.model === "string" ? row.model.trim() : "",
						max: typeof row.max === "number" && Number.isFinite(row.max) ? String(row.max) : "",
					}));
			const concSeed = concRowsOf(getPath(value, CONCURRENCY_MODELS_PATH));
			const concBaseRows = concRowsOf(getPath(base, CONCURRENCY_MODELS_PATH));
			const concStagedEntry = staged[CONCURRENCY_MODELS_KEY];
			/** 显示行状态：clear 回落组合层默认；其余取页面工作副本（未触碰时由快照种子现算）。 */
			const concDisplayRows =
				concStagedEntry !== undefined && concStagedEntry.clear === true
					? concBaseRows
					: concTableState ?? concSeed;
			/**
			 * 行表的持久化投影（design §12.4）：未选模型的行跳过；其余行取修剪值，上限为空或
			 * 非非负整数的行同样跳过（非法行由保存计划整体阻止，投影只服务差异比较与写入值——
			 * 空串不得经 Number 强转成 0 混入暂存差异）。
			 * @param {object[]} rows - 行状态表。
			 * @returns {{model: string, max: number}[]} 持久化形状。
			 */
			const concPersistableOf = (rows) =>
				rows
					.map((row) => ({
						model: typeof row?.model === "string" ? row.model.trim() : "",
						max: typeof row?.max === "string" ? row.max.trim() : "",
					}))
					.filter((row) => row.model.length > 0)
					.filter((row) => {
						if (row.max.length === 0) return false;
						const parsed = Number(row.max);
						return Number.isFinite(parsed) && parsed >= 0 && Math.floor(parsed) === parsed;
					})
					.map((row) => ({ model: row.model, max: Number(row.max) }));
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

			// 额外取证目录行表（design §6.1/§7.2）：一条暂存驱动 `evidence.local.extraDirectoriesByWorkspace`
			// 一个路径。行状态 `{workspace 文本, directories 字符串[]}`——一目录一控件：每行一个工作区
			// 控件，行内目录为可增删的独立子控件，每个子控件承载恰一个目录字符串，不用分隔符拼接或
			// 拆分（Windows 合法目录名可含分号，任何分隔符编码都必有一侧不可逆）。目录真实解析与可用性
			// 核验在宿主侧执行，页面只做形态防线——工作区与目录逐条绝对路径形态、工作区按规范身份键
			// 不重复、已填工作区须至少一条非空目录，任一不满足即行级错误并阻止保存；未填工作区的行
			// 不入保存计划（与并发映射同款「保存时不保留」）。
			const EXTRA_DIRS_PATH = ["evidence", "local", "extraDirectoriesByWorkspace"];
			const EXTRA_DIRS_KEY = EXTRA_DIRS_PATH.join(".");
			/**
			 * 种子行归一：配置值 → 编辑行。目录逐条修剪滤空直取配置数组（不拼接），控件文本与
			 * 数组元素逐字一致；空/坏值转空数组。
			 * @param {unknown} raw - `extraDirectoriesByWorkspace` 配置值。
			 * @returns {{workspace: string, directories: string[]}[]} 编辑行。
			 */
			const edirRowsOf = (raw) =>
				(Array.isArray(raw) ? raw : [])
					.filter((row) => row !== null && typeof row === "object")
					.map((row) => ({
						workspace: typeof row.workspace === "string" ? row.workspace.trim() : "",
						directories: Array.isArray(row.directories)
							? row.directories.filter((dir) => typeof dir === "string" && dir.trim().length > 0).map((dir) => dir.trim())
							: [],
					}));
			const edirSeed = edirRowsOf(getPath(value, EXTRA_DIRS_PATH));
			const edirBaseRows = edirRowsOf(getPath(base, EXTRA_DIRS_PATH));
			const edirStagedEntry = staged[EXTRA_DIRS_KEY];
			/** 显示行状态：clear 回落组合层默认；其余取页面工作副本（未触碰时由快照种子现算）。 */
			const edirDisplayRows =
				edirStagedEntry !== undefined && edirStagedEntry.clear === true
					? edirBaseRows
					: edirTableState ?? edirSeed;
			/**
			 * 绝对路径形态判定（与宿主迁移层 `isAbsoluteLike` 同口径：Windows 盘符、UNC 与 POSIX 根
			 * 三种形态）。
			 * @param {string} text - 路径文本。
			 * @returns {boolean} 是否绝对路径形态。
			 */
			const edirAbsoluteLike = (text) => /^[A-Za-z]:[\\/]/u.test(text) || /^\\\\/u.test(text) || text.startsWith("/");
			/**
			 * 行目录的非空条目（逐条修剪）：空白目录子控件不入保存计划，也不参与形态判定。
			 * @param {unknown} directories - 行目录数组。
			 * @returns {string[]} 非空目录数组。
			 */
			const edirFilledDirsOf = (directories) =>
				(Array.isArray(directories) ? directories : [])
					.filter((dir) => typeof dir === "string" && dir.trim().length > 0)
					.map((dir) => dir.trim());
			/**
			 * 行表的持久化投影：未填工作区或目录全空的行跳过（不入保存计划）；目录数组取修剪值，
			 * 元素与子控件文本逐字对应。
			 * @param {object[]} rows - 行状态表。
			 * @returns {{workspace: string, directories: string[]}[]} 持久化形状。
			 */
			const edirPersistableOf = (rows) =>
				rows
					.map((row) => ({
						workspace: typeof row?.workspace === "string" ? row.workspace.trim() : "",
						directories: edirFilledDirsOf(row?.directories),
					}))
					.filter((row) => row.workspace.length > 0 && row.directories.length > 0)
					.map((row) => ({ workspace: row.workspace, directories: row.directories }));
			const edirSeedPersistable = edirPersistableOf(edirSeed);
			/**
			 * 额外目录行表统一写入口（与并发映射同语义）：行草稿进工作副本；投影有差异才写暂存
			 * 条目，差异消失时移除——增删空行不构成「无改动」意义上的暂存。
			 * @param {object[]} next - 新行状态表。
			 * @returns {void}
			 */
			const updateEdirRows = (next) => {
				setEdirTableState(next);
				if (JSON.stringify(edirPersistableOf(next)) !== JSON.stringify(edirSeedPersistable)) {
					stageValue(EXTRA_DIRS_PATH, next);
					return;
				}
				setStaged((previous) => {
					if (previous[EXTRA_DIRS_KEY] === undefined) return previous;
					const nextStaged = { ...previous };
					delete nextStaged[EXTRA_DIRS_KEY];
					return nextStaged;
				});
			};

			/**
			 * 保存计划：逐暂存条目解析——非法值阻塞（invalid）；与快照现值相同的条目跳过；
			 * clear 在用户层无键时也无操作（官方 SettingsFormModel.plan 同款语义）。
			 * 映射表（design §7.2）单独处理：一条暂存同时驱动 `reviewer.parentModelRules` 与
			 * `reviewer.byParentModel` 两个配置路径——有改动写规则清单全量（只收新建行与确认、编辑转来的行），
			 * 旧字典按保留键清单重建（只减不增）；两路均与现值相同时不写映射路径。
			 * 重复条件在此判非法草稿（含旧字典呈现行，见 `rowConditionKeyOf`），阻止保存。
			 * @returns {{ops: object[], invalid: boolean}} 路径操作与合法性。
			 */
			const plan = () => {
				const ops = [];
				let invalid = false;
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
					const current = getPath(value, field.path);
					if (JSON.stringify(current ?? null) === JSON.stringify(parsed.value ?? null)) continue;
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
					const current = getPath(value, spec.path);
					if (JSON.stringify(current ?? null) === JSON.stringify(nextValue ?? null)) continue;
					ops.push({ op: "set", path: spec.path, value: nextValue });
				}
				const mapEntry = staged[MAP_KEY];
				// 重复条件防线（design §7.2）对显示表恒生效：行级错误在场时保存一并阻止，
				// 包括未触碰映射只改其他字段时——错误在场却可保存会自相矛盾。
				const table = mapEntry !== undefined && mapEntry.clear !== true && Array.isArray(mapEntry.value) ? mapEntry.value : displayTable;
				const seen = new Set();
				for (const row of table) {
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
						if (getPath(user, LEGACY_PATH) !== undefined) ops.push({ op: "unset", path: LEGACY_PATH });
					} else if (invalid !== true) {
						const projection = mapOpsFor(mapEntry.value);
						if (JSON.stringify(rulesSeed) !== JSON.stringify(projection.rules)) {
							ops.push({ op: "set", path: RULES_PATH, value: projection.rules });
						}
						if (JSON.stringify(legacySeed) !== JSON.stringify(projection.legacy)) {
							ops.push({ op: "set", path: LEGACY_PATH, value: projection.legacy });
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
				for (const row of concTable) {
					const model = typeof row?.model === "string" ? row.model.trim() : "";
					if (model.length === 0) continue;
					const parsed = parseConcurrencyRoute(model);
					if (parsed === null) {
						invalid = true;
						break;
					}
					const rawMax = typeof row.max === "string" ? row.max.trim() : "";
					const maxValue = rawMax.length === 0 ? Number.NaN : Number(rawMax);
					if (!Number.isFinite(maxValue) || maxValue < 0 || Math.floor(maxValue) !== maxValue) {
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
				// 额外取证目录（design §6.1/§7.2）：行级校验——工作区与目录逐条绝对路径形态、
				// 工作区行间按规范身份键判重（`edirWorkspaceKey`，同一工作区不同 Windows 拼写视为
				// 重复）、已填工作区须至少一条非空目录（空白子控件不计）；任一不满足即非法草稿
				// 阻止保存，未填工作区的行跳过。防线对显示表恒生效——含只改其他字段时，与两映射表
				// 同一纪律；权威判定在读取归一层与写前钩子（三层同键同判）。
				const edirEntry = staged[EXTRA_DIRS_KEY];
				const edirTable =
					edirEntry !== undefined && edirEntry.clear !== true && Array.isArray(edirEntry.value) ? edirEntry.value : edirDisplayRows;
				const edirSeen = new Set();
				for (const row of edirTable) {
					const workspace = typeof row?.workspace === "string" ? row.workspace.trim() : "";
					if (workspace.length === 0) continue;
					if (edirAbsoluteLike(workspace) !== true || edirSeen.has(edirWorkspaceKey(workspace))) {
						invalid = true;
						break;
					}
					edirSeen.add(edirWorkspaceKey(workspace));
					const dirs = edirFilledDirsOf(row.directories);
					if (dirs.length === 0 || dirs.some((dir) => edirAbsoluteLike(dir) !== true)) {
						invalid = true;
						break;
					}
				}
				if (edirEntry !== undefined) {
					if (edirEntry.clear === true) {
						if (getPath(user, EXTRA_DIRS_PATH) !== undefined) {
							ops.push({ op: "unset", path: EXTRA_DIRS_PATH });
						}
					} else if (invalid !== true) {
						const persistable = edirPersistableOf(edirEntry.value);
						if (JSON.stringify(persistable) !== JSON.stringify(edirSeedPersistable)) {
							ops.push({ op: "set", path: EXTRA_DIRS_PATH, value: persistable });
						}
					}
				}
				return { ops, invalid };
			};

			const planNow = plan();
			const blocked = planNow.ops.length === 0 || planNow.invalid || phase === "saving";

			/**
			 * 保存：一次 `mutate` 写入全部暂存；成功清空暂存（显示值回落到新快照），
			 * 失败保留暂存供修改（官方语义）。宿主控制器对「宿主拒绝」解析 false 而不抛错。
			 * @returns {void}
			 */
			const save = () => {
				const current = plan();
				if (current.ops.length === 0 || current.invalid || phase === "saving") return;
				setPhase("saving");
				setError("");
				scope.mutate(current.ops).then(
					(accepted) => {
						if (accepted === false) {
							setPhase("failed");
							setError("");
						} else {
							setPhase("idle");
							setStaged({});
							// 行状态由新快照重建（design §7.2）：工作副本清空，编辑形态标记随之不在、回到列表形态。
							setTableState(null);
							// 并发映射同套重建（design §12.4 复用父映射行编辑模式）。
							setConcTableState(null);
							// 额外目录行表同合同（design §7.2 三张行编辑表）：工作副本一并清空——保存后
							// 停留期间收到外部新快照（宿主配置应用、重连或另一页面写入）时，无草稿的
							// 行表直接显示新值，后续编辑以新值为起点，不把已保存的旧值带回持久层。
							setEdirTableState(null);
						}
					},
					(failure) => {
						setPhase("failed");
						setError(failure instanceof Error ? failure.message : String(failure));
					},
				);
			};

			/**
		 * 说明开关（design §7.2.1）：图标与可见文字「说明／收起说明」同置按钮内，Enter 与 Space
		 * 键盘路径承载同一开合动作（`preventDefault` 防 Space 滚动与双触发）；展开区 `role="region"`、
		 * 无障碍名与按钮一致。七类字段的字段外壳共用同一实现。
		 * @param {object} options - `label`/`helpId`/`open`/`setOpen`/`helpText`。
		 * @returns {object[]} 二元组 `[按钮, 展开区]`（收起时展开区为 null）。
		 */
		const helpToggleOf = (options) => {
			const { label, helpId, open, setOpen, helpText } = options;
			const toggle = () => setOpen((state) => !state);
			// 无障碍名＝「字段名：说明／收起说明」；分隔符随语言档：文案含 CJK 取全角冒号，否则半角冒号加空格。
			const nameOf = (isOpen) => {
				const word = t(isOpen ? "help.collapse" : "help.expand");
				const colon = /[\u3400-\u9fff]/u.test(word) ? "：" : ": ";
				return `${label}${colon}${word}`;
			};
			const button = jsxRuntime.jsxs("button", {
				type: "button",
				className: "dsafm_helpbtn",
				"aria-label": nameOf(open),
				"aria-expanded": open,
				"aria-controls": helpId,
				onClick: toggle,
				onKeyDown: (event) => {
					if (event.key !== "Enter" && event.key !== " ") return;
					event.preventDefault();
					toggle();
				},
				children: [
					jsxRuntime.jsx(primitives.IconInfoOutlineRegular, { size: 12 }),
					jsxRuntime.jsx("span", { className: "dsafm_helpbtn_text", children: open ? t("help.collapse") : t("help.expand") }),
				],
			});
			const region = open
				? jsxRuntime.jsx("div", { id: helpId, className: "dsafm_helpregion", role: "region", "aria-label": nameOf(true), children: helpText })
				: null;
			return [button, region];
		};

		/**
		 * 字段外壳（design §7.2）：标签行（label ＋帮助按钮 ＋覆盖组）→ 控件 → 常驻说明 →（展开的）帮助区。
		 * 帮助按钮 24×24、`IconInfoOutlineRegular`（12px）、`aria-expanded`/`aria-controls` 成对、键盘可达；
		 * 覆盖组＝`Tag`「已单独设置」＋文本按钮「恢复默认」（只暂存 `{clear}`，不写库）。
		 * `hint` 允许 `null`：数字字段不渲染外壳自己的常驻短句（官方 message 行承载，design §7.2.1），
		 * 此时无 `dsafm_f_hint` 段、`describedby` 不含 `hintId`；其余六类传参不变、行为不变。
		 * @param {object} options - `label`/`path`/`hint`/`helpText`/`onReset` 与 `control(controlId, describedby)`。
		 * @returns {object} 元素。
		 */
		const fieldShell = (options) => {
				const { label, path, hint, helpText, onReset, control, warn } = options;
				// 直接调用（非组件引用）：钩子顺序＝字段固定次序，真 React 与测试替身都稳定。
				const [open, setOpen] = react.useState(false);
				const suffix = path.join("-");
				const controlId = `${NS}-ctl-${suffix}`;
				const hintId = `${NS}-hint-${suffix}`;
				const helpId = `${NS}-help-${suffix}`;
				// hint 为 null（数字字段）时无外壳常驻短句段：describedby 不含 hintId，input 关联走官方原生通路。
				const describedby = [hint === null ? "" : hintId, open ? helpId : ""].filter(Boolean).join(" ");
			const [helpButton, helpRegion] = helpToggleOf({ label, helpId, open, setOpen, helpText });
				return jsxRuntime.jsxs("div", {
					className: "dsafm_field",
					children: [
						jsxRuntime.jsxs("div", {
							className: "dsafm_f_head",
							children: [
								jsxRuntime.jsxs("div", {
									className: "dsafm_labelgroup",
									children: [
										jsxRuntime.jsx("label", { className: "dsafm_f_label", htmlFor: controlId, children: label }),
										helpButton,
									],
								}),
								overriddenOf(path) || staged[path.join(".")] !== undefined
									? jsxRuntime.jsxs("span", {
										className: "dsafm_badges",
										children: [
											overriddenOf(path)
												? jsxRuntime.jsx(primitives.Tag, { tone: "neutral", children: t("card.override") })
												: null,
											jsxRuntime.jsx("button", {
												type: "button",
												className: "dsafm_reset",
												disabled: !writable,
												onClick: onReset,
												children: t("card.resetField"),
											}),
										],
									})
									: null,
							],
						}),
						control(controlId, describedby),
						hint === null ? null : jsxRuntime.jsx("p", { id: hintId, className: "dsafm_f_hint", children: hint }),
					// 条件常驻醒目行（design §7.2/§7.2.1）：跨轮授权开启与旧补取零值覆盖等只在条件
					// 成立时出现；与常驻说明同序（控件 → 常驻说明 → 醒目行 → 折叠帮助）。
					typeof warn === "string" && warn.length > 0
						? jsxRuntime.jsx("p", { className: "dsafm_f_warn", children: warn })
						: null,
					helpRegion,
					],
				});
			};

			/**
			 * 纯数字字段的输入与校验文案走官方 `SettingsValueField`（其 CSS 无失效令牌）；标签行与覆盖组外置到字段外壳——
			 * 官方组件不传 label/help/overridden（标签行内部插不进文字按钮，纯图标按钮不满足 §6.5，design §7.2.1），
			 * 说明按钮随外壳标签行、覆盖组由外壳自绘。不传 label 时官方组件残留的空标签行由 `.dsafm_numhost` 收行选择器收起。
			 * 读数自绘在官方组件之外——官方 hint 在字段非法时被非法文案整段顶掉，拼进去会让生效值读数消失。
			 * @param {object} field - 字段定义。
			 * @returns {object} 元素。
			 */
			const numberField = (field) => {
				const key = field.path.join(".");
				const entry = staged[key];
				const invalid = entry !== undefined && entry.clear !== true && fromDraft(entry.text, field, t).ok !== true;
				return fieldShell({
					label: t(field.labelKey),
					path: field.path,
					hint: null,
					helpText: t(`help.${key}`),
					onReset: () => stageClear(field.path),
					control: (controlId) =>
						jsxRuntime.jsxs(react.Fragment, {
							children: [
								// 官方组件只承载输入与校验文案（design §7.2.1）；空标签行与内边距由两条 numhost 承载规则处置。
								jsxRuntime.jsx("div", {
									className: "dsafm_numhost",
									children: jsxRuntime.jsx(primitives.SettingsValueField, {
										id: controlId,
										hint: t(`hint.${key}`),
										invalidLabel: t("card.invalidNumber"),
										numeric: true,
										disabled: !writable,
										invalid,
										text: draftOf(field),
										onEdit: (text) => stageText(field, text),
									}),
								}),
								field.unit === "ms" ? secondsLine(field) : null,
							],
						}),
				});
			};

			/**
			 * 毫秒字段的秒数读数行（requirements §6.1）：生效值读数＝快照生效值（常驻，不随草稿变化）；
			 * 草稿读数＝暂存显示文本（渲染期现算，每次输入后的重渲染即更新——不防抖、不等失焦、不等保存）。
			 * 占位口径与数字字段草稿同一口径（有限、≥0、整数）；草稿非法时占位并转错误色，空串占位不变色（空不是非法）。
			 * @param {object} field - 字段定义（`unit:"ms"`）。
			 * @returns {object} 元素。
			 */
			const secondsLine = (field) => {
				const unit = t("seconds.unit");
				const resolvedNumber = secondsNumberText(getPath(value, field.path));
				const draftRaw = draftOf(field).trim();
				const draftNumber = draftRaw.length === 0 ? null : secondsNumberText(Number(draftRaw));
				const fill = (number) => (number === null ? "—" : `${number} ${unit}`);
				const draftInvalid = draftRaw.length > 0 && draftNumber === null;
				return jsxRuntime.jsxs("p", {
					id: `${NS}-sec-${field.path.join("-")}`,
					className: "dsafm_f_sec",
					children: [
						jsxRuntime.jsx("span", {
							className: "dsafm_sec_resolved",
							children: t("seconds.resolved").replace("{v}", fill(resolvedNumber)),
						}),
						" · ",
						jsxRuntime.jsx("span", {
							className: draftInvalid ? "dsafm_sec_draft dsafm_sec_invalid" : "dsafm_sec_draft",
							children: t("seconds.draft").replace("{v}", fill(draftNumber)),
						}),
					],
				});
			};

			/**
			 * 模型下拉：目录里的全部引用，外加目录没有的当前值；`locked` 为真时只读（待确认旧键行）。
			 * @param {string} current - 当前模型引用。
			 * @param {(ref: string) => void} onChange - 选择回调。
			 * @param {string} [controlId] - 控件 id（标签行 htmlFor 指向第一个控件）。
			 * @param {string} [describedby] - aria-describedby。
			 * @param {boolean} [locked] - 只读标记。
			 * @returns {object} 元素。
			 */
			const modelSelect = (current, onChange, controlId, describedby, locked) =>
				jsxRuntime.jsxs("select", {
					id: controlId,
					className: "dsafm_input dsafm_model",
					value: current,
					title: current,
					disabled: !writable || locked === true,
					"aria-describedby": describedby,
					onChange: (event) => onChange(event.target.value),
					children: [
						jsxRuntime.jsx("option", { value: "", children: t("card.unset") }, ""),
						...modelRefsOf(catalog, current).map((ref) => jsxRuntime.jsx("option", { value: ref, children: ref }, ref)),
					],
				});

			/**
			 * 档位下拉：首项固定「自动选择」；模型未选定或未取到档位时置灰不可写（design §7.2）；
			 * `locked` 为真时只读（待确认旧键行）。
			 * @param {string} ref - 所属模型引用。
			 * @param {string} current - 当前档位。
			 * @param {(effort: string) => void} onChange - 选择回调。
			 * @param {boolean} [locked] - 只读标记。
			 * @returns {object} 元素。
			 */
			const effortSelect = (ref, current, onChange, locked) => {
				const view = effortOptions(efforts[ref], current, t("effort.default"), t("card.effort.unsupported"));
				return jsxRuntime.jsxs("select", {
					className: "dsafm_input dsafm_effort",
					value: current,
					title: current.length === 0 ? t("effort.default") : current,
					disabled: !writable || !view.writable || locked === true,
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

			/**
			 * 换模型后保留哪个档位：新模型支持就保留，否则清空（design §7.3 的同一规则）。
			 * @param {string} ref - 新模型引用。
			 * @param {string} current - 当前档位。
			 * @returns {Promise<string>} 档位。
			 */
			const pickEffort = (ref, current) => {
				if (current.length === 0 || splitRef(ref).model.length === 0) return Promise.resolve("");
				const cached = efforts[ref];
				if (cached !== undefined) return Promise.resolve(cached.efforts.some((item) => item.id === current) ? current : "");
				return fetchEfforts(rpcCall, ref).then((entry) => {
					setEfforts((previous) => ({ ...previous, [ref]: entry }));
					return entry.efforts.some((item) => item.id === current) ? current : "";
				});
			};

			// 结构化字段的显示值（暂存优先；种子与组合层默认值经归一化后取用）；映射表显示值见 displayTable。
			const displayChoice = specialOf(["reviewer", "model"], choiceOf).display;
			const displayPresets = specialOf(["trigger", "presets"], (raw) => (Array.isArray(raw) ? raw : [])).display;

			react.useEffect(() => {
				requestEfforts(displayChoice.model);
				for (const row of displayTable) requestEfforts(row.ref);
			});

			/** @type {(next: object) => void} 模型选择写入暂存（保存才写库）。 */
			const stageModel = (next) => stageValue(["reviewer", "model"], next);

			const chooseDefaultModel = (ref) => {
				pickEffort(ref, displayChoice.effort).then((effort) => stageModel({ model: ref, effort }));
			};

			const chooseDefaultEffort = (effort) => {
				stageModel({ model: displayChoice.model, effort });
			};

			/**
			 * 行内编辑：旧字典行（纯 id 键）一经编辑即转为结构化行，保存时从旧字典移除（design §7.2）。
			 * @param {number} index - 行号。
			 * @param {object} patch - 行字段补丁。
			 * @returns {void}
			 */
			const patchRow = (index, patch) =>
				updateRows(
					displayTable.map((row, position) => {
						if (position !== index) return row;
						if (row.kind === "legacy") {
							return { kind: "rule", provider: row.provider, model: row.model, ref: row.ref, effort: row.effort, ...patch };
						}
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
				const current = displayTable[index]?.effort ?? "";
				pickEffort(ref, current).then((effort) => patchRow(index, { ref, effort }));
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
			 * 待确认含斜杠旧键：用户选定一种原意后转为对应结构化行（design §7.2）——
			 * 任意 provider＝整键为完整纯模型 id；指定 provider＝首段为 provider、余下段为 id。
			 * @param {number} index - 行号。
			 * @param {"any" | "named"} intent - 选定的原意。
			 * @returns {void}
			 */
			const confirmPending = (index, intent) => {
				const row = displayTable[index];
				if (row?.kind !== "pending") return;
				const at = row.key.indexOf("/");
				const next =
					intent === "named"
						? { kind: "rule", provider: row.key.slice(0, at), model: row.key.slice(at + 1), ref: row.ref, effort: row.effort }
						: { kind: "rule", provider: null, model: row.key, ref: row.ref, effort: row.effort };
				updateRows(displayTable.map((entry, position) => (position === index ? next : entry)));
			};

			/**
			 * @param {object} field - 字段定义。
			 * @returns {object} 行元素；数字字段用官方 `SettingsValueField`，其余走字段外壳自绘。
			 */
			/**
			 * 字段级常驻醒目行（design §7.2/§7.2.1）：跨轮持续授权生效值为开时常驻风险提示（不藏折叠
			 * 帮助）；历史工具字段在用户层写有旧补取／可信条数零值时提示旧覆盖仍关闭历史（§6.1 迁移：
			 * 改开须先清除旧条目）。生效值口径＝暂存草稿优先、空草稿回落快照生效值。
			 * @param {object} field - 字段定义。
			 * @returns {string} 提示文案（无条件时空串）。
			 */
			const warnLineOf = (field) => {
				const key = field.path.join(".");
				if (key === "authorization.allowCrossTurn") {
					const draft = draftOf(field);
					const effective = draft !== "" ? draft === "true" : getPath(value, field.path) === true;
					return effective ? t("auth.warnOn") : "";
				}
				if (key === "evidence.history.enabled") {
					// 两类旧零值分键提示（§6.1）：旧补取键零值＝补取兼容关闭历史；上下文条数键
					// 零值＝条数关闭连带历史关闭——文案不得把后者误报成「旧补取配置」覆盖。
					for (const legacy of ["backfillMaxCalls", "backfillMaxScanEvents", "backfillMaxEntries"]) {
						if (getPath(user, ["context", legacy]) === 0) return t("evidence.history.legacyBlocked");
					}
					for (const contextCap of ["trustedMaxEntries", "maxEntries"]) {
						if (getPath(user, ["context", contextCap]) === 0) return t("evidence.history.contextBlocked");
					}
				}
				return "";
			};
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
					// 后缀括号随界面语言（design §7.5）：中文全角括号、英文半角括号加前导空格；原值不改写。
					return text === `option.${key}.${option}` ? option : `${text}${/[\u3400-\u9fff]/u.test(text) ? `（${option}）` : ` (${option})`}`;
				};
				return fieldShell({
					label: t(field.labelKey),
					path: field.path,
					hint: t(`hint.${key}`),
					helpText: t(`help.${key}`),
					warn: warnLineOf(field),
					onReset: () => stageClear(field.path),
					control: (controlId, describedby) =>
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
													children: field.kind === "bool" ? t(option === "true" ? "card.bool.on" : "card.bool.off") : label(option),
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
				});
			};

				/**
			 * 作用范围列（design §7.2）：下拉两选项（任意 provider 默认／指定 provider）；选「指定」时
			 * 行内出现 provider 选择——选项来自目录 providers，目录不可读或选「自定义…」时手输；
			 * 目录可读时手输形态带「返回列表选择」按钮，目录不可读时无返回按钮（下拉无可列项）。
			 * 待确认含斜杠旧键行在此列呈现两种原意，选定后转为结构化行；确认前值不可编辑（design §7.2）。
			 */
			const providerDefault = () => (catalog?.providers ?? [])[0]?.id ?? "";
			const providerCell = (row, index) => {
				if (row.providerCustom === true || catalog === null) {
					const manualInput = jsxRuntime.jsx("input", {
						className: "dsafm_input dsafm_map_provider",
						type: "text",
						value: typeof row.provider === "string" ? row.provider : "",
						title: typeof row.provider === "string" ? row.provider : "",
						placeholder: t("card.map.placeholder.provider"),
						disabled: !writable,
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
					ref: focusBackSelect(providerBackRef, index),
					onChange: (event) => {
						const next = event.target.value;
						if (next === "__custom__") {
							providerEnterRef.current = index;
							patchRow(index, { providerCustom: true });
							return;
						}
						patchRow(index, { provider: next });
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
			const scopeCell = (row, index) => {
				if (row.kind === "pending") {
					const at = row.key.indexOf("/");
					return jsxRuntime.jsxs("div", {
						className: "dsafm_map_scope",
						children: [
							jsxRuntime.jsx("span", { className: "dsafm_map_pending_title", children: t("card.map.legacy.title") }),
							jsxRuntime.jsxs("select", {
								className: "dsafm_input dsafm_map_confirm",
								value: "",
								"aria-label": t("card.map.legacy.title"),
								disabled: !writable,
								onChange: (event) => {
									if (event.target.value === "any" || event.target.value === "named") confirmPending(index, event.target.value);
								},
								children: [
									jsxRuntime.jsx("option", { value: "", children: t("card.map.legacy.title") }, ""),
									jsxRuntime.jsx("option", { value: "any", children: t("option.legacy.any").replace("{id}", row.key) }, "any"),
									jsxRuntime.jsx(
										"option",
										{
											value: "named",
											children: t("option.legacy.named").replace("{provider}", row.key.slice(0, at)).replace("{id}", row.key.slice(at + 1)),
										},
										"named",
									),
								],
							}),
							jsxRuntime.jsx("span", { className: "dsafm_map_pending", children: t("card.map.legacy.pending") }),
						],
					});
				}
				const named = row.provider !== null;
				return jsxRuntime.jsxs("div", {
					className: "dsafm_map_scope",
					children: [
						jsxRuntime.jsxs("select", {
							className: "dsafm_input dsafm_map_scope_mode",
							value: named ? "named" : "any",
							disabled: !writable,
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
				});
			};
			/**
			 * 执行助手模型列：回显由作用范围决定——任意 provider 显示纯模型 id；指定 provider 显示
			 * provider 与 id 的拼接（design §6.2）。指定 provider 时只列该 provider 的模型，选项值＝拼接值，
			 * 选择经目录键查回纯 id，不对选择文本做斜杠切分；任意 provider 时按完整纯 id 去重并附 provider
			 * 信息。目录不可读保留原值，「自定义…」与目录缺项值走手输（完整纯 id 原样入行，不切不剥）；
			 * 手输形态带「返回列表选择」按钮双向切换，进入聚焦文本框、返回聚焦下拉（design §7.2）。
			 */
			const agentModelCell = (row, index) => {
				if (row.kind === "pending") {
					return jsxRuntime.jsx("input", {
						className: "dsafm_input dsafm_map_parent",
						type: "text",
						value: row.key,
						title: t("card.map.legacy.title"),
						disabled: true,
						readOnly: true,
					});
				}
				if (row.modelCustom === true) {
					return jsxRuntime.jsxs("div", {
						className: "dsafm_map_custom",
						children: [
							jsxRuntime.jsx("input", {
								className: "dsafm_input dsafm_map_parent",
								type: "text",
								value: row.model,
								title: row.model,
								placeholder: t("card.map.placeholder.parent"),
								disabled: !writable,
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
								children: t("card.map.backToList"),
							}),
						],
					});
				}
				const named = row.provider !== null && typeof row.provider === "string" && row.provider.length > 0;
				if (named) {
					const echo = row.model === "" ? "" : `${row.provider}/${row.model}`;
					const models = (catalog?.providers ?? []).find((entry) => entry.id === row.provider)?.models ?? [];
					const byEcho = new Map(models.map((model) => [`${row.provider}/${model.id}`, model.id]));
					return jsxRuntime.jsxs("select", {
						className: "dsafm_input dsafm_map_parent",
						value: echo,
						title: echo,
						disabled: !writable,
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
					});
				}
				const dedup = parentModelOptionsOf(catalog);
				return jsxRuntime.jsxs("select", {
					className: "dsafm_input dsafm_map_parent",
					value: row.model,
					title: row.model,
					disabled: !writable,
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
				});
			};
			/**
			 * 映射行：作用范围 → 执行助手模型 → 审查模型 → 推理强度 → 删除，五列布局由
			 * `.dsafm_map_row` 的 grid 定义；行级重复错误与 rule 作用域醒目提示挂在行网格下方
			 * （design §7.2/§7.2.0）。待确认行的审查模型与推理强度在确认前只读。
			 */
			const mapRows = displayTable.map((row, index) => {
				const locked = row.kind === "pending";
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
									modelSelect(row.ref, (ref) => chooseRowModel(index, ref), undefined, undefined, locked),
									effortSelect(row.ref, row.effort, (effort) => patchRow(index, { effort }), locked),
									jsxRuntime.jsx("button", {
										type: "button",
										className: "dsafm_button dsafm_map_del",
										disabled: !writable,
										onClick: () => updateRows(displayTable.filter((entry, position) => position !== index)),
										children: t("card.map.remove"),
									}),
								],
							}),
							duplicateRow(row)
								? jsxRuntime.jsx("div", { className: "dsafm_map_dup", children: t("card.map.duplicate") })
								: null,
								// 空条件行在保存计划里丢弃（persistableOf，设计内行为）——把「保存禁用/不落库」的原因亮在行上，
								// 与重复错误同位置渲染、非错误色。
								row.kind === "rule" && (typeof row.model !== "string" || row.model.trim().length === 0)
								? jsxRuntime.jsx("div", { className: "dsafm_map_note", children: t("card.map.incomplete") })
								: null,
							...rowIssuesOf(row).map((issue, position) => modelIssueLine(t, "warn.modelIssue.rule", issue)),
						],
					},
					String(index),
				);
			});

			/** 默认审查模型行：模型/档位选择即暂存，保存才写库。 */
			const modelRow = () =>
				fieldShell({
					label: t("card.field.defaultModel"),
					path: ["reviewer", "model"],
					hint: t("hint.reviewer.model"),
					helpText: t("help.reviewer.model"),
					onReset: () => stageClear(["reviewer", "model"]),
					control: (controlId, describedby) =>
						jsxRuntime.jsxs("div", {
							className: "dsafm_ctl",
							children: [
								modelSelect(displayChoice.model, chooseDefaultModel, controlId, describedby),
								effortSelect(displayChoice.model, displayChoice.effort, chooseDefaultEffort),
							],
						}),
				});

			/** 按执行助手模型映射行：全宽五列规则表，增删改只暂存、保存才写库。 */
			const mapRow = () =>
				fieldShell({
					label: t("card.field.parentModelRules"),
					path: RULES_PATH,
					hint: t("hint.reviewer.parentModelRules"),
					helpText: t("help.reviewer.parentModelRules"),
					// 恢复默认：丢弃工作副本（编辑形态标记随行销毁）并暂存整表 clear（design §7.2）。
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
									onClick: () => updateRows([...displayTable, { kind: "rule", provider: null, model: "", ref: "", effort: "" }]),
									children: t("card.map.add"),
								}),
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
			 * 并发映射的模型列（design §12.4 复用父映射行编辑模式）：目录下拉（完整路由，当前值不在
			 * 目录时保留为选项）＋「自定义…」文本输入双向切换；进入聚焦文本框、返回聚焦下拉，
			 * 形态标记与聚焦标记与父映射同一套语义。
			 * @param {object} row - 行状态。
			 * @param {number} index - 行号。
			 * @returns {object} 元素。
			 */
			const concModelCell = (row, index) => {
				if (row.modelCustom === true) {
					return jsxRuntime.jsxs("div", {
						className: "dsafm_map_custom",
						children: [
							jsxRuntime.jsx("input", {
								type: "text",
								className: "dsafm_input",
								value: row.model,
								placeholder: t("card.cmap.placeholder"),
								"aria-label": t("card.cmap.col.model"),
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
								children: t("card.map.backToList"),
							}),
						],
					});
				}
				return jsxRuntime.jsxs("select", {
					className: "dsafm_input",
					value: row.model,
					disabled: !writable,
					"aria-label": t("card.cmap.col.model"),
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
				});
			};

			/**
			 * 并发映射的上限列：数字文本（非负整数），行级校验与阻止保存在保存计划完成（design §12.4）。
			 * @param {object} row - 行状态。
			 * @param {number} index - 行号。
			 * @returns {object} 元素。
			 */
			const concMaxCell = (row, index) =>
				jsxRuntime.jsx("input", {
					type: "text",
					inputMode: "numeric",
					className: "dsafm_input",
					value: row.max,
					"aria-label": t("card.cmap.col.max"),
					disabled: !writable,
					onChange: (event) => patchConcRow(index, { max: event.target.value }),
				});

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
				return !Number.isFinite(parsedMax) || parsedMax < 0 || Math.floor(parsedMax) !== parsedMax;
			};
			/**
			 * 并发映射行：审查模型 → 上限 → 删除，三列布局由 `.dsafm_cmap_row` 的 grid 定义；
			 * 行级错误（判重／路由不可解析／上限非法）与「保存时不保留」说明挂在行网格下方，
			 * 位置与配色沿用父模型映射的行级提示（design §12.4 复用同一行编辑模式）。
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
										onClick: () => updateConcRows(concDisplayRows.filter((entry, position) => position !== index)),
										children: t("card.map.remove"),
									}),
								],
							}),
							duplicateConcRow(row)
								? jsxRuntime.jsx("div", { className: "dsafm_map_dup", children: t("card.cmap.duplicate") })
								: null,
							model.length > 0 && parseConcurrencyRoute(model) === null
								? jsxRuntime.jsx("div", { className: "dsafm_map_dup", children: t("card.cmap.badRoute") })
								: null,
							concMaxInvalid(row)
								? jsxRuntime.jsx("div", { className: "dsafm_map_dup", children: t("card.cmap.badMax") })
								: null,
							model.length === 0
								? jsxRuntime.jsx("div", { className: "dsafm_map_note", children: t("card.cmap.incomplete") })
								: null,
						],
					},
					String(index),
				);
			});

			/** 模型并发映射行（需求增补 H6）：全宽三列行表，复用父映射行编辑模式；增删改只暂存、保存才写库。 */
			const concurrencyModelsRow = () =>
				fieldShell({
					label: t("card.field.concurrencyModels"),
					path: CONCURRENCY_MODELS_PATH,
					hint: t("hint.concurrency.models"),
					helpText: t("help.concurrency.models"),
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
							],
						}),
				});

			// 额外取证目录行级判重（design §7.2）：按规范身份键计数（同一工作区不同 Windows 拼写
			// 视为重复），与保存计划同一键；行级错误显示也按该键取计数。
			const edirWorkspaceCounts = new Map();
			for (const row of edirDisplayRows) {
				const workspace = typeof row.workspace === "string" ? row.workspace.trim() : "";
				if (workspace.length === 0) continue;
				const key = edirWorkspaceKey(workspace);
				edirWorkspaceCounts.set(key, (edirWorkspaceCounts.get(key) ?? 0) + 1);
			}
			/**
			 * 额外取证目录行内编辑补丁：行草稿进工作副本，保存才写库。
			 * @param {number} index - 行号。
			 * @param {object} patch - 行字段补丁。
			 * @returns {void}
			 */
			const patchEdirRow = (index, patch) =>
				updateEdirRows(edirDisplayRows.map((row, position) => (position === index ? { ...row, ...patch } : row)));
			/**
			 * 行目录子控件补丁：第 `dirIndex` 个子控件的文本改写（数组元素与控件文本逐字对应）。
			 * @param {number} index - 行号。
			 * @param {number} dirIndex - 目录子控件序号。
			 * @param {string} text - 新文本。
			 * @returns {void}
			 */
			const patchEdirDirectory = (index, dirIndex, text) =>
				patchEdirRow(index, {
					directories: (Array.isArray(edirDisplayRows[index]?.directories) ? edirDisplayRows[index].directories : []).map(
						(dir, position) => (position === dirIndex ? text : dir),
					),
				});
			/**
			 * 行目录子控件增删：追加空串条目（空白子控件不入保存计划）或删除指定位序条目。
			 * @param {number} index - 行号。
			 * @param {number} [dirIndex] - 待删除的子控件序号（缺省＝追加）。
			 * @returns {void}
			 */
			const updateEdirDirectories = (index, dirIndex) => {
				const current = Array.isArray(edirDisplayRows[index]?.directories) ? [...edirDisplayRows[index].directories] : [];
				const next = dirIndex === undefined ? [...current, ""] : current.filter((entry, position) => position !== dirIndex);
				patchEdirRow(index, { directories: next });
			};
			/**
			 * 额外取证目录行（design §6.1/§7.2 一目录一控件）：工作区 → 目录子控件列（每个目录
			 * 一个文本输入＋删除按钮，行尾「添加目录」追加空白子控件）→ 删行，三列布局由
			 * `.dsafm_edir_row` 的 grid 定义；行级错误（工作区非绝对／判重／目录形态非法／目录缺失）
			 * 与「保存时不保留」说明挂在行网格下方，位置与配色沿用两映射表的行级提示。目录真实
			 * 解析与可用性由宿主侧核验；子控件文本与配置数组元素逐字一致（只 trim，不改写）。
			 */
			const edirRows = edirDisplayRows.map((row, index) => {
				const workspace = typeof row.workspace === "string" ? row.workspace.trim() : "";
				const dirs = edirFilledDirsOf(row.directories);
				return jsxRuntime.jsxs(
					"div",
					{
						className: "dsafm_map_rowwrap",
						children: [
							jsxRuntime.jsxs("div", {
								className: "dsafm_edir_row",
								children: [
									jsxRuntime.jsx("input", {
										type: "text",
										className: "dsafm_input",
										value: typeof row.workspace === "string" ? row.workspace : "",
										placeholder: t("card.edir.placeholder.workspace"),
										"aria-label": t("card.edir.col.workspace"),
										disabled: !writable,
										onChange: (event) => patchEdirRow(index, { workspace: event.target.value }),
									}),
									jsxRuntime.jsxs("div", {
										className: "dsafm_edir_dirs",
										children: [
											...(Array.isArray(row.directories) ? row.directories : []).map((dir, dirIndex) =>
												jsxRuntime.jsxs(
													"div",
													{
														className: "dsafm_edir_dir",
														children: [
															jsxRuntime.jsx("input", {
																type: "text",
																className: "dsafm_input",
																value: typeof dir === "string" ? dir : "",
																placeholder: t("card.edir.placeholder.directories"),
																"aria-label": t("card.edir.directoryAria"),
																disabled: !writable,
																onChange: (event) => patchEdirDirectory(index, dirIndex, event.target.value),
															}),
															jsxRuntime.jsx("button", {
																type: "button",
																className: "dsafm_button dsafm_map_del",
																disabled: !writable,
																onClick: () => updateEdirDirectories(index, dirIndex),
																children: t("card.map.remove"),
															}),
														],
													},
													String(dirIndex),
												),
											),
											jsxRuntime.jsx("button", {
												type: "button",
												className: "dsafm_button dsafm_edir_adddir",
												disabled: !writable,
												onClick: () => updateEdirDirectories(index),
												children: t("card.edir.addDirectory"),
											}),
										],
									}),
									jsxRuntime.jsx("button", {
										type: "button",
										className: "dsafm_button dsafm_map_del",
										disabled: !writable,
										onClick: () => updateEdirRows(edirDisplayRows.filter((entry, position) => position !== index)),
										children: t("card.map.remove"),
									}),
								],
							}),
							workspace.length > 0 && edirAbsoluteLike(workspace) !== true
								? jsxRuntime.jsx("div", { className: "dsafm_map_dup", children: t("card.edir.workspaceNotAbsolute") })
								: null,
							workspace.length > 0 && edirWorkspaceCounts.get(edirWorkspaceKey(workspace)) > 1
								? jsxRuntime.jsx("div", { className: "dsafm_map_dup", children: t("card.edir.dupWorkspace") })
								: null,
							workspace.length > 0 && dirs.length === 0
								? jsxRuntime.jsx("div", { className: "dsafm_map_dup", children: t("card.edir.badDirectories") })
								: null,
							workspace.length > 0 && dirs.length > 0 && dirs.some((dir) => edirAbsoluteLike(dir) !== true)
								? jsxRuntime.jsx("div", { className: "dsafm_map_dup", children: t("card.edir.badDirectories") })
								: null,
							workspace.length === 0
								? jsxRuntime.jsx("div", { className: "dsafm_map_note", children: t("card.edir.incomplete") })
								: null,
						],
					},
					String(index),
				);
			});

			/** 额外取证目录行（design §6.1/§7.2）：全宽三列行表，复用并发映射行编辑模式；增删改只暂存、保存才写库。 */
			const extraDirsRow = () =>
				fieldShell({
					label: t("card.field.extraDirectories"),
					path: EXTRA_DIRS_PATH,
					hint: t("hint.evidence.local.extraDirectories"),
					helpText: t("help.evidence.local.extraDirectories"),
					// 恢复默认：丢弃工作副本并暂存整表 clear。
					onReset: () => {
						setEdirTableState(null);
						stageClear(EXTRA_DIRS_PATH);
					},
					control: (controlId, describedby) =>
						jsxRuntime.jsxs("div", {
							className: "dsafm_map",
							id: controlId,
							"aria-describedby": describedby,
							children: [
								jsxRuntime.jsxs("div", {
									className: "dsafm_edir_head",
									children: [
										jsxRuntime.jsx("span", { children: t("card.edir.col.workspace") }),
										jsxRuntime.jsx("span", { children: t("card.edir.col.directories") }),
										jsxRuntime.jsx("span", { children: t("card.map.col.action") }),
									],
								}),
								...edirRows,
								jsxRuntime.jsx("button", {
									type: "button",
									className: "dsafm_button dsafm_map_add",
									disabled: !writable,
									onClick: () => updateEdirRows([...edirDisplayRows, { workspace: "", directories: [] }]),
									children: t("card.map.add"),
								}),
							],
						}),
				});

			/** 接管预设行：多选 picker 勾选只暂存，保存才写库。 */
			const presetsRow = () =>
				fieldShell({
					label: t("card.presets.label"),
					path: ["trigger", "presets"],
					hint: t("hint.trigger.presets"),
					helpText: t("help.trigger.presets"),
					onReset: () => stageClear(["trigger", "presets"]),
					control: (controlId, describedby) =>
						PresetPicker({
							t,
							rpcCall,
							id: controlId,
							describedby,
							selected: displayPresets,
							writable,
							onChange: (next) => stageValue(["trigger", "presets"], next),
						}),
				});

			// 打开即见＋字段顺序（requirements §6.1 字段类目；FIELDS 与五个专用控件逐行竖排，无分区标题）：
			// 接管预设 → 触发两行 → 默认审查模型 → 父模型映射 → 并发与排队（模型并发映射表＋五项简单字段）
			// → 可信上下文与历史补取五键 → 取证与授权（历史工具开关、跨轮持续授权、额外取证目录行表）
			// → 高级其余行；插件标题/描述由宿主页面自己画。
			// global 作用域的醒目提示渲染在表单顶部、第一个字段之前（design §7.2.0）；
			// 空全局默认条目（configured 空串）用 globalUnset 键，与不可用条目互斥、至多一条。
			const globalWarns = issuesOf(issues, "global").map((issue, index) =>
				modelIssueLine(t, isGlobalUnsetIssue(issue) ? "warn.modelIssue.globalUnset" : "warn.modelIssue.global", issue),
			);
			return jsxRuntime.jsxs("div", {
				className: "dsafm_form",
				children: [
					writable ? null : jsxRuntime.jsx("p", { className: "dsafm_readonly", role: "status", children: t("card.readonly") }),
					...globalWarns,
					presetsRow(),
					...FIELDS.filter((field) => field.section === "trigger").map((field) => fieldRow(field)),
					modelRow(),
					mapRow(),
					concurrencyModelsRow(),
					...FIELDS.filter((field) => field.section === "concurrency").map((field) => fieldRow(field)),
					...FIELDS.filter((field) => field.section === "context").map((field) => fieldRow(field)),
					...FIELDS.filter((field) => field.section === "evidence").map((field) => fieldRow(field)),
					extraDirsRow(),
					...FIELDS.filter((field) => field.section === "advanced").map((field) => fieldRow(field)),
					jsxRuntime.jsxs("div", {
						className: "dsafm_footer",
						children: [
							phase === "failed"
								? jsxRuntime.jsx("p", {
										className: "dsafm_failed",
										role: "status",
										children: error === "" ? t("card.failed") : `${t("card.failed")}${/[\u3400-\u9fff]/u.test(t("card.failed")) ? "：" : ": "}${error}`,
									})
								: null,
							// 唯一「保存」：无改动/有非法值/保存中置灰（requirements §6.1；置灰条件与官方 blocked 字段同款）。
							jsxRuntime.jsx("button", {
								type: "button",
								className: "dsafm_save",
								disabled: !writable || blocked,
								onClick: save,
								children: phase === "saving" ? t("card.saving") : t("card.save"),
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
			/** 控制器；未服务或读取异常时返回 undefined（此时按 auto 处理）。 */
			const controllerOf = () => {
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

			// 设置表单（requirements §6.1／design §7.2）：本包详情页 `plugins.bundle.config`（keyed，键＝包名），生命周期由 `whileServed` 管理——
			// 宿主没服务本命名空间（或行被停用）时不挂表单，避免读不到控制器的空卡；宿主恢复服务时自动重挂。
			// 数据源是 `configForms.get(行id)` 控制器（getSnapshot/subscribe/mutate）；组件自取控制器，
			// bundle 级槽的 owner props 只有 `view:'page'`（不注入 form），不注册 `plugins.row.config`（落点唯一）。
			ctx.effect(
				() =>
					ctx.configForms.whileServed([NS], () =>
						ctx.slots.inject("plugins.bundle.config", () =>
							ctx.slots.register(
								{
									name: "plugins.bundle.config",
									key: PACKAGE_NAME,
									locale: NS,
									inject: () => ({
										scope: ctx.configForms.get(NS),
										rpcCall: call,
										useNsT,
									}),
								},
								SettingsCard,
							),
						),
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
						inject: () => ({ rpcCall: call, sessionIdOf, subscribeSessions, useNsT }),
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
			ctx.slots.inject("conversation.input.dock", () =>
				ctx.slots.register(
					{
						name: "conversation.input.dock",
						id: NS,
						order: 10,
						locale: NS,
						inject: () => ({ rpcCall: call, sessionIdOf, subscribeSessions, useNsT, publishPending, resolveLocalized }),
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
						inject: () => ({ rpcCall: call, sessionIdOf, useNsT }),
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
						inject: () => ({ rpcCall: call, sessionIdOf, subscribeSessions, useNsT }),
					},
					ReviewView,
				);
				viewTabDispose = dispose;
				return dispose;
			};
			ctx.slots.inject("conversation.view", registerReviewView);

			// 页签标签随插件界面语言换词（design §7.5 页签合同）：宿主 viewTabs/refreshViews 只在
			// slots.subscribe、ctx.locale、开发者工具开关三类触发上重投影（rc.5 实码），插件语言档
			// 不在其中——label thunk 虽然每次投影现读，但没人触发投影就永远不重读。这里在设置行被
			// 服务期间（其挂载由宿主设置镜像 hydration 驱动，与是否打开设置页无关）订阅控制器快照：
			// nsT 文本与**页签当前投影文本**（viewTabLabel）不同时——保存换档，或受服务挂点对表
			//（语言档可能早已是强制档而页签仍停在 auto 投影，如整页重载后）——先注销旧条目再按同 id
			// 重注册：两次条目表变更各自触发 slots.subscribe（宿主微任务批量合并），refreshViews 现读
			// 新 thunk 换词；直接同 id 重注册会被宿主碰撞检查抛错，必须先注销旧条目再按同 id 重注册。
			// 文本未变、保存失败（快照不变）、auto 档（文本
			// 由宿主 locale 决定，宿主自己会触发）都不动条目。
			ctx.effect(
				() =>
					ctx.configForms.whileServed([NS], () => {
						const controller = controllerOf();
						if (typeof controller?.subscribe !== "function") return () => {};
						/** 快照变更与受服务挂点共用的对表：与页签投影文本不同才换词；未投影过（null）
						 *  先静默钉基线——尚无可见页签就无错位可修，首次投影本就现读 thunk。 */
						const reconcile = () => {
							const next = nsT("view.review");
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
						//（整页重载后、或换档保存发生在设置行从未被服务的会话里）。
						reconcile();
						return () => {
							disposeConfig();
						};
					}),
				"approve-for-me: view tab label refresh",
			);

			// 记录表近似行（可选，默认关；design §8.5）：内部自回退，任何失败只写 window.__dsafmProbe，不影响上面五个挂点。
			registerLegacyRow(ctx, call, sessionIdOf, (key) => {
				// 近似行按当前语言档现取；结局闭集探测未命中时回退原值（auto 档键名回显的同一语义）。
				try {
					return nsT(key);
				} catch {
					return key;
				}
			});

		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
