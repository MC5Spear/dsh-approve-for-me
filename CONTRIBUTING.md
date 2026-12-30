# 参与指南

本项目由个人维护，欢迎通过 issue 报告问题、说明用途或提出建议，维护者按可用时间处理。本仓暂不接受外部 PR；需要自行改动时，可在自己的 fork 中维护。

本页面向复现问题的人与源码维护者。安装与日常用法见[中文用户参考](<docs/user-reference.md>)或[英文用户参考](<docs/user-reference.en.md>)。

## 报告问题

反馈前请先查对应版本的[已知问题](<docs/issues.md>)和[排障说明](<docs/user-reference.md#troubleshooting>)。提交 issue 时请尽量提供以下信息。

- DSH 版本、插件完整版本及安装来源（分支、标签或提交号）。
- 最简复现步骤、预期结果与实际结果。
- 当前访问模式（如「自动审批」）、相关设置与出现问题的界面。
- 如果有审查记录，请提供决定来源、判断理由和必要的错误提示。涉及委派任务时，注明申请由主会话还是子代理发起。

安全问题也通过 issue 报告。尽量使用无害示例复现。提交前请删除密钥、私人路径、会话正文与登录地址。完整记录可能包含发给模型的项目资料，请只摘录必要且已脱敏的部分。不适合公开细节时，可先只描述现象与受影响版本。

## 取得匹配的源码

插件首个稳定版 `1.0.0+dsh.0.4.0` 支持 DSH `0.4.0-rc.1` 和 `0.4.0-rc.2`，兼容范围为 `>=0.4.0-rc.1 <0.5.0`。具体测试版本和覆盖范围见[验证说明](<docs/verification.md>)。旧版 `0.2.x` 分支已停止维护。

请使用 `adapt/dsh-0.4.0` 的完整源码。复现问题时，优先使用对应提交。[GitHub 仓库](https://github.com/MC5Spear/dsh-approve-for-me)尚未公开该分支时，请勿用旧版默认分支代替。在源码根目录核对提交、插件版本与宿主范围。

```powershell
git rev-parse HEAD
node -p "JSON.stringify({version:require('./package.json').version,host:require('./package.json').engines.dsh})"
```

## 安装依赖与运行检查

安装包不含开发脚本和测试。请使用满足 `^24.22.3 || >=26.13.1` 的 Node.js 和 npm，在独立的源码目录中执行下列命令。`npm ci` 会按锁文件重新安装依赖，替换当前目录的 `node_modules`。构建会重新生成 `client.js`，请先保存源码改动。

```powershell
npm ci
npm run build:client
npm run check
npm test
```

`check` 检查 JavaScript 语法和客户端构建结果是否与源码一致。`test` 通过 `node:test` 运行离线测试，覆盖受管会话的提示词、十万条事件的长会话和多轮调查的上下文窗口限制。两者均无需启动 DSH 或提供模型凭据。要验证安装、配置保存、模型审批与界面交互，请按[验证说明](<docs/verification.md>)准备独立的测试实例。

## 开发与代码约定

改动前先读[产品需求](<docs/requirements.md>)与[设计](<docs/design.md>)的对应章节。文档写作遵循源码仓库中的 `docs/documentation-principles.md`。

- 行为、默认值、配置范围或实际用法变更时，同步更新受影响测试与中英文公开文档，不把未实现目标写成现行功能。
- 依赖以 `package.json` 为准。宿主接口集中在 `src/host/`，核心审批逻辑位于 `src/core/`。通过宿主配置接口保存设置，不修改宿主源码或直接改写用户的 YAML 文件。
- 配置声明、校验与模型选择位于 `src/config.js`。修改字段时同步检查热更新、界面表单、`typert.host.js` 接口定义与 `test/config.test.mjs` 中的边界用例。
- 客户端源码位于 `src/client/`，中英文界面文案位于该目录的 `i18n.js`。修改源码后重新构建，并将生成的 `client.js` 一同提交。插件列表和详情的双语资料位于 `locale/` 和 `docs/DETAIL.*.md`。
- 执行助手的审批说明由 `src/host/prompt-hook.js` 添加到会话运行上下文。独立审查模型的提示词位于 `src/core/prompt.js`，待审材料由 `src/core/context-builder.js` 整理。修改后要同时验证授权充分的正常操作、超出授权的操作和委派任务。
- 发布前核对实际归档、双语文档、离线检查和隔离验证结果。在[已知问题](<docs/issues.md>)维护当前限制与未验证范围。凭据、本机路径、临时归档、日志与截图均不进入公开提交。

## AI 协作者与许可

参与本项目开发、测试与文档协作的 AI 包括 `gpt-6.1-sol`、`gpt-6.3-astra`、`kimi k3`、`glm-5.3`、`glm-5.4`、`deepseek-v4.1-flash` 和 `Gemini Neon`。许可与第三方归属见 [LICENSE](<LICENSE>) 和 [NOTICE](<NOTICE>)。
