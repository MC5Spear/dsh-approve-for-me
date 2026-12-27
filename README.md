# dsh-approve-for-me

[English](<README.en.md>) · [用户参考](<docs/user-reference.md>) · [变更记录](<CHANGELOG.md>) · [已知问题](<docs/issues.md>)

**自动审批**让 DeepSeek Harness（DSH）的助手在保留工作区沙箱的同时，按你的授权执行需要额外权限的操作。例如，助手要把构建结果写到工作区外，插件会核对目标路径、命令和你的指令。通过审查后，这次操作就能直接执行，后续申请仍需逐次审查。

| 插件版本 | DSH 兼容范围 | Node.js |
| --- | --- | --- |
| `0.4.0-alpha.3+dsh.0.4.0` | `>=0.4.0-rc.1 <0.5.0` | `^24.22.3 \|\| >=26.13.1` |

本候选版已在 Windows 上的 DSH Web `0.4.0-rc.1` 中验证安装、界面和真实模型审批。六笔长会话审批覆盖了中途撤销授权、分批摘要和本地子代理提权，详见[验证说明](<docs/verification.md>)。如果你使用更早的 DSH 预览版，请先升级到上述范围。

在 DSH Web 中，请根据任务选择对话底栏的**访问模式**。

| 访问模式 | 谁来审批 |
| --- | --- |
| 自动审批（本插件，`auto-approve`） | 只处理超出工作区沙箱的申请。插件先检查安全底线和权限上限，再独立调用审查模型。 |
| 自动审查（DSH 官方实验功能，`auto`） | DSH 在每次工具调用前进行审查。获准后以完全权限执行，未获准时交给你决定。本插件不参与。 |
| 工作区内修改 | 由 DSH 按原生流程处理。希望每次提权都由自己确认时，选这一项。 |

<a id="install-web"></a>
## 安装到 DSH Web

本版 GitHub 适配分支尚未公开。已有本版源码时，可在源码根目录用 PowerShell 打包并安装。请先确认 `dsh` 命令对应要使用的 DSH 实例，并结束活动任务。安装会修改 `web` 配置，可能需要重启。

**从旧版升级**时，先切回「工作区内修改」，备份插件配置和审查记录。新版提供 [20 项设置](<docs/user-reference.md#configuration>)，旧版已移除的配置项不会自动迁移。请先阅读[升级步骤](<docs/user-reference.md#migration>)。

```powershell
node -p "require('./package.json').version"
```

确认插件版本号为 `0.4.0-alpha.3+dsh.0.4.0` 后运行以下命令。安装包会生成在系统临时目录中。需要重装时请提前另存一份，勿提交到仓库。

```powershell
$archive = npm pack --ignore-scripts --silent --pack-destination $env:TEMP
if ($LASTEXITCODE -ne 0) { throw 'npm pack failed' }
dsh plugin --profile web add --ignore-scripts --save-exact (Join-Path $env:TEMP $archive)
```

等 [GitHub 仓库](<https://github.com/MC5Spear/dsh-approve-for-me>)公开 `adapt/dsh-0.4.0` 分支后，也可直接安装该分支。分支内容会更新，复现安装时请记录提交号或保留安装包。

```powershell
dsh plugin --profile web add --ignore-scripts github:MC5Spear/dsh-approve-for-me#adapt/dsh-0.4.0
```

按 DSH 提示启用插件，必要时重启并刷新页面。打开「插件」中的「自动审批」，确认能看到「设置」。如果访问模式菜单里缺少「自动审批」，请按设置页顶部提示[补入访问模式](<docs/user-reference.md#restore-preset>)。

## 试一次审批

1. 打开「自动审批」的「核心设置」。默认会单独调用当前执行模型，也可另选「默认审查模型」。审查可能产生额外费用。模型服务会收到命令、工作目录和相关指令，还可能收到按需读取的文件和会话片段，包括子代理的进度汇报。请先核对[审查会发送哪些资料](<docs/user-reference.md#privacy>)，选择合适的服务。
2. 新建会话，点击对话底栏的当前访问模式（如「工作区内修改」），选择「自动审批」。旁边带 ✦ 的按钮可单独指定本会话的审查模型和推理强度。
3. 在工作区外准备一个空测试目录，把下面的路径换成该目录的绝对路径，再将请求发给助手。

> 请在「测试目录的绝对路径」下新建 hello.txt，写入一行 hello。只授权这一次新建操作，文件已存在时请停止。如需额外权限，请按正常流程申请一次提权。

4. 申请发出后，输入框上方会显示审查状态，卡片折叠时优先显示申请理由。点击「查看 / 人工接管」可核对命令并提前决定。打开会话顶部的「审查记录」查看结论、理由和 Token 用量。窄屏下可从「…」菜单进入。若已放行，再检查文件内容，确认写入成功。

模型审查期间，你可以在主会话里补充要求或撤销授权。插件会根据新消息重新审查当前申请，包括子代理的申请。已经执行的操作不会因此撤销。

默认情况下，插件会拒绝 AI 未放行的申请。若想在主会话中接手这类申请，将「AI 未允许时」改为「交给人工决定」并保存。浅黄卡片会显示原因，核对操作后选择「允许一次」或「拒绝」。**命中安全底线、超出权限上限或子代理未获准时，插件直接拒绝。**

人工等待默认 5 分钟，到期自动拒绝。鼠标划过或聚焦卡片时倒计时继续。需要更多时间时，点「+3 分钟」加时，或点「暂停」后再点「恢复计时」。你可以在[核心设置](<docs/user-reference.md#configuration>)中修改时限和每次加时的秒数，也可以设为不限时。

审查模型可能误判。必须亲自确认的操作请先切回「工作区内修改」。默认本机保存审查摘要，包含命令、理由和用量。分享记录前请移除密钥、私有路径和会话内容。

[排查问题](<docs/user-reference.md#troubleshooting>) · [停用与卸载](<docs/user-reference.md#uninstall>) · [反馈问题](<https://github.com/MC5Spear/dsh-approve-for-me/issues>)

这是由个人维护的第三方插件。[MIT 许可](<LICENSE>) · [第三方通知](<NOTICE>) · [Apache-2.0 许可](<LICENSES/Apache-2.0.txt>)
