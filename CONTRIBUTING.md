# 参与指南

本项目由个人维护，欢迎通过 issue 报告问题、分享用法或提出建议，维护者会按可用时间处理。本仓暂不接受外部 PR；如需自行定制，可以在自己的 fork 中维护。

本页面向问题复现者与源码维护者。日常安装与使用见[中文用户参考](<docs/user-reference.md>)或[英文用户参考](<docs/user-reference.en.md>)。

## 报告问题

反馈前请先核对对应版本的[已知问题](<docs/issues.md>)和[排障说明](<docs/user-reference.md#troubleshooting>)。提交 issue 时，建议附上以下信息：

- DSH 版本、插件完整版本及安装来源（标签、分支或提交号）；
- 最简复现步骤、预期结果与实际结果；
- 当前访问模式（如「自动审批」）、相关设置与出现问题的界面；
- 如有审查记录，附上决定来源、判断理由和关键错误提示（涉及子代理时注明由主会话还是子代理发起）。

安全问题同样通过 issue 报告。请尽量使用无害示例复现，提交前务必移除密钥、私有路径、会话原文与登录地址；完整记录可能包含发给模型的项目资料，只需摘录必要且已脱敏的片段。若细节暂不适合公开，可以先描述现象与受影响版本。

## 取得匹配的源码

当前稳定版 `1.0.1+dsh.0.4.0` 支持 DSH `0.4.0-rc.1` 和 `0.4.0-rc.2`（`>=0.4.0-rc.1 <0.5.0`），测试覆盖范围见[验证说明](<docs/verification.md>)。旧版 `0.2.x` 分支已停止维护。

请使用默认分支 `adapt/dsh-0.4.0` 或对应发布标签（如 `v1.0.1`）的完整源码，复现问题时优先核对提交号、插件版本与宿主范围：

```powershell
git rev-parse HEAD
node -p "JSON.stringify({version:require('./package.json').version,host:require('./package.json').engines.dsh})"
```

## 安装依赖与运行检查

随包分发的 `.tgz` 不含开发脚本与测试。请在满足 `^24.22.3 || >=26.13.1` 的 Node.js 环境下，在独立源码目录中执行：

```powershell
npm ci
npm run build:client
npm run check
npm test
```

`npm run check` 会核对全部 JavaScript 语法及 `client.js` 构建产物是否与源码同步；`npm test` 运行离线测试套件，覆盖配置校验、核心审批逻辑、安全底线、长会话摘要与视觉审批流程，无需启动 DSH 或配置模型凭据。如需验证真机安装、模型审批与界面交互，可按[验证说明](<docs/verification.md>)准备隔离测试实例。

## 开发与代码约定

改动前先读[产品需求](<docs/requirements.md>)与[设计](<docs/design.md>)的对应章节。文档写作遵循仓内的 [documentation-principles.md](<docs/documentation-principles.md>)。

- 行为、默认值、配置范围或实际用法变更时，同步更新受影响测试与中英文公开文档，不把未实现目标写成现行功能。
- 依赖以 `package.json` 为准。核心审批逻辑位于 `src/core/`（与宿主零耦合），宿主适配集中在 `src/host/`；通过宿主配置接口保存设置，不修改宿主源码或直接改写用户的 YAML 文件。
- 配置声明、校验与模型选择位于 `src/config.js`。修改字段时同步检查热更新、界面表单、`typert.host.js` 接口定义与 `test/config.test.mjs` 中的边界用例。
- 客户端源码位于 `src/client/`，中英文界面文案位于 `src/client/i18n.js`。修改客户端源码后需重新构建并将生成的 `client.js` 一同提交。插件列表和详情的双语资料位于 `locale/` 和 `docs/DETAIL.*.md`。
- 执行助手的审批说明由 `src/host/prompt-hook.js` 注入会话运行上下文；审查模型提示词位于 `src/core/prompt.js`，待审材料由 `src/core/context-builder.js` 整理。调整后须同时验证授权充分的正常操作、超出授权的操作和委派任务。
- 发布前核对安装包清单、双语文档、离线检查和隔离验证结果，并在[已知问题](<docs/issues.md>)维护当前限制与产品边界。凭据、本机路径、临时归档、日志与截图均不进入公开提交。

## AI 协作者与许可

参与本项目开发、测试与文档协作的 AI 包括 `gpt-6.1-sol`、`gpt-6.3-astra`、`kimi k3`、`glm-5.3`、`glm-5.4`、`deepseek-v4.1-flash` 和 `Gemini Neon`。许可与第三方归属见 [LICENSE](<LICENSE>) 和 [NOTICE](<NOTICE>)。
