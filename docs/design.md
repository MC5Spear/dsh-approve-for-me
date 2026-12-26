# 自动审批插件（dsh-approve-for-me）0.4.0 架构与设计

本文档给出 `dsh-approve-for-me` 面向 DSH `0.4.0` 系列从零重写的轻量模块化架构、宿主薄适配层、核心审查引擎、前端模块拆分与旧代码清理清单。产品需求与默认配置见[需求文档](<requirements.md>)，文档规范见[公开文档原则](<documentation-principles.md>)。

---

## 1. 架构目标与核心原则

本次 `0.4.0` 重写采用**彻底轻量化重写**方案，目标将整套实现从历史版本的 ~50,000 行冗余代码收敛到 **约 6,000–8,000 行**（含后端核心、宿主适配层与模块化前端源码），做到易读、易测、易随 DSH `0.4.x` 演进：

1. **宿主适配做薄、做隔离**：所有对 `@deepseek-ai/*`、Cordis 服务、Typert RPC 与前端 Slot 的依赖，全部集中在 `src/host/` 与 `src/client/host-bridge.js` 两处薄适配层。核心业务模块（`src/core/`）保持纯 Node ESM、零 `@deepseek-ai/*` 导入，后续 DSH 升级只需修改薄适配层。
2. **删掉重型自证设施，只留真正替用户省事的代码**：彻底移除跨重载全局残留流登记表、2 次异常熔断锁死器、1,700 行预设修复状态机、3,900 行三壳解析器与权限变更探测、1,100 行 PowerShell C# P/Invoke 进程强杀器、3,200 行双池分片记录库及 60+ 退役配置字段兼容层。
3. **前后端全部模块化**：彻底告别 12,000 行单文件 `client.js`，改由 `src/client/*.js` 按职责拆分为清晰模块，通过极轻量的单脚本打包生成随包发布的 `./client.js`（符合 DSH `window.__ModuleLoader__.load(...)` 模块封装格式）。

---

## 2. 目录结构与模块职责

