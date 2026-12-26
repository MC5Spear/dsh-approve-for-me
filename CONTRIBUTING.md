# 参与指南

本项目由个人维护，欢迎通过 issue 报告问题、说明用途或提出建议，维护者按可用时间处理。本仓暂不接受外部 PR；需要自行改动时，可在自己的 fork 中维护。

本页面向复现问题的人与源码维护者。安装与日常用法见[中文用户参考](<docs/user-reference.md>)或[英文用户参考](<docs/user-reference.en.md>)。

## 报告问题

反馈前建议先查对应版本的[已知问题](<docs/issues.md>)和[用户参考排障](<docs/user-reference.md#troubleshooting>)。提交 issue 时请尽量附上：

- DSH 版本、插件完整版本及安装来源（分支、标签或提交号）。
- 最简复现步骤、预期结果与实际结果。
- 当前权限档（如 `auto-approve`）、相关配置与审查记录结果。
- 关联审计行或截图（审计行以 `[approve-for-me]` 开头，写入宿主 stderr，保留关联标识、`decision`、`outcome` 和 `reason` 等字段）。

安全问题也通过 issue 报告。提交前请删除密钥、私人路径、会话正文与带 token 的地址，尽量使用无害示例复现；不适合公开细节时，可先只描述现象与受影响版本。

## 取得匹配的源码

当前兼容线适配 DSH `0.3.0-rc.1` 至 `0.3.0-rc.5`（不另设 `0.2.2` 兼容线）。五个 RC 共用分支与安装包，新增 RC 时按[需求 1.3](<docs/requirements.md#13-当前兼容基准>)同步兼容声明并完成[逐版验证](<docs/verification.md#31-准备宿主解析树>)。旧版 `0.2.x` 分支已停止维护。

从[GitHub 仓库](https://github.com/MC5Spear/dsh-approve-for-me)克隆当前 `0.3.0` alpha 分支（复现指定版本时检出对应预发布标签或提交号）：

```powershell
git clone --branch adapt/dsh-0.3.0-alpha https://github.com/MC5Spear/dsh-approve-for-me.git
cd dsh-approve-for-me
git rev-parse HEAD
```

核对源码身份：

```powershell
node -p "JSON.stringify({version:require('./package.json').version,host:require('./package.json').engines.dsh})"
```

## 准备开发环境

安装包只带运行文件与文档，不含 `tools/` 与 `test/`，运行检查请使用完整源码仓库：

1. 准备满足 `^24.22.3 || >=26.13.1` 的 Node.js 与 npm。
2. 需要宿主接口依赖时，按[验证说明](<docs/verification.md#31-准备宿主解析树>)将 `DSAFM_HOST_MODULES` 指向匹配的宿主 `node_modules` 目录（不要在共享宿主目录安装开发依赖，也不要放宽版本检查）。

源码采用 ESM 与 `node:test`，无产品构建步骤；`client.js` 为宿主模块加载器使用的工厂式 CJS，不使用 JSX。静态检查与模块测试无需启动 DSH 实例。

## 开发与代码约定

改动前先读[产品需求](<docs/requirements.md>)与[设计](<docs/design.md>)的对应章节；文档写作遵循[公开文档原则](<docs/documentation-principles.md>)。

- 行为、默认值、配置范围或实际用法变更时，同步更新受影响测试与中英文公开文档，不把未实现目标写成现行功能。
- 依赖以 `package.json` 的 `dependencies` 与 `peerDependencies` 为准；不修改宿主源码，不直接改写用户 YAML 配置文件。
- `client.js` 保持 `window.__ModuleLoader__.load({ id, factory })` 形态，通过 `factory(require)` 获取宿主 React 等模块。
- 配置字段统一在 `lib/config.js` 的 `Config` 中声明（需宿主热更新的加 `.volatile()`），并在 `test/core-config.test.mjs` 补充解析与边界用例；`@deepseek-ai/schemastery` 需满足 `~3.20.0`。
- 界面中英字典位于 `client.js`，模型审查提示词位于 `lib/core/prompt.js`，通知与审查说明位于 `lib/core/decision-texts.js`、`lib/core/review-texts.js` 和 `lib/runtime/notify.js`，随包策略位于 `policy/`；两语键集保持完整。按[项目分工](<docs/requirements.md#项目分工与阅读方法>)与[策略/提示文案](<docs/requirements.md#policy-copy>)维护，修改模型提示词时注意复核安全与授权边界。
- 凭据、本机路径、临时运行日志与验证产物不进入公开提交；工具通过 `tools/local-config.mjs`（形状见 `tools/local-config.example.mjs`）读取被忽略的 `.local/config.mjs` 或环境变量。

## 运行检查

先运行 `npm ci` 安装开发依赖。文档检查和离线测试需要本地的 `@deepseek-ai/schemastery`，插件运行时由 DSH 提供该包。

```powershell
npm run check
npm run check:public-surface
npm run check:docs
npm run probe:typert
npm run test:offline
npm test
npm run check:docs:pack
```

`test` 与 `test:offline` 运行 `test/run-new-core.mjs` 中的保留集与 `test/client.test.mjs`；涉及真实 DSH 实例、浏览器与模型的验证步骤见[验证说明](<docs/verification.md>)，请在独立隔离环境中执行。

## 分支与版本约定

- `adapt/dsh-0.3.0-alpha` 用于交付 alpha 预发布版（版本格式 `0.3.0-alpha.N+dsh.0.3.0-rc`，配套预发布标签如 `v0.3.0-alpha.24` 便于 DSH 原地更新）；`adapt/dsh-0.3.0` 计划用于后续稳定版及正式标签 `v0.3.0`。
- 当前限制与未验范围维护在[已知问题](<docs/issues.md>)；发布前核对包内容、双语文档、静态与真实打包检查及隔离验证结果。

## AI 协作者与许可

参与本项目开发、测试与文档协作的 AI 包括 `gpt-6.1-sol`、`gpt-6.3-astra`、`kimi k3`、`glm-5.3`、`glm-5.4`、`deepseek-v4.1-flash` 和 `Gemini Neon`。许可与第三方归属见 [LICENSE](<LICENSE>) 和 [NOTICE](<NOTICE>)。
