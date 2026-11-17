# 参与指南

本项目由个人维护，欢迎通过 issue 报告问题、说明用途或提出建议，维护者按可用时间处理。本仓不接受外部 PR；需要自行改动时，可在自己的 fork 或分支维护。

本页面向复现问题的人和源码维护者。安装与使用见[中文用户参考](<docs/user-reference.md>)或[英文用户参考](<docs/user-reference.en.md>)。

## 报告问题

先查对应安装提交的[已知问题与验证缺口](<docs/issues.md>)及[用户参考](<docs/user-reference.md>)中的排障和已知边界。仍需帮助时，请在仓库 issue 中提供：

- DSH 版本、插件完整版本，以及可取得的源码提交或安装件来源。
- 最少的复现步骤、预期结果和实际结果。
- 权限预设、有关配置和审查结果。
- 与这次审批关联的审计行或截图。审计行以 `[approve-for-me]` 开头，写入宿主标准错误日志（stderr）。同一次审批可能有多行，保留关联标识、`decision`、`outcome` 和 `reason` 等必要字段。

安全问题也通过 issue 报告，本仓没有单独的漏洞管理通道。提交前删除密钥、私人路径、会话正文和他人实例地址。用假数据和无害操作复现，不要为证明问题执行危险命令。无法安全公开的内容，先只描述现象与受影响版本，请维护者说明需要哪些脱敏信息。

## 取得匹配的源码