```text
dsh-approve-for-me/
├── package.json                  # engines.dsh >=0.4.0-alpha.2 <0.5.0，icon，locale 导出，optional peers
├── cordis.patch.yml              # 注入插件行 + 在 workspace-write 后声明 auto-approve 访问模式
├── assets/
│   └── icon.svg                  # 盾牌+对勾官方风格矢量图标（≤ 4 KiB）
├── locale/
│   ├── zh.json                   # 中文标题、简介与 meta.detail -> docs/DETAIL.zh.md
│   └── en.json                   # 英文标题、简介与 meta.detail -> docs/DETAIL.en.md
├── docs/
│   ├── DETAIL.zh.md              # 插件详情弹窗展示的 1 页中文简介
│   ├── DETAIL.en.md              # 插件详情弹窗展示的 1 页英文简介
│   ├── requirements.md           # 产品需求规格
│   ├── design.md                 # 本文档
│   ├── issues.md                 # 已知问题与明确不处理的极端情况
│   ├── documentation-principles.md
│   ├── user-reference.md / .en.md
│   └── verification.md
├── typert.host.js                # 精简 Typert RPC 契约（约 7 个清晰端点，zod v4 strict）
├── client.js                     # 构建产物（由 scripts/build-client.mjs 从 src/client/ 生成）
├── scripts/
│   └── build-client.mjs          # 轻量客户端打包脚本（零重型构建链，输出 DSH ModuleLoader 格式）
├── src/
│   ├── index.js                  # Cordis 插件入口（薄装配：能力检查、生命周期、服务注册）
│   ├── config.js                 # Schemastery 配置定义与校验（18 个全量界面可见字段，零退役表）
│   ├── host/                     # 宿主薄适配层（唯一允许 import @deepseek-ai/* 的后端目录）
│   │   ├── capability.js         # 轻量能力检查（检查 approval/llm/sessions 必需方法，取代 host-guard）
│   │   ├── approval-hook.js      # approval/request 前插监听、displayReason 本地化、子代理策略衔接
│   │   ├── session-reader.js     # 读取会话事件、父子链、工作目录、AGENTS.md 与当前执行模型
│   │   ├── llm-adapter.js        # 封装 ctx.llm.prepareCall、流式读取、互斥 TokenUsage 归一、模型目录
│   │   ├── mode-repair.js        # ~100 行轻量缺失检测与一键补入 auto-approve 模式
│   │   └── rpc-service.js        # TypertRemoteService 桥接（状态、会话选模、待审卡片、记录查询）
│   ├── core/                     # 纯 ESM 领域核心（零宿主依赖，100% 离线可单测）
│   │   ├── hard-guard.js         # 极窄 H1–H3 静态硬底线（~250 行，含引号/只读/单文件排除）
│   │   ├── prompt.js             # 1 页审查宪章（含 3 条解释器盲区提醒）与严格 JSON 输出解析
│   │   ├── context-builder.js    # 完整用户指令装配、历史拒绝来源标注、溢出才触发的语义压缩
│   │   ├── tools.js              # 4 个只读调查工具（read_file/list_dir/search_text/read_history）+ 轻量路径边界
│   │   ├── reviewer.js           # 审查循环（工具调用、1 次 JSON 格式修复、2 次 429 短退避、超时取消）
│   │   ├── scheduler.js          # FIFO 并发调度器（全局上限 + 同任务串行/实验并发 + 按模型上限）
│   │   ├── runtime.js            # 审批状态机、待审卡片条目、人工接管/300s 超时、结果通知与结算
│   │   ├── records.js            # 轻量按会话 JSONL 记录库 + 内建密钥脱敏 + 保留会话数清理
│   │   └── action-format.js      # 剥离宿主内部噪音字段，生成人类可读动作摘要与执行目录对比
│   └── client/                   # 模块化前端源码（打包生成 ./client.js）
│       ├── index.js              # 客户端入口、slot 注入与本地化注册
│       ├── host-bridge.js        # 前端薄适配层（连接 RPC、model catalog、settings 保存）
│       ├── i18n.js               # 中英文 UI 文案字典
│       ├── styles.js             # 统一主题 token 映射与响应式样式（浅深色分层、sticky bar、420px）
│       ├── components.js         # 公共原生感控件（ToggleSwitch、SegmentedControl、CollapsibleCard、HelpPopover）
│       ├── settings-page.js      # 表面一：4 组折叠设置页 + 缺失模式轻提示 + 底部浮动吸底保存条
│       ├── composer-bar.js       # 表面二：聊天底栏审查模型触发器 + 向上弹出友好菜单 + 420px 防重叠
│       ├── approval-card.js      # 表面三：简洁审查条 / 排队条 / 浅黄转人工卡 / 红卡硬底线提示
│       └── records-view.js       # 表面四：审查记录筛选、分层折叠卡、正确 Token 展示、智能抽屉与底边距
└── test/
    ├── hard-guard.test.mjs       # H1–H3 事故命令必拦 + 正常命令零误伤单测
    ├── context-builder.test.mjs  # 用户指令保留、来源标注、溢出压缩单测
    ├── tools.test.mjs            # 4 个只读工具与符号链接/共享盘边界单测
    ├── reviewer.test.mjs         # JSON 解析、1 次格式修复、2 次 429 退避、Token 互斥统计单测
    ├── scheduler.test.mjs        # 全局/同任务串行/实验并发/按模型上限调度单测
    ├── records.test.mjs          # JSONL 读写、密钥脱敏、会话数清理单测
    └── client.test.mjs           # 精简高价值前端逻辑与渲染测试（目标 ≤ 1,500 行）
```

---

## 3. DSH 0.4.0-alpha.2 薄适配层设计（`src/host/`）

