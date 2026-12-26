# 自动审批插件 0.4.0 设计

插件保留 DSH 的工作区沙箱。用户选择「自动审批」后，独立的审查模型只处理需要扩大沙箱权限的申请。本文以 DSH `0.4.0-alpha.2` 为接口基准，说明后端行为和客户端约定。配置范围与交互验收标准见[需求](<requirements.md>)，真机待验项目与支持范围见[已知问题](<issues.md>)。

## 1. 接入宿主

`cordis.patch.yml` 在宿主中插入 `approve-for-me` 行，并在 `permission` 行重述三个标准访问模式。新增的 `auto-approve` 使用 `workspace-write` 沙箱和 `ask` 审批策略。DSH 按顺序匹配相同组合，因此把它排在 `workspace-write` 之后，保留原会话的选择。官方「自动审查」`auto` 由宿主动态注册。

原生菜单只接受一个名称字符串，无法按界面语言切换第三方访问模式的名称，补丁使用「自动审批」。插件列表和详情另由 `package.json` 的 `icon` 与 `locale/{zh,en}.json` 提供，`meta.detail` 指向包内对应语言的 Markdown 文件。

- `src/index.js` 负责启动、配置热更新与卸载。`src/host/bindings.js` 引入宿主包，向各模块提供服务和构造函数。`src/config.js` 和 `src/core/` 可以独立于 DSH 运行。
- `capability.js` 检查审批、会话、访问模式和模型服务。缺少必要方法时，插件记录原因并退出接管。
- `mode-repair.js` 用 `permissionPresets.names` 判断模式是否缺失。用户请求补入时，通过 `configEditor.entries()` 找到当前配置中的 `permission` 行，用 `edit()` 保留已有条目与默认选择，补入后再检查生效情况。
- `config.js` 用 Schemastery 声明可热更新的分组，读取当前值并校验[全部 18 项配置](<requirements.md#5-配置项清单全量设置页可见>)。配置无效或关闭插件时，新申请交给 DSH。并发上限变化时，调度器重新检查队列。

## 2. 一次审批怎样得出决定

1. **识别申请。** `host/approval-hook.js` 在 `approval/request` 事件中优先处理请求。普通会话必须选择 `auto-approve`。官方 `auto` 和其他访问模式直接调用 `next()`。插件从 `approval/asked` 取得审批编号，按 `callId` 查找 `tool/call`，嵌套调用则查找 `tool/ptc-dispatch-start` 的 `subCallId`。宿主用 `reason` 标明提权目标，部分工具（如 `plugin_manager`）的参数中没有该字段。工具名或权限不一致时交还宿主。
2. **检查操作。** `core/action-format.js` 将申请理由、会话目录、不同的执行目录与命令或参数分开，去掉 `sandbox_permissions` 等协议字段，另生成单行摘要。`core/runtime.js` 先检查静态规则，再检查 `allowEscalationTo`。命中任一限制就直接拒绝，无需排队、调用模型或等待人工决定。
3. **选择模型并排队。** 审查模型依次取用户在根会话指定的模型、与执行模型匹配的规则、全局默认值和当前执行模型。`core/scheduler.js` 按入队顺序启动同时满足三项限制的请求。全局默认 4 个，`null` 表示不限。每棵任务树默认串行，开启并行后按 `perTaskMax` 限制，默认 2 个。指定模型还要遵守 `concurrency.models` 中的上限。
4. **独立审查。** 获得名额才开始计时。默认 180 秒，涵盖读取会话、准备模型、压缩、调查与重试。审查结束或取消时立即释放名额。模型允许时只授权本次操作。
5. **人工决定。** 主会话可在排队或审查时提前决定，插件随即撤销排队或中止模型请求。模型拒绝、故障或超时时，默认拒绝。若设为 `fallback: ask`，主会话转为等待人工决定，重新计时 300 秒。等待期间只计入本任务的并发数，其他任务仍可使用同一模型。收到 `hold` 后取消自动倒计时，剩余秒数为 `null`。无人操作且倒计时结束时拒绝，来源记为 `expired`。
6. **记录与通知。** 插件保存结果，按 `notify` 设置向执行助手发送全部决定、仅拒绝或不发通知。宿主审批接口只返回结果，插件通过 `agent.inject` 补充具体理由和下一步建议。卸载时停止接收、取消排队与在途请求、结束人工等待，并由 Cordis 释放监听器。

委派子代理沿 `header.parentSession` 寻找根会话。开启 `trigger.subagents` 且根会话选择「自动审批」时，插件在 `agent/created` 和本地 `subagent/start` 检查子会话，把宿主初始策略 `never` 改为 `ask`。子代理沿用根会话的审查模型和并发限制，不能人工接管。拒绝时按通知设置告知执行助手及其直接父代理。

切换访问模式或关闭自动审批时，插件中止不再接管的审查。主会话把申请交回宿主，子代理直接拒绝。插件只还原自己改过的子会话策略。子代理每轮结束时还原，下一轮开始时重新检查。宿主禁止在发布事件时同步追加同一会话的日志，因此这两次写入都在事件发布后执行。

## 3. 静态规则与审查模型

`core/hard-guard.js` 识别命令分隔符、引号与常用删除选项。命中时返回规则编号、原因和改写建议。

| 规则 | 直接拒绝的操作 |
| --- | --- |
| H1 | 递归强制删除根目录、盘符根、用户主目录或系统关键目录。 |
| H2 | PowerShell 给只读自动变量 `$HOME` 或 `$PSHOME` 赋值后删除同一目标，或直接递归强制删除该目标。变量名不区分大小写。 |
| H3 | 使用 `mshta` 或 `rundll32 url.dll,FileProtocolHandler` 直接打开 HTTP 或 HTTPS 地址。 |

单独赋值、引号内的普通说明、只读查看和普通临时文件清理继续交给模型。权限调整、复杂脚本及其他需要结合任务判断的操作也由模型审查。

`host/session-reader.js` 从根会话到子会话依次读取事件，提取用户原文、问答与委派说明，按 `surface.nodes` 区分当前和历史项目指令。执行模型优先读取根会话代理的当前选择，其次读取 `requestHeader()`。语言设为 `auto` 时依次使用宿主保存的语言偏好、客户端提供的会话语言、运行环境语言。浏览器语言仍需客户端在查询状态时传入。

`core/context-builder.js` 标明会话编号和事件序号。历史拒绝按审批编号关联记录，分别标为 `[插件故障]`、`[自动审查拒绝]` 或 `[用户手动拒绝]`。等待超时、取消或来源不明时另行注明。工具返回的内容和助手的中间消息留给模型按需查询。仅当用户原文和回答的估算用量超过模型上下文窗口的 55%，且有中间消息可压缩时，才调用一次模型概括中间内容，首尾原文保留。

`core/prompt.js` 提醒模型检查 PowerShell 只读变量、通配符与未加引号的变量展开、重定向提前截断文件。安全且授权充分时直接放行。结论必须是 JSON 对象，含 `decision`、`risk`、`authorization`、`rationale`，仅拒绝时需附 `nextStep`。理由和建议使用所选界面语言。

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
| `getPending` | 按 `sessionId` 读取排队、审查中和等待人工决定的条目，含前方排队数、剩余秒数及能否人工决定。 |
| `answerPending` | 传 `sessionId`、`approvalId` 和 `decision`。可选 `allowed-once`、`rejected` 或 `hold`。 |
| `listRecords` | 传 `sessionId`，可传 `filter`、`cursor` 和 `limit`。按写入顺序从新到旧返回摘要和下一页游标，筛选值为 `all`、`rejected` 或 `manual`。 |
| `getRecord` | 传 `sessionId` 与 `approvalId`，返回单条详情，找不到时返回 `null`。 |

## 5. 客户端计划与验证范围

当前 `client.js` 只保留模块入口。以下交互尚待实现，计划将 `src/client/` 下的模块打包为 DSH 可加载的单个客户端文件。

1. 插件详情提供双语简介，设置页分四组展示全部配置。仅在模式缺失时提供补入按钮，保存条固定在设置滚动区底部。
2. 对话底栏只在「自动审批」下显示审查模型，菜单向上展开，按供应商列出模型和推理档位的显示名。
3. 排队与审查时显示简短状态，展开后可人工接管。转人工时突出原因、命令和目录，悬停、聚焦或按键时发送 `hold`。静态拦截只展示原因与建议。
4. 记录视图提供筛选和详情，仅在有正文时展示对应内容。末尾留出至少 96 像素，避免输入栏遮挡。

`npm test` 运行离线测试，`npm run check` 检查语法。真实模型与宿主的审批结果、访问模式切换、配置保存，以及四个界面在桌面和 420 像素宽度、浅色与深色主题下的表现，均需另行实测。