本线面向 DSH `0.2.1-rc` 维护线，当前准入 `0.2.1-rc.1`、`0.2.1-rc.2`、`0.2.1-rc.3`、`0.2.1-rc.4`、`0.2.1-rc.5`，包版本为 `0.2.2-alpha.1+dsh.0.2.1-rc`。两个宿主接口包（`@deepseek-ai/dsh-llm` 和 `@deepseek-ai/dsh-typert-protocol`）作为 peer 依赖，由目标 DSH 安装提供，版本须与宿主一致。新增 RC 时须更新声明并完成对应验证。兼容要求见[需求 1.3](<docs/requirements.md#13-当前兼容基准>)，实际验证范围见[用户参考](<docs/user-reference.md#known-issues>)。

维护分支按 `adapt/dsh-<主版本.次版本.修订版本>` 命名，例如 `adapt/dsh-0.2.0`、`adapt/dsh-0.2.1`，不带 `-rc.2` 等预发布后缀。本线的 alpha 交付渠道为 `adapt/dsh-0.2.1-alpha`，稳定渠道为 `adapt/dsh-0.2.1`；完整宿主版本仍由 `engines.dsh` 和依赖约束精确声明。分支中的提交可以继续变化；分支名不是固定安装件。

从[GitHub 仓库](https://github.com/MC5Spear/dsh-approve-for-me)克隆匹配的适配分支。复现已安装版本的问题时，检出安装时记录的完整提交或对应已发布标签；维护分支会继续更新，最新提交未必与已安装文件相同。

```powershell
git clone --branch adapt/dsh-0.2.1-alpha https://github.com/MC5Spear/dsh-approve-for-me.git
cd dsh-approve-for-me
git rev-parse HEAD
```

保留完整提交标识或安装包校验信息，便于对应源码、测试结果和安装内容。

在源码根目录核对身份：

```powershell
git rev-parse HEAD
node -p "JSON.stringify({version:require('./package.json').version,host:require('./package.json').engines.dsh})"
```

通过 GitHub 下载 ZIP 时，保留下载页面对应的完整提交标识；发布附件另保留其校验信息。版本号相同，不表示文件相同。

## 准备开发环境

以下命令需要完整源码。安装包带有维护文档，但没有带齐 `tools/`、`test/` 和 CI 文件。需要运行检查时，从匹配版本源码取得这些目录。

1. 准备 Node.js 和 npm。包声明 Node.js `>=20`，开发推荐 Node.js 24。CI 使用 Node.js 22 与 24，具体通过情况查看对应提交的 CI 日志。
2. 进入已核对身份的源码根目录。
3. 安装锁文件中的依赖：

   ```powershell
   npm ci --omit=dev --no-audit --no-fund
   ```

依赖安装会访问包源并写入本地依赖目录，需要包源访问权限。它不安装插件、不启动 DSH，也不调用模型。网络、凭据和锁文件问题按 npm 的具体错误处理，修正后重新安装并检查结果。

源码采用 ESM 和 `node:test`，没有产品构建步骤。客户端入口是宿主模块加载器使用的工厂式 CJS，不使用 JSX。

完整测试还需要匹配的宿主包。可以在独立目录准备宿主解析树，再通过 `DSAFM_HOST_MODULES` 指向其 `node_modules`。需要哪些包、怎样核对版本，以及无宿主钩子的测试边界，见[验证说明](<docs/verification.md>)。只有运行真实宿主验证时才需要启动实例；静态检查和模块测试不需要运行中的 DSH。

## 修改时做什么

先读[产品需求](<docs/requirements.md>)、[设计](<docs/design.md>)和[文档原则](<docs/documentation-principles.md>)中对应的主题。

- 产品行为有变更时，先取得需求决定，再更新对应主题。不能修改需求来掩盖实现缺陷。
- 设计说明机制、失败处理和必要理由。实现与需求不一致时，报告差异，保留未完成要求。
- 影响审批判断、权限、取证、记录或故障处理的改动，必须增加能检出退化的测试。
- 默认值、字段、范围或使用方法有变更时，同时更新两语首页和两语用户参考。不要另建一份人工默认数据表。
- 用户文案、注释、双语同步、来源和历史的写法，统一遵守[文档原则](<docs/documentation-principles.md>)。

### 代码与配置约定

以下路径均相对源码根目录。

- 依赖以 `package.json` 的 `dependencies` 和 `peerDependencies` 为准。不随意增加运行时依赖。宿主兼容性按[需求 1.3](<docs/requirements.md#13-当前兼容基准>)核对。
- 不修改宿主源码、不打宿主补丁。插件不解析、改写或自动清理用户 YAML；卸载资料仍须说明宿主可能留下的配置及恢复方法。
- `client.js` 保持 `window.__ModuleLoader__.load({ id, factory })` 形态。`factory(require)` 通过宿主取得 React 等模块，不增加客户端构建前提。
- 配置字段在 `lib/config.js` 的 `Config` 中声明。需要宿主热更新时使用 `.volatile()`，并在 `test/config.test.mjs` 增加解析和边界用例。当前 schemastery 下界为 `3.18.4`。有热更新资格不等于页面已提供控件。
- 客户端中英字典在 `client.js`，面向模型的文案在 `lib/agent-texts.js`。两语键集保持完整，缺键不能静默回退。普通说明检查事实、条件、单位、占位符和显示关系；固定名称、协议、安全原文和法律文本按各自要求精确保护。
- 修改模型提示或通知时，单独核对授权边界与安全不变块。只改注释时，也要证明运行时字符串未变。
- 章节引用使用现行稳定主题号，不使用修复批次号。不要据旧注释恢复已经取消的机制。

### 公开内容与本机配置

源码仓保存产品代码、测试、工具、用户资料、需求和设计。凭据、机器配置、维护过程材料和验证产物不进入提交。测试使用假值。

工具通过源码中的 `tools/local-config.mjs` 读取机器配置，形状见 `tools/local-config.example.mjs`。本机文件放在被忽略的 `.local/config.mjs`；也可使用对应环境变量。不要把宿主目录、实例地址、token 文件、浏览器路径或输出位置写死在脚本中。配置加载器、示例和检查器以外的源码不得直接写 `.local/` 字面路径。

## 运行哪些检查

先按风险从低到高验证：

```powershell
npm run check
npm run check:public-surface
npm run check:docs
npm run probe:typert
npm run test:offline
npm test
npm run check:docs:pack
```

前提、宿主解析树、写入副作用和结果解释统一见[验证说明](<docs/verification.md>)。`test:offline` 不注册宿主解析钩子，但仍枚举同一组测试，部分用例仍需宿主包。运行后逐项查看通过、失败和跳过原因。

真实实例、浏览器、日志、模型和存储探针不是普通单测。运行前按验证说明取得相应授权，并使用独立环境。不要重启正在执行任务的实例。端到端自动允许的结论，要有真实审批结果、工具执行与审计证据，不能从单测推断。

## 审查与发布

行为变更须符合已批准需求，并附受影响测试和可复现的验证范围；文档遵循[文档原则](<docs/documentation-principles.md>)。提交前核对差异，只纳入获准文件，保留已有改动。检查结论区分通过、失败、跳过和未验证，修改后的成果须复核受影响部分。

当前缺陷、验证缺口及待决定事项统一登记在对应分支的[公开问题清单](<docs/issues.md>)。修复须经验证后更新状态，不以开发完成声明或文档披露直接关闭问题；已解决过程由 Git 保存。

稳定渠道为 `adapt/dsh-0.2.1`，alpha 交付渠道为 `adapt/dsh-0.2.1-alpha`；两者分别判断，alpha 不代表稳定验收通过。alpha 使用 `X.Y.Z-alpha.N+dsh.<兼容线>`，`-alpha.N` 是插件预发布标识，`+` 后仅为兼容线构建元数据。每次交付固定完整提交、版本和安装件。

验收负责人完成验收、用户文档和问题登记后，可按明确授权普通、非强制推送对应 alpha 分支。一般缺陷或必要验证未完成不自动阻断 alpha，但须公开登记且不得称稳定通过；严重安全问题或不宜公开内容阻断 alpha。是否满足当前交付条件，须按准确候选的[问题清单](<docs/issues.md>)及实际验证判断，不能复用旧候选的状态。稳定晋级须满足原验收标准并另行取得权限；alpha 权限不含稳定分支、正式标签、Release、删除分支或改写历史。

发布前核对准确候选、实际安装包、两语资料、许可、来源、完整版本与可取得的安装地址。版本或打包变化须核对最终安装件；实现改变后不能沿用旧结论。目标标签不是现成发布物，本地检查不是发布授权。

## AI 制作信息

参与本项目制作的 AI 包括 `gpt-6.1-sol`、`kimi k3`、`glm-5.3` 和 `deepseek-v4.1-flash`。这份名单说明制作信息，不表示这些模型验证了每个版本，也不代替版权归属。许可与第三方来源见 [LICENSE](<LICENSE>) 和 [NOTICE](<NOTICE>)。