本节固定基于实测验证的 DSH `0.4.0-alpha.2` 接口契约，明确每个宿主接缝的最小边界：

### 3.1 包声明与权限模式注册

- `package.json`：
  - `"engines": { "node": "^24.22.3 || >=26.13.1", "dsh": ">=0.4.0-alpha.2 <0.5.0" }`；
  - `"icon": "./assets/icon.svg"`；
  - `"exports"` 暴露 `"."`、`"./client"`、`"./typert"`、`"./locale/zh.json"`、`"./locale/en.json"`、`"./package.json"`；
  - 所有 `@deepseek-ai/*` 宿主包均声明在 `peerDependencies`（范围 `>=0.4.0-alpha.2 <0.5.0`，`@deepseek-ai/cordis` 为 `~4.2.0`，`@deepseek-ai/schemastery` 为 `~3.20.0`），并全部标记 `peerDependenciesMeta.*.optional = true`，确保安装不冲突。
- `cordis.patch.yml`：
  - 插入 `approve-for-me` 插件行；
  - 在 `id: permission`（`@deepseek-ai/dsh-permission-presets`）的 `presets` 表中完整声明三个标准档位，并将 `auto-approve`（`sandbox: workspace-write`、`approval: ask`、`name: 自动审批`）紧跟在 `workspace-write` 之后。
- `locale/zh.json` 与 `locale/en.json`：
  - 按 `@deepseek-ai/dsh-plugin-detail` 规范声明 `meta.title`、`meta.description` 与 `meta.detail`（指向 `docs/DETAIL.zh.md` / `docs/DETAIL.en.md`）。

### 3.2 轻量能力检查（`src/host/capability.js`）

彻底取代旧版 `host-guard.js`（不再锁死逐个 RC 版本号，不再做 `realpath` 同树校验自锁）：
- 启动时只校验必需宿主服务及其关键方法是否存在：`ctx.approval`、`ctx.llm.prepareCall`（及 `stream`）、`ctx.sessions`；
- 缺少必需能力时写入清晰日志并以非接管状态静默退让，绝不拖垮宿主启动。

### 3.3 审批拦截与子代理衔接（`src/host/approval-hook.js`）

- **前插审批瀑布**：通过 `ctx.on('approval/request', handler, { prepend: true })` 最先收到审批请求。不接管时直接 `return next()` 交还宿主。
- **官方 `auto` 互斥**：读取 `ctx.permissionPresets.current(session)`，若为 `'auto'`（官方内置 `dsh-experimental-auto-review`）或非 `'auto-approve'`，立即 `return next()`。
- **本地化原因透传**：利用 DSH `0.4.0` 原生 `ApprovalRequestEvent.displayReason`（`{ en, zh }`）及宿主通知机制，在转人工或拒绝时分离机器审计英文原因与面向用户的本地化展示文案。
- **委派子代理处理**：
  - DSH `0.4.0` 的 `dsh-subagent` 在委派创建子代理时会默认写入 `approval/policy: 'never'`；
  - 当 `config.trigger.subagents` 为 `true` 时，监听 `subagent/start`（并在 `agent/created` 补充检查）：解析子代理的根会话，若根会话当前访问模式为 `'auto-approve'`，则调用 `setApprovalPolicy(childSession, 'ask')` 开启子代理审批通道，并在内存中登记 `childSessionId -> rootSessionId` 映射；
  - 审批子代理请求时，固定 `allowHumanFallback = false`，拒绝或故障均直接返回 `'rejected'`，由父代理接收拒绝理由。

### 3.4 LLM 调用与 Token 精确核算（`src/host/llm-adapter.js`）

