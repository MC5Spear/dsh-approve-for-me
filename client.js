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
		 * 官方警告图标（12px；design §7.2.0 宿主连接指示器同款）：分置醒目提示行与本地文件
		 * 取证不可用提示共用同一构造——同一宿主图标只引用一次，导出名有变时只改这一处。
		 * 渲染时按次构造，不在模块加载期调用 jsxRuntime：样式抽取等夹具以空依赖装载本文件。
		 */
		const warningIcon = () => jsxRuntime.jsx(primitives.IconWarningOutlineRegular, { size: 12 });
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
			["session-store-capacity-full", "composer.error.storeCapacityFull"],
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
			"card.map.targetIncomplete": "本行未选审查模型或引用不完整，保存时不保留该行。",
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
			"warn.modelIssue.globalUnset": "默认审查模型未设置。若用到这一设置，插件会用执行助手当前的模型发起独立审查，不在执行助手的会话里作判断。",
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
			"card.effort.unsupported": "（模型不支持）",
			"effort.default": "自动选择",
			"card.override": "已单独设置",
			"group.scope": "接管范围与审批规则",
			"group.modelRules": "模型选择规则",
			"group.manual": "人工审批",
			"group.queue": "排队与并发",
			"group.modelUsage": "模型用量",
			"group.records": "审查记录",
			"group.language": "语言与通知",
			"card.resetField": "恢复默认",
			"card.save": "保存",
			"card.saving": "保存中…",
			"card.failed": "未能保存。修改内容已保留，可以重试。",
			"card.confirmTimeout": "保存已提交，但 5 秒内未收到宿主回推的配置快照，暂不能确认已生效。请勿重复提交；可点「重新读取」核对，或稍后重新打开设置页核对用户层标记与生效值。",
			"card.reread": "重新读取",
			"card.unresetNote": "恢复默认未完全生效：该字段仍留在用户配置层（宿主把单个字段的 unset 改写为继承值），原继承值被固定、不随基础层变化；同节其他覆盖保持不变。逐字段删除待宿主提供等价接口。",
			"card.verifyMismatch": "保存已提交，但回读与写入不符（字段：{v}）；草稿已保留，可重试。",
			// 【设置保存生效层核对】生效层核对：用户层已相符但生效值未应用（宿主物化滞后或改写）。
			"card.verifyEffectiveMismatch": "保存已写入用户层，但生效值与写入不符（字段：{v}）；可点「重新读取」核对或稍后重试。",
			"card.invalidNumber": "请填数字；留空表示使用默认值。",
			"seconds.resolved": "生效：{v}",
			"seconds.draft": "草稿：{v}",
			"seconds.unit": "秒",
			"seconds.below": "小于 0.1 秒",
			"card.readonly": "当前页面不可写入设置：保存须从本机回环地址（如 127.0.0.1 或 localhost）访问；要改配置，请编辑本实例的用户配置（profile patch）。",
			"help.expand": "说明",
			"help.collapse": "收起说明",
			"help.trigger.presets": "是否接管逐次按会话当前使用的预设判定：命中清单内条目时，由本插件接管升权审批——做规则检查、独立模型审查并留审查记录；未命中的预设保持宿主原流程。清单为空时任何已知预设都不接管；预设无法识别（如服务缺失、读取失败或没有可用预设信息）时改按「无法识别权限预设时」字段的设置处置：默认保持宿主原审批流程，选择「继续自动审查」才接管。选项、说明与默认标记来自宿主目录。",
			"help.trigger.unknown": "读不到会话权限预设时的处置。保持宿主原审批流程＝不接管；继续自动审查＝视为命中接管范围。可能原因包括服务缺失、读取失败或没有可用预设信息。",
			"help.trigger.auditEverySkip": "开启后，每次因预设不匹配而跳过的审批都逐条记录；关闭时同一会话同一原因只记录一条。只改变跳过记录的数量，不影响接管与审批本身。",
			"help.reviewer.parentModelRules": "按执行助手的模型选择审查模型：每条规则含作用范围（任意 provider，或指定 provider 下的完整模型 id）与审查模型、推理强度。会话选择更优先；命中时先于全局默认；未命中按其余层解析。同一作用范围与执行助手模型只能有一条规则，重复的行不能保存。旧字典继续参与匹配：纯模型 id 键按任意 provider 读取；含斜杠的旧键会在表中请求确认原意，确认前按原值读取，不自动改写。",
			"help.reviewer.model": "全局默认的审查模型与推理强度。模型引用形如 provider/model；推理强度留空表示自动选择：模型支持 `low` 就使用 `low`，否则不指定、由模型默认值决定；各模型是否支持 `low`、默认强度以所用模型为准。解析顺序为会话选择 → 按执行助手的模型映射 → 全局默认；全局默认未设置时使用执行助手的当前模型，独立于执行助手会话发起一次审查调用。未为会话选模型且没有匹配规则，或在会话或规则中选出的模型不可用时，才会用到默认值。",
			"help.reviewer.timeoutMs": "排队通常单独计时。开启「排队计入审查时限」后，排队也占用这段时间。重试不会重新计时。",
			// 「没有有效结论」内嵌 \u2060 词连接符：中文逐字换行会把「有效」拆开（如「没有有／效结论」），
			// 连接符把该短语钉成不可断整体；此处是转义写法，运行时等价于不可见连接符，词义不变。
			"help.reviewer.maxTokens": "token 是模型计量文本的单位。本项设置审查输出的 token 上限。0 不向模型传输出上限，由模型或供应商默认值决定。推理模型可能先把额度用于推理，上限过小可能导致没\u2060有\u2060有\u2060效\u2060结\u2060论（正文为空，按审查故障处理）；具体数值因模型与推理强度而异。",
			"help.human.timeoutMs": "人工作答等待上限（毫秒），仅在「自动审查未允许时＝交给人工决定」时使用。0 表示立即拒绝，不是无限等待。到点按拒绝结算，原因写明人工作答超时。",
			"help.human.timeoutFrom": "人工作答计时的起点：从审批请求起算＝交人工只使用剩余时间；从交人工起算＝交人工时重新开始计时。",
			"help.mode": "总开关：规则检查＋LLM 审查＝正常接管。切换为「完全不接管」后，新的升权请求不再由插件接管、按宿主原审批流程处理；已在审查或排队中的请求按开始时的规则走完；此前写入委派子会话的审批策略与身份、审查记录和会话模型选择都保留。",
			"help.allowEscalationTo": "可自动批准的最高权限，只限制可送审或允许的升权范围；范围内仍须通过规则检查与模型审查，不等于自动批准全部操作。完全访问（默认）＝最宽；工作区内修改＝超出工作区写入的升权不放行。",
			"help.unknownSubject": "无法辨认本次实际操作（如回查不到命令或参数）时的处置。直接拒绝＝不调用模型、立即拒绝；带缺失说明继续审查＝携带已取得的参数与上下文继续审查，缺失明确标记，不把缺失当作安全。",
			"help.fallback": "分叉会话可像主会话一样转给人工。这两类会话能否在审查结束前作答，由「审查期间显示人工审批卡片」另行设置。",
			"help.ui.inject": "发给执行助手（发起工具操作的 Agent）的审批通知范围：允许、拒绝、超时和故障＝四类都发送；仅拒绝、超时和故障＝允许不发送；选择「不发送」＝一条都不发送。审查记录视图的显示不受本开关影响。",
			"help.ui.injectMaxBytes": "发给执行助手的单条通知的字节上限，超出截断并附截断标记；0 不裁剪。限制对象只是通知，审查记录按会话独立保留，与该上限无关。",
			"help.tools": "纳入自动审批的工具名单，每行一个工具名。空清单覆盖所有工具的升权审批；填写后只处理名单内工具的升权请求，其余工具保持宿主原流程。",
			"help.denyPatterns": "文本拒绝规则，每行一条正则表达式（正则表达式是文本匹配规则，不是完整命令语义分析）。匹配对象是受支持深度内的全部字符串参数值，不只命令字段；包含危险词的说明文本也可能命中。普通正则默认忽略大小写；写成 /source/flags 形式时按所填标志匹配，未写标志时与普通正则一样忽略大小写。命中即直接拒绝：不调用模型、不交人工，模型和人工都不能推翻。空清单只关闭这层文本匹配，可自动批准的最高权限、无法识别操作等其他检查不受影响；保存与装载时逐行校验（与执行同一解析与容量约束），不可编译的行会被拒绝保存；万一运行期仍不可执行，整批按检查失败处理（拒绝并留痕），不静默跳过。",
			"composer.label": "审查模型",
			"composer.followGlobal": "跟随全局（清除本会话选择）",
			"composer.followGlobalShort": "跟随全局",
			"composer.title": "本会话的审查模型；独立于执行助手调用，点开可只给这个会话指定",
			"composer.empty": "没有可选模型",
			"composer.catalogFailed": "模型目录读取失败，暂时无法选择审查模型；请检查模型目录服务后，切换会话或刷新页面重试。",
			"composer.failed": "切换失败",
			"composer.error.invalidModelRef": "模型引用不合法，应形如 provider/model",
			"composer.error.storeUnwritable": "会话级选择写入失败：本地存储不可写。",
			"composer.error.storeCapacityFull": "会话级选择条目已满，本次未保存；已有会话的选择保持不变。在其他会话改选「跟随全局」不会腾出位置——该会话的「跟随全局」仍是已保存的一条选择记录，同样占用容量。",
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
			"preset.builtin.auto-approve.label": "自动审批",
			"preset.builtin.auto-approve.description": "默认使用与 `workspace-write` 相同的沙箱和审批策略。符合接管条件的升权请求先由插件审查。",
			"card.valueUnset": "未设置",
			"unit.bytes": "字节",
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
			"cardstate.reviewing": "正在审查",
			// 发送确认两相的状态行：等待相标题用 6.4.3 批准原文并说明接管卡不可答（应答入口在
			// 发送确认卡）；恢复相用 6.4.3 的「已同意发送」原文（原文尚未交给传输层）。
			"cardstate.waiting": "等待你决定",
			"cardstate.waiting.deny": "自动审查结论为拒绝：{reason}",
			"cardstate.waiting.timeout": "自动审查超时，未取得有效结论",
			"cardstate.waiting.queueTimeout": "排队等待超时，未进入模型审查",
			"cardstate.waiting.assembleTimeout": "装配阶段超时，材料尚未固定",
			"cardstate.waiting.error": "自动审查未能完成。这不是操作危险的判定。",
			"countdown.seconds": "等待你决定。若未作答，{n} 秒后自动拒绝。",
			"countdown.review": "正在审查，还剩 {n} 秒",
			"dock.title": "等待审批",
			"dock.reasonFallback": "工具 {toolName} 请求越权执行",
			"dock.command": "关联命令",
			"dock.expand": "展开",
			"dock.collapse": "收起",
			"dock.reject": "拒绝",
			"dock.allowOnce": "允许一次",
			"dock.answerFailed": "应答提交失败，可重试或等待自动结算",
			// 发送确认挑战面板（发送确认暂停恢复浏览器接线，design §7.1/§4.1.1）：面板只呈现服务端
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
			"pending.runtimeUnavailable": "审批运行时未接入，暂时无法显示待决审批。",
			"pending.reason": "原因：{v}",
			"dock.refreshFailed": "未能刷新审批状态。当前显示的是上次读取的内容，暂不能在此作答。",
			// 常驻安全边界说明（design §7.4 就近最小集合）：按服务端真实 state/stage/cause 分派
			// 排队／固定／未审查转人工三态，另为 error 转人工与未知阶段保留只含停止途径的保守
			// 分支；不折叠进帮助、不用弹窗，卡片在场即常驻可见。
			"dock.notice.queued": "本次材料将在取得执行位、开始审查时固定；固定前发送的消息、更正或撤销仍会影响本次判断，排队发送不是紧急停止。",
			"dock.notice.fixed": "本次自动判断以审查开始时固定的材料为准；此后发送的消息、更正或撤销不改变本次自动判断。",
			"dock.notice.unreviewed": "本次请求未进入模型审查，未固定审查材料；现在等待你在本卡上的决定。",
			"dock.notice.stop": "需要阻止时：在自动结算前点本卡「拒绝」（先于自动结算作答即生效，已结算不能改判）；或使用宿主确实能取消原始工具请求的操作并确认取消结果。双 Esc 在等待期间被抑制，不能取消；关闭页面、刷新或断连也不取消。",
			// 待答阶段提示：assembling 表示已取得执行位、正在固定材料，不冒充排队或未审查。
			"dock.notice.sealing": "已取得执行位，正在固定本次材料；固定完成前发送的消息、更正或撤销仍会影响本次判断。",
			"view.review": "审查记录",
			"view.needSession": "请先打开一个会话",
			"view.empty": "当前没有可显示的审查记录。",
			"view.loading": "读取中…",
			"view.loadFailed": "读取审查记录失败",
			// 列表刷新失败但已有上次成功内容：旧结果保留且必须明确标旧（requirements §7.3:788），
			// 与详情侧的 view.staleDetail 同口径；失败原因由 view.loadFailed 同行保留。
			"view.staleList": "未能刷新。当前显示的是上次读取的内容。",
			"view.readFailedEmpty": "未能读取审查记录。",
			"view.detailLoadFailed": "未能读取这条记录的详情。",
			"view.detailMissing": "未找到该记录：可能已随轮转清理，或不在当前回读窗口内",
			"view.partial": "只读到了部分内容。",
			"view.staleDetail": "未能刷新。当前显示的是上次读取的内容。",
			"view.noOutcomeUnknown": "无法确认最终审批结果。",
			"view.reload": "重新读取",
			"view.retry": "重试",
			"view.count": "共 {n} 条",
			"view.count.one": "共 {n} 条",
			"view.refresh": "刷新",
			"view.disabled": "审查记录视图已关闭（ui.trace.ownView = false）",
			"view.unpersistedBanner": "部分记录未持久化，插件重启后会丢失",
			"view.recordUnpersisted": "该条记录或其中一部分未持久化，插件重启后对应内容会丢失",
			"view.unpersistedTag": "未持久化",
			"view.legacyRow": "旧版本记录",
			"view.retention": "记录跟随产生它的会话。界面每次回读最近一个窗口（默认 200 条，随 ui.trace.maxRecords 可配置）；单字段详情长度按 ui.trace.maxBytes（默认 8192 字节）在读取时裁剪，0 表示不裁剪；已结束会话文件数超过 ui.trace.diskKeepSessions 或总占用超过 ui.trace.diskMaxBytes 时，只删除最久未写入的已结束会话；0 表示关闭该维度自动清扫，不删除已有记录。减少采集不删除已有记录；需长期留存请在清扫前备份。",
			"list.outcome": "最终审批：{v}",
			"list.decision": "模型结论：{v}",
			"view.noOutcome": "本次未记录最终审批结果。",
			"view.reasonDefaulted": "审查器未提供理由",
			"decision.allow": "放行（allow）",
			"decision.allowed-once": "放行（allowed-once）",
			"decision.deny": "拒绝（deny）",
			"decision.rejected": "拒绝（rejected）",
			"decision.timed-out": "超时（timed-out）",
			"decision.error": "失败（error）",
			"decision.cancelled": "取消（cancelled）",
			"decision.unavailable": "不可用（unavailable）",
			"time.total": "工具总计 {x} = 执行 {y} + 审批 {z}",
			"time.approvalOnly": "审批 {z}",
			"time.unmatched": "未匹配到工具行",
			"time.queue": "排队 {n}",
			"time.review": "审查 {n}",
			"time.human": "人工 {n}",
			"detail.outcome": "最终审批结果",
			"detail.decision": "模型结论",
			"detail.decisionSource": "决定方式",
			"detail.stage": "环节",
			"detail.actualModel": "实际模型",
			"detail.requestedModel": "请求路由",
			"detail.effort": "推理强度",
			"detail.routeLayer": "模型选择来源",
			"detail.fallbackReason": "回退原因",
			"detail.attempts": "尝试次数",
			"detail.usage": "用量",
			"detail.estimatedInput": "估算输入",
			"detail.providerWaitMs": "供应商等待",
			"detail.risk": "风险",
			"detail.riskSource": "风险来源",
			"detail.authorization": "授权",
			"detail.authorizationSource": "授权来源",
			"detail.rationale": "理由",
			"detail.rationaleSource": "理由来源",
			"detail.investigation": "调查摘要",
			"detail.finishReason": "停止原因",
			"detail.failureCategory": "失败类别",
			"detail.failureStage": "失败环节",
			"detail.degraded": "缺失或异常情况",
			"detail.preset": "接管预设",
			"detail.origin": "归属",
			"detail.escalation": "升权目标",
			"detail.capture": "采集档",
			"detail.persisted": "持久化",
			"detail.writeError": "写入失败原因",
			"detail.recordedAt": "记录时间",
			"detail.schemaVersion": "记录格式版本",
			"detail.toolArgsSummary": "参数摘要",
			"detail.requestReason": "申请理由",
			"detail.cwd": "工作目录",
			"detail.cwdUnknown": "工作目录未知",
			"detail.callId": "调用标识",
			"detail.reviewId": "记录标识",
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
			// 评分/理由/授权的取值来源注记（design §8.4）：模型实报、未提供、非法值与
			// 插件补写可区分；补写值不冒充模型实际报告。
			"score.note.model": "模型实报",
			"score.note.pluginDefault": "插件按规则补写（非模型报告）",
			"score.note.missing": "未报告（插件按规则补写）",
			"score.note.invalid": "值非法（插件按规则补写）",
			"score.value": "{v}（{note}）",
			"usage.inputTokens": "输入 {n}",
			"usage.outputTokens": "输出 {n}",
			"usage.totalTokens": "合计 {n}",
			"usage.cacheReadTokens": "缓存读取 {n}",
			"usage.cacheWriteTokens": "缓存写入 {n}",
			"usage.reasoningTokens": "推理 {n}",
			"source.model": "模型（model）",
			"source.failure": "失败（failure）",
			"source.unknown": "未知（unknown）",
			"finishReason.stop": "正常结束（stop）",
			"finishReason.tool-calls": "工具调用（tool-calls）",
			"finishReason.length": "达到生成上限（length）",
			"finishReason.max-tokens": "达到输出上限（max-tokens）",
			"finishReason.error": "流错误（error）",
			"finishReason.aborted": "流中止（aborted）",
			"finishReason.unknown": "未记录（unknown）",
			"capture.off": "不采详情（off）",
			"capture.summary": "摘要（summary）",
			"capture.full": "全文（full）",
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
			"degraded.queue-full": "队列已满（queue-full）",
			"degraded.read-failed": "记录读取失败（read-failed）",
			"degraded.corrupt-lines": "记录文件存在损坏行，只读到部分内容（corrupt-lines）",
			"degraded.torn-line": "记录文件末行不完整，只读到部分内容（torn-line）",
			"degraded.file-store-failed": "记录写入失败，未持久化（file-store-failed）",
			"degraded.multi-writer": "检测到另一存活写者，多个实例共享同一记录目录不受支持（multi-writer）",
			"degraded.dir-unavailable": "记录目录不可用（dir-unavailable）",
			"degraded.runtime-unavailable": "审批运行时未接入（runtime-unavailable）",
			"degraded.inject-fail": "通知失败（inject-fail）",
			"degraded.entries-omitted": "执行块条数省略（entries-omitted）",
			"degraded.transcript-disabled": "上下文采集已主动关闭（transcript-disabled）",
			"degraded.trusted-entries-omitted": "可信上下文条数省略（trusted-entries-omitted）",
			"degraded.trusted-entry": "可信单条截断（trusted-entry:…）",
			"degraded.trusted-bytes-truncated": "可信上下文字节淘汰（trusted-bytes-truncated）",
			"degraded.trusted-disabled": "可信采集已主动关闭（trusted-disabled）",
			"degraded.backfill-failed": "历史补取失败（backfill-failed）",
			"degraded.legacy-history-disabled": "旧补取配置关闭历史工具（legacy-history-disabled）",
			// §8.2/§8.5.1 状态词——专用历史工具与旧补取迁移（§6.1）：旧键零值迁移为历史关闭、
			// 事实面不可用、旧返回事件上限到界与共享账本到界（budget-exhausted:〈项〉前缀族）。
			"degraded.ref-bindings-omitted": "引用绑定超防御上限省略（ref-bindings-omitted）",
			"degraded.evidence-queries-omitted": "取证查询超防御上限省略（evidence-queries-omitted）",
			"degraded.budget-exhausted": "资源预算到界：{item}",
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
			"degraded.delegation-brief": "委派会话的上级派单来源，可检索但不是授权来源（delegation-brief）",
			"degraded.fixed-version-unavailable": "无法取得封存固定版本，仅旧记录兼容（fixed-version-unavailable）",
			"degraded.pending-unavailable": "已接受待处理输入无法核验，旧宿主形态兼容（pending-unavailable）",
			"degraded.history-partial": "历史读取只完成部分范围（history-partial）",
			"degraded.history-unavailable": "无法读取获准会话的历史（history-unavailable）",
			"degraded.history-exhausted": "已达到本次历史返回数量上限（history-exhausted）",
			"degraded.breaker-open": "冷却中未执行（breaker-open）",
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
			// 不据缺席断言记录版本（design §7.4.1）。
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
			"stage.intake": "接收（intake）",
			"stage.passthrough": "不接管（passthrough）",
			"stage.screened": "筛选（screened）",
			"stage.queued": "排队（queued）",
			"stage.assembling": "装配（assembling）",
			"stage.reviewing": "审查（reviewing）",
			"stage.rechecking": "复核（rechecking）",
			"stage.waiting-human": "等待人工（waiting-human）",
			"stage.settled": "已结算（settled）",
			"stage.error": "错误（error）",
			"failureCategory.queue-timeout": "排队超时（queue-timeout）",
			"failureCategory.queue-full": "队列已满（queue-full）",
			"failureCategory.review-budget": "审查预算耗尽（review-budget）",
			"failureCategory.assemble-failed": "装配失败（assemble-failed）",
			"failureCategory.assemble-timeout": "装配超时（assemble-timeout）",
			"failureCategory.review-timeout": "审查超时（review-timeout）",
			"failureCategory.review-failed": "审查失败（review-failed）",
			"failureCategory.human-timeout": "人工等待超时（human-timeout）",
			"failureCategory.human-unavailable": "人工通道不可用（human-unavailable）",
			"failureCategory.plugin-stopped": "插件停止（plugin-stopped）",
			"failureCategory.invalid-verdict": "无效判定（invalid-verdict）",
			"failureCategory.internal-error": "内部错误（internal-error）",
			"failureCategory.unknown": "未知（unknown）",
			"origin.main": "主会话（main）",
			"origin.fork": "分叉会话（fork）",
			"origin.subagent": "子代理（subagent）",
			"origin.ambiguous": "归属不明（ambiguous）",
			"legacy.row": "【自动审批】{tool} · {decision} · 耗时 {duration}",
			"legacy.outcome.allowed-once": "放行",
			"legacy.outcome.rejected": "拒绝",
			"legacy.outcome.cancelled": "取消",
			"legacy.outcome.unavailable": "不可用",
			"field.trigger.unknown": "无法识别权限预设时",
			"field.trigger.auditEverySkip": "逐条记录预设不匹配的审批",
			"field.reviewer.timeoutMs": "审查时限",
			"field.reviewer.maxTokens": "审查输出上限（token）",
			"field.ui.humanCardDuringReview": "审查期间显示人工审批卡片",
			"field.ui.trace.ownView": "审查记录视图",
			"help.ui.trace.ownView": "开启时注册插件自有的审查记录视图（会话内列表与每轮对照）；关闭即不再注册，已保存的记录不受影响。",
			"hint.ui.trace.ownView": "是否注册插件自有的审查记录视图。",
			"field.ui.trace.capture": "记录采集档",
			"help.ui.trace.capture": "off 不采详情；summary 只采摘要字段（默认）；full 另采提示词、模型推理文本与输出全文（受字节上限约束，超出截断并留痕）。",
			"hint.ui.trace.capture": "审查记录采集多少内容：关闭、仅摘要或全文。",
			"field.ui.trace.turnSummary": "每轮耗时对照",
			"help.ui.trace.turnSummary": "开启时审查视图显示每轮「工具总计＝执行＋审批」的耗时对照块。",
			"hint.ui.trace.turnSummary": "审查视图是否显示每轮耗时对照块。",
			"field.ui.trace.legacyRow": "记录表近似行",
			"help.ui.trace.legacyRow": "开启时在宿主记录表添加一行「上下文」近似行，内容与注入行重复；默认关闭。",
			"hint.ui.trace.legacyRow": "是否在宿主记录表添加与注入行重复的近似行。",
			"field.ui.trace.maxRecords": "每会话回读窗口条数",
			"help.ui.trace.maxRecords": "每个会话回读的审查记录条数：审查视图按此显示最近若干条；只控制回读，不修改或删除文件。缺省 200 条。",
			"hint.ui.trace.maxRecords": "每个会话回读最近多少条审查记录；0 表示不读历史列表，审查视图只显示说明。",
			// 三项热生效记录设置（design B §3）：读窗只管回读；轮转阈值与文件数上限属磁盘保留，保存热生效。
			"field.ui.trace.diskKeepSessions": "会话文件数上限",
			"help.ui.trace.diskKeepSessions": "最多保留多少个已结束会话的记录文件；超出时只删除最久未写入的已结束会话。0 表示关闭该维度自动清扫，不删除已有记录。",
			"hint.ui.trace.diskKeepSessions": "已结束会话记录文件数上限；0 表示关闭。",
			"validate.min": "{label} 必须是不小于 {min} 的整数。",
			"field.ui.trace.maxBytes": "详情单字段字节上限",
			"help.ui.trace.maxBytes": "读取记录详情时单个字段的最大显示字节数；超出截断并标记，0 表示不裁剪。只影响读取显示，不截断写入，也不修改磁盘内容。",
			"hint.ui.trace.maxBytes": "详情单个字段最多显示多少字节；0 不裁剪。",
			"option.ui.trace.capture.off": "不采详情",
			"option.ui.trace.capture.summary": "仅摘要",
			"option.ui.trace.capture.full": "全文",
			"field.human.timeoutMs": "人工等待时限",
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
			"field.reviewer.interpreterHints": "解释器核对提示",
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
			"field.trigger.subagents": "委派子代理的接管方式",
			"option.trigger.subagents.review": "审查",
			"option.trigger.subagents.skip": "不接管",
			"hint.trigger.subagents": "按根预设覆盖委派子代理：审查时仍由本插件判断；不接管时交宿主原生审批。委派子代理不会转人工。",
			"help.trigger.subagents": "委派子代理没有人工备用。选择审查时，符合条件的请求仍由插件规则和模型审查；选择不接管时，升权请求保持宿主原生审批流程。默认审查。",
			"hint.reviewer.model": "全局默认的审查模型与推理强度；未设置时使用执行助手的当前模型。",
			"hint.reviewer.parentModelRules": "按执行助手模型匹配的规则表：命中时先于全局默认，会话选择更优先。",
			"hint.language.ui": "插件界面文案的语言。",
			"hint.language.agent": "发给审查模型的文本与给执行助手的通知，两者使用的语言。",
			"hint.reviewer.timeoutMs": "从准备材料到最后核对共用这段时间。0 表示立即超时。",
			"hint.reviewer.interpreterHints": "送审提示附带实际解释器语义核对提醒；缺省开启。",
			// 同 help.reviewer.maxTokens：「没有有效结论」内嵌 \u2060 词连接符防中文逐字换行拆词。
			"hint.reviewer.maxTokens": "审查输出的 token 上限（token 是模型计量文本的单位）；0 不向模型传输出上限，由模型或供应商默认值决定；推理模型可能先把额度用于推理，上限过小可能导致没\u2060有\u2060有\u2060效\u2060结\u2060论。",
			"hint.ui.humanCardDuringReview": "审查期间是否提前显示人工审批卡片。",
			"hint.human.timeoutMs": "人工作答的等待上限（毫秒），仅在「自动审查未允许时＝交给人工决定」时使用；此时 0 立即拒绝。",
			"hint.human.timeoutFrom": "人工作答从何时开始计时：审批请求发出时，或交人工时。",
			"hint.mode": "总开关；关闭后插件完全不接管。",
			"hint.allowEscalationTo": "插件可自动授予的最高权限档；更高的升权不会被自动批准。",
			"hint.unknownSubject": "无法辨认本次实际操作时的处置。",
			"hint.fallback": "有些请求会直接拒绝，例如命中拒绝规则。这些请求不会转给人工。由插件接管的委派子代理请求也不会转给人工。",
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
			// 证据预算 14 键的常驻说明（design §3.6/§7.2）：单位、生效缺省与 0 值语义。
			"help.concurrency.models": "模型并发映射表：每行填一个审查模型的完整路由（provider/模型 id）与该模型同时进行的审查上限。同一路由只能一行，重复不能保存；未选模型的行保存时不保留；上限 0 表示该模型不再启动新审查；未列出的模型不设模型级限制。保存后对之后的入队与许可判定生效，在途请求不抢占。",
			"help.concurrency.max": "全局并发窗：所有会话合计同时进行的审查总数上限。收紧不抢占在飞请求，只让新到请求排队或被拒；放宽后已排队请求立即按新值放行。0 表示不再启动任何新审查。",
			"help.concurrency.perSession": "会话并发窗：同一会话同时进行的审查数上限，默认 1 即逐条串行。实际并发不超过全局、会话、模型三个上限的最小值。",
			"help.concurrency.queueMax": "排队容量：并发窗满员时新请求全局合计最多排队这么多条，超过时不排队、本次不进入模型审查，按「自动审查未允许时」的设置处理：直接拒绝，或交人工决定（交人工时人仍可允许）。0 同样不排队。",
			"help.concurrency.queueTimeoutMs": "排队等待上限（毫秒）：排队超过该时长仍未取得执行许可的请求结束等待，通知写明排队环节与实际等待时长，后续按「自动审查未允许时」的设置处理。每条请求按发起时的取值计时；0 表示需要排队即按排队超时同步结束等待、不创建排队项；排队容量 0 则不入队、按队列已满结束等待——两者发生环节不同，当刻同样不进入模型审查。",
			"help.concurrency.queueCountsTowardReview": "排队是否计入自动审查的等待预算：默认关闭，排队等待不消耗审查预算（审查计时在取得许可后开始）；开启后从请求进入起连续计时，等待可耗尽预算并按超时结算。每条请求按进入时的开关取值执行。",
			// 预算、时限与轮次的展开帮助（design §3.6/§7.2）：生效值来源（未显式设置＝生效缺省）、
			// 单位、合法区间（非负整数；毫秒键上界 2147483647）、0 值语义与到界后果；
			// 帮助只陈述当前生效缺省、显式覆盖、恢复默认与下一请求生效（design §7.2）。
			"help.reviewer.interpreterHints": "是否在送审模型的提示里附带解释器核对提醒：按实际解释器（如 PowerShell、cmd）提醒核对赋值是否真正成功、路径展开、切换目录与出错后是否继续执行；实际解释器无法确认时改为一条中性提醒。缺省开启。关闭只移除这两段提醒文本：不关闭基本安全判断与硬性危险检查，也不授予或解除任何权限、不改变审批范围。保存后下一次审批生效，在途审批不变。",
			"auth.risk": "开启后，由审查模型核对旧授权是否仍适用于本次操作。如果模型判断错误，可能允许不该执行的操作。只有在模型能可靠核对时才开启。",
			// 四类风险双分支（design B 风险表）：当前生效句与「本次保存将开启或扩大」句各自按适用
			// 事实出现，共同风险句两分支同时适用时不重复。
			"risk.takeover.current": "命令接管当前开启。",
			"risk.takeover.expanded": "本次保存将开启或扩大命令接管范围。",
			"risk.takeover.risk": "接管范围越大，由插件自动审查的命令越多。",
			"risk.capture.current": "全文采集当前开启。",
			"risk.capture.full": "本次保存后将按全文档采集审查详情。",
			"risk.capture.risk": "全文采集会把提示词与模型回复的完整文本写入本地审查记录。",
			// 送审内容分组（requirements §6.4.3「选择发给审查模型的内容」原文；三态迁移状态行与
			// 草稿态单类句为待验收撰稿，语义按 design §7.2 送审内容分组）。
			"native.missing": "缺少 {component}，暂时不能读取本地文件来审查。请联系 DSH 管理员核对安装。",
			"native.unsupportedVersion": "暂时不能读取本地文件来审查。当前组件版本为 {installedVersion}，需要 {supportedVersions}。请检查 DSH 是否需要更新或修复。",
			"native.loadFailed": "本地文件取证组件未能加载。请查看加载错误，并请 DSH 管理员检查安装。",
			"native.unknown": "暂时不能读取本地文件来审查。原因未确认，请联系 DSH 管理员排查。",
			"native.impact": "目前不能用本地文件取证。如果其他证据足以核实本次操作，审查仍可继续；确实缺少必要证据时，不会自动允许。",
			"view.approvalEnded": "这次审批已结束。更改设置不会改变本次结果。",
			"view.stillAnswerable": "仍可在这张审批卡片上决定。",
			"datause.title": "审查会使用哪些资料",
			"datause.body": "自动审批会将判断所需的命令、相关对话和文件内容发送给所选的审查模型服务。这些资料可能包含项目中的私人信息、密码或密钥。启用前，请确认所选模型服务适合处理这些资料。",
			// TODO(sol): §6.4 未列迁移接受文案；以下仅为最小事实标签，不含解释性散文。
			"migration.title": "数据发送范围变化",
			"migration.pending": "需要接受",
			"migration.accepted": "已接受",
			"migration.dataSendingVersion": "数据发送版本：{v}",
			"migration.versionUnknown": "未记录",
			"migration.acceptedVia": "接受来源：{v}",
			"migration.acceptedVia.state-file": "设置页（state-file）",
			"migration.acceptedVia.config": "部署配置（config）",
			"migration.accept": "接受",
			"migration.accepting": "接受中",
			"migration.acceptFailed": "接受失败",
			"migration.installIncomplete": "安装未完成",
			"migration.installFailed": "安装失败",
			"migration.installUnknown": "安装状态未知",
			"migration.unavailable": "迁移状态不可用",
			"migration.reason": "原因：{v}",
			"card.clearStagedNote": "保存后取消此处的单独设置。",
			"value.off": "关闭",
			// TODO(sol): §6.4 尚未给出温度字段定稿；当前只用最小事实标签，不含说明散文。
			"todo.temperature.label": "温度",
			"todo.temperature.unset": "未指定",
			"todo.temperature.explicit": "数值",
			"todo.temperature.placeholder": "0–2",
			"todo.temperature.hint": "保存后对后续审查生效",
			"todo.temperature.help": "0–2",
			"todo.temperature.invalid": "请输入 0–2 的数值",
			"field.ui.trace.diskMaxBytes": "记录总占用上限（字节）",
			"help.ui.trace.diskMaxBytes": "已结束会话记录文件总占用超过该值时，与文件数上限一起按最久未写入清扫；0 表示关闭该维度自动清扫，不删除已有记录。",
			"hint.ui.trace.diskMaxBytes": "已结束会话记录总占用上限；0 表示关闭。",
			"hint.ui.trace.diskBothZero": "两个磁盘维度都为 0：不会自动删除记录，磁盘会增长。",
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
			"card.map.targetIncomplete": "No complete reviewer model is chosen on this row; it is not kept when saving.",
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
			"warn.modelIssue.globalUnset": "No default review model is set. When review falls back to this setting, the plugin makes a separate call to the assistant’s current model, outside the assistant’s session.",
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
			"card.effort.unsupported": " (unsupported by this model)",
			"effort.default": "Automatic",
			"card.override": "Set individually",
			"group.scope": "Approval scope and rules",
			"group.modelRules": "Model selection rules",
			"group.manual": "Manual approval",
			"group.queue": "Queue and concurrency",
			"group.modelUsage": "Model usage",
			"group.records": "Review records",
			"group.language": "Language and notifications",
			"card.resetField": "Reset to default",
			"card.save": "Save",
			"card.saving": "Saving…",
			"card.failed": "Could not save. Your edits are still here. Try again.",
			"card.confirmTimeout": "The save was submitted, but no refreshed config snapshot arrived from the host within 5 seconds, so it cannot be confirmed as applied yet. Do not submit again; use \"Read again\" to re-check, or reopen the settings page later and compare the user-layer markers and effective values.",
			"card.reread": "Read again",
			"card.unresetNote": "Reset did not fully take effect: the field is still in the user configuration layer (the host rewrote the single field's unset as the inherited value), so the former inherited value is pinned and will not follow the base layer; other overrides in the same section are kept. Per-field removal awaits an equivalent host interface.",
			"card.verifyMismatch": "The save was submitted, but the read-back does not match what was written (fields: {v}); the draft is kept and you can retry.",
			"card.verifyEffectiveMismatch": "The save reached the user layer, but the effective value does not match what was written (fields: {v}); use “Reread” to verify or retry later.",
			"card.invalidNumber": "Enter a number, or leave blank to use the default.",
			"seconds.resolved": "Effective: {v}",
			"seconds.draft": "Draft: {v}",
			"seconds.unit": "s",
			"seconds.below": "Less than 0.1 s",
			"card.readonly": "Settings are read-only on this page: saving requires visiting it from a host-local loopback address such as 127.0.0.1 or localhost; to change settings, edit this profile's user configuration (the profile patch).",
			"help.expand": "Details",
			"help.collapse": "Hide details",
			"help.trigger.presets": "Sessions on a listed preset hand escalation approvals to this plugin: it then applies the rule checks, runs an independent model review, and creates the review record. Whether a session matches is judged per request from its current preset; known presets outside the list keep the host flow. An empty list takes over no known preset; a preset that cannot be identified (for example the service is missing, the read fails, or no preset information is available) is not judged against the list — it follows the \"When the preset cannot be identified\" setting: by default the host approval flow stays, and only \"Continue with automatic review\" takes over. Options, descriptions, and default markers come from the host catalog.",
			"help.trigger.unknown": "What to do when the session preset cannot be read: keep the host flow means no take-over; continue means treat it as covered. Causes include a missing service, a read failure, or no preset information.",
			"help.trigger.auditEverySkip": "On: every preset-mismatch skip is logged; off: one line per session and reason. This only changes the number of skip lines, never the take-over itself.",
			"help.reviewer.parentModelRules": "Picks the reviewer by the model the acting agent uses: each rule carries a scope (any provider, or a specific one) plus the agent's full model id, mapped to a reviewer model and effort. A session choice outranks a hit; a hit outranks the global default; misses fall through to the remaining layers. One rule per scope and agent model — duplicates cannot be saved. The legacy dictionary still matches: plain-id keys read as any-provider; slash-containing keys ask you to confirm their meaning, are read as-is until confirmed, and are never rewritten automatically.",
			"help.reviewer.model": "Global default reviewer model and effort. The reference reads provider/model; an empty effort is automatic: use `low` when the model supports it, otherwise let the model default decide; whether a model supports `low` and what default effort applies depend on the model in use. Resolution: session choice, by the agent’s model, global default; an unset default reviews on the agent’s current model in an independent call, separate from the agent’s session. The default is used only when there is no session choice and no matching rule, or when the model selected for the session or by a rule is unavailable.",
			"help.reviewer.timeoutMs": "Queueing is timed separately by default. If you turn on “Count queue time toward review,” time in the queue also counts toward this limit. A retry does not reset the timer.",
			"help.reviewer.maxTokens": "A token is the unit models use to measure text. This sets the review output cap in tokens. 0 sends no cap, leaving the model or provider default. Reasoning models may spend the budget on reasoning first — too small a cap can leave no usable conclusion (empty body, treated as a review failure); the threshold varies by model and effort.",
			"help.human.timeoutMs": "Human-answer wait limit (ms), used only when the fallback is Ask. 0 rejects immediately, not an endless wait. Expiry settles as a rejection citing the human timeout.",
			"help.human.timeoutFrom": "Where the human timer starts: from the approval request (the handoff only gets the remainder), or from the handoff itself.",
			"help.mode": "Master switch: rule check plus LLM review takes over as configured. Switch to \"Do not take over\" and new escalation requests are no longer handled by this plugin — they follow the host's original approval flow; requests already reviewing or queued finish under the rules in force when they started; approval policies and identities already written to delegated subagent sessions, review records, and session model choices are all kept.",
			"help.allowEscalationTo": "The widest permission auto-approval may grant. It bounds what may be reviewed or allowed; everything in range still passes the rule checks and the review — it is not a blanket approval. Full access (default) is widest; workspace write rejects wider escalations.",
			"help.unknownSubject": "When the actual action cannot be identified (say, no command or arguments could be recovered): reject refuses at once without the model; keep reviewing submits what was recovered with explicit missing-action marks — missing never counts as safe.",
			"help.fallback": "Forked sessions can go to manual approval just like main sessions. In both, the separate “Show the approval card during review” setting controls whether you can answer before review finishes.",
			"help.ui.inject": "Which approval notices reach the acting agent: allow, deny, timeout and failures sends all four; deny, timeout and failures skips allow notices; send none sends no notices. The review-log view is unaffected by this switch.",
			"help.ui.injectMaxBytes": "Byte cap for one notice to the agent; longer text is trimmed with a marker, 0 does not trim. Only notices are capped — review records are kept per session and ignore this limit.",
			"help.tools": "Tools under auto-approval, one name per line. Empty covers every tool's escalations; once filled, only listed tools are handled and the rest keep the host flow.",
			"help.denyPatterns": "Text deny rules, one regex per line (a regex is a text-matching rule, not command semantics). Every string argument within the supported depth is matched, not just the command; harmless prose containing a dangerous word can hit too. Plain patterns are case-insensitive by default; in /source/flags form the given flags apply, and with no flags given it stays case-insensitive like a plain pattern. A hit rejects outright — no model, no human, no override. An empty list disables only this text check; the escalation ceiling and unknown-action handling stay. Each line is validated on save and load (the same parsing and capacity limits as execution): a line that cannot compile is rejected outright. Should a rule still be unexecutable at runtime, the whole list fails closed (rejected, audibly) — no silent skipping.",
			"composer.label": "Reviewer model",
			"composer.followGlobal": "Follow global (clear this session)",
			"composer.followGlobalShort": "Follow global",
			"composer.title": "This session's reviewer model — called independently of the agent; pick one to override it for this session only",
			"composer.empty": "No selectable model",
			"composer.catalogFailed": "The model catalog could not be read, so a reviewer model cannot be selected right now. Check the catalog service, then switch sessions or reload the page to try again.",
			"composer.failed": "Switch failed",
			"composer.error.invalidModelRef": "Invalid model reference; it should look like provider/model",
			"composer.error.storeUnwritable": "Failed to save the session-level choice: local storage is not writable.",
			"composer.error.storeCapacityFull": "The session-level choice table is full, so this choice was not saved; existing session choices are unchanged. Setting another session to “Follow global” does not free a slot: its “Follow global” is itself a saved entry and still occupies the table.",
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
			"preset.builtin.auto-approve.label": "Auto approval",
			"preset.builtin.auto-approve.description": "By default, this preset uses the same sandbox and approval policy as `workspace-write`. The plugin reviews escalation requests within its configured scope.",
			"card.valueUnset": "Not set",
			"unit.bytes": "bytes",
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
			"option.fallback.reject": "Reject",
			"option.fallback.ask": "Ask for a manual decision",
			"option.ui.inject.all": "Allow, deny, timeout and failures",
			"option.ui.inject.reject": "Deny, timeout and failures only",
			"option.ui.inject.off": "Send none",
			"help.ui.humanCardDuringReview": "On: the human card shows while the review runs — you may answer first and the human answer wins; a settled result cannot be overturned by a late click. Off: the card appears only once the request is truly handed over.",
			"cardstate.reviewing": "Reviewing",
			// Evidence-send phases (approved copy from requirements 6.4.3; the waiting phase adds
			// where to answer since the take-over card itself stays muted).
			"cardstate.waiting": "Waiting for your decision",
			"cardstate.waiting.deny": "The review concluded deny: {reason}",
			"cardstate.waiting.timeout": "The review timed out without a conclusion",
			"cardstate.waiting.queueTimeout": "The queue wait timed out; the request never reached model review",
			"cardstate.waiting.assembleTimeout": "Material assembly timed out; the materials were not fixed",
			"cardstate.waiting.error": "Automatic review could not finish. This is not a determination that the action is unsafe.",
			"countdown.seconds": "Waiting for your decision. If you do not answer, the request will be denied in {n} s.",
			"countdown.review": "Reviewing · {n} s left",
			"dock.title": "Waiting for approval",
			"dock.reasonFallback": "Tool {toolName} requests privileged execution",
			"dock.command": "Command",
			"dock.expand": "Expand",
			"dock.collapse": "Collapse",
			"dock.reject": "Reject",
			"dock.allowOnce": "Allow once",
			"dock.answerFailed": "Failed to submit the answer; retry or wait for automatic settlement",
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
			"pending.runtimeUnavailable": "The approval runtime is not connected, so pending approvals cannot be shown right now.",
			"pending.reason": "Reason: {v}",
			"dock.refreshFailed": "Could not refresh approval status. This card shows the last known state. You can’t answer here right now.",
			// Standing safety-boundary notices (design §7.4): mapped from the real server
			// state/stage/cause to queued / fixed / handed-to-human-without-review, with a
			// conservative stop-only branch for error handoffs and unknown stages; always visible.
			"dock.notice.queued": "Material is fixed once the execution slot is acquired and review starts; messages, corrections, or revocations sent before that still affect this decision, and queued sends are not an emergency stop.",
			"dock.notice.fixed": "This automatic decision uses the material fixed when review started; messages, corrections, or revocations sent afterwards do not change it.",
			"dock.notice.unreviewed": "This request never entered model review, so no review material was fixed; it now waits for your decision on this card.",
			"dock.notice.stop": "To stop it: Reject on this card before automatic settlement (an answer before settlement takes effect; a settled approval cannot change); or use a host action that actually cancels the original tool request and confirm the cancellation. Double-Esc is suppressed while approval is pending and cannot cancel; closing, refreshing, or disconnecting does not cancel either.",
			// Pending-phase notice: assembling means the execution slot is held and material is
			// being fixed; it never poses as queued or unreviewed.
			"dock.notice.sealing": "The execution slot is acquired and this approval's material is being fixed; messages, corrections, or revocations sent before fixing completes still affect this decision.",
			"view.review": "Review log",
			"view.needSession": "Open a session first",
			"view.empty": "There are no review records to show.",
			"view.loading": "Loading…",
			"view.loadFailed": "Failed to load review records",
			// A failed refresh with previous content keeps the old list but marks it stale
			// (requirements §7.3:788), same contract as view.staleDetail.
			"view.staleList": "Could not refresh. Showing the last result that loaded.",
			"view.readFailedEmpty": "Could not load review records.",
			"view.detailLoadFailed": "Could not load this record’s details.",
			"view.detailMissing": "Record not found: it may have been removed by rotation or is outside the current read-back window",
			"view.partial": "Only part of the information could be loaded.",
			"view.staleDetail": "Could not refresh. Showing the last result that loaded.",
			"view.noOutcomeUnknown": "The final approval outcome could not be confirmed.",
			"view.reload": "Reload",
			"view.retry": "Retry",
			"view.count": "{n} records",
			"view.count.one": "{n} record",
			"view.refresh": "Refresh",
			"view.disabled": "The review-log view is disabled (ui.trace.ownView = false)",
			"view.unpersistedBanner": "Some records are not persisted; they will be lost if the plugin restarts",
			"view.recordUnpersisted": "This record or part of it is not persisted; the corresponding content will be lost if the plugin restarts",
			"view.unpersistedTag": "Not persisted",
			"view.legacyRow": "Earlier-version record",
			"view.retention": "Records follow the session that produced them. Each read-back shows the most recent window (200 entries by default, configurable via ui.trace.maxRecords); detail fields are trimmed on read to ui.trace.maxBytes (8192 bytes by default; 0 disables trimming); finished session files beyond ui.trace.diskKeepSessions or total size beyond ui.trace.diskMaxBytes are pruned oldest-idle-finished-first; 0 disables that dimension's automatic cleanup and does not delete existing records. Reducing capture never deletes existing records; back up before cleanup if you need long-term retention.",
			"list.outcome": "Final approval outcome: {v}",
			"list.decision": "Model review result: {v}",
			"view.noOutcome": "No final approval outcome was recorded.",
			"view.reasonDefaulted": "No rationale provided by the reviewer.",
			"decision.allow": "Allowed (allow)",
			"decision.allowed-once": "Allowed (allowed-once)",
			"decision.deny": "Denied (deny)",
			"decision.rejected": "Denied (rejected)",
			"decision.timed-out": "Timed out (timed-out)",
			"decision.error": "Failed (error)",
			"decision.cancelled": "Cancelled (cancelled)",
			"decision.unavailable": "Unavailable (unavailable)",
			"time.total": "Tool total {x} = exec {y} + approval {z}",
			"time.approvalOnly": "Approval {z}",
			"time.unmatched": "no matching tool row",
			"time.queue": "queue {n}",
			"time.review": "review {n}",
			"time.human": "human {n}",
			"detail.outcome": "Final approval outcome",
			"detail.decision": "Model review result",
			"detail.decisionSource": "Decided by",
			"detail.stage": "Stage",
			"detail.actualModel": "Actual model",
			"detail.requestedModel": "Requested route",
			"detail.effort": "Effort",
			"detail.routeLayer": "Model selection source",
			"detail.fallbackReason": "Fallback reason",
			"detail.attempts": "Attempts",
			"detail.usage": "Usage",
			"detail.estimatedInput": "Estimated input",
			"detail.providerWaitMs": "Provider wait",
			"detail.risk": "Risk",
			"detail.riskSource": "Risk source",
			"detail.authorization": "Authorization",
			"detail.authorizationSource": "Authorization source",
			"detail.rationale": "Reason",
			"detail.rationaleSource": "Reason source",
			"detail.investigation": "Investigation summary",
			"detail.finishReason": "Stop reason",
			"detail.failureCategory": "Failure category",
			"detail.failureStage": "Failure stage",
			"detail.degraded": "Missing or degraded conditions",
			"detail.preset": "Take-over preset",
			"detail.origin": "Origin",
			"detail.escalation": "Escalation target",
			"detail.capture": "Capture tier",
			"detail.persisted": "Persisted",
			"detail.writeError": "Write failure",
			"detail.recordedAt": "Recorded at",
			"detail.schemaVersion": "Record schema version",
			"detail.toolArgsSummary": "Arguments summary",
			"detail.requestReason": "Request reason",
			"detail.cwd": "Working directory",
			"detail.cwdUnknown": "Working directory unknown",
			"detail.callId": "Call id",
			"detail.reviewId": "Record id",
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
			// Value-source notes for risk/rationale/authorization (design §8.4): model-reported,
			// not-provided, invalid, and plugin-filled values stay distinguishable.
			"score.note.model": "reported by the model",
			"score.note.pluginDefault": "filled by plugin rules (not model-reported)",
			"score.note.missing": "not reported (filled by plugin rules)",
			"score.note.invalid": "invalid value (filled by plugin rules)",
			"score.value": "{v} ({note})",
			"usage.inputTokens": "input {n}",
			"usage.outputTokens": "output {n}",
			"usage.totalTokens": "total {n}",
			"usage.cacheReadTokens": "cache read {n}",
			"usage.cacheWriteTokens": "cache write {n}",
			"usage.reasoningTokens": "reasoning {n}",
			"source.model": "Model (model)",
			"source.failure": "Failure (failure)",
			"source.unknown": "Unknown (unknown)",
			"finishReason.stop": "Normal stop (stop)",
			"finishReason.tool-calls": "Tool calls (tool-calls)",
			"finishReason.length": "Generation limit reached (length)",
			"finishReason.max-tokens": "Output limit reached (max-tokens)",
			"finishReason.error": "Stream error (error)",
			"finishReason.aborted": "Stream aborted (aborted)",
			"finishReason.unknown": "Not recorded (unknown)",
			"capture.off": "Not captured (off)",
			"capture.summary": "Summary (summary)",
			"capture.full": "Full text (full)",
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
			"degraded.queue-full": "Queue full (queue-full)",
			"degraded.read-failed": "Record read failed (read-failed)",
			"degraded.corrupt-lines": "The record file has corrupt lines; only part of it could be read (corrupt-lines)",
			"degraded.torn-line": "The last record line is incomplete; only part of it could be read (torn-line)",
			"degraded.file-store-failed": "Writing the record failed; it is not persisted (file-store-failed)",
			"degraded.multi-writer": "Another live writer was detected; multiple instances sharing one record directory are not supported (multi-writer)",
			"degraded.dir-unavailable": "The record directory is unavailable (dir-unavailable)",
			"degraded.runtime-unavailable": "The approval runtime is not connected (runtime-unavailable)",
			"degraded.inject-fail": "Notice delivery failure (inject-fail)",
			"degraded.entries-omitted": "Execution entries omitted (entries-omitted)",
			"degraded.transcript-disabled": "Context collection explicitly off (transcript-disabled)",
			"degraded.trusted-entries-omitted": "Trusted-context entries omitted (trusted-entries-omitted)",
			"degraded.trusted-entry": "Trusted single entry truncated (trusted-entry:…)",
			"degraded.trusted-bytes-truncated": "Trusted-context byte eviction (trusted-bytes-truncated)",
			"degraded.trusted-disabled": "Trusted collection explicitly off (trusted-disabled)",
			"degraded.backfill-failed": "History backfill failed (backfill-failed)",
			"degraded.legacy-history-disabled": "History tools closed by legacy backfill config (legacy-history-disabled)",
			// §8.2/§8.5.1 status tokens — dedicated history tools and legacy backfill migration (§6.1).
			"degraded.ref-bindings-omitted": "Reference bindings omitted over defense cap (ref-bindings-omitted)",
			"degraded.evidence-queries-omitted": "Evidence queries omitted over defense cap (evidence-queries-omitted)",
			"degraded.budget-exhausted": "Resource budget reached: {item}",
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
			"degraded.delegation-brief": "The parent agent's dispatch brief — searchable, but not an authorization source (delegation-brief)",
			"degraded.fixed-version-unavailable": "The sealed fixed version could not be obtained (legacy rows only) (fixed-version-unavailable)",
			"degraded.pending-unavailable": "Accepted pending inputs could not be verified (legacy host shapes only) (pending-unavailable)",
			"degraded.history-partial": "History reading completed only part of its scope (history-partial)",
			"degraded.history-unavailable": "Could not read the history of the approved session (history-unavailable)",
			"degraded.history-exhausted": "Reached this history request's return limit (history-exhausted)",
			"degraded.breaker-open": "Skipped during cooldown (breaker-open)",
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
			"eligibility.current-turn": "usable this turn (current-turn) ×{n}",
			"eligibility.cross-turn-enabled": "usable across turns (cross-turn-enabled) ×{n}",
			"eligibility.history-only": "history reference only (history-only) ×{n}",
			"eligibility.unverified": "unverified (unverified) ×{n}",
			// §8.2 identity bindings / evidence queries / coverage / material scope / settlement
			// checks fragments: protocol values (ref tokens, seq, versions, stable codes) shown
			// verbatim, enum meanings localized; legacy refs counts render as the legacy line.
			"absent.unrecordedUnknown": "Not recorded for this approval; the reason is unknown",
			// Four known delegation edge forms (closed set of proveEdge in lib/history-sources.js;
			// origins are minted in lib/review-arguments.js): meaning first, code kept in
			// parentheses; unregistered origins still fall back to unknownEnumText.
			// 授权引文（design §4.6）：摘记与核对结果码；新格式记录无 quote 字段按「未保存、原因未知」说明，
			// 不据缺席断言记录版本（design §7.4.1）。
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
			"stage.screened": "screening (screened)",
			"stage.intake": "intake (intake)",
			"stage.passthrough": "not taken over (passthrough)",
			"stage.queued": "queue (queued)",
			"stage.assembling": "assembly (assembling)",
			"stage.reviewing": "review (reviewing)",
			"stage.rechecking": "recheck (rechecking)",
			"stage.waiting-human": "human wait (waiting-human)",
			"stage.settled": "settled (settled)",
			"stage.error": "error (error)",
			"failureCategory.queue-timeout": "queue wait timeout (queue-timeout)",
			"failureCategory.queue-full": "queue full (queue-full)",
			"failureCategory.review-budget": "review budget exhausted (review-budget)",
			"failureCategory.assemble-failed": "assembly failed (assemble-failed)",
			"failureCategory.assemble-timeout": "assembly timeout (assemble-timeout)",
			"failureCategory.review-timeout": "review timeout (review-timeout)",
			"failureCategory.review-failed": "review failed (review-failed)",
			"failureCategory.human-timeout": "human wait timeout (human-timeout)",
			"failureCategory.human-unavailable": "human channel unavailable (human-unavailable)",
			"failureCategory.plugin-stopped": "plugin stopped (plugin-stopped)",
			"failureCategory.invalid-verdict": "invalid verdict (invalid-verdict)",
			"failureCategory.internal-error": "internal error (internal-error)",
			"failureCategory.unknown": "unknown (unknown)",
			"origin.main": "main session",
			"origin.fork": "forked session (fork)",
			"origin.subagent": "subagent",
			"origin.ambiguous": "ambiguous (ambiguous)",
			"legacy.row": "[auto-approval] {tool} · {decision} · took {duration}",
			"legacy.outcome.allowed-once": "allowed",
			"legacy.outcome.rejected": "rejected",
			"legacy.outcome.cancelled": "cancelled",
			"legacy.outcome.unavailable": "unavailable",
			"field.trigger.unknown": "When the preset cannot be identified",
			"field.trigger.auditEverySkip": "Log every preset-mismatch skip",
			"field.reviewer.timeoutMs": "Review time limit",
			"field.reviewer.maxTokens": "Review output cap (tokens)",
			"field.ui.humanCardDuringReview": "Show the approval card during review",
			"field.ui.trace.ownView": "Review records view",
			"help.ui.trace.ownView": "On: the plugin registers its own review-records view (per-session list and per-turn blocks). Off: the view is no longer registered; saved records are kept.",
			"hint.ui.trace.ownView": "Whether the plugin's own review-records view is registered.",
			"field.ui.trace.capture": "Capture detail",
			"help.ui.trace.capture": "off collects no details; summary keeps summary fields only (default); full also keeps prompts, model reasoning text and outputs (bounded by the byte cap, truncated and flagged).",
			"hint.ui.trace.capture": "How much detail records capture: off, summary, or full.",
			"field.ui.trace.turnSummary": "Per-turn timing",
			"help.ui.trace.turnSummary": "On: the review view shows the per-turn 'tools total = execution + review' timing block.",
			"hint.ui.trace.turnSummary": "Whether the per-turn timing block appears in the review view.",
			"field.ui.trace.legacyRow": "Approximate records row",
			"help.ui.trace.legacyRow": "On: adds one 'context' approximate row to the host records table, duplicating the injected line; off by default.",
			"hint.ui.trace.legacyRow": "Whether to add an approximate row duplicating the injected line.",
			"field.ui.trace.maxRecords": "Read-back window per session",
			"help.ui.trace.maxRecords": "How many review records each session reads back: the review view shows the latest entries within this window. Read-back only — it never modifies or deletes files. Default 200.",
			"hint.ui.trace.maxRecords": "How many of the latest review records each session reads back; 0 disables the history list, so the view shows only the explanation.",
			"field.ui.trace.diskKeepSessions": "Session file cap",
			"help.ui.trace.diskKeepSessions": "How many finished-session record files to keep; beyond it, only the longest-idle finished sessions are deleted. 0 disables this dimension's automatic cleanup and does not delete existing records.",
			"hint.ui.trace.diskKeepSessions": "Finished-session record file cap; 0 means off.",
			"validate.min": "{label} must be an integer of at least {min}.",
			"field.ui.trace.maxBytes": "Detail field byte cap",
			"help.ui.trace.maxBytes": "Maximum bytes shown for a single field when reading record details; excess is truncated and flagged, and 0 disables trimming. This affects display on read only — it neither truncates writes nor changes disk contents.",
			"hint.ui.trace.maxBytes": "How many bytes of one detail field are shown; 0 disables trimming.",
			"option.ui.trace.capture.off": "No details",
			"option.ui.trace.capture.summary": "Summary only",
			"option.ui.trace.capture.full": "Full text",
			"field.human.timeoutMs": "Manual approval time limit",
			"field.human.timeoutFrom": "Human timer starts",
			"field.mode": "Mode",
			"field.allowEscalationTo": "Highest auto-approvable permission",
			"field.unknownSubject": "When the action cannot be identified",
			"field.fallback": "When automatic review does not approve",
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
			"field.reviewer.interpreterHints": "Interpreter semantics hints",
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
			"field.trigger.subagents": "Delegated subagents",
			"option.trigger.subagents.review": "Review",
			"option.trigger.subagents.skip": "Skip",
			"hint.trigger.subagents": "Handling for delegated subagents: review still decides by this plugin’s rules and model; skip keeps the host approval flow. Delegated subagents never go to manual approval.",
			"help.trigger.subagents": "Delegated subagents have no manual fallback. With review, matching requests still use the plugin’s rule checks and model review; with skip, escalation requests keep the host’s native approval flow. Default: review.",
			"hint.reviewer.model": "Global default reviewer model and effort; unset means the agent's current model.",
			"hint.reviewer.parentModelRules": "Rules matching the agent's model; a hit beats the global default, a session choice beats both.",
			"hint.language.ui": "Language of the plugin's UI copy.",
			"hint.language.agent": "Language shared by the texts sent to the reviewer and the notices sent to the agent.",
			"hint.reviewer.timeoutMs": "This time covers the review from preparing materials through final checks. A value of 0 times out immediately.",
			"hint.reviewer.interpreterHints": "Review prompts carry interpreter-semantics checks; on by default.",
			"hint.reviewer.maxTokens": "Review output cap in tokens (a token is the unit models use to measure text); 0 sends no cap, leaving the model or provider default; reasoning models may spend the budget on reasoning first — too small a cap can leave no usable conclusion.",
			"hint.ui.humanCardDuringReview": "Whether the human card appears early during review.",
			"hint.human.timeoutMs": "Human-answer wait limit (ms), used only when the fallback is Ask; then 0 rejects immediately.",
			"hint.human.timeoutFrom": "Where the human-answer timing starts: at the approval request, or at the handoff.",
			"hint.mode": "Master switch; off means no take-over at all.",
			"hint.allowEscalationTo": "The highest permission tier auto-approval may grant; wider escalations are never auto-approved.",
			"hint.unknownSubject": "What happens when the action cannot be identified.",
			"hint.fallback": "Some requests are denied directly, for example when they match a denial rule. Those requests don’t go to manual approval, and neither do requests the plugin handles for delegated agents.",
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
			// Standing hints for the fourteen shared-budget keys (design §3.6/§7.2): unit, effective
			// default and zero-value semantics.
			"help.concurrency.models": "The per-model concurrency map: each row takes one reviewer model's full route (provider/model-id) and its concurrent review limit. One row per route — duplicates cannot be saved; rows without a model are not kept when saving; limit 0 starts no new reviews for that model; unlisted models have no model-level limit. Saving applies to admissions and enqueues that follow; in-flight requests are not preempted.",
			"help.concurrency.max": "The global window: the total number of concurrent reviews across all sessions. Tightening never preempts in-flight reviews — new arrivals queue or get rejected; after loosening, queued requests admit under the new value immediately. 0 starts no new reviews at all.",
			"help.concurrency.perSession": "The session window: how many reviews one session may run concurrently; the default 1 serializes a session. Actual concurrency never exceeds the smallest of the global, session, and model limits.",
			"help.concurrency.queueMax": "Queue capacity: when the concurrency limit is reached, at most this many requests queue globally across sessions; beyond that, arrivals skip the queue — the request never reaches model review and follows the \"When the review does not approve\" setting (reject directly, or ask the human, who may still allow). 0 behaves the same.",
			"help.concurrency.queueTimeoutMs": "Queue wait limit (ms): a request still waiting for a permit after this long ends its wait; the notification names the queue stage and the actual wait, and what follows is decided by the \"When the review does not approve\" setting. Each request is timed by the value in force when it was made; 0 means a would-queue request settles as a queue timeout at once, synchronously, without creating a queue entry — while capacity 0 never queues and settles as queue overflow: these are different stages, and with a full window neither path reaches model review.",
			"help.concurrency.queueCountsTowardReview": "Whether queue waiting consumes the review time budget: off by default — queue waiting never eats the review budget (review timing starts once a permit is granted). When on, timing runs continuously from request entry, so waiting alone can exhaust the budget and settle as a timeout. Each request follows the switch value in force when it entered.",
			// Expanded help for budget, timeout and step keys (design §3.6/§7.2): where the effective
			// value comes from (unset = effective default), unit, legal range (non-negative integers;
			// ms keys capped at 2147483647), zero-value semantics and on-limit consequences; help
			// states only the current default, explicit override, reset, and next-request effect.
			"help.reviewer.interpreterHints": "Whether review prompts carry interpreter-semantics reminders: for the actual interpreter (e.g. PowerShell, cmd) they remind the model to verify that assignments truly succeeded, path expansion, directory changes, and whether execution continues after an error; when the actual interpreter cannot be confirmed, a single neutral reminder is used instead. On by default. Turning this off only removes these two reminder texts — it does not disable base safety judgment or hard safety checks, grants or removes no permissions, and changes no approval scope. Applies to the next approval after saving; in-flight approvals are unaffected.",
			// Evidence & authorization fields (design §3.2.4/§6.1/§7.2.1); wording mirrors the zh pair.
			"auth.risk": "When enabled, the review model checks whether earlier permission still covers this action. A mistaken judgment could allow an action that should not run. Enable this only if the model can make the check reliably.",
			// Review-data group (requirements 6.4.3 originals; the migration status row and the
			// draft-category sentence are pending-acceptance copy per design 7.2).
			"native.missing": "{component} is missing, so local files can't be read for review. Ask your DSH administrator to check the installation.",
			"native.unsupportedVersion": "Local files can't be read for review. The installed component is version {installedVersion}; the supported version is {supportedVersions}. Check whether DSH needs an update or repair.",
			"native.loadFailed": "The component used to read local files for review could not load. Check the loading error and ask your DSH administrator to inspect the installation.",
			"native.unknown": "Local files can't be read for review right now. The cause is unclear; ask your DSH administrator to investigate.",
			"native.impact": "Local file checks are unavailable. Review can continue if other evidence establishes the facts needed for this action. If necessary evidence is still missing, the action will not be approved automatically.",
			// 四类风险双分支（design B 风险表）——英文档与中档案同键齐备。
			"risk.takeover.current": "Command takeover is currently on.",
			"risk.takeover.expanded": "Saving will enable or widen command takeover.",
			"risk.takeover.risk": "The wider the takeover scope, the more commands are auto-reviewed by the plugin.",
			"risk.capture.current": "Full capture is currently on.",
			"risk.capture.full": "After saving, review details will be captured in full.",
			"risk.capture.risk": "Full capture writes complete prompts and model replies into local review records.",
			"view.approvalEnded": "This approval has ended. Changing settings won’t change its outcome.",
			"view.stillAnswerable": "You can still decide on this approval card.",
			"datause.title": "What information is used for review",
			"datause.body": "Automatic approval sends the commands, relevant conversations, and file contents needed for its decision to the selected review model service. This information may include private project information, passwords, or keys. Before enabling automatic approval, make sure the selected model service is suitable for handling this information.",
			// TODO(sol): §6.4 未列迁移接受文案；以下仅为最小事实标签，不含解释性散文。
			"migration.title": "Data-sending change",
			"migration.pending": "Acceptance required",
			"migration.accepted": "Accepted",
			"migration.dataSendingVersion": "Data-sending version: {v}",
			"migration.versionUnknown": "Not recorded",
			"migration.acceptedVia": "Accepted via: {v}",
			"migration.acceptedVia.state-file": "settings page (state-file)",
			"migration.acceptedVia.config": "deployment configuration (config)",
			"migration.accept": "Accept",
			"migration.accepting": "Accepting",
			"migration.acceptFailed": "Accept failed",
			"migration.installIncomplete": "Install incomplete",
			"migration.installFailed": "Install failed",
			"migration.installUnknown": "Install status unknown",
			"migration.unavailable": "Migration status unavailable",
			"migration.reason": "Reason: {v}",
			"card.clearStagedNote": "Saving removes the custom value for this setting.",
			"value.off": "Off",
			// TODO(sol): §6.4 尚未给出温度字段定稿；当前只用最小事实标签，不含说明散文。
			"todo.temperature.label": "Temperature",
			"todo.temperature.unset": "Not set",
			"todo.temperature.explicit": "Number",
			"todo.temperature.placeholder": "0–2",
			"todo.temperature.hint": "Applies to later reviews",
			"todo.temperature.help": "0–2",
			"todo.temperature.invalid": "Enter a number between 0 and 2",
			"field.ui.trace.diskMaxBytes": "Total record size cap (bytes)",
			"help.ui.trace.diskMaxBytes": "When finished-session record files exceed this total, they are pruned oldest-idle-first together with the file-count cap; 0 disables this dimension's automatic cleanup and does not delete existing records.",
			"hint.ui.trace.diskMaxBytes": "Total size cap for finished-session records; 0 means off.",
			"hint.ui.trace.diskBothZero": "Both disk limits are 0: records are not deleted automatically and disk use will keep growing.",
		};

		/** 字段按 FIELDS 的 section 标记（trigger/concurrency/context/evidence/advanced）分组排序；触发区「接管预设」、审查模型两行（默认模型、映射）、并发区模型并发映射表与取证区额外目录行表共五个专用控件；不渲染分区标题（requirements §6.1）。 */

		/**
		 * 普通字段行；触发区的「接管预设」（多选下拉，requirements §6.1）、审查模型分区的两行（默认模型行＝模型/档位合一、映射行）与并发区的模型并发映射表（concurrencyModelsRow）由专用控件渲染（design §7.2），不在本表内。
		 * path 指向命名空间分节内的路径；标签与校验文案走字典（键 `field.<path.join('.')>`），helpKey 由 path 推导；
		 * `optionLabels` 走字典，键为 `option.<path.join('.')>.<值>`（design §7.2）。
		 */
		const FIELDS = [
			// 接管范围与审批规则（design §9.1 顺序）。
			{ section: "scope", path: ["mode"], labelKey: "field.mode", kind: "select", options: ["rules", "off"] },
			{ section: "scope", path: ["allowEscalationTo"], labelKey: "field.allowEscalationTo", kind: "select", options: ["workspace-write", "danger-full-access"] },
			{ section: "scope", path: ["unknownSubject"], labelKey: "field.unknownSubject", kind: "select", options: ["reject", "review"] },
			{ section: "scope", path: ["tools"], labelKey: "field.tools", kind: "lines" },
			{ section: "scope", path: ["denyPatterns"], labelKey: "field.denyPatterns", kind: "lines" },
			{ section: "scope", path: ["trigger", "unknown"], labelKey: "field.trigger.unknown", kind: "select", options: ["skip", "review"] },
			{ section: "scope", path: ["trigger", "subagents"], labelKey: "field.trigger.subagents", kind: "select", options: ["review", "skip"] },
			{ section: "scope", path: ["trigger", "auditEverySkip"], labelKey: "field.trigger.auditEverySkip", kind: "bool" },
			{ section: "scope", path: ["reviewer", "interpreterHints"], labelKey: "field.reviewer.interpreterHints", kind: "bool" },
			// 人工审批：fallback 留在首屏恒显（requirements §6.1），不在本组重复渲染。
			{ section: "manual", path: ["ui", "humanCardDuringReview"], labelKey: "field.ui.humanCardDuringReview", kind: "bool" },
			{ section: "manual", path: ["human", "timeoutMs"], labelKey: "field.human.timeoutMs", kind: "number", unit: "ms" },
			{ section: "manual", path: ["human", "timeoutFrom"], labelKey: "field.human.timeoutFrom", kind: "select", options: ["request", "handoff"] },
			// 排队与并发。
			{ section: "queue", path: ["concurrency", "max"], labelKey: "field.concurrency.max", kind: "number" },
			{ section: "queue", path: ["concurrency", "perSession"], labelKey: "field.concurrency.perSession", kind: "number" },
			{ section: "queue", path: ["concurrency", "queueMax"], labelKey: "field.concurrency.queueMax", kind: "number" },
			{ section: "queue", path: ["concurrency", "queueTimeoutMs"], labelKey: "field.concurrency.queueTimeoutMs", kind: "number", unit: "ms" },
			{ section: "queue", path: ["concurrency", "queueCountsTowardReview"], labelKey: "field.concurrency.queueCountsTowardReview", kind: "bool" },
			// 模型用量：maxTokens 与温度（温度未指定不传，0 有效）。
			{ section: "advanced", path: ["reviewer", "maxTokens"], labelKey: "field.reviewer.maxTokens", kind: "number" },
			{ section: "advanced", path: ["reviewer", "temperature"], labelKey: "todo.temperature.label", kind: "temperature" },
			// 审查记录：回读窗口、单字段详情长度与两个独立磁盘保留维度；0 按字段分别解释。
			{ section: "records", path: ["ui", "trace", "ownView"], labelKey: "field.ui.trace.ownView", kind: "bool" },
			{ section: "records", path: ["ui", "trace", "capture"], labelKey: "field.ui.trace.capture", kind: "select", options: ["off", "summary", "full"] },
			{ section: "records", path: ["ui", "trace", "turnSummary"], labelKey: "field.ui.trace.turnSummary", kind: "bool" },
			{ section: "records", path: ["ui", "trace", "legacyRow"], labelKey: "field.ui.trace.legacyRow", kind: "bool" },
			{ section: "records", path: ["ui", "trace", "maxRecords"], labelKey: "field.ui.trace.maxRecords", kind: "number" },
			{ section: "records", path: ["ui", "trace", "maxBytes"], labelKey: "field.ui.trace.maxBytes", kind: "number", unit: "bytes" },
			{ section: "records", path: ["ui", "trace", "diskKeepSessions"], labelKey: "field.ui.trace.diskKeepSessions", kind: "number" },
			{ section: "records", path: ["ui", "trace", "diskMaxBytes"], labelKey: "field.ui.trace.diskMaxBytes", kind: "number", unit: "bytes" },
			// 语言与通知。
			{ section: "language", path: ["language", "ui"], labelKey: "field.language.ui", kind: "select", options: ["auto", "zh", "en"] },
			{ section: "language", path: ["language", "agent"], labelKey: "field.language.agent", kind: "select", options: ["zh", "en"] },
			{ section: "language", path: ["ui", "inject"], labelKey: "field.ui.inject", kind: "select", options: ["all", "reject", "off"] },
			{ section: "language", path: ["ui", "injectMaxBytes"], labelKey: "field.ui.injectMaxBytes", kind: "number" },
			// 首屏恒显字段（模型行由专用控件渲染）。
			{ section: "advanced", path: ["reviewer", "timeoutMs"], labelKey: "field.reviewer.timeoutMs", kind: "number", unit: "ms" },
			{ section: "advanced", path: ["fallback"], labelKey: "field.fallback", kind: "select", options: ["reject", "ask"] },
		];

		/**
		 * 设置页分组（design §9.1 渐进式披露）：首屏三项（默认审查模型的模型与强度两控件、
		 * `reviewer.timeoutMs`、`fallback`）恒显；其余字段按七组折叠。每项 `paths` 按设计表
		 * 显示顺序列字段路径（FIELDS 按路径寻位），`special` 是挂进该组的专用行（渲染函数名）；
		 * 首屏专用行是模型行（模型＋强度）。折叠组用 `hidden` 保持挂载——fieldShell 含钩子，
		 * 关闭只隐藏不卸载，调用数量及顺序在任何渲染中不变（design B §1 挂载不变量）。
		 * `records` 组（ui.trace 八键：两项呈现开关组＋两项近似行开关＋读窗＋单字段字节上限＋
		 * 文件数上限与总占用上限；design B §3 三项热生效记录设置在列）。
		 */
		const GROUPS = [
			{
				id: "scope",
				titleKey: "group.scope",
				items: [
					{ path: ["mode"] },
					{ path: ["allowEscalationTo"] },
					{ path: ["unknownSubject"] },
					{ path: ["tools"] },
					{ path: ["denyPatterns"] },
					{ special: "presets" },
					{ path: ["trigger", "unknown"] },
					{ path: ["trigger", "subagents"] },
					{ path: ["trigger", "auditEverySkip"] },
					{ path: ["reviewer", "interpreterHints"] },
				],
			},
			{ id: "modelRules", titleKey: "group.modelRules", items: [{ special: "map" }] },
			{
				id: "manual",
				titleKey: "group.manual",
				items: [
					{ path: ["ui", "humanCardDuringReview"] },
					{ path: ["human", "timeoutMs"] },
					{ path: ["human", "timeoutFrom"] },
				],
			},
			{
				id: "queue",
				titleKey: "group.queue",
				items: [
					{ path: ["concurrency", "max"] },
					{ path: ["concurrency", "perSession"] },
					{ special: "concurrencyModels" },
					{ path: ["concurrency", "queueMax"] },
					{ path: ["concurrency", "queueTimeoutMs"] },
					{ path: ["concurrency", "queueCountsTowardReview"] },
				],
			},
			{
				id: "modelUsage",
				titleKey: "group.modelUsage",
				items: [
					{ path: ["reviewer", "maxTokens"] },
					{ path: ["reviewer", "temperature"] },
				],
			},
			{
				id: "records",
				titleKey: "group.records",
				items: [
					{ path: ["ui", "trace", "ownView"] },
					{ path: ["ui", "trace", "capture"] },
					{ path: ["ui", "trace", "turnSummary"] },
					{ path: ["ui", "trace", "legacyRow"] },
					{ path: ["ui", "trace", "maxRecords"] },
					{ path: ["ui", "trace", "maxBytes"] },
					{ path: ["ui", "trace", "diskKeepSessions"] },
					{ path: ["ui", "trace", "diskMaxBytes"] },
				],
			},
			{
				id: "language",
				titleKey: "group.language",
				items: [
					{ path: ["language", "ui"] },
					{ path: ["language", "agent"] },
					{ path: ["ui", "inject"] },
					{ path: ["ui", "injectMaxBytes"] },
				],
			},
		];

		/**
		 * 字段 → 所属折叠组（design B「校验、故障与风险」）：专用控件的字段身份以其 fieldShell
		 * 路径为准；首屏恒显字段（模型行、审查时限、回退处置）不属任何组。
		 */
		const SPECIAL_FIELD_PATHS = {
			presets: "trigger.presets",
			map: "reviewer.parentModelRules",
			concurrencyModels: "concurrency.models",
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
		/** 表单字段序（首屏三行在前，其后按组序）：组外提示按此顺序列出。 */
		const FORM_FIELD_ORDER = [
			"reviewer.model",
			"reviewer.timeoutMs",
			"fallback",
			...GROUPS.flatMap((group) =>
				group.items.map((item) => (item.special !== undefined ? SPECIAL_FIELD_PATHS[item.special] : item.path.join("."))),
			),
		];
		/** 字段 → 标签字典键：定位按钮以已有字段标签命名（design B）。 */
		const FIELD_LABEL_KEY_OF = new Map([
			...FIELDS.map((field) => [field.path.join("."), field.labelKey]),
			["trigger.presets", "card.presets.label"],
			["reviewer.parentModelRules", "card.field.parentModelRules"],
			["concurrency.models", "card.field.concurrencyModels"],
		]);

		/** 注入样式；同一 tagId 只插入一次，避免重复挂载时样式叠加。 */
		const CSS = [
			// 设置界面按官方设置表单规格实现（规格来源见 docs/design.md）；失效令牌的零命中
			// 由测试的负向样本钉住，取色理由见各规则注释。
			// 外壳：无卡片边框/圆角/底色，只做纵向布局。
			".dsafm_form{display:flex;flex-direction:column;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}",
			// 渐进式披露七组的折叠头（design B §1）：原生 button 保持 Tab/Enter 行为，外观做成整行标签；
			// 收起/展开状态经 ::after 的 ▼ 旋转指示，不只靠颜色；键盘聚焦用品牌色轮廓。
			".dsafm_group{margin-top:8px;border-top:.5px solid var(--dsw-alias-border-l2)}",
			".dsafm_group_head{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:10px 0;border:none;background:none;font-family:inherit;font-size:13px;font-weight:500;line-height:1.5;color:var(--dsw-alias-label-primary);cursor:pointer;text-align:left}",
			".dsafm_group_head:hover:not(:disabled){color:var(--dsw-alias-label-primary)}",
			".dsafm_group_head::after{content:'▼';flex:none;font-size:10px;line-height:1;color:var(--dsw-alias-label-tertiary);transition:transform .15s ease}",
			".dsafm_group_head[aria-expanded='false']::after{transform:rotate(-90deg)}",
			".dsafm_group_head:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;border-radius:6px}",
			".dsafm_group_panel{padding:0 0 6px}",
			// 资料使用提醒（requirements §6.4）：设置页模型行与会话模型控件附近常驻，不逐次弹确认。
			".dsafm_datause{margin:4px 0 8px;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-module-platform);font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}",
			".dsafm_datause_title{font-weight:600;color:var(--dsw-alias-label-primary);margin-bottom:2px}",
			".dsafm_readonly{margin:0 0 12px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}",
			// 本地文件取证不可用提示（requirements §6.4.3；本地取证组件依赖提示）：详情页常驻块，问题解除即移除。
			".dsafm_native_notice{display:flex;flex-direction:column;gap:4px;margin:0 0 12px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-module-platform)}",
			// 送审清单三态行（design §7.2 送审内容分组）：只读状态文本，与只读横幅同视觉但不占其类名。
			".dsafm_rp_state{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}",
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
			// 只读展示字段（design B L22-25）：无输入控件——与官方输入框同高同内边距的静态值面，
			// 弱化底色＋次级文字表明「展示已核实生效值」，视觉上与可编辑输入框明确区分。
			".dsafm_readonly{box-sizing:border-box;width:100%;height:34px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l4);border-radius:8px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-3));font-family:inherit;font-size:13px;line-height:34px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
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
			// 字段级常驻醒目行（design §7.2/§7.2.1）：跨轮持续授权开启的常驻风险提示、历史工具字段
			// 的旧补取零值覆盖提示——条件出现即常驻，不藏折叠帮助；取色沿用行级错误别名。
			".dsafm_f_warn{margin:0;font-size:12px;line-height:1.6;font-weight:600;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}",
			".dsafm_out_notice{margin:4px 0 0;font-size:12px;line-height:1.6;color:var(--dsw-alias-state-error-primary);display:flex;flex-wrap:wrap;gap:4px 8px;align-items:center;overflow-wrap:anywhere}",
			".dsafm_locate{appearance:none;border:1px solid var(--dsw-alias-border-l4);border-radius:6px;padding:1px 8px;font-family:inherit;font-size:12px;line-height:1.5;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary);cursor:pointer}",
			// 冷却徽标（需求增补 H5，design §7.3.3）：输入区座位旁的告警胶囊，与模型控件同一挂点、
			// 同一显隐依据。取色沿用分置醒目提示的两主题对比度方案（浅色深琥珀、深色 warn-label、背景 warn-tertiary）。
			// 挂点行允许换行：分置提示行（未单独选模型等长句）的基准宽远大于徽标，不换行的行按基准宽
			// 比例收缩时徽标只分到约 130px——范围句缩到零、「立即解除」被胶囊 overflow:hidden 裁掉（1416
			// 解除路由后仅剩全局行的实测）。换行后放不下的徽标整体落到下一行，不与模型控件块抢宽度。
			// 分范围徽标容器：路由冷却与全局冷却同时生效时逐项显示、逐项解除（design §7.3.3）。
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
			".dsafm_dock_strip{display:flex;align-items:center;gap:8px;flex:none;padding:10px 16px;background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-state-warn-primary);font-size:13px;line-height:18px;font-weight:600}",
			".dsafm_dock_strip::before{content:'●';font-size:8px;line-height:1;flex:none}",
			".dsafm_dock_scroll{display:flex;flex-direction:column;gap:6px;min-height:0;overflow-y:auto;padding:12px 16px 10px}",
			".dsafm_dock_reason{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);word-break:normal;overflow-wrap:break-word}",
			".dsafm_dock_cmdwrap{display:flex;flex-direction:column;gap:2px;min-width:0}",
			".dsafm_dock_cmdlabel{font-size:11px;color:var(--dsw-alias-label-tertiary)}",
			// 命令块行高 1.5×12px＝18px、上下内边距 6px；pre 浏览器默认 content-box（实测
			// clientHeight 108＝96+12）——显式 border-box 归一后，折叠限高 84px＝整 4 行不露半行；
			// 折叠态 overflow:hidden 真正裁切（预览不可滚到尾行，design §12.5 审批卡命令折叠）；展开上限
			// min(240px,30vh)、块内滚动；scrollbar-gutter 让开合前后内容宽度一致（稳定滚动槽）。
			".dsafm_dock_cmd{box-sizing:border-box;margin:0;padding:6px 8px;border-radius:8px;background:var(--dsw-alias-bg-module-platform);font-family:var(--dsh-font-family-mono,ui-monospace,Consolas,monospace);font-size:12px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;overflow:hidden;max-height:84px;scrollbar-gutter:stable}",
			".dsafm_dock_cmd_open{max-height:min(240px,30vh);overflow-y:auto}",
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
			".dsafm_dock_stale{font-size:11px;color:var(--dsw-alias-label-tertiary)}",
			".dsafm_dock_readfail{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}",
			// 常驻安全边界说明（design §7.4）：与刷新失败行同级的三级文字，进滚动区、逐条断行。
			".dsafm_dock_notice{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);word-break:normal;overflow-wrap:break-word}",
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
				// 可精确表示的非负整数（design B §3 三端一致）：非有限、负值、小数与超出
				// 安全整数范围的值一律可见拒绝，不静默取整或改默认。
				if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(value)) {
					return { ok: false, error: t("validate.number").replace("{label}", label) };
				}
				if (field.unit === "ms" && value > 2147483647) {
					return { ok: false, error: t("validate.numberMs").replace("{label}", label) };
				}
				// 字段声明下限（如 ui.trace.fileMaxLines 须严格大于轮转保留常量 200，design B §3）：
				// 非法显式值可见拒绝，不静默改成默认。
				if (Number.isFinite(field.min) && value < field.min) {
					return { ok: false, error: t("validate.min").replace("{label}", label).replace("{min}", String(field.min)) };
				}
				return { ok: true, value };
			}
			if (field.kind === "temperature") {
				if (raw.trim().length === 0) return { ok: true, value: undefined };
				const value = Number(raw);
				if (!Number.isFinite(value) || value < 0 || value > 2) {
					return { ok: false, error: t("todo.temperature.invalid") };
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
					// 服务端配置形状（lib/config.js 的 ParentModelRuleSchema／design §6.2）：
					// match 是执行助手模型的匹配条件，target 是审查模型完整路由（provider/model 分列），
					// effort 是目标档位。设置页把 target 拼回 `provider/model` 引用呈现，保存时再拆开。
					const match = rule !== null && typeof rule === "object" && !Array.isArray(rule) ? rule.match : undefined;
					const target = rule !== null && typeof rule === "object" && !Array.isArray(rule) ? rule.target : undefined;
					const targetProvider = target !== null && typeof target === "object" && typeof target.provider === "string" ? target.provider : "";
					const targetModel = target !== null && typeof target === "object" && typeof target.model === "string" ? target.model : "";
					rows.push({
						kind: "rule",
						provider: match !== null && typeof match === "object" && typeof match.provider === "string" && match.provider.trim().length > 0 ? match.provider : null,
						model: match !== null && typeof match === "object" && typeof match.model === "string" ? match.model : "",
						ref: targetProvider.trim().length > 0 && targetModel.length > 0 ? `${targetProvider}/${targetModel}` : targetModel,
						effort: typeof rule.effort === "string" ? rule.effort : "",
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
		 * 条件与目标按服务端 schema（`match`/`target`/`effort`）落库：目标引用按首个斜杠拆成
		 * `target.provider` 与 `target.model`（模型 id 内后续斜杠保留）；条件未填或目标引用不完整的行
		 * 丢弃，与行级「保存时不保留」说明同口径（design §6.2 目标校验）。
		 * 只去首尾空白，不切执行助手模型 id 的斜杠、不剥前缀（design §6.2）。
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
				const target = ruleTargetOf(row.ref);
				if (target === null) continue;
				rules.push({
					match: {
						provider: typeof row.provider === "string" && row.provider.trim().length > 0 ? row.provider.trim() : null,
						model: row.model.trim(),
					},
					target: { provider: target.provider, model: target.model },
					effort: typeof row.effort === "string" ? row.effort : "",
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
			const layerText = rawLayer === layerKey ? fillLiteral(t("enum.unknown"), "{v}", String(issue?.effectiveLayer)) : rawLayer;
			const model = typeof issue?.effectiveModel === "string" ? issue.effectiveModel : "";
			// 所配引用占位符（design §7.2.2 定稿）：仅 session 键携带——该提示渲染在 composer 会话
			// 控件附近、无相邻控件显示所配模型；global/rule 键的提示在设置页对应控件旁，所配值已是
			// 相邻控件显示内容，键值不含该占位符（替换为无占位符时的空操作）。
			const template = fillLiteral(fillLiteral(t(key), "{configured}", String(issue?.configured ?? "")), "{reason}", String(issue?.reason ?? ""));
			const stripped = template.replace(/\s*(?:实际使用：|Currently using:)\s*\{effective\}[。.]\s*$/u, "");
			// 空串形态以层含义句承接（design §7.2.0）；句间连接随界面语言（design §7.5）：
			// 中文句号分隔不加空格，英文句点后补一个半角空格——按层含义句字典值是否含 CJK 判定。
			const layerSentence = WARN_LAYER_SENTENCE_KEYS.has(key) ? fillLiteral(t("warn.modelIssue.layer"), "{layer}", layerText) : "";
			const text =
				model.length > 0
					? fillLiteral(template, "{effective}", `${layerText}${/[\u3400-\u9fff]/u.test(layerText) ? "：" : ": "}${model}`)
					: layerSentence === "" ? stripped : `${stripped}${/[\u3400-\u9fff]/u.test(layerSentence) ? "" : " "}${layerSentence}`;
			return jsxRuntime.jsxs("div", {
				className: "dsafm_warnline",
				children: [
					warningIcon(),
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
		 * 结局词汇（allowed-once/rejected/cancelled/unavailable，design §8.2/§8.4 的字段口径；timed-out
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
			// 模型目录读取失败：座位因无选项置灰时必须说明原因（design §7.3 失败处理），
			// 不能只留下一颗不可点的控件。成功读取即清除。
			const [catalogError, setCatalogError] = react.useState(false);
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
			// 会话最新值 ref（盲审竞态类守卫）：aliveRef 是组件级，换会话重跑 effect 即置回 true，
			// 拦不住旧会话的迟到响应——由请求时快照与最新会话比对代次（与列表刷新同范式）。
			const sessionRefOf = react.useRef(sessionId);
			sessionRefOf.current = sessionId;
			/**
			 * 拉一次状态；`active` 决定控件显隐，所以预设被切换后必须重新拉（design §7.3）。
			 * @returns {void}
			 */
			const refreshState = () => {
				if (typeof props.rpcCall !== "function") return;
				if (typeof sessionId !== "string" || sessionId.length === 0) return;
				const requestSession = sessionId;
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/getState", { sessionId }))
					.then((response) => {
						if (requestSession !== sessionRefOf.current) return; // 过期响应：已属新会话。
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
						if (aliveRef.current !== true) return;
						if (response?.ok === true) {
							setCatalog(response.value);
							setCatalogError(false);
							return;
						}
						setCatalogError(true);
					})
					.catch(() => {
						if (aliveRef.current === true) setCatalogError(true);
					});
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
				// 目录读取失败：控件无可选项置灰时说明原因与可行下一步，不把失败留成「无模型可选」的假空态。
				...(catalogError
					? [jsxRuntime.jsx("div", { className: "dsafm_warnline", children: t("composer.catalogFailed") })]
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
			const composerCore = sessionWarns.length === 0
				? menu
				: jsxRuntime.jsxs("div", { className: "dsafm_seatwrap", children: [menu, ...sessionWarns] });
			// requirements §6.2/§6.4：模型选择附近常驻「审查会使用哪些资料」标题与正文，
			// 作为使用前提醒，不逐次确认。
			return jsxRuntime.jsxs("div", {
				className: "dsafm_seatwrap",
				children: [
					composerCore,
					jsxRuntime.jsxs("div", {
						className: "dsafm_datause",
						children: [
							jsxRuntime.jsx("div", { className: "dsafm_datause_title", children: t("datause.title") }),
							jsxRuntime.jsx("div", { className: "dsafm_datause_body", children: t("datause.body") }),
						],
					}),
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
			const { t, rpcCall, id, describedby, selected, onChange, writable, onCatalog } = props;
			const [catalog, setCatalog] = react.useState(null);
			const [open, setOpen] = react.useState(false);

			react.useEffect(() => {
				if (rpcCall === null) return undefined;
				let alive = true;
				Promise.resolve()
					.then(() => rpcCall("approveForMe/presetCatalog", {}))
					.then((response) => {
						if (!alive) return;
						if (response?.ok === true) {
							setCatalog(response.value);
							// 目录副本上抛（design B §1）：闭组组外故障提示按同一数据源判定
							// 「目录不可读／已配置预设缺失」，不重复拉取。
							onCatalog?.(response.value);
						} else {
							// 读取失败同样上抛（design B §1）：RPC 拒绝（rejected/error）或空响应
							// 都属「目录不可得」——闭组组外须能看到传输失败提示，不能只在成功
							// 分支更新状态而把失败静默吞成「从未拉取」。
							onCatalog?.(null);
						}
					})
					.catch(() => {
						// 抛错与拒绝同款上抛：传输异常时闭组同样显示目录不可读。
						if (alive) onCatalog?.(null);
					});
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

			// 随包内置预设（requirements §6.4、design §10.7）：宿主目录随包提供的是中文默认名与说明，
			// label===id 表示部署没有给标签。默认名与说明分别按界面语言本地化，用户覆盖的任一项
			// 保持原值——以随包中文默认值判定“未覆盖”，名称与说明互不牵连。
			const builtinLabel = zh["preset.builtin.auto-approve.label"];
			const builtinDescription = zh["preset.builtin.auto-approve.description"];
			const rows = (catalog?.presets ?? []).map((row) => {
				if (row.id !== "auto-approve") return row;
				const labelIsBundled = row.label === row.id || row.label === builtinLabel;
				const descriptionIsBundled = row.description === "" || row.description === builtinDescription;
				if (labelIsBundled !== true && descriptionIsBundled !== true) return row;
				return {
					...row,
					...(labelIsBundled ? { label: t("preset.builtin.auto-approve.label") } : {}),
					...(descriptionIsBundled ? { description: t("preset.builtin.auto-approve.description") } : {}),
				};
			});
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
		 * 待决条目的状态行文本、原因子句与色阶（design §7.4／requirements §6.4）：
		 * `reviewing` →「正在审查」；`waiting-human` →「等待你决定」＋原因子句。原因子句明确
		 * 归属自动审查（deny/timeout/error），不冠「最终」字样——人工未决不是最终拒绝；deny
		 * 且理由为空时省略冒号与理由；cause 缺失或写错按 error（与 pending-state 归一化同向）。
		 * 轮询停在上层；这里只选句，不补造状态。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {object} entry - 待决条目。
		 * @returns {{text: string, causeText: string | null, cls: string}} 状态行文本、原因子句与类名。
		 */
		const pendingStatusOf = (t, entry) => {
			const cause =
				entry.cause === "deny" || entry.cause === "timeout" || entry.cause === "queue-timeout" || entry.cause === "assemble-timeout" ? entry.cause : "error";
			let causeText = null;
			if (entry.state === "waiting-human") {
				if (cause === "timeout") causeText = t("cardstate.waiting.timeout");
				else if (cause === "queue-timeout") causeText = t("cardstate.waiting.queueTimeout");
				else if (cause === "assemble-timeout") causeText = t("cardstate.waiting.assembleTimeout");
				else if (cause === "deny") {
					causeText = (entry.reason ?? "") === ""
						? t("cardstate.waiting.deny").replace(/[:：]\s*\{reason\}/u, "")
						: fillLiteral(
								t("cardstate.waiting.deny"),
								"{reason}",
								// 协议回落值按界面语言改写，中文界面不出现英文行（与记录视图同一口径）。
								entry.reason === REASON_DEFAULTED ? t("view.reasonDefaulted") : entry.reason ?? "",
							);
				} else {
					// requirements §6.4「审查故障，不替代最终结果」：定稿句不含原因槽，原因留在记录视图。
					causeText = t("cardstate.waiting.error");
				}
			}
			return {
				text: entry.state === "waiting-human" ? t("cardstate.waiting") : t("cardstate.reviewing"),
				causeText,
				// 色阶取拒绝警示色与弱警示色：cause=deny 用拒绝警示色，其余交人工态用弱警示色（等待你行动）。
				cls: entry.state === "waiting-human" && cause === "deny"
					? "dsafm_state dsafm_state_deny"
					: entry.state === "waiting-human"
						? "dsafm_state dsafm_state_warn"
						: "dsafm_state",
			};
		};

		/**
		 * 待决条目的常驻安全边界说明键（design §7.4 就近最小集合）：按服务端真实投影的
		 * `state`／`stage`／`cause` 分派——审查中 reviewing 表示审查已开始、材料已固定；
		 * assembling 表示已取得执行位、封存进行中；queued 表示尚未取得执行位、材料未固定；
		 * 转人工时 queue-timeout 表示未进入模型审查（材料未固定），assemble-timeout 表示装配阶段
		 * 超时（材料未固定），deny/timeout 来自已开始的审查（材料已固定）。error 可能发生在装配或
		 * 审查，无法证明材料状态，只保留停止途径说明。说明常驻可见，不折叠、不弹窗；客户端不推测截止时刻对应的材料阶段。
		 * @param {object} entry - 待决条目。
		 * @returns {string[]} 说明字典键（按渲染次序）。
		 */
		const pendingNoticeKeysOf = (entry) => {
			const stop = ["dock.notice.stop"];
			if (entry?.state === "waiting-human") {
				if (entry.cause === "queue-timeout" || entry.cause === "assemble-timeout") return ["dock.notice.unreviewed", "dock.notice.stop"];
				if (entry.cause === "deny" || entry.cause === "timeout") return ["dock.notice.fixed", "dock.notice.stop"];
				return stop;
			}
			if (entry?.stage === "queued") return ["dock.notice.queued", "dock.notice.stop"];
			if (entry?.stage === "assembling") return ["dock.notice.sealing", "dock.notice.stop"];
			if (entry?.stage === "reviewing") return ["dock.notice.fixed", "dock.notice.stop"];
			// 缺 stage 或未知值：不冒充排队、封存或已固定，只保留停止途径。
			return stop;
		};

		/**
		 * 待决条目的倒计时文本（design §7.4）：reviewing 状态读审查截止（review），waiting-human
		 * 读人工截止（human），两类时限不得互串——deadlineKind 与状态矛盾（如交人工却标
		 * review）属归一化错误，按状态锚定，不让倒计时整段消失或串显另一类时限。reviewing
		 * 排队段两态（design §7.4）：默认态（排队不消耗审查预算）不写截止、null 截止是合法
		 * 排队形态，出队回调才补写审查时限；开启态（排队计入审查预算）登记即携带入队时点的
		 * 预算绝对截止；deadlineKind 与状态矛盾的缺失形态同样按回退推断防御处理。人工阶段 null 截止不渲染
		 * 倒计时（零时限立即结算，无瞬态）。`remainingMs` 在场时优先用它（服务端单调剩余减本页
		 * 单调流逝），墙钟 `deadlineAt` 只作回退显示。
		 * @param {(key: string) => string} t - 取词函数。
		 * @param {object} entry - 待决条目。
		 * @param {number} now - 当前墙钟毫秒。
		 * @param {number | null} [remainingMs] - 由服务端单调剩余换算的本页剩余毫秒；null／缺省回退墙钟。
		 * @returns {string | null} 倒计时文本；无可渲染截止时 null。
		 */
		const pendingCountdownOf = (t, entry, now, remainingMs = null) => {
			const deadlineKind = entry.state === "waiting-human" ? "human" : "review";
			const remaining = Number.isFinite(remainingMs)
				? Math.max(0, Math.ceil(remainingMs / 1000))
				: entry.deadlineAt === null ? null : Math.max(0, Math.ceil((entry.deadlineAt - now) / 1000));
			if (deadlineKind === "review") {
				return remaining === null ? null : t("countdown.review").replace("{n}", String(remaining));
			}
			if (remaining === null) return null;
			return t("countdown.seconds").replace("{n}", String(remaining));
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
		 * 语义（requirements H7-6）：只有「确认可作答」才亮——在场卡每次状态变化经 `sync`
		 * 报告会话与读取状态（stale＝读失败＝未确认 → 撤）；切走/卸载经 `retire` 转入后台
		 * 确认（不立即撤，该会话可能仍待决）；后台按 `pollMs` 对仍被跟踪的会话批量查询服务端
		 * 可作答结论（服务端修订号随条目透出，用于判定是否变化），结算或读失败即撤——未知
		 * 状态不亮。在场卡的轮询让位由 `lastSyncAt` 承担（刚确认过不重复查询）。徽标 key 按
		 * 会话限定（宿主按 key 去重、按 sessionId 取投影），kind 用宿主白名单的 "approval"；
		 * precedence −1 与卡片内发布一致（宿主原生审批/问题域恒胜出）。发布器缺失（旧宿主）
		 * 时管理器为空操作，不调用旧端点伪造结论。
		 * @param {object} options - `{ publish, call, pollMs?, tickMs? }`。
		 * @returns {{sync: Function, retire: Function, dispose: Function}} 管理器。
		 */
		function createPendingBadgeManager(options) {
			const publish = typeof options?.publish === "function" ? options.publish : null;
			const call = typeof options?.call === "function" ? options.call : null;
			const pollMs = Number.isFinite(options?.pollMs) ? options.pollMs : 2000;
			const tickMs = Number.isFinite(options?.tickMs) ? options.tickMs : 500;
			/** sessionId → { remove, lastSyncAt }（remove＝null 表示已撤）。 */
			const held = new Map();
			/** sessionId → { lastSyncAt }（需要按服务端状态跟踪的会话；在场与后台共用）。 */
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
			 * 撤（未知不亮）；`partial` 中未回条目的会话同样按未知撤。成功读取才更新
			 * `lastSyncAt`，避免读失败被当成刚确认而推迟下一次探询。
			 * @param {string[]} sessionIds - 待确认会话。
			 * @returns {Promise<void>}
			 */
			const refresh = async (sessionIds) => {
				const ids = [...new Set(sessionIds)].filter((id) => watched.has(id) === true);
				if (disposed === true || call === null || ids.length === 0) return;
				let entriesById = null;
				try {
					const response = await call("approveForMe/pendingSessions", { sessionIds: ids });
					if (disposed === true) return;
					if (response?.ok === true && response.value?.status !== "unavailable" && Array.isArray(response.value?.entries)) {
						entriesById = new Map(response.value.entries
							.filter((row) => typeof row?.sessionId === "string")
							.map((row) => [row.sessionId, row]));
					}
				} catch {
					entriesById = null;
				}
				for (const sessionId of ids) {
					if (watched.has(sessionId) !== true) continue;
					const row = entriesById?.get(sessionId);
					// 未返回条目（读取失败/partial）＝该会话状态未知：撤下已确认提示，不冒充
					// 已知可作答或已知无申请。
					if (row === undefined) {
						withdraw(sessionId);
						continue;
					}
					const previous = watched.get(sessionId);
					const revision = Number.isInteger(row.revision) ? row.revision : undefined;
					const actionable = row.actionable === true;
					// 服务端修订号关联合并同会话多项：修订与结论都没变时无需重复发布/撤除，
					// 只刷新在场时间（同会话多个请求在服务端已合并为一条会话结论）。
					if (previous !== undefined && revision !== undefined
						&& previous.revision === revision && previous.actionable === actionable) {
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
			const [answeringKeys, setAnsweringKeys] = react.useState(() => new Set());
			const [answeredKeys, setAnsweredKeys] = react.useState(() => new Set());
			const [errorMap, setErrorMap] = react.useState(() => new Map());
			// 命令块真实溢出测量（design §12.5 审批卡命令折叠）：折叠 pre 的 DOM 节点表由 ref 回调
			// 填入（ref 回调不是钩子，条目循环内可用）；无 DOM 的测试替身经注入的
			// measureCommandOverflow(text) 判定。测量收敛在卡级 effect，卡层钩子数量恒定。
			const cmdNodes = react.useRef(new Map());
			const [overflowKeys, setOverflowKeys] = react.useState(() => new Set());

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
							if (response?.ok !== true) throw new Error("pendingState rpc failed");
							const value = response.value ?? {};
							setEverRead(true);
							// 服务端真实条目形状：status/revision/entries/reason。运行时不可用返回
							// status=failed（不是空成功）——保留最后已知条目并按陈旧处理，同时让
							// 失败原因在本卡可见。
							if (value.status === "failed") {
								setUnavailable(true);
								setPendingReason(typeof value.reason === "string" ? value.reason : "");
								setStale(true);
								// 失败时保留最后一次成功条目（design §7.8／§12.5 刷新失败保留旧内容并标旧）；
								// 服务端 failed 可能携带空 entries，不得据此清空旧卡或显示成「没有待决条目」。
								return;
							}
							setUnavailable(false);
							setPendingReason("");
							setStale(false);
							setEntries(Array.isArray(value.entries) ? value.entries : []);
						})
						.catch(() => {
							if (alive === true && myGen === pollGen) setStale(true);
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
					// 会话切换重置（盲审竞态类）：effect 依赖 sessionId 重跑时清旧会话待决残留——
					// 新会话首轮轮询返回前不显示旧会话条目（旧条目 approvalId 在新会话查无，无数据
					// 危害，纯观感）；卸载同路。轮询失败保留旧卡的 stale 语义不走这里。
					setEntries([]);
					setStale(false);
					setEverRead(false);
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
			}, [expandedKeys]);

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
						// 业务结果在 value 信封（bridge 在运行时缺席时返回 status:'failed'）：
						// answered＝成功兑现；no-pending＝条目已由他路结算、迟到点击或人工绝对截止已过，
						// 都不再可应答（卡片随下一次轮询消失）；not-answerable＝当前窗口不可作答（如审查
						// 结束到人工接管的切换瞬间），不标已应答、等下一次轮询刷新；failed/传输失败显示错误。
						const value = response?.ok === true && response.value !== null && typeof response.value === "object" ? response.value : undefined;
						const status = typeof value?.status === "string" ? value.status : "";
						if (status === "answered" || status === "no-pending") {
							setAnsweredKeys((keys) => new Set(keys).add(stateKey));
						} else if (status !== "not-answerable") {
							// RPC 层失败或运行时不可用：显示错误、按钮回到可重试（design §12.5 失败处理）。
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
				const expanded = expandedKeys.has(stateKey);
				const status = pendingStatusOf(t, entry);
				// stale 时不渲染倒计时：截止是旧快照值，冻结显示会误导；恢复后按新条目重建。
				const countdown = stale ? null : pendingCountdownOf(t, entry, now, remainingMsOf(entry, nowMono));
				// 升权理由按页面语言解析（design §12.5 union）：解析出的空串（分支值为空）与
				// 理由缺席同观感——不渲染理由行，按「工具 {toolName} 请求越权执行」模板回落。
				const reasonText = resolveEscalationReason(props.resolveLocalized, entry.escalationReason);
				const reason = reasonText !== null && reasonText.length > 0
					? reasonText
					: typeof entry.toolName === "string" && entry.toolName.length > 0
						? fillLiteral(t("dock.reasonFallback"), "{toolName}", entry.toolName)
						: null;
			return jsxRuntime.jsxs("div", {
				className: "dsafm_dockcard",
				tabIndex: -1,
				// 键盘分派按 data-entry-key 找回条目（投递唯一，与 React key 同源；写
				// data-entry-key 属性经 DOM 规范化后 dataset.entryKey 才能读到）。
				"data-entry-key": stateKey,
				"data-call-id": entry.callId,
				onKeyDown,
				children: [
					// 警示顶条（审批卡对齐原生盒，H7-4）：卡第一行、不随正文滚动——警示色圆点（CSS）＋阶段标题
					// 文字（状态不只靠颜色）；与宿主原生审批框同款条形。
					jsxRuntime.jsx("div", { className: "dsafm_dock_strip", children: t("dock.title") }),
					// 内容区（design §12.5）：理由／命令／状态收进滚动区，超出只在区内滚动；
					// 按钮行留在卡片层、滚动区外，较矮视口下恒可达、不被滚动正文遮挡。
					jsxRuntime.jsxs("div", {
						className: "dsafm_dock_scroll",
						children: [
						reason === null ? null : jsxRuntime.jsx("div", { className: "dsafm_dock_reason", children: reason }),
							typeof entry.command === "string" && entry.command.length > 0
								? jsxRuntime.jsxs("div", {
										className: "dsafm_dock_cmdwrap",
										children: [
											jsxRuntime.jsx("div", { className: "dsafm_dock_cmdlabel", children: t("dock.command") }),
											jsxRuntime.jsx("pre", {
												id: `dsafm_cmd_${stateKey}`,
												tabIndex: -1,
												// 折叠节点经 ref 回调入卡级测量表（命令折叠实测溢出；ref 回调
												// 不是钩子，条目循环内可用）；卸载/null 时移除，防陈旧节点误测。
												ref: (node) => {
													if (node === null) cmdNodes.current.delete(stateKey);
													else cmdNodes.current.set(stateKey, node);
												},
												className: expanded ? "dsafm_dock_cmd dsafm_dock_cmd_open" : "dsafm_dock_cmd",
												children: entry.command,
											}),
										// 展开键按实测溢出出现（命令折叠）：真实放得下不显示；展开态常驻（收起
										// 动作必须可达）。展开状态按 entryStateKey（投递唯一）记忆——同 callId
										// 的再次投递是新条目，不继承旧展开态（design §12.5 本地状态纪律）。
										// aria 关联命令块本体；开合只改显示，不触发审批。
										expanded === true || overflowKeys.has(stateKey) === true
											? jsxRuntime.jsx("button", {
												type: "button",
												className: "dsafm_button",
												"aria-expanded": expanded === true,
												"aria-controls": `dsafm_cmd_${stateKey}`,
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
									countdown === null ? status.text : countdown,
									status.causeText === null ? null : ` · ${status.causeText}`,
								],
							}),
							// 常驻安全边界说明（design §7.4）：三态＋停止途径逐条渲染（材料状态未投影时只保留
							// 停止途径的保守说明），随状态行常驻可见。
						...pendingNoticeKeysOf(entry).map((key) => jsxRuntime.jsx("div", { className: "dsafm_dock_notice", children: t(key) }, key)),
							errorMap.has(stateKey) ? jsxRuntime.jsx("div", { className: "dsafm_dock_err", children: errorMap.get(stateKey) }) : null,
						],
					}),
				// 【人工截止单调仲裁】追加：人工绝对截止已过同样不渲染应答按钮（卡不再显示可作答操作，
				// 等待服务端结算随下一次轮询撤回）——截止后与 answerable=false 时都不伪造可应答状态。
				!addressable || !answerable || expired ? null : jsxRuntime.jsxs("div", {
						className: "dsafm_dock_actions",
						children: [
							jsxRuntime.jsx("button", {
								type: "button",
								className: "dsafm_dock_btn dsafm_dock_btn_deny",
								// stale（刷新失败保留旧卡）时禁答：旧快照条目不可作答（design §12.5）。
								disabled: busy || stale,
								onClick: () => answer(entry, "rejected"),
								children: t("dock.reject"),
							}),
							jsxRuntime.jsx("button", {
								type: "button",
								className: "dsafm_dock_btn dsafm_dock_btn_allow",
								disabled: busy || stale,
								onClick: () => answer(entry, "allowed-once"),
								children: t("dock.allowOnce"),
							}),
						],
					}),
				],
				// React key 取 entryStateKey（投递唯一，design §12.5）：同 callId 的再次投递
				// 各自成卡，不因 key 相同被 React 复用旧 DOM/状态。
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
			// 列表刷新失败但保留了上次成功内容：必须明确标旧（requirements §7.3:788），
			// 不能只显示「读取失败」而让旧列表看起来仍是当前结果；恢复刷新即清除。
			const [listStale, setListStale] = react.useState(false);
			// 列表读取状态（design §8.6）：服务端 status 为 ok/partial/failed。failed 不得显示成
			// 「没有记录」；partial 必须标注不完整；hasUnpersisted 表示会话内有记录尚未落盘。
			const [listStatus, setListStatus] = react.useState("");
			const [hasUnpersisted, setHasUnpersisted] = react.useState(false);
			const [openId, setOpenId] = react.useState("");
			const [detail, setDetail] = react.useState(null);
			// 详情状态：loading 拉取中、missing 明确无记录、error 失败可重试、ready 已就绪；
			// stale＝本次读取失败但保留上一次成功内容（审查视图读取状态「标记保留的旧结果」）；空串＝尚未展开。
			const [detailStatus, setDetailStatus] = react.useState("");
			// 详情结果的顶层读取状态与降级码（status/reason/degraded）：详情读取失败或部分可读
			// 由服务端在这一层报告，不能到 record 里找。
			const [detailRead, setDetailRead] = react.useState({ status: "", reason: "", degraded: "" });
			// 当前详情审批是否仍可作答（design §10.5）：traceRecord 不返回该标记，按服务端
			// pendingState 的真实 answerable 条目判定；读取失败或不在待决列表时不显示入口。
			const [answerableIds, setAnswerableIds] = react.useState(() => new Set());
			// 重试计数：清详情键守卫并变化计数触发效果重拉。
			const [detailRetry, setDetailRetry] = react.useState(0);
			// 详情镜像与键迹（审查视图读取状态）：detailRef 让失败路径能判断「是否有旧内容可保留」；
			// lastDetailKeyRef 区分换行（清空详情）与同键重试（保留旧内容直到新结果到达）。
			const detailRef = react.useRef(null);
			const lastDetailKeyRef = react.useRef("");
			const [viewOff, setViewOff] = react.useState(false);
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
			// 列表请求代次（盲审列表竞态）：每次刷新取单调代次，只有不早于「已应用结论」的应答
			// 才生效——新成功优先，迟到的旧成功不得覆盖新成功；已应用新成功后，旧失败同样不得
			// 把列表改回错误/标旧态。失败仍按最新一轮保留旧列表并标旧（见 refresh）。
			const listGenRef = react.useRef(0);
			const listAppliedRef = react.useRef({ epoch: -1, gen: 0 });
			// 会话访问代次（盲审会话重进）：A→B→A 回到同一会话 id 不是同一次访问——旧访问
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
			 * 拉一次列表；失败保留旧列表并提示。会话与访问代次守卫（盲审竞态类）：换会话或
			 * A→B→A 重进后，旧访问的在途响应——成功与失败一样——不得覆盖新访问的列表状态
			 *（详情路径 detailGenRef 同范式）。列表请求另带逐请求代次（盲审列表竞态）：
			 * 晚到的旧成功不得覆盖较新的成功，已应用新成功之后到达的旧失败也不得清掉列表或
			 * 改回错误态；最新一轮失败照旧保留旧列表并标旧。
			 * @returns {void}
			 */
			const refresh = () => {
				if (typeof sessionId !== "string" || sessionId.length === 0) return;
				if (typeof props.rpcCall !== "function") return;
				const requestSession = sessionId;
				const requestEpoch = accessEpochRef.current;
				const requestGen = listGenRef.current + 1;
				listGenRef.current = requestGen;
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
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/traceRecords", { sessionId }))
					.then((response) => {
						if (claim() !== true) return; // 过期响应：换会话或已有更新的结论生效，不更新。
						if (response?.ok !== true) {
							// 合法失败信封与 Promise 拒绝同观：提示失败、保留旧列表；已有上次成功
							// 内容时同时标旧（数据可能已过期），不泄露信封内部细节。
							setError(t("view.loadFailed"));
							if (recordsRef.current !== null) setListStale(true);
							return;
						}
						const value = response.value ?? {};
						// 服务端真实形状（design §8.6）：status ok/partial/failed + records +
						// hasUnpersisted；failed 是明确的读取失败，不能显示成空列表——有上次成功内容时
						// 保留并标旧（列表刷新失败保留旧内容），没有旧内容时才显示空态与失败原因。
						const status = value.status === "partial" ? "partial" : value.status === "failed" ? "failed" : "ok";
						if (status === "failed") {
							setListStatus("failed");
							setError(t("view.loadFailed"));
							// 无上次成功内容时落到空分支显示明确读取失败（不显示 0 条/空列表）；
							// 有旧内容时保留旧列表并标旧（M-2），两者都不把 failed 当空成功。
							if (recordsRef.current !== null) setListStale(true);
							else setRecords([]);
							return;
						}
						setRecords(Array.isArray(value.records) ? value.records : []);
						setListStatus(status);
						setHasUnpersisted(value.hasUnpersisted === true);
						setError("");
						setListStale(false);
					})
					.catch(() => {
						if (claim() !== true) return;
						setError(t("view.loadFailed"));
						if (recordsRef.current !== null) setListStale(true);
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
				setHasUnpersisted(false);
				setOpenId("");
				setDetail(null);
				setDetailStatus("");
				setDetailRead({ status: "", reason: "", degraded: "" });
				setAnswerableIds(new Set());
				refresh();
				// 档位读取同属本次访问的投影：A→B→A 后旧访问的迟到应答不得在新访问里改显示档。
				const viewEpoch = accessEpochRef.current;
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/getState", { sessionId }))
					.then((response) => {
						if (viewEpoch !== accessEpochRef.current) return;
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
				// 详情同样属于本次访问：A→B→A 后旧 A 的迟到详情不得回填到新访问的同一行。
				const requestEpoch = accessEpochRef.current;
				const isCurrent = () => detailGenRef.current === generation && accessEpochRef.current === requestEpoch;
				if (key === "" || typeof props.rpcCall !== "function") {
					setDetail(null);
					detailRef.current = null;
					setDetailStatus("");
					setDetailRead({ status: "", reason: "", degraded: "" });
					return undefined;
				}
				// 换行（或首次展开）清空旧详情；同键重试保留旧内容——失败时以 stale 形态标注保留
				//（审查视图读取状态「详情刷新可丢掉上一次可用内容」），新结果到达才覆盖。
				if (lastDetailKeyRef.current !== key) {
					setDetail(null);
					detailRef.current = null;
				}
				lastDetailKeyRef.current = key;
				setDetailStatus("loading");
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/traceRecord", { sessionId, approvalId: openId }))
					.then((response) => {
						if (isCurrent() !== true) return; // 过期成功：详情已属新代次，不更新。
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
						setDetailRead({
							status: typeof value.status === "string" ? value.status : "",
							reason: typeof value.reason === "string" ? value.reason : "",
							degraded: typeof value.degraded === "string" ? value.degraded : "",
						});
						// 结构化读取状态（design B §4）：区分确认缺失（not-found）与读取失败（failed）；
						// partial＝读到实际内容但完整性不可证（record 可为 null——目标未见但文件部分损坏，
						// 不凭部分读取确认缺失）。旧后端无 status 字段时按旧形态回落（record null＝missing）。
						if (typeof value.status === "string") {
							if (value.status === "failed") {
								if (detailRef.current !== null) {
									setDetailStatus("stale");
									return;
								}
								setDetail(null);
								detailRef.current = null;
								setDetailStatus("error");
								return;
							}
							if (value.status === "not-found") {
								setDetail(null);
								detailRef.current = null;
								setDetailStatus("missing");
								return;
							}
							// ok / partial：record 在场即展示（partial 附带不完整标注由渲染层处理）。
							setDetail(record);
							detailRef.current = record;
							setDetailStatus(record === null ? "unconfirmed" : value.status === "partial" ? "partial" : "ready");
							return;
						}
						setDetail(record);
						detailRef.current = record;
						setDetailStatus(record === null ? "missing" : "ready");
					})
					.catch(() => {
						if (isCurrent() !== true) return; // 过期错误同样不更新当前详情。
						if (detailRef.current !== null) {
							setDetailStatus("stale");
							return;
						}
						setDetailStatus("error");
					});
				return undefined;
			}, [openId, sessionId, detailRetry]);
			// 仍可作答入口（design §10.5）：traceRecord 不返回 answerable；按服务端 pendingState
			// 的真实 answerable 条目判定当前审批是否仍待决。读取失败或未确认时不显示入口，也不
			// 据此宣称审批已结束——结束声明只依据已记录的 finalOutcome。
			react.useEffect(() => {
				if (typeof openId !== "string" || openId.length === 0 || typeof props.rpcCall !== "function") {
					setAnswerableIds(new Set());
					return undefined;
				}
				let alive = true;
				Promise.resolve()
					.then(() => props.rpcCall("approveForMe/pendingState", { sessionId }))
					.then((response) => {
						if (alive !== true) return;
						const entries = response?.ok === true && response.value?.status === "ok" && Array.isArray(response.value.entries)
							? response.value.entries
							: [];
						setAnswerableIds(new Set(entries
							.filter((entry) => entry?.answerable === true && typeof entry.approvalId === "string")
							.map((entry) => entry.approvalId)));
					})
					.catch(() => {
						if (alive === true) setAnswerableIds(new Set());
					});
				return () => {
					alive = false;
				};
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

			// 首读/读取失败且没有取得任何条目（requirements §7.3:788；design §8.6）：不得显示
			// 「0 条」或空列表文案——读取失败不等于确认没有记录；部分可读同样不能声称已确认为空。
			// 只有 status=ok 的空列表才显示 0 条与空文案。
			const listUnavailable = records !== null && records.length === 0 && listStatus === "failed";
			const listPartialEmpty = records !== null && records.length === 0 && listStatus === "partial";
			const bar = jsxRuntime.jsxs("div", {
				className: "dsafm_review_bar",
				children: [
					jsxRuntime.jsx("span", {
						className: "dsafm_review_count",
						children: records === null
							? error === "" ? t("view.loading") : null
							: listUnavailable || listPartialEmpty
								? null
								: records.length === 1
									? t("view.count.one").replace("{n}", "1")
									: t("view.count").replace("{n}", String(records.length)),
					}),
					error === "" ? null : jsxRuntime.jsx("span", { className: "dsafm_hint dsafm_warn", children: error }),
					// 刷新失败但保留旧列表：明确标旧——旧内容不得看起来仍是当前结果；
					// 失败原因由上一行保留，恢复刷新后两行一并清除。
					listStale ? jsxRuntime.jsx("span", { className: "dsafm_review_degraded", children: t("view.staleList") }) : null,
					// 部分可读：数据仍在但完整性不可证，与服务端 status=partial 对应。
					listStatus === "partial" ? jsxRuntime.jsx("span", { className: "dsafm_review_degraded", children: t("view.partial") }) : null,
					// 未持久化横幅（写失败仍在内存窗口）：与读取降级同一提示位，点明重启后果、不宣称已持久化。
					hasUnpersisted ? jsxRuntime.jsx("span", { className: "dsafm_review_degraded", children: t("view.unpersistedBanner") }) : null,
					jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: refresh, children: t("view.refresh") }),
				],
			});
			// 保留范围说明（design §8.5.1）：列表条数行下方常驻，不因列表为空或读取降级消失。
			const retentionLine = jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.retention") });
			if (records === null) return jsxRuntime.jsxs("div", { className: "dsafm_review", children: [bar, retentionLine] });
			if (records.length === 0) {
				return jsxRuntime.jsxs("div", {
					className: "dsafm_review",
					children: [
						bar,
						retentionLine,
						listUnavailable
							? jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.readFailedEmpty") })
							: listPartialEmpty
								? jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.partial") })
								: jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.empty") }),
					],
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
				// error/cancelled 或两值方向相反 → 并列；模型结论缺失不渲染次级标注。
				const hasOutcome = typeof record.finalOutcome === "string" && record.finalOutcome.length > 0;
				const hasDecision = typeof record.modelOutcome === "string" && record.modelOutcome.length > 0;
				const outcomeDir = hasOutcome ? directionOf(record.finalOutcome) : undefined;
				const decisionDir = hasDecision ? directionOf(record.modelOutcome) : undefined;
				const decisionKey = decisionKeyOf(record.modelOutcome);
				const outcomeKey = decisionKeyOf(record.finalOutcome);
				// 主位：有最终审批结果 →「最终审批：{v}」；只有模型结论（无 settle）→「模型结论：{v}」；
				// 两者都缺显示 `-`，不猜。色阶跟随主位值。
				const primaryValue = hasOutcome ? record.finalOutcome : hasDecision ? record.modelOutcome : undefined;
				const primaryKey = decisionKeyOf(primaryValue);
				const primaryText = hasOutcome
					? fillLiteral(t("list.outcome"), "{v}", outcomeKey === null ? String(record.finalOutcome) : t(outcomeKey))
					: hasDecision
						? fillLiteral(t("list.decision"), "{v}", decisionKey === null ? String(record.modelOutcome) : t(decisionKey))
						: "-";
				const decisionClass =
					primaryKey === "decision.allow" || primaryKey === "decision.allowed-once"
						? "dsafm_review_decision dsafm_review_decision_allow"
						: primaryKey === "decision.deny" || primaryKey === "decision.rejected" || primaryKey === "decision.error"
							? "dsafm_review_decision dsafm_review_decision_deny"
							: "dsafm_review_decision";
				const truncated = detail?.truncated === true;
				/**
				 * 缺段说明（design §8.6／§10.5）：读取失败或部分可读时一律「本次未记录此项」；
				 * 理由按服务端 rationaleSource 说明是否模型未提供；全文段按记录级 capture 标记判
				 * 「未开启全文采集」（summary/off）；capture=full 但缺字段与旧记录缺字段都归未知。
				 * @param {string} segment - 段名（rationale/prompt/input/reasoning/output）。
				 * @returns {string} absent 字典键。
				 */
				const absentKeyOf = (segment) => {
					if (detailStatus === "partial" || detailStatus === "stale" || listStatus === "failed") return "absent.unknown";
					if (segment === "rationale") {
						return detail?.rationaleSource === "not-provided" ? "absent.modelNotProvided" : "absent.unknown";
					}
					if (segment === "prompt" || segment === "input" || segment === "reasoning" || segment === "output") {
						return detail?.capture === "summary" || detail?.capture === "off" ? "absent.notFullCapture" : "absent.unknown";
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
					return text ?? fillLiteral(t("enum.unknown"), "{v}", value);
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
						if (item.startsWith("entry:")) return fillLiteral(t("degraded.entry"), "entry:…", item);
						// `pending-entry:<事件类型>`（待处理输入单条截断，§3.2.2 queue 行）同为前缀族。
						if (item.startsWith("pending-entry:")) return fillLiteral(t("degraded.pending-entry"), "pending-entry:…", item);
						return enumText(prefix, item);
					});
					// 并列连接随界面语言（design §7.5）：判定源取经枚举映射后的字典值拼接。
					return parts.join(/[\u3400-\u9fff]/u.test(parts.join("")) ? "、" : ", ");
				};
				/**
				 * 取值来源注记（design §8.4）：riskSource／authorizationSource／rationaleSource 由
				 * 服务端以 model／plugin-default／not-provided／invalid 标记；未知码保留原值并声明未知。
				 * @param {unknown} source - 来源值。
				 * @returns {string | null} 注记。
				 */
				const fieldSourceTextOf = (source) => {
					if (typeof source !== "string" || source.length === 0) return null;
					if (source === "model") return t("score.note.model");
					if (source === "plugin-default") return t("score.note.pluginDefault");
					if (source === "not-provided") return t("score.note.missing");
					if (source === "invalid") return t("score.note.invalid");
					return enumText("source", source);
				};
				/**
				 * 值＋来源注记（design §8.4）：值照原样，来源可辨认时按「{v}（{note}）」注记。
				 * @param {unknown} value - 字段值。
				 * @param {unknown} source - 来源值。
				 * @returns {string | null} 展示文本。
				 */
				const withSourceOf = (value, source) => {
					if (value === undefined || value === null || value === "") return null;
					const raw = String(value);
					const note = fieldSourceTextOf(source);
					return note === null ? raw : fillLiteral(fillLiteral(t("score.value"), "{v}", raw), "{note}", note);
				};
				/**
				 * 实际用量（design §8.4／§6.5）：只列服务端实际给出的 token 计数，未知不补 0。
				 * @param {unknown} usage - 记录 usage 对象。
				 * @returns {string | null} 用量文本。
				 */
				const usageTextOf = (usage) => {
					if (usage === null || typeof usage !== "object" || Array.isArray(usage)) return null;
					const parts = [];
					for (const field of ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"]) {
						const count = usage[field];
						if (typeof count !== "number" || !Number.isFinite(count) || count < 0) continue;
						parts.push(fillLiteral(t(`usage.${field}`), "{n}", String(count)));
					}
					if (parts.length === 0) return null;
					return parts.join(/[\u3400-\u9fff]/u.test(parts[0]) ? "、" : ", ");
				};
				/**
				 * 结构化详情字段的一行摘要（investigation／estimatedInput 等）：字符串原样，其余按
				 * JSON 原值展示；不猜测未声明结构。
				 * @param {unknown} value - 字段值。
				 * @returns {string | null} 摘要。
				 */
				const jsonValueTextOf = (value) => {
					if (value === undefined || value === null) return null;
					if (typeof value === "string") return value.length > 0 ? value : null;
					try {
						return JSON.stringify(value);
					} catch {
						return String(value);
					}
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
				// 合并详情优先于列表行：详情含同一行的列表字段与补充字段。
				const sourceRow = detail ?? record;
				const outcomeMissing = sourceRow.finalOutcome === undefined || sourceRow.finalOutcome === null || sourceRow.finalOutcome === "";
				// 有模型结论但无最终结算：显式说明未记录最终结果，不静默跳过；有最终结果时照常显示。
				if (outcomeMissing && hasDecision) {
					metaParts.push(`${t("detail.outcome")}${/[\u3400-\u9fff]/u.test(t("detail.outcome")) ? "：" : ": "}${t("view.noOutcome")}`);
				} else {
					metaOf("detail.outcome", sourceRow.finalOutcome, (value) => (decisionKeyOf(value) === null ? String(value) : t(decisionKeyOf(value))));
				}
				metaOf("detail.decision", sourceRow.modelOutcome, (value) => (decisionKeyOf(value) === null ? String(value) : t(decisionKeyOf(value))));
				metaOf("detail.decisionSource", sourceRow.decisionSource, (value) => enumText("source", value));
				metaOf("detail.stage", detail?.stage, (value) => enumText("stage", value));
				metaOf("detail.origin", record.origin, (value) => enumText("origin", value));
				metaOf("detail.escalation", record.escalation);
				metaOf("detail.preset", detail?.preset);
				const requestedRoute = typeof detail?.requestedProvider === "string" && typeof detail?.requestedModel === "string"
					? `${detail.requestedProvider}/${detail.requestedModel}`
					: detail?.requestedModel;
				metaOf("detail.requestedModel", requestedRoute);
				metaOf("detail.actualModel", sourceRow.actualModel);
				metaOf("detail.effort", sourceRow.effort);
				metaOf("detail.routeLayer", detail?.routeLayer, (value) => enumText("layer", value));
				metaOf("detail.fallbackReason", detail?.fallbackReason);
				metaOf("detail.attempts", detail?.attempts);
				metaOf("detail.failureCategory", sourceRow.failureCategory, (value) => enumText("failureCategory", value));
				metaOf("detail.failureStage", detail?.failureStage, (value) => enumText("stage", value));
				// 风险／授权／理由的来源注记（design §8.4）：模型实报、未提供、非法与插件补写可区分。
				metaOf("detail.risk", sourceRow.risk, (value) => withSourceOf(value, sourceRow.riskSource));
				metaOf("detail.authorization", sourceRow.authorization, (value) => withSourceOf(value, sourceRow.authorizationSource));
				metaOf("detail.rationaleSource", sourceRow.rationaleSource, (value) => fieldSourceTextOf(value));
				metaOf("detail.finishReason", detail?.finishReason, (value) => enumText("finishReason", value));
				metaOf("detail.usage", detail?.usage, usageTextOf);
				metaOf("detail.estimatedInput", detail?.estimatedInput, jsonValueTextOf);
				metaOf("detail.providerWaitMs", detail?.providerWaitMs, (value) => formatMillis(value));
				metaOf("detail.investigation", detail?.investigation, jsonValueTextOf);
				metaOf("detail.capture", detail?.capture, (value) => enumText("capture", value));
				metaOf("detail.schemaVersion", detail?.schemaVersion);
				metaOf("detail.recordedAt", detail?.recordedAt, (value) => formatClock(value));
				metaOf("detail.toolArgsSummary", detail?.toolArgsSummary);
				metaOf("detail.requestReason", detail?.requestReason);
				metaOf("detail.cwd", detail?.cwd ?? (detail?.cwdKnown === false ? t("detail.cwdUnknown") : null));
				metaOf("detail.callId", detail?.callId);
				metaOf("detail.reviewId", detail?.reviewId);
				metaOf("detail.persisted", detail?.persisted);
				// 详情顶层读取状态（design §8.6）：reason/degraded 是服务端读取降级码，逐码成词。
				const detailDegraded = typeof detailRead.degraded === "string" && detailRead.degraded.length > 0
					? detailRead.degraded
					: typeof detailRead.reason === "string" ? detailRead.reason : "";
				metaOf("detail.degraded", detailDegraded === "" ? undefined : detailDegraded, (value) => (value === "none" ? null : multiEnumText("degraded", value)));
				metaOf("detail.writeError", detail?.writeError);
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
												children: fillLiteral(t("list.decision"), "{v}", decisionKey === null ? String(record.modelOutcome) : t(decisionKey)),
											})
										: null,
									// 只有模型结论、没有最终结算：主位即模型结论，另附「未记录最终审批结果」。
									!hasOutcome && hasDecision
										? jsxRuntime.jsx("span", { className: "dsafm_review_decision_sub", children: t("view.noOutcome") })
										: null,
									// 行级标记（design §8.6）：未持久化与旧版本记录在列表即可见，不能只在详情里发现。
									record.unpersisted === true ? jsxRuntime.jsx("span", { className: "dsafm_tag", children: t("view.unpersistedTag") }) : null,
									record.legacy === true ? jsxRuntime.jsx("span", { className: "dsafm_tag", children: t("view.legacyRow") }) : null,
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
											: detailStatus === "unconfirmed"
												// 部分可读且未见目标（design B §4）：不能确认缺失也不当作成功——部分内容提示＋
												// 「无法确认最终审批结果」未确认分支，可重读。
												? jsxRuntime.jsxs("div", {
													className: "dsafm_review_hint",
													children: [
														jsxRuntime.jsx("span", { className: "dsafm_hint dsafm_warn", children: t("view.partial") }),
														jsxRuntime.jsx("span", { className: "dsafm_review_decision_sub", children: t("view.noOutcomeUnknown") }),
														jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: retryDetail, children: t("view.reload") }),
													],
												})
												: detail === null
													? jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.loading") })
													: jsxRuntime.jsxs(jsxRuntime.Fragment, {
												children: [
													// 部分可读但有实际内容（design B §4）：展示实际取得部分、标注不完整并可重读
													//（审查视图读取状态：重读失败由此进入 stale 保留形态）。
													detailStatus === "partial"
														? jsxRuntime.jsxs("div", {
															className: "dsafm_review_degraded",
															children: [
																jsxRuntime.jsx("span", { children: t("view.partial") }),
																jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: retryDetail, children: t("view.reload") }),
															],
														})
														: null,
													// 读取失败但保留旧内容（审查视图读取状态）：显示的是上一次成功读取的内容，可重读。
													detailStatus === "stale"
														? jsxRuntime.jsxs("div", {
															className: "dsafm_review_degraded",
															children: [
																jsxRuntime.jsx("span", { children: t("view.staleDetail") }),
																jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: retryDetail, children: t("view.reload") }),
															],
														})
														: null,
													// 行级未持久化标注（design §8.5）：详情按 approvalId 合并审查/结算两类行，
													// 任一未持久化即标注——重启后未持久化的部分会丢失（已持久化部分仍在），不宣称整条已持久化。
													detail.persisted === false || detail.unpersisted === true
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
													// requirements §6.4：已结束的审批说明结果不因后续设置变化；仍可作答时
													// 指向审批卡。traceRecord 详情不返回 answerable，入口按服务端 pendingState
													// 的真实 answerable 条目显示；读取失败或未确认时不显示，也不据此声称已结束。
													open && answerableIds.has(record.approvalId)
														? jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.stillAnswerable") })
														: hasOutcome
															? jsxRuntime.jsx("div", { className: "dsafm_review_hint", children: t("view.approvalEnded") })
															: null,
													// design §10.5／§8.6：旧记录照常显示可解析字段，未知字段不渲染、不改写
													// 磁盘原文；列表与详情都标「旧版本记录」。
													detail.legacy === true || record.legacy === true
														? jsxRuntime.jsx("div", { className: "dsafm_review_degraded", children: t("view.legacyRow") })
														: null,
													// 协议回落值按界面语言改写，中文界面不出现英文行。
													sectionOf("detail.rationale", absentKeyOf("rationale"), detail.rationale === REASON_DEFAULTED ? t("view.reasonDefaulted") : detail.rationale, truncated),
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
					const text = fillLiteral(fillLiteral(fillLiteral(translate("legacy.row"), "{tool}", toolName), "{decision}", outcomeLabel(outcome)), "{duration}", duration);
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
			// 确认等待超时专用标记（盲审低-1）：超时说明是「已提交待确认」而非保存失败——
			// 失败区渲染跳过 card.failed 前缀，避免「保存失败：…请勿重复提交」自相矛盾。
			const [confirmTimedOut, setConfirmTimedOut] = react.useState(false);
			// 保存确认（design B §7「接受不等于确认」）：`accepted` 只表示宿主收单；暂存与行表副本在
			// 控制器推送的新快照回读核对通过后才清空。`confirming` 携带本批 ops 与保存时的快照对象
			// （对象身份判定「新快照」——revision 相同不证明未写入也不证明成功，以回读内容为准）。
			const [confirming, setConfirming] = react.useState(null);
			// 生效层待复核（盲审⑧修复）：用户层相符而生效值不符（宿主物化滞后）时保留本批
			// ops——晚到的后续快照自动重核，通过即转入成功清理；「重新读取」按钮同场。用户层
			// 不符或 unset 未恢复＝写入未落，不自动重核（重试是正路）。
			const [pendingVerify, setPendingVerify] = react.useState(null);
			// 草稿代次戳（复审⑧：晚到回读不抹掉用户后续编辑）：渲染期比对字段暂存与两张
			// 行表的状态对象身份——任何编辑都会替换状态对象，身份一变即自增。保存提交时
			// 记下当时的代次；确认/自动重核的成功清理只在代次未变（用户没有在等待期间
			// 继续编辑）时清空草稿，晚到的旧批成功不抹掉新编辑。渲染期比对（非 effect）
			// 在异步回包应用时同样可得最新代次。
			const draftsStampRef = react.useRef({ staged: null, table: null, conc: null, stamp: 0 });
			const draftsSeen = draftsStampRef.current;
			if (draftsSeen.staged !== staged || draftsSeen.table !== tableState || draftsSeen.conc !== concTableState) {
				draftsSeen.staged = staged;
				draftsSeen.table = tableState;
				draftsSeen.conc = concTableState;
				draftsSeen.stamp += 1;
			}
			const draftStampAtSaveRef = react.useRef(-1);
			// 生效层回读统一判定（复审⑧定向复核：确认路径与自动重核**同一 helper**，按参照
			// 快照区分「曾物化」与「从未物化」）：参照＝保存时快照（confirming/pendingVerify
			// 票据携带）。生效值在场→与写入比对；缺席→参照快照该路径在场＝曾物化而后缺席
			//（回退/移除＝未追上），参照亦缺席＝从未物化的派生/归一化字段（设置保存生效层核对既有语义，
			// 不判）。混合批里真正派生的字段在两路都恒为不判，不会把整批评复核卡死；曾物化
			// 的路径在两路都严格——首读消失与重核消失同判未追上。
			const effectiveReadbackOf = (reference, live, op) => {
				if (op.op === "unset") return "ignore";
				const effLive = getPath(live?.value, op.path);
				if (effLive !== undefined) {
					return JSON.stringify(effLive) === JSON.stringify(op.value) ? "match" : "mismatch";
				}
				return getPath(reference?.value, op.path) !== undefined ? "mismatch" : "ignore";
			};
			// 未完全恢复清单（design B §7 unset 失败语义）：确认是宿主写回继承值的字段路径；
			// 非空时失败区追加 card.unresetNote，覆盖标记与草稿保留。
			const [unresetPaths, setUnresetPaths] = react.useState([]);
			// 分组开合（design B §1）：七组默认收起；开合是纯展示状态，不保存、不清草稿、
			// 不动暂存恢复默认与两张行表的编辑状态。关闭组用 `hidden` 保持字段挂载。
			const [openGroups, setOpenGroups] = react.useState({});
			const [catalog, setCatalog] = react.useState(null);
			// 预设目录副本（design B §1「预设故障不随闭组消失」）：PresetPicker 拉取成功后上抛，
			// 组外故障提示与行内提示同一数据源；null＝尚未取得（不判故障）。
			// 预设目录副本三态（design B §1）：undefined＝尚未取得（不判，不猜服务缺失）；
			// null＝RPC 拒绝或传输异常（目录不可得，闭组组外显示故障）；对象＝取得成功。
			const [presetCatalogState, setPresetCatalogState] = react.useState(undefined);
			const [efforts, setEfforts] = react.useState({});
			// 审查模型不可用诊断（design §7.2.0）：设置页以无会话状态求值，取 global 与 rule 两类条目；
			// 求值失败或旧宿主无 modelIssues 字段时不渲染提示，不影响表单本身。
			const [issues, setIssues] = react.useState(null);
			// 迁移/数据发送接受状态（requirements §5.3.1／design §9.5.1）：只读最小状态；只呈现数据发送版本，
			// 不呈现内部路径、证据明细、配置/状态读取值等其他敏感内容。
			// 旧服务端无该 RPC 时读取失败按未投影处理（不渲染、不冒充待接受）。
			const [migrationState, setMigrationState] = react.useState(null);
			const [migrationPhase, setMigrationPhase] = react.useState("idle");
			const [migrationError, setMigrationError] = react.useState("");
			// 单飞闸：双击/重复 onClick 在 React 重渲染前仍持有旧 phase，必须用 ref 防第二笔接受。
			const migrationAcceptingRef = react.useRef(false);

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

			// 诊断状态随配置修订重取：保存落库后提示与生效配置同步，不长期显示旧选择（design §6.2）。
			react.useEffect(() => {
				if (rpcCall === null) return undefined;
				let alive = true;
				Promise.resolve()
					.then(() => rpcCall("approveForMe/getState", { sessionId: "" }))
					.then((response) => {
						if (alive !== true || response?.ok !== true) return;
						if (Array.isArray(response.value?.modelIssues)) setIssues(response.value.modelIssues);
					})
					.catch(() => {});
				return () => {
					alive = false;
				};
			}, [snapshot?.revision]);

			// 迁移状态（design §9.5.1）：保存后配置也可能改变接受来源，随修订重取；旧服务端报错时不渲染，
			// 不能把「读不到」写成「不需要接受」。只取显示所需字段，路径、证据与读取值不进入投影。
			react.useEffect(() => {
				if (rpcCall === null) return undefined;
				let alive = true;
				Promise.resolve()
					.then(() => rpcCall("approveForMe/migrationState", {}))
					.then((response) => {
						if (alive !== true || response?.ok !== true) return;
						const state = response.value;
						if (state?.ok === true && typeof state.hasPendingChange === "boolean") setMigrationState(state);
						else if (state?.ok === false) setMigrationState(state);
					})
					.catch(() => {});
				return () => {
					alive = false;
				};
			}, [snapshot?.revision]);

			/**
			 * 接受数据发送范围变化（幂等 RPC）：成功后用返回的更新后状态替换本地状态并隐藏待接受块；
			 * 失败保留当前状态、显示失败原因，按钮保持可重试。并发点击只允许一笔在途。
			 */
			const acceptDataSending = () => {
				if (rpcCall === null || migrationAcceptingRef.current) return;
				migrationAcceptingRef.current = true;
				setMigrationPhase("accepting");
				setMigrationError("");
				Promise.resolve()
					.then(() => rpcCall("approveForMe/acceptDataSending", {}))
					.then((response) => {
						const result = response?.ok === true ? response.value : null;
						if (result?.ok === true && result.state !== undefined) {
							setMigrationState(result.state);
							setMigrationPhase("idle");
							setMigrationError("");
							return;
						}
						if (result?.state !== undefined) setMigrationState(result.state);
						setMigrationPhase("failed");
						const reason = result?.error ?? response?.error?.message ?? response?.error ?? "";
						setMigrationError(typeof reason === "string" ? reason : "");
					})
					.catch((error) => {
						setMigrationPhase("failed");
						setMigrationError(typeof error?.message === "string" ? error.message : "");
					})
					.finally(() => {
						migrationAcceptingRef.current = false;
					});
			};


		// 草稿代次戳在渲染期维护（见状态声明区的渲染期比对），无需 effect。

		react.useEffect(() => {
			if (confirming === null) return;
			if (snapshot === confirming.snapshot) return; // 旧镜像不作回读（对象身份＝新推送）。
			const pending = confirming;
			setConfirming(null);
			// 回读核对（design B §7）：set 路径须用户层与本次写入相符；unset 路径只有用户层键确实
			// 删除才确认——宿主把 unset 改写为继承值（用户层路径仍在）时判失败，保留覆盖标记与草稿。
			const mismatched = [];
			const unreset = [];
			const effMismatched = [];
			const effMaterialized = [];
			for (const op of pending.ops) {
				const userValue = getPath(snapshot?.user, op.path);
				if (op.op === "unset") {
					if (userValue !== undefined) unreset.push(op.path.join("."));
					continue;
				}
				// 观察面（定向复核·窄角收敛）：生效层物化观测**先于**用户层比对——待确认期间
				// 外部写使该路径用户层暂不符时，该帧首次出现的生效值同样要记入观察面
				//（否则下一帧用户层恢复而生效值缺席，会把曾物化的路径当从未物化清批）。
				const pathKey = op.path.join(".");
				const effValue = getPath(snapshot?.value, op.path);
				if (effValue !== undefined) effMaterialized.push(pathKey);
				if (JSON.stringify(userValue) !== JSON.stringify(op.value)) {
					mismatched.push(pathKey);
					continue;
				}
				// 【设置保存生效层核对】生效层核对（定向复核：与自动重核同一 helper）：用户层相符仍不证明
				// 有效值已应用——按**参照快照（保存时）**区分缺席语义：生效层在场与写入比对；
				// 缺席且参照快照里在场＝曾物化而后消失（回退/移除＝未追上），参照亦缺席＝从未
				// 物化的派生/归一化字段（不判）。混合批里真正派生的字段两路都恒不判。
				{
					// 观察面（定向复核·多轮反例收敛，与自动重核同一口径）：本批任一路径生效
					// 层一旦被观察到**物化**（无论正确与否）即进观察面——随后缺席＝回退＝未
					// 追上。在场则比对写入值；缺席时按参照快照定宽严（参照在场＝曾物化＝未
					// 追上，参照亦缺席＝从未物化的派生字段不判）。
					if (effValue !== undefined) {
						if (JSON.stringify(effValue) !== JSON.stringify(op.value)) effMismatched.push(pathKey);
					} else if (effectiveReadbackOf(pending.snapshot, snapshot, op) === "mismatch") {
						effMismatched.push(pathKey);
					}
				}
			}
			if (mismatched.length === 0 && unreset.length === 0 && effMismatched.length === 0) {
				setPendingVerify(null);
				setPhase("idle");
				setError("");
				if (draftsStampRef.current.stamp === draftStampAtSaveRef.current) {
					setStaged({});
					// 行状态由新快照重建（design §7.2）：工作副本清空，编辑形态标记随之不在、回到列表形态。
					setTableState(null);
					// 并发映射同套重建（design §12.4 复用父映射行编辑模式）。
					setConcTableState(null);
					setUnresetPaths([]);
				}
				return;
			}
			setPhase("failed");
			setUnresetPaths(unreset);
			// 生效层单独不符（用户层已落）＝宿主物化滞后可能：保留本批 ops 供晚到快照自动
			// 重核（盲审⑧），「重新读取」按钮同场；用户层不符/unset 未恢复不自动重核。
			// **观察面随票据**（定向复核·多轮反例收敛）：本批确认回读时**见过生效层物化**
			// 的路径（无论正确与否）记入 effObservedPaths——重核对它们恒按严格口径（曾物化
			// 而后又缺席＝回退，不因「保存时参照缺席」误判从未物化）；未见物化的路径仍按
			// 参照快照定宽严（派生字段不判）。
			setPendingVerify(mismatched.length === 0 && unreset.length === 0 && effMismatched.length > 0
				? { ...pending, effObservedPaths: [...effMaterialized] }
				: null);
			if (mismatched.length > 0) {
				const sentence = t("card.verifyMismatch");
				setError(sentence.replace("{v}", mismatched.join(/[\u3400-\u9fff]/u.test(sentence) ? "、" : ", ")));
			} else if (effMismatched.length > 0) {
				const effSentence = t("card.verifyEffectiveMismatch");
				setError(effSentence.replace("{v}", effMismatched.join(/[\u3400-\u9fff]/u.test(effSentence) ? "、" : ", ")));
			} else {
				setError("");
			}
			// 回读核对已落定：超时专用标记随之清除（失败区恢复常规前缀语义）。
			setConfirmTimedOut(false);
		}, [snapshot, confirming]);

		// 生效层自动重核（盲审⑧修复＋复审＋定向复核）：pendingVerify 在场时，每个新快照
		//（对象身份变化）重跑**与确认路径同一套**回读核对（同一 effectiveReadbackOf helper，
		// 同以保存时快照为参照）——unset 同样核对（用户层键再出现＝宿主把 unset 改写为继承值，
		// 未追上，不复判成功）。生效层缺席按**参照快照**定宽严：确认时在场＝曾物化，后来缺席
		// 是回退/移除＝未追上；确认时就缺席＝从未物化的派生字段＝不判（与确认路径同判——
		// 混合批里派生字段不会把整批判复核卡死）。通过即转入成功清理（草稿清理带代次守卫，
		// 晚到旧批不抹掉后续编辑）；仍不符则保持失败态（说明文字已由确认路径落定，不重复覆盖）。
		// reread 由此触发同一重核。
		react.useEffect(() => {
			if (pendingVerify === null) return;
			if (snapshot === pendingVerify.snapshot) return;
			const mismatched = [];
			const unreset = [];
			const effMismatched = [];
			const effMaterialized = [];
			for (const op of pendingVerify.ops) {
				const userValue = getPath(snapshot?.user, op.path);
				if (op.op === "unset") {
					if (userValue !== undefined) unreset.push(op.path.join("."));
					continue;
				}
				// 观察面（定向复核·窄角收敛）：生效层物化观测**先于**用户层比对——外部写使该帧
				// 用户层暂不符时，首次出现的生效值同样记入观察面（否则下一帧用户层恢复而生效
				// 值缺席，会把曾物化的路径当从未物化清批）。
				const pathKey = op.path.join(".");
				const effSeen = getPath(snapshot?.value, op.path);
				if (effSeen !== undefined) effMaterialized.push(pathKey);
				if (JSON.stringify(userValue) !== JSON.stringify(op.value)) {
					mismatched.push(pathKey);
					continue;
				}
				{
					// 观察面（定向复核·多轮反例收敛）：曾观察到物化的路径后续缺席＝回退/移除＝
					// 未追上（不能退回「从未物化」的宽容判定）；在场则比对写入值；未见物化的
					// 路径按参照快照定宽严（参照在场＝曾物化＝未追上，参照亦缺席＝派生字段不判）。
					const observedNow = Array.isArray(pendingVerify.effObservedPaths) && pendingVerify.effObservedPaths.includes(pathKey);
					if (effSeen !== undefined) {
						if (JSON.stringify(effSeen) !== JSON.stringify(op.value)) effMismatched.push(pathKey);
					} else if (observedNow === true || effectiveReadbackOf(pendingVerify.snapshot, snapshot, op) === "mismatch") {
						effMismatched.push(pathKey);
					}
				}
			}
			// 观察面**累加**：本轮见到物化的路径并入票据（只增不减；更新不改变快照引用）。
			const observedBefore = Array.isArray(pendingVerify.effObservedPaths) ? pendingVerify.effObservedPaths : [];
			const observedMerged = [...new Set([...observedBefore, ...effMaterialized])];
			if (observedMerged.length !== observedBefore.length) {
				setPendingVerify({ ...pendingVerify, effObservedPaths: observedMerged });
			}
			if (mismatched.length === 0 && unreset.length === 0 && effMismatched.length === 0) {
				// 生效值已追上：按成功清理（与确认路径同套），并退出待复核；草稿清理带
				// 代次守卫（复审⑧）——等待期间用户继续编辑过则保留草稿。
				setPendingVerify(null);
				setPhase("idle");
				setError("");
				// 草稿清理带代次守卫（复审⑧）——等待期间用户继续编辑过则保留草稿。
				if (draftsStampRef.current.stamp === draftStampAtSaveRef.current) {
					setStaged({});
					setTableState(null);
					setConcTableState(null);
					setUnresetPaths([]);
				}
				setConfirmTimedOut(false);
			}
		}, [snapshot, pendingVerify]);

		// 确认等待超时（设置保存生效层核对「超时可见」）：宿主收单后迟迟不推新快照时，5 秒后离开「保存中」
		// 进入失败态并给出专用说明——confirming 保持在场（迟到快照仍按回读核对；保存按钮保持
		// 禁用，不引导重复提交），「重新读取」动作直接拉取控制器当前快照：宿主已写入但未推送的
		// 场景由此完成核对（对象身份变化触发上方确认 effect），未写入则状态如实保持。
		react.useEffect(() => {
			if (confirming === null) return undefined;
			const timer = setTimeout(() => {
				setPhase("failed");
				setError(t("card.confirmTimeout"));
				setConfirmTimedOut(true);
			}, 5000);
			return () => clearTimeout(timer);
		}, [confirming]);

		/** 重新读取（设置保存生效层核对「能重新读取」）：直接取控制器当前快照对象触发回读核对。 */
		const reread = () => {
			try {
				setSnapshot(scope.getSnapshot());
			} catch {
				/* 控制器读取异常时保持现状：超时说明与草稿仍在，不伪称已核对 */
			}
		};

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
						return Number.isFinite(parsed) && parsed >= 0 && Math.floor(parsed) === parsed;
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
					// 温度控件只有「未指定」和「显式数值」两种生效状态：用户选了显式值却未填数字
					// 时按非法草稿处理，不静默保存为 unset（0 是有效值，空串不是）。
					if (field.kind === "temperature" && entry.explicit === true && String(entry.text ?? "").trim().length === 0) {
						invalid = true;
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
				return { ops, invalid };
			};

			const planNow = plan();
			const blocked = planNow.ops.length === 0 || planNow.invalid || phase === "saving" || confirming !== null;

			/**
			 * 保存：一次 `mutate` 写入全部暂存；`accepted` 只表示宿主收单（design B §7 接受不等于确认）——
			 * 暂存与行表副本保留到新快照回读核对通过（见确认 effect）；`false` 或传输失败立即失败态并
			 * 保留暂存（官方语义）。宿主控制器对「宿主拒绝」解析 false 而不抛错。
			 * @returns {void}
			 */
			const save = () => {
				const current = plan();
				if (current.ops.length === 0 || current.invalid || phase === "saving" || confirming !== null) return;
			// 记下草稿代次（复审⑧＋双盲审交叉确认）：必须在**发出时**（本批 ops 生成、收单
			// 回包之前）捕获——保存中控件仍可编辑（仅 !writable 禁用），宿主收单回包后再取
			// 会把回包前的新编辑并入「本批代次」，本批晚到的成功就会清掉这些新编辑。
			draftStampAtSaveRef.current = draftsStampRef.current.stamp;
				setPhase("saving");
				setError("");
				setConfirmTimedOut(false);
				setUnresetPaths([]);
				scope.mutate(current.ops).then(
					(accepted) => {
						if (accepted === false) {
							setPhase("failed");
							setError("");
						} else {
							// 进入确认：等订阅推送新快照后核对回读（快照对象不变则继续等）。
							setConfirming({ ops: current.ops, snapshot });
							// 新批提交替代旧复核（盲审⑧）：旧批的生效层待复核不再保留。
							setPendingVerify(null);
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
										helpButton,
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
						// requirements §6.4「暂存清除覆盖，尚未保存」：只在用户本次暂存了 clear 时出现，
						// 说明保存后才取消该处的单独设置。
						staged[path.join(".")]?.clear === true
							? jsxRuntime.jsx("p", { className: "dsafm_f_hint", children: t("card.clearStagedNote") })
							: null,
					// 条件常驻醒目行（design §7.2/§7.2.1）：风险句只在条件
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
				// 磁盘保留两维度的 0 是「关闭自动清扫」，不是数值 0 的说明文字；生效值为 0 时只显示关闭标签。
				const diskOff = (key === "ui.trace.diskKeepSessions" || key === "ui.trace.diskMaxBytes") && getPath(value, field.path) === 0;
				// `ui.trace.maxRecords=0` 是「不读历史列表」（design §10.2 零值就近说明），同样显示关闭标签。
				const maxRecordsOff = key === "ui.trace.maxRecords" && getPath(value, field.path) === 0;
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
										hint: diskOff || maxRecordsOff ? t("value.off") : t(`hint.${key}`),
										invalidLabel: t("card.invalidNumber"),
										numeric: true,
										disabled: !writable,
										invalid,
										text: draftOf(field),
										onEdit: (text) => stageText(field, text),
									}),
								}),
								field.unit === "ms" ? secondsLine(field) : null,
								// 两个磁盘保留维度都为 0 时的合并提示（design §10.2）：单独字段的「关闭」
								// 说明不足以表达「记录永不自动清理、磁盘会增长」的合并后果。
								key === "ui.trace.diskMaxBytes"
									&& getPath(value, ["ui", "trace", "diskKeepSessions"]) === 0
									&& getPath(value, ["ui", "trace", "diskMaxBytes"]) === 0
									? jsxRuntime.jsx("p", { className: "dsafm_f_hint dsafm_warn", children: t("hint.ui.trace.diskBothZero") })
									: null,
							],
						}),
				});
			};


			/**
			 * 温度三态控件（design §9.1/§9.4/§10.2）：未指定、显式数值与「恢复默认」清除覆盖分开。
			 * 未指定不写键、不传温度；显式 `0` 是有效值；恢复默认只清除覆盖，结果回到未指定。
			 * 需求 §6.4 尚未给出本字段定稿：界面只用 `todo.temperature.*` 的最小事实标签
			 * （名称、状态、范围、校验与保存时点），不写解释性散文；sol 定稿后整体替换。
			 * @param {object} field - 字段定义（kind "temperature"）。
			 * @returns {object} 元素。
			 */
			const temperatureField = (field) => {
				const key = field.path.join(".");
				const entry = staged[key];
				const current = getPath(value, field.path);
				const explicit = entry === undefined
					? current !== undefined
					: entry.clear === true
						? false
						: entry.explicit === true;
				const invalid = entry !== undefined && entry.clear !== true && entry.explicit === true
					&& fromDraft(entry.text, field, t).ok !== true;
				const chooseState = (mode) => {
					if (mode === "explicit") {
						stageEntry(key, { text: current === undefined ? "" : String(current), explicit: true });
						return;
					}
					stageClear(field.path);
				};
				return fieldShell({
					label: t(field.labelKey),
					path: field.path,
					// 只有事实性保存说明；范围放帮助区，不写解释性散文（文案待 sol 定稿，见 TODO 注释）。
					hint: t("todo.temperature.hint"),
					helpText: t("todo.temperature.help"),
					onReset: () => stageClear(field.path),
					control: (controlId, describedby) =>
						jsxRuntime.jsxs(react.Fragment, {
							children: [
								jsxRuntime.jsx("select", {
									id: controlId,
									className: "dsafm_input",
									value: explicit ? "explicit" : "unset",
									disabled: !writable,
									"aria-describedby": describedby,
									onChange: (event) => chooseState(event.target.value),
									children: [
										jsxRuntime.jsx("option", { value: "unset", children: t("todo.temperature.unset") }),
										jsxRuntime.jsx("option", { value: "explicit", children: t("todo.temperature.explicit") }),
									],
								}),
								explicit
									? jsxRuntime.jsx("input", {
										type: "text",
										inputMode: "decimal",
										className: "dsafm_input",
										value: draftOf(field),
										placeholder: t("todo.temperature.placeholder"),
										"aria-invalid": invalid,
										disabled: !writable,
										onChange: (event) => stageEntry(key, { text: event.target.value, explicit: true }),
									})
									: null,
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
				const below = t("seconds.below");
				const resolvedMs = getPath(value, field.path);
				const resolvedNumber = secondsNumberText(resolvedMs);
				const draftRaw = draftOf(field).trim();
				const draftMs = draftRaw.length === 0 ? null : Number(draftRaw);
				const draftNumber = draftRaw.length === 0 ? null : secondsNumberText(draftMs);
				// 正时限不足 0.1 秒（§6.1.3）：显示「小于 0.1 秒」而非四舍五入成 0.0——区分正时限、
				// 真正的零与越界草稿；非法毫秒（非整数/越界）不落入「小于」分支，仍按占位。
				const fill = (ms, number) => {
					if (number !== null && ms > 0 && ms < 100) return below;
					return number === null ? "—" : `${number} ${unit}`;
				};
				const draftInvalid = draftRaw.length > 0 && draftNumber === null;
				return jsxRuntime.jsxs("p", {
					id: `${NS}-sec-${field.path.join("-")}`,
					className: "dsafm_f_sec",
					children: [
						jsxRuntime.jsx("span", {
							className: "dsafm_sec_resolved",
							children: t("seconds.resolved").replace("{v}", fill(resolvedMs, resolvedNumber)),
						}),
						" · ",
						jsxRuntime.jsx("span", {
							className: draftInvalid ? "dsafm_sec_draft dsafm_sec_invalid" : "dsafm_sec_draft",
							children: t("seconds.draft").replace("{v}", fill(draftMs, draftNumber)),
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
			 * 字段级常驻醒目行（design §7.2）：字段旁常驻风险句与折叠帮助分开渲染，不藏进帮助。
			 * 生效值口径＝暂存草稿优先、空草稿回落快照生效值。
			 * @param {object} field - 字段定义。
			 * @returns {string} 提示文案（无条件时空串）。
			 */
			const warnLineOf = (field) => {
				const risks = riskLinesByField.get(field.path.join("."));
				return risks === undefined ? "" : risks.join("");
			};
			const fieldRow = (field) => {
				if (field.kind === "number") return numberField(field);
				if (field.kind === "temperature") return temperatureField(field);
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
									jsxRuntime.jsx("option", { value: "any", children: fillLiteral(t("option.legacy.any"), "{id}", row.key) }, "any"),
									jsxRuntime.jsx(
										"option",
										{
											value: "named",
											children: fillLiteral(fillLiteral(t("option.legacy.named"), "{provider}", row.key.slice(0, at)), "{id}", row.key.slice(at + 1)),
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
								// 空条件行或审查模型引用不完整的行在保存计划里丢弃（persistableOf，设计内行为）——
								// 把「保存禁用/不落库」的原因亮在行上，与重复错误同位置渲染、非错误色。
								row.kind === "rule" && (typeof row.model !== "string" || row.model.trim().length === 0)
								? jsxRuntime.jsx("div", { className: "dsafm_map_note", children: t("card.map.incomplete") })
								: null,
								row.kind === "rule" &&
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
							onCatalog: setPresetCatalogState,
						}),
				});

			// 打开即见＋字段顺序（requirements §6.1 字段类目；FIELDS 与三个专用控件逐行竖排，无分区标题）：
			// 首屏：默认审查模型行、审查时限、自动审查未允许时的处置；其后七组按 design §9.1 排列。
			// 插件标题/描述由宿主页面自己画。
			// global 作用域的醒目提示渲染在表单顶部、第一个字段之前（design §7.2.0）；
			// 空全局默认条目（configured 空串）用 globalUnset 键，与不可用条目互斥、至多一条。
			const globalWarns = issuesOf(issues, "global").map((issue, index) =>
				modelIssueLine(t, isGlobalUnsetIssue(issue) ? "warn.modelIssue.globalUnset" : "warn.modelIssue.global", issue),
			);
			// B-2 结构化结果（design B「校验、故障与风险」）：同一份结果驱动保存置灰（plan().invalid
			// 已并入 blocked）、字段/行旁提示（表内行级错误与 dsafm_f_warn 行）与组外提示＋定位。
			// 风险四类按「当前生效快照」与「本次可提交的变更」双分支计算：拟关不提前撤掉当前提示、
			// 非法草稿不表述为将生效、unset 经 draftEffective 折算为组合层默认再比较；共同风险句在
			// 两分支同时适用时不重复（后到的分支只带状态句）。
			const draftEffective = (path) => {
				const entry = staged[path.join(".")];
				if (entry === undefined) return getPath(value, path);
				if (entry.clear === true) return getPath(base, path);
				return entry.value !== undefined ? entry.value : entry.text;
			};
			const validDraft = planNow.invalid !== true;
			const riskLinesByField = new Map();
			const addRisk = (fieldId, ...keys) => {
				const text = keys.map((key) => t(key)).join("");
				if (text.length === 0) return;
				const list = riskLinesByField.get(fieldId) ?? [];
				list.push(text);
				riskLinesByField.set(fieldId, list);
			};
			{
				// 接管扩大：开启接管、增列预设、未知预设改为审查、工具名单增列或权限上限扩大；
				// 当前接管开启另提当前句（不把接管范围写成额外授权）。
				const rank = { "workspace-write": 1, "danger-full-access": 2 };
				const modeEff = getPath(value, ["mode"]);
				const presetsEffRaw = getPath(value, ["trigger", "presets"]);
				const presetsEff = Array.isArray(presetsEffRaw) ? presetsEffRaw : [];
				const toolsEffRaw = getPath(value, ["tools"]);
				const toolsEff = (Array.isArray(toolsEffRaw) ? toolsEffRaw : String(toolsEffRaw ?? "").split("\n"))
					.map((name) => String(name).trim())
					.filter((name) => name.length > 0);
				const escEff = getPath(value, ["allowEscalationTo"]);
				const unknownEff = getPath(value, ["trigger", "unknown"]);
				const modeDraft = validDraft ? draftEffective(["mode"]) : modeEff;
				const presetsDraftRaw = validDraft ? draftEffective(["trigger", "presets"]) : presetsEffRaw;
				const presetList = Array.isArray(presetsDraftRaw) ? presetsDraftRaw.filter((name) => typeof name === "string" && name.length > 0) : [];
				const toolsDraftRaw = validDraft ? draftEffective(["tools"]) : undefined;
				const toolsDraftList = toolsDraftRaw === undefined || toolsDraftRaw === null
					? []
					: (Array.isArray(toolsDraftRaw) ? toolsDraftRaw.map((name) => String(name)) : String(toolsDraftRaw).split("\n"))
						.map((name) => name.trim())
						.filter((name) => name.length > 0);
				const escDraft = validDraft ? draftEffective(["allowEscalationTo"]) : escEff;
				const unknownDraft = validDraft ? draftEffective(["trigger", "unknown"]) : unknownEff;
				const currentOn = modeEff === "rules";
				// 工具名单的空值语义（design B 风险表）：空名单＝全工具，指定名单永远不比空名单
				// 宽——指定→空才是扩大（变全覆盖），空→指定是收窄不误报；未编辑草稿不参与判定。
				const toolsExpanded =
					toolsEff.length === 0
						? false
						: toolsDraftRaw === undefined || toolsDraftRaw === null
							? false
							: toolsDraftList.length === 0
								? true
								: toolsDraftList.some((name) => !toolsEff.includes(name));
				const expanded =
					(modeEff !== "rules" && modeDraft === "rules") ||
					presetList.some((name) => !presetsEff.includes(name)) ||
					(unknownEff === "skip" && unknownDraft === "review") ||
					toolsExpanded ||
					(rank[escDraft] ?? 0) > (rank[escEff] ?? 0);
				if (currentOn) addRisk("mode", "risk.takeover.current", "risk.takeover.risk");
				if (expanded) addRisk("mode", "risk.takeover.expanded", ...(currentOn ? [] : ["risk.takeover.risk"]));
			}
			{
				// 全文采集：当前 full（拟关不撤）；有效草稿由非 full 变 full 才提「保存后采集全文」。
				const captureEff = getPath(value, ["ui", "trace", "capture"]);
				const captureDraft = validDraft ? draftEffective(["ui", "trace", "capture"]) : captureEff;
				if (captureEff === "full") addRisk("ui.trace.capture", "risk.capture.current", "risk.capture.risk");
				if (captureEff !== "full" && captureDraft === "full") addRisk("ui.trace.capture", "risk.capture.full", "risk.capture.risk");
			}
			// 组外提示与定位（design B）：闭组时按字段顺序列出阻止保存的错误、需处理的故障与必要
			// 风险；展开后由字段/行旁提示承接，不重复显示。定位按钮以已有字段标签命名，显式点击才
			// 展开、滚动并聚焦（控件禁用或行无法精确定位时聚焦 tabIndex=-1 的字段外壳）；普通校验、
			// 目录刷新和开组不主动移动焦点；没有结构化字段归属的失败不猜定位对象。
			const rowTag = (text, rowId) => `${text}${/[\u3400-\u9fff]/u.test(text) ? `（行 ${rowId + 1}）` : ` (row ${rowId + 1})`}`;
			const errorNotices = [];
			for (const field of FIELDS) {
				if (field.kind !== "number" && field.kind !== "temperature") continue;
				const entry = staged[field.path.join(".")];
				if (entry === undefined || entry.clear === true) continue;
				const emptyExplicit = field.kind === "temperature" && entry.explicit === true && String(entry.text ?? "").trim().length === 0;
				if (emptyExplicit || fromDraft(entry.text, field, t).ok !== true) {
					errorNotices.push({
						severity: "error",
						fieldId: field.path.join("."),
						node: field.kind === "temperature" ? t("todo.temperature.invalid") : t("card.invalidNumber"),
					});
				}
			}
			displayTable.forEach((row, index) => {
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
					errorNotices.push({ severity: "error", fieldId: CONCURRENCY_MODELS_PATH.join("."), node: rowTag(t("card.cmap.badMax"), index) });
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
				// RPC 拒绝或传输异常（PresetPicker 失败分支上抛）：目录不可得，如实提示读取失败。
				faultNotices.push({
					severity: "fault",
					fieldId: "trigger.presets",
					node: t("card.presets.unavailable"),
				});
			} else if (presetCatalogState !== undefined) {
				const presetRows = presetCatalogState?.presets ?? [];
				const presetConfigured = presetCatalogState?.configured ?? [];
				const presetMissing = presetConfigured.filter((id) => !presetRows.some((row) => row.id === id));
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
						node: `${head}${presetMissing.join(/[\u3400-\u9fff]/u.test(head) ? "、" : ", ")}`,
					});
				}
			}
			const riskNotices = [...riskLinesByField.entries()].flatMap(([fieldId, lines]) =>
				lines.map((text) => ({ severity: "risk", fieldId, node: text })),
			);
			const formOrderIndex = new Map(FORM_FIELD_ORDER.map((fieldId, index) => [fieldId, index]));
			const closedNotices = [...errorNotices, ...faultNotices, ...riskNotices]
				.filter((notice) => {
					const groupId = FIELD_GROUP_OF.get(notice.fieldId);
					return groupId !== undefined && openGroups[groupId] !== true;
				})
				.sort((left, right) => (formOrderIndex.get(left.fieldId) ?? 0) - (formOrderIndex.get(right.fieldId) ?? 0));
			const locateOf = (fieldId) => {
				const groupId = FIELD_GROUP_OF.get(fieldId);
				if (groupId === undefined) return undefined;
				return () => {
					setOpenGroups((state) => ({ ...state, [groupId]: true }));
					// 焦点与滚动经真实 DOM（测试替身无 document 时只展开组）：状态提交后再定位，
					// 控件可用则聚焦控件，否则聚焦 tabIndex=-1 的字段外壳。
					if (typeof document === "undefined") return;
					setTimeout(() => {
						const suffix = fieldId.split(".").join("-");
						const shell = document.getElementById(`${NS}-field-${suffix}`);
						if (shell === null || shell === undefined) return;
						shell.scrollIntoView?.({ block: "center" });
						const control = document.getElementById(`${NS}-ctl-${suffix}`);
						if (control !== null && control !== undefined && control.disabled !== true) control.focus?.();
						else shell.focus?.();
					}, 0);
				};
			};
			const outsideNotices = closedNotices.map((notice, index) => {
				const labelKey = FIELD_LABEL_KEY_OF.get(notice.fieldId);
				const locate = labelKey === undefined ? undefined : locateOf(notice.fieldId);
				return jsxRuntime.jsxs("p", {
					className: `dsafm_out_notice dsafm_out_${notice.severity}`,
					children: [
						notice.node,
						locate === undefined ? null : jsxRuntime.jsx("button", { type: "button", className: "dsafm_locate", onClick: locate, children: t(labelKey) }),
					],
				}, String(index));
			});
			// 迁移接受入口（requirements §5.3.1／design §9.5.1）：待接受时显示一次，接受后隐藏；
			// 安装未完成/失败/未知时显示最小失败说明。版本行只显示数据发送基线，不显示路径、证据与读取值。
			const migrationNotice = (() => {
				if (migrationState === null) return null;
				const state = migrationState;
				const installStatus = state.install?.status ?? "unknown";
				const installIssue = installStatus !== "complete";
				const installKey = installStatus === "incomplete" || installStatus === "pending"
					? "migration.installIncomplete"
					: installStatus === "failed"
						? "migration.installFailed"
						: installStatus === "unknown"
							? "migration.installUnknown"
							: null;
				const rawReason = typeof state.install?.reason === "string" ? state.install.reason.slice(0, 200) : "";
				const reasonText = rawReason.length > 0 ? fillLiteral(t("migration.reason"), "{v}", rawReason) : "";
				const installText = installKey === null ? "" : `${t(installKey)}${reasonText.length > 0 ? ` · ${reasonText}` : ""}`;
				if (state.ok !== true) {
					if (!installIssue) return null;
					return jsxRuntime.jsxs("div", {
						className: "dsafm_native_notice dsafm_migration_notice",
						role: "status",
						children: [
							jsxRuntime.jsxs("div", { className: "dsafm_warnline", children: [warningIcon(), jsxRuntime.jsx("span", { children: t("migration.unavailable") })] }),
							jsxRuntime.jsx("p", { className: "dsafm_f_hint", children: installText }),
						],
					});
				}
				const pending = state.hasPendingChange === true || state.pending === true;
				const accepted = state.dataSending?.accepted === true;
				if (!pending && !installIssue) return null;
				const statusText = pending ? t("migration.pending") : accepted ? t("migration.accepted") : "";
				const versionValue = accepted && typeof state.dataSending?.acceptedValue === "string" && state.dataSending.acceptedValue.length > 0
					? state.dataSending.acceptedValue
					: typeof state.dataSending?.baseline === "string" && state.dataSending.baseline.length > 0
						? state.dataSending.baseline
						: "";
				const versionText = fillLiteral(
					t("migration.dataSendingVersion"),
					"{v}",
					versionValue.length > 0 ? versionValue : t("migration.versionUnknown"),
				);
				// 实际采用的接受来源（design §9.5.1）：设置页接受与部署配置接受可区分，来源与值同时显示。
				const acceptedViaText = accepted && (state.dataSending?.acceptedVia === "state-file" || state.dataSending?.acceptedVia === "config")
					? fillLiteral(t("migration.acceptedVia"), "{v}", t(`migration.acceptedVia.${state.dataSending.acceptedVia}`))
					: "";
				const failureText = migrationPhase === "failed"
					? `${t("migration.acceptFailed")}${migrationError.length > 0 ? ` · ${fillLiteral(t("migration.reason"), "{v}", migrationError)}` : ""}`
					: "";
				return jsxRuntime.jsxs("div", {
					className: "dsafm_native_notice dsafm_migration_notice",
					role: "status",
					children: [
						jsxRuntime.jsxs("div", { className: "dsafm_warnline", children: [warningIcon(), jsxRuntime.jsx("span", { children: t("migration.title") })] }),
						statusText.length > 0 ? jsxRuntime.jsx("p", { className: "dsafm_f_hint", children: statusText }) : null,
						jsxRuntime.jsx("p", { className: "dsafm_f_hint", children: versionText }),
						acceptedViaText.length > 0 ? jsxRuntime.jsx("p", { className: "dsafm_f_hint", children: acceptedViaText }) : null,
						installText.length > 0 ? jsxRuntime.jsx("p", { className: "dsafm_f_hint", children: installText }) : null,
						pending
							? jsxRuntime.jsx("button", {
								type: "button",
								className: "dsafm_button dsafm_migration_accept",
								disabled: !writable || migrationPhase === "accepting",
								onClick: acceptDataSending,
								children: migrationPhase === "accepting" ? t("migration.accepting") : t("migration.accept"),
							})
							: null,
						failureText.length > 0 ? jsxRuntime.jsx("p", { className: "dsafm_f_warn", children: failureText }) : null,
					],
				});
			})();
			return jsxRuntime.jsxs("div", {
				className: "dsafm_form",
				children: [
					writable ? null : jsxRuntime.jsx("p", { className: "dsafm_readonly", role: "status", children: t("card.readonly") }),
					...globalWarns,
					migrationNotice,
					...outsideNotices,
					// 渐进式披露（design B §1）：首屏恒显（模型行＝模型＋强度两控件、审查时限、回退处置）；
					// 其余按七组折叠——标题原生 button、aria-expanded/aria-controls 关联具名面板，面板 hidden
					// 保持挂载（fieldShell 钩子调用序列不变；开合是纯展示状态，不保存、不清草稿与行表编辑）。
					modelRow(),
					// requirements §6.4：默认模型与启用说明附近常驻资料使用提醒标题与正文；
					// 不逐次弹确认。
					jsxRuntime.jsxs("div", {
						className: "dsafm_datause",
						children: [
							jsxRuntime.jsx("div", { className: "dsafm_datause_title", children: t("datause.title") }),
							jsxRuntime.jsx("div", { className: "dsafm_datause_body", children: t("datause.body") }),
						],
					}),
					...[["reviewer", "timeoutMs"], ["fallback"]].map((path) =>
						fieldRow(FIELDS.find((field) => field.path.join(".") === path.join("."))),
					),
					...GROUPS.map((group) => {
						const panelId = `dsafm-group-${group.id}`;
						const specialOf = { presets: presetsRow, map: mapRow, concurrencyModels: concurrencyModelsRow };
						return jsxRuntime.jsxs("section", {
							className: "dsafm_group",
							children: [
								jsxRuntime.jsx("button", {
									type: "button",
									className: "dsafm_group_head",
									"aria-expanded": openGroups[group.id] === true,
									"aria-controls": panelId,
									onClick: () => setOpenGroups((state) => ({ ...state, [group.id]: state[group.id] !== true })),
									children: t(group.titleKey),
								}),
								jsxRuntime.jsx("div", {
									id: panelId,
									className: "dsafm_group_panel",
									hidden: openGroups[group.id] !== true,
									children: [
									...group.items.map((item) =>
										item.special !== undefined
											? specialOf[item.special]()
											: fieldRow(FIELDS.find((field) => field.path.join(".") === item.path.join("."))),
									),
								],
								}),
							],
						});
					}),
					jsxRuntime.jsxs("div", {
						className: "dsafm_footer",
						children: [
							phase === "failed"
								? jsxRuntime.jsxs(jsxRuntime.Fragment, {
										children: [
											jsxRuntime.jsx("p", {
												className: "dsafm_failed",
												role: "status",
												children: error === ""
												? t("card.failed")
												// 确认等待超时是「已提交待确认」，不是保存失败——不加前缀（盲审低-1）。
												: confirmTimedOut === true ? error
													: `${t("card.failed")}${/[\u3400-\u9fff]/u.test(t("card.failed")) ? "：" : ": "}${error}`,
											}),
											// 未完全恢复说明（design B §7 unset 失败语义）：宿主写回继承值时
											// 原句照显，另列可核实的限制说明；覆盖标记与草稿保留。
											unresetPaths.length > 0
												? jsxRuntime.jsx("p", { className: "dsafm_failed", role: "status", children: t("card.unresetNote") })
												: null,
											// 确认等待超时（设置保存生效层核对「能重新读取」）：确认仍在等待时提供重新读取——
											// 直接拉控制器当前快照触发回读核对，不重复提交保存。
											confirming !== null || pendingVerify !== null
												? jsxRuntime.jsx("button", { type: "button", className: "dsafm_button", onClick: reread, children: t("card.reread") })
												: null,
										],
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
			// 跨会话待决徽标管理器（侧栏待审批标记）：状态点按会话各自发布/撤销，用户切走后由后台
			// 探询维持（结算或读失败即撤——未确认不亮），插件停用撤下全部。发布器缺失（旧宿主）
			// 时管理器为空操作。
			const pendingBadges = createPendingBadgeManager({ publish: publishPending, call });
			if (publishPending !== null) {
				ctx.effect(() => () => pendingBadges.dispose(), "approve-for-me: pending badge manager");
			}
			ctx.slots.inject("conversation.input.dock", () =>
				ctx.slots.register(
					{
						name: "conversation.input.dock",
						id: NS,
						order: 10,
						locale: NS,
						inject: () => ({ rpcCall: call, sessionIdOf, subscribeSessions, useNsT, pendingBadges, resolveLocalized }),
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
