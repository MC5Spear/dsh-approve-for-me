# 自动审批插件 0.4.0 设计

插件保留 DSH 的工作区沙箱。用户选择「自动审批」后，独立的审查模型只处理需要扩大沙箱权限的申请。本文以 DSH `0.4.0-alpha.2` 为接口基准，说明后端行为和客户端约定。配置范围与交互验收标准见[需求](<requirements.md>)，实际覆盖范围见[验证说明](<verification.md>)和[已知问题](<issues.md>)。

## 1. 接入宿主

`cordis.patch.yml` 在宿主中插入 `approve-for-me` 行，并在 `permission` 行重述三个标准访问模式。新增的 `auto-approve` 使用 `workspace-write` 沙箱和 `ask` 审批策略。DSH 按顺序匹配相同组合，因此把它排在 `workspace-write` 之后，保留原会话的选择。官方「自动审查」`auto` 由宿主动态注册。

原生菜单只接受一个名称字符串，无法按界面语言切换第三方访问模式的名称，补丁使用「自动审批」。插件列表和详情另由 `package.json` 的 `icon` 与 `locale/{zh,en}.json` 提供，`meta.detail` 指向包内对应语言的 Markdown 文件。

- `src/index.js` 负责启动、配置热更新与卸载。`src/host/bindings.js` 引入宿主包，向各模块提供服务和构造函数。`src/config.js` 和 `src/core/` 可以独立于 DSH 运行。
- `capability.js` 检查审批、会话、访问模式和模型服务。缺少必要方法时，插件记录原因并退出接管。
- `mode-repair.js` 用 `permissionPresets.names` 判断模式是否缺失。用户请求补入时，通过 `configEditor.entries()` 找到当前配置中的 `permission` 行，用 `edit()` 保留已有条目与默认选择，补入后再检查生效情况。
- `config.js` 用 Schemastery 声明可热更新的分组，读取当前值并校验[全部 20 项配置](<requirements.md#5-配置项清单全量设置页可见>)。`normalizeConfig` 只在缺少人工计时字段时补上默认秒数，保留显式的 `manual.timeoutSec: null`。配置无效或关闭插件时，新申请交给 DSH。并发上限变化时，调度器重新检查队列。

## 2. 一次审批怎样得出决定

1. **识别申请。** `host/approval-hook.js` 在 `approval/request` 事件中优先处理请求。普通会话必须选择 `auto-approve`。官方 `auto` 和其他访问模式直接调用 `next()`。插件从 `approval/asked` 取得审批编号，按 `callId` 查找 `tool/call`，嵌套调用则查找 `tool/ptc-dispatch-start` 的 `subCallId`。宿主用 `reason` 标明提权目标，部分工具（如 `plugin_manager`）的参数中没有该字段。工具名或权限不一致时交还宿主。
2. **检查操作。** `core/action-format.js` 分别整理命令、其他执行参数、申请理由与工作目录，另生成单行摘要。它去掉 `sandbox_permissions` 等协议字段、Shell 工具的展示说明及本地申请理由中的固定前缀，保留远程主机和目录。`core/runtime.js` 用 `requestedMode` 单独传递申请的权限，先检查静态规则，再检查 `allowEscalationTo`。命中任一限制就直接拒绝，无需排队、调用模型或等待人工决定。
3. **选择模型并排队。** 审查模型依次取用户在根会话指定的模型、与执行模型匹配的规则、全局默认值和当前执行模型。`core/scheduler.js` 按入队顺序启动同时满足三项限制的请求。全局默认 4 个，`null` 表示不限。每棵任务树默认串行，开启并行后按 `perTaskMax` 限制，默认 2 个。指定模型还要遵守 `concurrency.models` 中的上限。
4. **独立审查。** 获得名额才开始计时。默认 180 秒，涵盖读取会话、准备模型、压缩、调查与重试。审查结束或取消时立即释放名额。模型允许时只授权本次操作。
5. **人工决定。** 主会话可在排队或审查时提前决定，插件随即撤销排队或中止模型请求。模型拒绝、故障或超时时，默认拒绝。若设为 `fallback: ask`，主会话转为等待人工决定，单独计时。等待期间只计入本任务的并发数，其他任务仍可使用同一模型。
6. **记录与通知。** 插件保存结果，按 `notify` 设置向执行助手发送全部决定、仅拒绝或不发通知。宿主审批接口只返回结果，插件通过 `agent.inject` 补充具体理由和下一步建议。卸载时停止接收、取消排队与在途请求、结束人工等待，并由 Cordis 释放监听器。

委派子代理沿 `header.parentSession` 寻找根会话。开启 `trigger.subagents` 且根会话选择「自动审批」时，插件在 `agent/created` 和本地 `subagent/start` 检查子会话：若子会话当前沙箱为 `workspace-write`，则调用 `permissionPresets.set(child, 'auto-approve')` 同步访问模式与审批策略 `ask`（让子代理界面底栏也显示「自动审批」）；若子会话为只读等其他沙箱，则仅调用 `setApprovalPolicy(child, 'ask')`，绝不放宽原沙箱边界。子代理沿用根会话的审查模型和并发限制，不能人工接管。拒绝时按通知设置告知执行助手及其直接父代理。

切换访问模式或关闭自动审批时，插件中止不再接管的审查。主会话把申请交回宿主，子代理直接拒绝。插件只还原自己改过的子会话策略。子代理每轮结束时还原，下一轮开始时重新检查。宿主禁止在发布事件时同步追加同一会话的日志，因此这两次写入都在事件发布后执行。

### 人工等待计时

`core/runtime.js` 在进入 `manual` 时清除审查定时器，读取此时的 `manual.timeoutSec`。之后修改时限只影响新转交人工的申请。宿主用毫秒保存截止时间 `deadline` 和暂停时的剩余时长 `frozenMs`，客户端只负责显示和提交操作。

| 状态或操作 | 宿主行为 |
| --- | --- |
| 有限时 | 时限为正整数秒，默认 300。设 `deadline = now + timeoutSec * 1000`，启动定时器。 |
| 不限时 | 时限为 `null`。`deadline` 为空，不保存剩余时长，也不启动定时器。 |
| 暂停 `pause` | 仅在倒计时运行时接受。保存 `frozenMs = Math.max(1000, deadline - now)`，取消定时器并清空 `deadline`。 |
| 恢复 `resume` | 仅在暂停时接受。设 `deadline = now + frozenMs`，重新计时并清空 `frozenMs`。 |
| 加时 `extend` | 仅在倒计时运行时接受。每次读取最新的 `manual.extendSec`（默认 180 秒），按 `Math.max(now, deadline) + extendSec * 1000` 更新截止时间并重设定时器。多次加时依次累加。 |

超过 Node.js 单次定时器上限的等待会分段计时。到期后自动拒绝，记录来源为 `expired`，界面显示「人工决定超时」。按通知设置向执行助手说明超时原因。暂停或不限时仍可允许、拒绝或取消申请。排队和模型审查期间，三种计时操作均返回 `ok: false`，不影响队列和审查时限。

## 3. 静态规则与审查模型

`core/hard-guard.js` 识别命令分隔符、引号与常用删除选项。命中时返回规则编号、原因和改写建议。

| 规则 | 直接拒绝的操作 |
| --- | --- |
| H1 | 递归强制删除根目录、盘符根、用户主目录或系统关键目录。 |
| H2 | PowerShell 给只读自动变量 `$HOME` 或 `$PSHOME` 赋值后删除同一目标，或直接递归强制删除该目标。变量名不区分大小写。 |
| H3 | 使用 `mshta` 或 `rundll32 url.dll,FileProtocolHandler` 直接打开 HTTP 或 HTTPS 地址。 |

单独赋值、引号内的普通说明、只读查看和普通临时文件清理继续交给模型。权限调整、复杂脚本及其他需要结合任务判断的操作也由模型审查。

`host/session-reader.js` 从根会话到子会话依次读取事件，提取用户原文、问答与委派说明，按 `surface.nodes` 区分当前和历史项目指令。执行模型优先读取根会话代理的当前选择，其次读取 `requestHeader()`。语言设为 `auto` 时依次使用宿主保存的语言偏好、客户端通过 `getState` 提供的会话语言、运行环境语言。

`core/context-builder.js` 标明会话编号和事件序号。历史拒绝按审批编号关联记录，分别标为 `[插件故障]`、`[自动审查拒绝]` 或 `[用户手动拒绝]`。等待超时、取消或来源不明时另行注明。工具返回的内容和助手的中间消息留给模型按需查询。仅当用户原文和回答的估算用量超过模型上下文窗口的 55%，且有中间消息可压缩时，才调用一次模型概括中间内容，首尾原文保留。

`core/prompt.js` 明确说明放行会立即执行操作，委派说明不能扩大用户授权。`core/context-builder.js` 在待审操作后要求模型核对实际变更是否已经获准。用户只允许送审或要求另行确认时，应拒绝执行。模型还需检查 PowerShell 只读变量、通配符、未加引号的变量展开和重定向提前截断文件等风险。

安全且授权充分时直接放行。结论必须是 JSON 对象，含 `decision`、`risk`、`authorization`、`rationale`，仅拒绝时需附 `nextStep`。理由和建议使用所选界面语言。

`core/reviewer.js` 最多执行 8 轮工具调用，结论格式错误时允许修正 1 次。同一次审查的 HTTP 429 最多重试 2 次，优先采用服务方建议的等待时间，否则依次等待 1.5 秒和 3 秒。所有步骤共用取消信号。

### 只读调查

`core/tools.js` 提供以下四个工具。文件操作逐级用 `lstat` 检查路径并跳过符号链接。默认跳过 UNC 路径，通过 Windows 主目录映射信息和盘根实际路径识别常见共享盘。开启 `reviewer.allowShareReads` 后可读取共享路径。

| 工具 | 范围 |
| --- | --- |
| `read_file` | 每次读取至多 32 KiB 的 UTF-8 文本，返回下一次读取的字节偏移。 |
| `list_dir` | 只列直接子项，最多 200 项。 |
| `search_text` | 在每个文件开头 32 KiB 内按原文查找指定字符串，最多检查 1,000 个目录项、200 个文件，返回至多 100 处匹配，限时 5 秒。 |
| `read_history` | 在本次审查已有的会话历史中，按会话和事件序号向前或向后查询，每次最多 40 条。 |

### 模型调用与用量

`host/llm-adapter.js` 用 `llm.prepareCall` 同时确定模型、调用参数和上下文窗口。宿主准备好的请求只能发送一次，工具回传和重试要重新准备。适配层使用 `BlockAssembler` 还原回复，保留后续模型调用所需的内容块。模型目录合并 `listProviders`、`listModels` 和 `resolveModelInfo` 的结果，提供供应商、模型及推理档位的显示名和默认档位。

宿主的 `inputTokens` 只含未缓存输入。适配层将它保存为 `uncachedInputTokens`，再加上 `cacheReadTokens` 与 `cacheWriteTokens`，得到记录中的 `inputTokens`。总量优先采用宿主的 `totalTokens`，缺失时将总输入与模型回复的 Token 数相加。各轮用量按字段累加，客户端直接显示总输入和总量。

## 4. 记录与客户端接口

数据目录为 `${DSH_HOME}/plugins/dsh-approve-for-me/`。会话模型选择保存在 `session-models.json`。`core/records.js` 将根会话与其委派任务写到同一个 `records/<根会话编号的十六进制编码>.jsonl` 文件，每次审批一行，保留实际发起会话编号。设置 `keepSessions` 后，写入时按修改时间保留最近指定数量的已结束会话，跳过活动会话。

- `off` 保存基本结果、操作摘要、模型、耗时与用量。
- `summary` 默认增加待审操作、理由、建议、风险、授权和工具调用次数。转人工时，`reviewSource` 标明原先的审查结果来源，理由和建议解释转人工的原因，`source` 和 `decision` 记录最终决定。
- `full` 额外保存系统提示词、模型输入、推理与原始回复。每项正文最多 64 KiB，超长时注明截断。

写入前统一遮盖常见 API 密钥、Bearer 凭据、私钥及敏感参数值。采集设置只影响之后写入的记录。

`typert.host.js` 用 Zod v4 严格校验参数与返回值。`host/rpc-service.js` 在 `approveForMe` 下提供七个方法，每次接收一个对象。全局设置仍通过 DSH 原生配置编辑接口保存。

| 方法 | 参数与结果 |
| --- | --- |
| `getState` | 可传 `sessionId` 及当前界面语言 `clientLanguage`（`zh` 或 `en`）。返回配置、是否接管、是否缺少访问模式、模型选择及来源、目录和并发计数。 |
| `setSessionModel` | 传 `sessionId`、`model` 和可选的 `effort`。模型为空字符串时清除会话选择。 |
| `repairAccessMode` | 传空对象。按需补入访问模式并返回结果说明。 |
| `getPending` | 按根会话 `sessionId` 返回待审条目，含前方排队数、能否人工决定、`paused`、`unlimited` 和当前的 `extendSec`。运行中和暂停时的 `remainingSec` 分别按截止时间和冻结时长向上取整，排队或不限时为 `null`。可选的 `notices` 另列最近的安全底线拦截提示。 |
| `answerPending` | 传 `sessionId`、`approvalId` 和 `decision`。`allowed-once` 和 `rejected` 结束审批。`pause`、`resume` 和 `extend` 只调整人工计时，具体时长由宿主确定。 |
| `listRecords` | 传 `sessionId`，可传 `filter`、`cursor` 和 `limit`。按写入顺序从新到旧返回摘要和下一页游标，筛选值为 `all`、`rejected` 或 `manual`。 |
| `getRecord` | 传 `sessionId` 与 `approvalId`，返回单条详情，找不到时返回 `null`。 |

## 5. Web 客户端

`npm run build:client` 运行纯 Node 脚本 `scripts/build-client.mjs`，从 `src/client/index.js` 沿静态导入合并模块，生成包入口 `client.js`。DSH 通过 `window.__ModuleLoader__.load` 加载入口。工厂从宿主取得 React 和 Zod，样式由 `meta().stylesheets` 提供。修改源码后应重新构建，并把生成文件一同提交。

`host-bridge.js` 复用 `typert.host.js` 的七个严格方法描述。入口先调用 `remote.$mount`，再注入 `remote:approveForMe` 并注册界面。卸载时先撤下界面，再卸载远程方法。适配层区分通信结果和方法返回值，合并同一会话同时发起的相同状态读取。切换会话时重建该会话的组件，忽略旧请求迟到的结果。

`i18n.js` 提供中英文文案。组件订阅 DSH 当前语言，查询状态时上报 `clientLanguage`。插件的 `ui.language` 可单独指定正文与审查理由的语言。导航标签随宿主语言变化。`styles.js` 使用 DSH 的主题色，卡片外框、展开的标题和正文分别使用不同底色。

`components.js` 为审批卡和记录提供共用的操作详情。标题按界面语言显示申请的权限，正文分列命令、目录和理由。命令附带的超时等选项可在「其他执行参数」中展开。记录中的「复制」只复制命令，非命令操作复制参数，缺少完整操作时才复制摘要。旧记录缺少 `requestedMode` 时，界面不推断权限。

### 5.1 设置与保存

`settings-page.js` 通过 `settings.section` 和同编号的 `settings.section.icon` 接入设置导航。插件管理按包名查找 `plugins.bundle.config`，详情页复用同一设置组件。四组表单覆盖全部 20 项。只有 `missingMode` 为真时才显示补入访问模式的入口。

「AI 未允许时」选「交给人工决定」才显示人工等待时限。清空输入框或点「设为不限」会将时限设为 `null` 并隐藏每次加时的输入框。选「直接拒绝」会隐藏两项。隐藏时保留有效草稿，将无效值恢复为开始编辑时的 `base` 原值。这样改动计数与整组保存的内容一致，`invalidField` 只校验当前适用的人工计时字段。

保存条按配置项统计更改，一张规则表计为一项。开始编辑时保留生效值与配置修订号。点击保存或按 Ctrl+S、Cmd+S 时，客户端将有变化的顶层字段组成一次 `set` 操作列表，传给 `configForms.get('approve-for-me').mutate(ops, revision)`。DSH 的 `remote.settings.mutate` 写入配置并更新表单快照，插件通过可热更新字段取得新值。修订号发生冲突时保留草稿并提示用户，防止覆盖其他窗口的更改。

### 5.2 对话底栏与审批

`composer-bar.js` 使用 `conversation.input.left`，`approval-card.js` 使用输入框上方的 `conversation.input.dock`。两个入口都读取当前面板的会话投影。只有主会话选择 `auto-approve` 且后端确认接管时才显示模型选择器。菜单通过宿主的 `useDocumentPortal` 向上展开。选择模型和推理强度后保存对应编号，同一客户端内打开该会话的其他面板随之刷新。清除会话选择后，依次按匹配规则、默认模型和执行模型确定审查模型。

进入「自动审批」时，审批卡独立查询待审列表，用户无需等待模型目录加载就能接管。后端确认未接管或用户切换到其他访问模式时停止查询。有待审申请时每秒更新，活跃回合中无待审申请时每 1.5 秒更新，空闲时降低频率。页面隐藏时暂停查询。

展开详情时模型仍在审查。排队和审查中的卡片不显示计时按钮。转人工后，顶栏用等宽数字按 `m:ss` 显示剩余时间。加时按钮按 `extendSec` 显示整分钟或秒数。暂停后禁用加时，显示「恢复计时」。不限时只显示等待提示。点击计时按钮后重新查询宿主，鼠标移入、聚焦和展开参数都不会暂停。

长卡片只在正文区滚动，底部操作按钮保持可见。人工卡片本身获得焦点后，Enter 允许一次，Esc 拒绝。焦点在「其他执行参数」上时，Enter 只切换展开状态。按钮保留原生键盘行为，聊天输入框的回车不会提交审批。

安全底线拦截发生在排队之前。`approval-hook.js` 为每个根会话暂存最近 3 条拦截提示，30 秒内随 `getPending` 返回，避免频繁扫描记录文件。即时提示根据 `notified` 标明是否已向助手发送建议。历史记录没有发送状态，只列出改写建议。基础记录未保存正文时按规则编号说明原因。

### 5.3 审查记录与验证

`records-view.js` 注册 `conversation.view`。宿主根据视图列表生成顶栏标签，放不下的标签由 `conversation.session.header.views.actions` 的原生菜单展示。列表按筛选条件分页，展开时按根会话和审批编号读取详情。Token 指标直接显示后端提供的总输入、缓存读取、输出和合计。模型输入、推理、系统提示词和原始回复只在完整采集且对应正文非空时显示。记录宽度受宿主输入区宽度限制，避免按钮与会话宽度拖动条重叠。滚动内容底部预留 96 像素。

`npm run check` 检查 JavaScript 语法和构建产物是否与源码一致。`npm test` 离线运行后端与客户端测试。组件测试在模拟文档中加载实际发布入口，用 React 触发控件事件并核对配置和 RPC 参数。宿主配置持久化、真实模型审批、双主题及桌面与 420 像素窄屏布局的实测结果见[验证说明](<verification.md>)。