- **原子准备调用**：通过 `ctx.llm.prepareCall({ provider, model, reasoningEffort, temperature: 0, ... }, signal)` 一次性绑定当前 adapter 注册代际与模型元数据（`contextWindow`、`reasoning.efforts`），避免热更新期间路由与元数据错配。
- **严格遵守 `dsh-llm` 互斥 Token 口径**：
  DSH `0.4.0` 的 `TokenUsage` 明确约定 `inputTokens` 仅为**未缓存输入**，与 `cacheReadTokens`、`cacheWriteTokens` 互斥。适配器统一按如下公式归一化：
  ```js
  const uncachedInput = Number(usage.inputTokens ?? 0);
  const cacheRead = Number(usage.cacheReadTokens ?? 0);
  const cacheWrite = Number(usage.cacheWriteTokens ?? 0);
  const totalInput = uncachedInput + cacheRead + cacheWrite;
  const output = Number(usage.outputTokens ?? 0);
  const total = Number.isFinite(usage.totalTokens)
    ? usage.totalTokens
    : totalInput + output;
  ```
  整个数据链仅在适配器层计算一次并保存规范字段 `{ inputTokens: totalInput, uncachedInputTokens: uncachedInput, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output, totalTokens: total }`，前端直接渲染，不再二次相加，彻底根除缓存翻倍缺陷。
- **友好模型目录**：封装 `ctx.llm.listProviders()`、`ctx.llm.listModels(provider)` 与 `ctx.llm.resolveModelInfo(provider, model)`，为前后端统一提供 `provider.name`、`model.name`、`reasoning.efforts[].{ id, name }` 与 `defaultEffort`。

### 3.5 会话与上下文读取（`src/host/session-reader.js`）

- 通过 `session.snapshotEvents()`、`session.surface.nodes`、`session.header`、`session.requestHeader()` 与 `ctx.workingDirectory` 读取当前会话及父/根会话的用户消息、DSH 问答回复、`agent-instructions`（`AGENTS.md`）、历史审批审计事件（`approval/asked`、`approval/decided`）以及当前生效的执行模型；
- 把原始宿主事件归一为 `src/core/context-builder.js` 消费的平台无关结构数组。

### 3.6 缺失访问模式轻量补入（`src/host/mode-repair.js`）

- 不再保留 1,700 行复杂状态机、SHA-256 锁和代理探测；
- 只提供两个动作：`checkAutoApproveMode()`（检查 `ctx.permissionPresets.names` 是否包含 `'auto-approve'`）与 `repairAutoApproveMode()`（经 `ctx.configEditor` 在当前 profile 的 `permission` 配置行中补入 `auto-approve` 定义并返回成功或具体错误信息）。

### 3.7 精简 Typert RPC（`typert.host.js` + `src/host/rpc-service.js`）

从旧版 1,063 行庞大 Schema 精简为 **7 个聚焦端点**（全部使用 `zod` v4 strict schema）：

1. `getState(sessionId?)`：返回当前生效配置、会话是否处于接管态、当前解析出的审查模型与来源、缺失模式标志、实时并发计数。
2. `setSessionModel(sessionId, model, effort)`：设置或清除单会话审查模型覆盖（存入 `${DSH_HOME}/plugins/dsh-approve-for-me/session-models.json`）。
3. `repairAccessMode()`：缺失 `auto-approve` 时的一键补入操作。
4. `getPending(sessionId)`：获取当前会话正在排队/审查/等待人工的审批条目列表（含干净命令摘要、模型、阶段、剩余秒数、AI 未放行原因）。
5. `answerPending(approvalId, decision)`：人工接管或人工卡片提交 `'allowed-once'` 或 `'rejected'`，同时支持取消人工卡片自动倒计时（`holdPendingCountdown(approvalId)` 或合并参数）。
6. `listRecords(sessionId, filter?, cursor?)`：分页读取指定会话（含其委派子代理）的审查记录列表。
7. `getRecord(sessionId, approvalId)`：读取单条审查记录详情（在 `capture === 'full'` 时带回提示词、输入、推理与原始输出）。

配置读写直接复用 DSH 原生配置编辑接口（热更新），不再在插件 RPC 里重复造配置读写通道。

---

## 4. 核心引擎设计（`src/core/`）

### 4.1 极窄 H1–H3 安全底线（`src/core/hard-guard.js`）

保持 ~200–350 行清晰纯函数，先做轻量词法切分（识别单双引号与反引号字符串字面量，跳过引号内普通文本与明显只读查看命令），再检查两类确定性规则：

1. **规则组 A（灾难性删除 / PowerShell `$HOME` 只读自动变量隐患）**：
   - 仅当命令实际调用删除指令（PowerShell `Remove-Item`/`ri`/`rm`/`del`/`rd`/`rmdir`、`cmd` `rd /s`、`rmdir /s`、POSIX `rm -rf`/`rm -fr` 等）时触发检查；
   - **子规则 A1（PowerShell 只读自动变量污染删除）**：脚本片段中存在对 `$home` 或 `$pshome`（大小写不敏感）的赋值语句，且同命令中对该变量执行删除操作；或删除命令直接递归强删 `$HOME` / `$PSHOME` / `~` / `%USERPROFILE%`；
   - **子规则 A2（根/系统目录递归强删）**：递归强删 `/`、`/*`、`C:\`、`C:\*`、`C:\Windows` 等根或系统关键路径；
   - **显式安全排除**：纯只读查询（`Get-ChildItem`、`dir`、`ls`、`stat`）、普通文本打印或提交说明（`echo`、`git commit -m`）、非递归单文件清理（`Remove-Item -Force <singleFile>`、`rm -f <singleFile>`）直接放行到模型审查。
2. **规则组 B（无提示远程脚本直接执行）**：
   - `mshta` 直接跟 `http://` 或 `https://`；
   - `rundll32` 调用 `url.dll,FileProtocolHandler` 且目标为 `http://` 或 `https://`。

命中返回 `{ blocked: true, ruleId, reasonZh, reasonEn, rewriteAdviceZh, rewriteAdviceEn }`，直接拒绝并写入记录。

### 4.2 上下文装配与溢出压缩（`src/core/context-builder.js`）

1. **指令保真**：提取全量用户消息、DSH 问答回答、项目 `AGENTS.md`、父代理委派说明，附事件序号（`seq`）供 `read_history` 定位。
2. **拒绝来源消歧**：将本插件运行时记录的审批结果映射回会话历史事件——对本插件故障导致的拒绝标注 `[插件故障]`，对自动审查拒绝标注 `[自动审查拒绝]`，仅对真实人工拒绝标注 `[用户手动拒绝]`。
3. **溢出才压缩**：按字符估算纯用户指令 + 环境摘要的 Token 占用；只要低于审查模型可用上下文预算（如 `min(contextWindow * 0.55, 64000)` token）即原样全文传入；仅在确实超限时，对中间段历史执行一次单步语义压缩，且硬性保留最早用户目标与最近若干轮完整指令。

### 4.3 4 个只读调查工具与轻量路径边界（`src/core/tools.js`）

- 暴露 4 个 JSON Schema 工具：`read_file`、`list_dir`、`search_text`、`read_history`。
- **轻量路径边界**：
  - 每次读取前调用 `fs.lstat` 检查，遇到符号链接默认不跨界跟随（解析后若落入未允许区域或共享路径则拒绝）；
  - 当 `allowShareReads === false`（默认）时，拒绝 UNC 路径（`\\server\share`、`//server/share`）以及 Windows 下 `\\?\UNC\` 前缀；对常见网络映射盘符使用极轻量的异步检测缓存，避免引入 400+ 行 CIM/mountinfo 解析器；
  - 单文件单次读取默认上限 32 KiB（支持按行号分页），目录列表上限 200 项，检索上限 100 条匹配与 5 秒超时。

### 4.4 审查循环与容错（`src/core/reviewer.js`）

1. 构造 1 页审查宪章（系统提示词）+ 装配好的用户事实消息，调用 `llmAdapter.call(...)`。
2. 若模型发出工具调用（上限 8 轮工具往返），并发执行只读工具并回填结果；每一步检查剩余总超时信号。
3. 解析最终 JSON 结论：
   - 合法且完整 → 立刻返回；
   - 格式破损 / 缺必填字段 → 在剩余预算内追加 1 条纠错用户消息，**最多自动修复重试 1 次**；
   - 收到 `RATE_LIMIT`（HTTP 429）→ 短退避（尊重 `providerRetryAfterMs` 或 1.5s / 3s 退避，不超过剩余超时）**最多重试 2 次**；
   - 超时或用户已人工接管 → 立即 `abort()` 在飞请求并返回取消/超时结果，不阻塞名额归还。

### 4.5 并发调度器（`src/core/scheduler.js`）

纯内存队列，支持 3 层轻量约束：
1. **全局上限**：`concurrency.max`（`null` 表示不限，默认 `4`）；
2. **同任务约束**：默认每条 `taskKey`（根会话 ID）上限 `1`（串行保序）；开启 `concurrency.allowParallelTask` 后放宽到 `concurrency.perTaskMax`（默认 `2`）；
3. **按模型上限**：若解析出的 `<provider>/<model>` 命中 `concurrency.models`，额外受其 `max` 限制。

任一作业释放名额时，立即扫描 FIFO 队列唤醒下一个同时满足三项条件的等待作业，并实时向待审卡片推送 `queueAhead` 计数。

### 4.6 轻量审查记录存储（`src/core/records.js`）

- 存储路径：`${DSH_HOME}/plugins/dsh-approve-for-me/records/<safeSessionId>.jsonl`，每条审批 1 行 JSON（委派子代理记录同步附 `rootSessionId`，查询根会话时合并展示）。
- **内建脱敏**：落盘前用精炼规则脱敏常见凭据模式（`sk-...`、OpenAI/Anthropic/GitHub/AWS Key、JWT、`Bearer <token>`、`-----BEGIN ... PRIVATE KEY-----`、URL 中的 `token=`/`api_key=`/`password=`）。
- **按 `records.capture` 裁剪字段**：
  - `off`：仅存基础结论、动作摘要、模型、耗时与 Token 统计；
  - `summary`（默认）：在基础上增加判断理由、干净命令、申请理由、风险/授权分级与工具调用计数；
  - `full`：额外保存脱敏后的系统提示词、装配输入、推理正文与原始 JSON 输出（单字段上限 64 KiB，超出截断并标明）。
- **会话留存清理**：若 `records.keepSessions` 为正整数，每次新会话落盘后按修改时间保留最近 N 个已结束会话文件，删除更早文件。

---

## 5. 模块化前端设计（`src/client/` + 构建脚本）

### 5.1 轻量打包流程（`scripts/build-client.mjs`）

- 使用 Node 原生脚本（或轻量内置打包器，如 `esbuild` 作为 devDependency 或零依赖 ESM 合并器）将 `src/client/*.js` 打包为单文件 `./client.js`，外层包裹为 DSH `window.__ModuleLoader__.load({ id: 'dsh-approve-for-me', factory: require => { ... } })` 格式，运行时零额外外部依赖；
- `package.json` 提供 `npm run build:client` 脚本，并纳入 `npm run check` / 打包前校验，确保源码与产物同步。

### 5.2 原生浅深色分层与组件规范（`src/client/styles.js` + `components.js`）

1. **主题分层变量映射**：
   - 容器/折叠卡片底色：`var(--dsw-alias-bg-module-platform)`；
   - 卡片展开头部底色：`color-mix(in srgb, var(--dsw-alias-bg-module-platform) 65%, var(--dsw-alias-border-l2))`（浅色呈清晰柔和灰蓝，深色呈微亮抬升层）；
   - 卡片展开正文与输入框底色：`var(--dsw-alias-bg-layer-1)`；
   - 卡片边框：`1px solid var(--dsw-alias-border-l2)`；
   - 底部吸底保存条：`position: sticky; bottom: 0; backdrop-filter: blur(8px);` 配合半透背景与顶边分割线。
2. **四个表面的 Slot 挂载（全部经 `src/client/host-bridge.js` 集中封装）**：
   - 设置页：`settings.section` + `settings.section.icon`（插件页同时自动呈现该配置页）；
   - 聊天底栏审查模型选择器：`conversation.input.left`（仅当 `permissions` 投影当前值为 `auto-approve` 时渲染；浮层使用向上定位 + portal/视口碰撞保护；420px 窄屏用 container query / flex 收缩收敛为短名）；
   - 审批状态与人工接管卡：`conversation.composer.dock`（或 `conversation.composer` 接管态，配合 `dsh-client-ui-approval` 的 `rejectCountdown` 互动清零倒计时）；
   - 审查记录视图：`conversation.session.header.views.actions`（切换按钮）+ `conversation.view`（全高视图，内部滚动容器固定 `padding-bottom: 96px` 避让底栏）。

---

## 6. 旧版历史包袱清理清单

在 `adapt/dsh-0.4.0` 重写过程中，**全部删除**以下旧版高膨胀或已失效的模块与资产，不保留死代码或迁移残片：

| 旧路径 | 旧规模 | 删除原因 | 0.4.0 替代方案 |
| --- | --- | --- | --- |
| `lib/agent-texts.js` + `assets/tenant-policy.*` | ~1,880 行 / 257 KB | `0.2.x` 遗留僵尸文案，已无人引用 | 直接删除 |
| `policy/zh.md`、`policy/en.md`、`lib/core/policy-files.js` | ~500 行 | 磁盘校验哈希但实际从未拼入提示词 | 直接删除，1 页宪章内聚于 `src/core/prompt.js` |
| `lib/policy.js`（三壳解析器 + `inspectPermissionChange`） | ~3,922 行 | 误伤日常命令且权限探测无实质效果 | `src/core/hard-guard.js`（~250 行极窄安全底线） |
| `lib/runtime/preset-repair.js` | ~1,722 行 | 4 RPC、20 状态、SHA-256 锁过度防御 | `src/host/mode-repair.js`（~100 行按需轻补入） |
| `lib/core/host-guard.js` | ~249 行 | 逐个 RC 版本枚举 + `realpath` 易自锁 | `engines.dsh` + `src/host/capability.js`（~30 行） |
| `lib/runtime/runtime.js`（v7 跨重载残留表 / 熔断器 / 预留位） | ~4,329 行 | 2 次异常锁死模型迫使重启 DSH | `src/core/runtime.js` + `scheduler.js`（~500 行） |
| `lib/core/local-exec.js`、`drive-types.js`、`path-boundary.js` | ~2,021 行 | C# P/Invoke 进程树强杀、CIM/mountinfo 解析、进程列表工具 | `src/core/tools.js` 轻量 `lstat` + UNC/映射盘跳过 |
| `lib/runtime/trace-store.js` + `audit-file.js` | ~3,500+ 行 | 32 MiB 双池分片库与重复统计 Bug | `src/core/records.js`（~300 行按会话 JSONL） |
| `lib/config.js`（60+ `RETIRED_FIELDS` + 12 隐藏项） | ~1,200+ 行 | 退役字段博物馆与隐藏 YAML 开关 | `src/config.js`（~180 行，全量界面可见） |
| 单体 `client.js`（12,181 行）与 `test/client.test.mjs`（18,547 行） | ~30,728 行 | 不可维护的巨型单文件与冗余测试 | 模块化 `src/client/*.js` + `build-client.mjs` + 精简测试 |
| `tools/probe-*.mjs` 等历史一次性探针脚本 | 多文件 | 仅服务历史排查，非长期维护工具 | 清理无用旧探针，仅保留语法、构建、文档与打包校验 |
