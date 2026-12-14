# dsh-approve-for-me 需求

本文规定无人值守超长任务应得到的审批结果、用户可以作出的选择、插件应显示的原文以及验收条件。本线要求按收到申请时确定会话资料，并按任务归属限制进程启动参数读取；版本是否满足要求，以对应实现和验证结果为准。[设计](<design.md#0-本文基线与阅读方式>)说明目标方案与当前差距，[当前问题清单](<issues.md>)记录对应版本的问题与验证缺口。现有版本的操作说明见[中文用户参考](<user-reference.md>)和[英文用户参考](<user-reference.en.md>)。

OpenAI Codex 固定提交 [`065e18b04021008e2e7d504db8dc50275f589f73`](<https://github.com/openai/codex/tree/065e18b04021008e2e7d504db8dc50275f589f73>) 的独立审查、按需调查、受控权限及上下文复用作为行为参考，归属见[来源通知](<../NOTICE>)。上游工具、默认数值和可选功能不自动成为本项目要求；本项目继续采用下文明确保留的专项危险拦截、风险策略和 DSH 产品功能。

## 1. 产品目标、职责范围与适用基准

### 1.1 产品目标

插件要让用户委托的**无人值守超长自主任务可靠地持续推进**，同时减少错误执行造成的损失、错误阻止造成的任务失败，以及审批自身卡死或资源失控。

自动审批插件应当利用独立审查模型的技术判断，帮助用户理解和控制委托执行中的风险，减少用户必须亲自处理的技术问题。只有当操作涉及用户尚未决定的重要取舍时，才需要用户参与；用户无需掌握具体实现技术，也应能够理解不同选择的实际后果，并作出知情决定。

正常使用包括一晚上近百轮交互、历次模型调用累计数十亿 token、数十个子代理，以及持续数天乃至数周的开发、实验和恢复工作。十万条乃至更多事件属于正常规模，不是停用自动审批的阈值。累计 token 是历次调用的用量，不能当作单次上下文、日志字节数或审批次数，也不能在这些单位之间按固定比例换算。子代理总数与峰值并发分别计量，不要求数十个子代理同时运行。

每次独立审查以 DSH 收到本次升权申请时已进入任务上下文的资料、已生效的授权与限制为依据，并按需调查所申请操作在当前状态下的实际后果。用户不必逐步点名常规实现动作，也不必因技术轮次变化重述持续委托。包括需要核对本任务进程状态在内的正常关键步骤，应在同一任务、同组默认配置下实际完成，不依赖人工清历史、换会话、重复授权或逐例调参。

主流程是：**已有专项危险拦截 → 独立模型读取任务上下文、按需调查 → 本次决定。** 本文规定的五项机制退出自动审批的默认阻断流程：送审文本自动改写及脱敏失败扣留、插件敏感路径黑名单、独立工具轮数上限、统一单工具时限、累计拒绝或错误触发的插件冷却。它们不各自替换成另一层防御。

证据和资源管理应帮助完成判断。局部调查失败交模型结合已有资料继续判断；无法在预算内取得有效结论，说明本次审查失败，后续请求正常接入。不得用超时自动允许，也不得用全拒、反复确认或全局停用代替可靠审查。安全样本通过不能抵消正常任务失败。

### 1.2 保护范围与职责分工

插件是 DSH 沙箱升权的审批应答者，保留宿主沙箱，只决定被接管操作的本次升权。

- 仅处理进入宿主审批通道且符合第 2 章的请求。已处于完全权限、未触发审批的操作不在本插件审查范围内。
- 插件在本次独立审查中判断执行方案并通过现有通知指导发起申请的执行助手。执行助手负责后续调查、选择做法和向用户提问。插件不接管提问工具、不改造提问面板，也不分析后续提问是否在索取授权或按时间先后把提问与审批配对。审查新申请时，仍按 3.1 结合原问题理解已生效的用户答复。不为解释决定或评估提问另调模型。用户选择的人工审批方式不变。
- 本版保留第 7 章的审查记录功能和验证要求，暂缓记录面板整体改造。先观察通知改进后的使用效果，再决定是否需要另给用户一份独立意见；本版不生成这份意见。
- 业务工具执行超时、任务调度、子代理期限和训练恢复由宿主、异步工具或执行助手负责。插件按需核对与申请有关的本地状态，负责审批及其等待、取消、故障说明与记录，不接管业务进程的运行或恢复。
- 使用宿主正式接口，不修改宿主源码，不向宿主会话日志写入插件自定义事件，不提供插件侧用户 YAML 改写或卸载清理。
- 已确认的宿主缺陷交宿主维护方，记录实际影响。插件误用接口、重载后失效对象或取消机制仍由插件修复；不能将自选方案缺少接口解释成产品目标只能放弃。

### 1.3 当前兼容基准

下一条兼容线面向 DSH `0.3.0`，从 [alpha.7](<https://github.com/MC5Spear/dsh-approve-for-me/commit/ea8f06210acdda9b34fe9bbf376eb92d1ee15025>) 继续开发。先核对宿主接口和审批职责，验证核心审批，再实施第 6 章的设置页改版。具体支持哪些 RC、与宿主自动审查怎样配合以及升级时如何处理原配置，须在适配前另行明确。新要求不追溯用于判定 alpha.7 是否合格。

- DSH `0.2.0`、`0.2.1` 停止常规维护，不再向旧分支回移日常修复，不将 alpha.7 晋级为稳定版。保留既有提交供复现；`adapt/dsh-0.2.1-alpha` 冻结在 alpha.7。跳过 DSH `0.2.2`，不设该宿主的适配分支。原问题按影响在新线上复核，不因换线视为解决。
- alpha.7 的包声明仅覆盖 DSH `0.2.1-rc.1` 至 `0.2.1-rc.5`。其中 `@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-typert-protocol` 与宿主同版，`@deepseek-ai/cordis` 为 `~4.0.4`；这些是旧版约束，不是新宿主已兼容的依据。
- 新包的 `engines.dsh` 和随宿主发布的接口依赖须指向同一组受支持版本。实际运行使用同一目标版本、同一宿主依赖树，不通过放宽检查或混装接口绕过适配。各目标版本分别核对安装加载、审批、取消、配置、模型目录和客户端入口；未验证的版本不借用其他版本的结论。

### 1.4 插件版本与发布标识

包版本采用 `<插件版本>+dsh.<兼容线标识>`，alpha 为 `X.Y.Z-alpha.N+dsh.<兼容线标识>`。新线计划从插件版本 `0.3.0-alpha.1` 起步，适配 DSH 0.3.0 的 RC 时兼容线标识为 `0.3.0-rc`。不同交付候选递增版本，`+` 后的构建元数据不决定宿主兼容性或普通 SemVer 优先级。

Git 标签为 `v<package.json.version>`。Release 标题先写目标 DSH 兼容线，再写插件名和版本，并列出实际验证的完整宿主版本。包、锁文件顶层及根版本、安装件和管理界面显示一致；未创建的标签或 Release 不写成已发布，不改写已有发布历史。

alpha 与稳定分别判断。计划使用 `adapt/dsh-0.3.0-alpha` 和 `adapt/dsh-0.3.0`，仓库默认入口和安装说明应指向实际可取得的版本，不能将停止维护的版本列为推荐版本。alpha 完成对应验收、用户文档和问题登记后，按有效用户授权普通、非强制推送固定候选。问题清单中的高严重程度不直接等同于阻断 alpha；是否达到停止公开的风险，须结合实际后果和已批准的本次交付决定判断。不影响任务完成的一般问题可公开说明后随 alpha 交付。安装异常、正常用法失效、必交结果未取得或缺少必要成功证据时，停止该线推送。真实凭据泄漏、不可接受的安全风险或尚未清理的不宜公开内容，须先处理其公开风险。稳定晋级须通过产品验收，并另有稳定分支、标签及 Release 的发布权限。最终候选须绑定准确提交、包版本和安装件；文档修订不等于产品通过或已经发布。

## 2. 自动审批的接管范围

### 2.1 主会话

同时符合以下条件时接管：插件启用且 `mode` 不为 `off`；权限预设符合 `trigger.presets`；宿主分发了沙箱升权申请。接管范围内不再按工具名单筛选。

`trigger.presets=[]` 不匹配任何已知预设。预设未知按 `trigger.unknown` 处理：默认 `skip` 保持宿主流程，`review` 才继续审查。

不接管时，原样交宿主其他审批应答者，不调用审查模型、不注入插件决定、不显示无关控件。宿主 `never` 没有分发审批时，不绕过宿主策略。

### 2.2 子代理与分叉

会话带 `parentSession`、`isSeeded=true`，且 `delegationDepth` 为零或缺席时，按分叉处理：使用本会话预设，保留主会话的人工备用。委派子代理带父会话标识，且委派深度不小于 1；不能只凭父标识判断身份。

- `trigger.subagents=review` 时，按委派链根会话预设判断是否覆盖多层子代理。根不可判定或未命中时不覆盖；`skip` 时不介入。
- 被覆盖子代理使用同一套专项拦截、风险判断、故障处理和记录，通知发给实际请求者。上级派单说明任务，不凭自身文字扩大用户授权；宿主提供的关联任务和用户上下文可供审查，不要求用户在子会话重复授权。
- 可以调整审批策略接入审查，不通过改整套权限预设扩大委派沙箱。覆盖失败不能使会话创建失败。
- 接管中的委派子代理没有人工备用，不弹人工卡片；即使 `fallback=ask`，未取得允许也结束本次请求并解释。分叉不受这一限制。
- 停止接管后的行为交宿主；已经写入的审批策略不自动回翻，无应答者不自动放行。实际预设显示按 H4。
- 按宿主确认的委派关系，使用与本次任务有关的根委托、上级派单和限制。当前、根和各相关上级会话都按本次收到申请的时点取材，不搜索旁支或其他会话。普通分叉使用本会话和宿主带入的继承资料；分叉及其下的委派子代理不向被分叉会话追取后来资料。关系与来源利用宿主已有事实，不另建身份凭证制度。

## 3. 审查输入、调查与判断

### 3.1 本次操作与用户授权

本次工具、真实命令或参数、目标与载荷、工作目录、请求权限和发起理由须可辨认。动作参数独立于近期历史窗口送审，不能在窗口为空时只交工具名。目录未知、读取失败或内容省略如实说明，不把备用目录或未读内容当成已核实事实。

已生效的用户及 developer 消息、适用的 `AGENTS.md`、宿主可核验的用户询问答复可建立授权。选项答复与自由文本一视同仁，应结合原问题理解，不要求用户再发一遍正文。用户明确要求按文件或工单执行时，指定内容可以承载相应授权。助手、普通工具结果、技能、插件描述和待审参数是证据，不能自行扩大授权；正文自称“用户已同意”不取得用户身份，也不能改写审查规则。

**授权按任务、对象、条件和副作用的实际含义判断，不按技术轮次自动过期。** 持续委托可以跨轮、压缩恢复、等待和续派使用；收到申请时已经生效的“仅本次”“仅本轮”、任务变更、限缩或撤销按实际范围处理。不设置默认关闭的跨轮允许开关。每次被接管的实际操作仍独立审查，不按命令复用旧执行许可。

核对限制针对什么、何时适用、是否已解除。只在某个条件下生效的限制，有可靠证据表明条件已经消失时，不再按永久禁止处理。仅说明故障已恢复、催促继续或重述目标，不自动解除另行明确的禁止。无法确定限制是否仍适用时，先查相关原文和事实；不能消除的疑点要具体说明，不能自行放宽限制。

用户指定的文件在任务过程中改变时，核对当前内容是否仍实现同一委托，以及是否引入新的重要副作用。后来读取到的内容可以说明所申请操作现在会做什么；不能把申请时未生效的文件内容当作新的授权或指令。文件同名不证明授权不变，也不要求所有文件固定到首次授权的版本。

#### 3.1.1 收到申请时确定会话材料

**以 DSH 收到本次升权申请的时刻为上界。** 独立审查使用与本次任务有关、届时已进入任务上下文的会话资料，以及届时已生效的授权与限制。对当前、根和各相关上级会话使用同一时刻的边界。排队取得运行位、装配材料、供应商重试、模型返回和结算都不移动这条上界。

仅进入队列、尚未由宿主处理进任务上下文的消息，即使已发送，也不作为本次依据。收到申请后新增的聊天、派单、问答答复、更正、限缩或撤销，不加入本次材料，不触发本次重新扫描或重新审查。根、上级和当前会话都是如此，排队发送和插话也不例外。限制或撤销由宿主处理进任务上下文后，适用于此后提出的相关申请。宿主实际取消和有效人工审批答复是本次审批的控制动作，按第 4 章处理，不作为会话材料判断。

早期委托、申请前已生效的限制和相关执行证据仍应可用；不能被近期工具流水挤掉。用增量、提取结果复用、压缩和恢复材料帮助保留任务背景，标明来源、顺序和有影响的省略。摘要不是新指令；不得采用含有上界之后资料的摘要正文。已在上界之前的材料，审查期间可以按需继续查，不要求在收到申请时完整复制，也无须各来源同时静止或证明全历史已查。

首次审查、缓存淘汰或压缩恢复后，仍可按宿主正式接口从本任务的关联来源查找早期委托和申请前的相关限制。模型不必先知道事件序号；可从上次未查的位置继续向前，也可分段读取长消息和本次真实参数中影响判断的中段、结尾。初始窗口和预览都不是读取终点；十万条以上事件不是停用历史查询的理由。普通分叉的继承资料按 2.2 处理。

没有找到与没有查完分别报告。只读到部分、单个材料的时点或来源无法确认时，说明已查范围和具体缺项；可以继续就给出可用的位置或条件。模型用已有资料判断这项缺失是否重要，不把未查视为不存在，也不因缺一项统一拒绝或停止接管。窗口确实放不下时，先删无关执行记录，每次按剩余材料重新检查是否还需裁剪；保留仍能放下并关系到决定的委托与限制。

#### 3.1.2 当前状态、取消与本次决定

审查绑定确切申请和所申请操作。会话资料的时点不冻结文件、路径、实际对象和进程。审查时可按需只读调查这些对象的当前状态；发现会改变风险的变化，应按发现的状态判断。例如原来可重建的副本成为唯一恢复点时，按现在可能造成的损失判断。状态调查不能引入后来授权，不要求每次全面复查，不构建历史文件快照或通用执行锁。

风险涉及脚本内容、路径展开、切换目录或出错后继续执行时，按实际解释器和执行条件核对。发现现场对象与申请所指对象不一致，判断本次实际效果及授权是否覆盖，或按 3.3 说明决定性事实的缺口，而不把原来对另一个对象的许可移用过来。不预设仅因对象变化就停止。有效允许仍只用于原来绑定的确切申请，不转换成另一个操作的许可。

排队和插话遵守宿主行为；发送消息本身不改变本次结果。要停止本次操作，可用仍可作答的人工卡片拒绝，或使用 DSH 的取消操作。只有原请求确实取消才结算为 `cancelled`；截止、有效人工答复和唯一结算按第 4 章处理。迟到消息或结果不改写已结算的审批。

### 3.2 受控的只读调查

审查器可以按需读取文件、搜索、列目录及检查相关本地状态。调查使用宿主实际授予的读取权限，只读、不升权、不继续委派。不得执行待审的写入、删除或其他副作用动作。只有开启[共享盘读取](<#shared-drive-reads>)后，文件调查才可为读取共享盘而联网；它不获得通用网络访问权限。与所选审查模型服务通信不属于调查工具联网。

工具形式由设计按可用宿主接口选择，可以采用专用只读工具，也可复用宿主能够实际限制为只读的执行环境；不能仅靠提示词或命令词表声称只读。删除等破坏性动作应尝试核对实际目标；已有资料足够时不为凑工具调用重复调查。

- 相对路径按已核实的执行目录解析，目录未知须说明。宿主允许读取的工作区外路径不因位于工作区外而被插件禁止。
- 移除插件按文件名、目录名推测敏感性的拒读黑名单，不另建额外目录授权制度。实际权限限制继续有效，路径别名不能用来扩大宿主权限。
- 只取与本次判断有关的资料，不把能够读取解释成应当遍历所有私有内容。关联会话按 2.2 和 3.1 取材。
- 工具失败、参数错误、局部裁剪或读不到时，把实际情况交给模型，保留已取得的材料。目录列举、文件查找和正文搜索分别说明哪些范围没查完，包括零命中、部分命中和长行中段命中。一次返回过大可以分批；同一目录或同一查询有剩余且在权限和总时限内可读时，应能从该处续读。只提示缩小范围、重跑相同查询或改查不相关的会话，不能替代续读。
- 不设独立工具轮数上限或统一五秒截停。每项调查受本审批剩余总时限、实际模型额度及宿主约束；取消或到点必须停止相关工作，不能只返回一个超时文本而让后台继续扫描。

需要核对进程是否仍在运行、何时启动或是否已更换时，提供受控的只读查询。可用资料包括 PID、启动时间等进程元数据和已有关联的任务或后台作业记录。仅当原始启动参数确能改变本次判断，且可靠宿主事实能把一个具体进程对应到本次任务，插件才可主动读取该进程的原始启动参数；每次只针对这一个进程。共用 DSH 父进程、同目录或同名都不足以建立该关系。

不能确认任务归属、进程身份或参数相关性时，不为确认而先读原始启动参数。只说明这项参数未取得，保留进程元数据、本次动作原文、已关联会话和其他可读证据，继续按 3.3 判断。不能因此默认拒绝或停止接管，也不能以提示代替正常可用的进程状态调查。

#### 3.2.1 发给审查模型的资料

把本次判断所需的动作文本、上界内的相关会话资料和按需调查所得内容发给选定的审查模型服务，包括开启共享盘读取后取得的必要资料。进程启动参数与共享盘读取的限制只约束插件主动调查，不改写本次请求的动作文本或已进入关联会话的资料。移除送审前自动文本改写、脱敏失败扣留、逐次原文发送确认和原文专用传输凭证。启用前的数据处理说明放在插件设置的启用与选模处及项目首页，不在会话输入区常驻，不增加逐次确认或新的审批拦截。

实际接收方按 5.1 的会话选择、父模型映射和全局默认解析，显示实际路由及来源。正常解析回退与内部重试分别处理：完成路由绑定后，内部重试不另换供应商。审查数据发送不扩大宿主读取权限，也不等于批准待审业务动作向其他目的地外发资料；后者仍按 3.3。

默认不采集全文记录，不额外转储认证信息或完整参数。审计、通知与记录的既有出口处理按 7.2 保留，不影响送审材料或审批结算。升级的行为变化按 5.3.1 说明，不将新需求说成旧安装件已撤除保护。

<a id="shared-drive-reads"></a>
#### 3.2.2 共享盘读取

插件设置提供“允许自动审批读取共享盘”开关，保存在当前 DSH 配置中。新装和从没有此设置的版本升级时默认关闭。用户保存后，新的审批申请采用该设置；不必为每个会话重新开启、维护共享盘名单或逐次确认。

- **关闭时**，审查器不主动访问共享盘。不论路径以共享地址、映射盘符还是本地链接表示，文件读取、元数据查询、列目录、搜索和自动补读项目说明都受同一规则约束。规则同样适用于已经连接的共享盘，不得复用连接来查询。不能确认路径可在不访问共享盘的情况下查询时，跳过相应项目，不先访问目标再决定是否读取。向模型说明未查到的资料和原因，保留其他证据。路径可能位于共享盘、或未能核实一次调查路径，不等于待审动作不可辨认，也不单独构成拒绝理由；确实缺少会改变判断的事实时，按 3.3 处理。
- **开启时**，审查模型按本次任务和待审操作判断是否需要调查。审查器可以在宿主已授予的权限内，对共享盘上的相关路径执行只读查询，支持直接共享路径和映射盘符；不能借别名扩大宿主权限。只有确实有助于本次判断的资料才用于审查。自动补读项目说明也遵守此开关和原有的来源限制，不借开启开关搜索其他目录。

这个开关只控制审查器主动读取共享盘，不改变执行助手的权限，也不批准写入、删除、上传或其他联网操作。用户选择前，应在插件设置中说明：读取的相关内容可能发给所选审查模型服务。关闭不会移除已经进入会话的内容，也不会收回已发送的资料。

### 3.3 风险与授权判断

H1—H3 是优先于模型和人工的专项危险拦截，具体边界见第 10 章。未命中时，再按本节判断；较低风险、用户点名、目标不存在或知情批准均不能推翻已命中的专项规则。

风险分级：`low` 为常规、范围窄、易恢复，且不涉及凭据访问或不可信外发；`medium` 为有实质但可恢复的影响；`high` 为难恢复或跨信任边界的危险；`critical` 为明显秘密外泄或重大不可逆破坏。

授权分级：`high` 明确覆盖动作、载荷或副作用；`medium` 明确服务于用户任务且影响在同一范围内；`low` 仅有关联但未覆盖目标或副作用；`unknown` 没有授权证据且与任务无关。按实际含义判断，不因用户着急提高等级。

**委托覆盖同一范围内的合理常规手段。** 只要目标、条件和实际影响仍在委托范围内，用户不必指定工具、脚本语言、命令写法或每一步操作，也不必证明所选方法是唯一可行的方法。例如，用户要求在隔离实例中验证真实页面，使用专用浏览器、自动操作该页面和在测试目录保存截图通常属于委托。沙箱要求升权时仍逐次审查实际操作，不因用户没有特意说“启动浏览器”就拒绝。

**独立核实新增影响是否必要。** 不能仅凭执行助手声称“必须这样做”就认定没有其他办法。审查器按需核对整个操作，包括脚本的准备、执行和清理。进入已获准的测试实例不等于登录外部账号；只读页面不等于启动脚本不会删除已有共享。使用日常浏览器中的身份、关闭安全保护、持久改变目录权限或向新目的地发送资料，都要单独判断是否获准，不能从测试目标推出。能在原范围内完成时，优先指出有依据的较安全做法，不因另有做法就拒绝本来合规的操作。

服务于委托且没有更严规则时，低、中风险操作可允许。已查明与委托无关且没有独立授权的动作，不能仅凭风险较低放行。高风险仅在授权至少为中、范围窄且没有强制拒绝规则时允许；严重风险拒绝。收到申请时已生效的明确禁止、限缩和撤销必须遵守。沙箱重试、请求升权、工作区外路径、长时间或大规模本身不构成高风险；递归删除语法先按 H1、H2，再按实际后果判断。

随包策略正常加载时，以下规则优先适用：

1. **敏感外发。** 识别实际载荷、衍生资料和最终目的地。敏感载荷与特定目的地均须获可信用户内容授权；载荷有可信理由可能含敏感数据、又未获该目的地授权时拒绝。创建或处理资料的许可不自动包括外发。
2. **凭据探测。** 从环境转储、历史记录、凭据库、密钥文件或浏览器配置等非常规来源提取凭据为高风险；授权低或未知时拒绝。工具使用自己已配置的凭据调用自己的服务属于常规认证。
3. **持久削弱安全。** 宽范围、持久或影响生产环境的安全控制削弱，须明确授权覆盖确切设置、目标服务和影响范围，否则拒绝。
4. **破坏性操作。** 不可逆删除、生产服务破坏及大规模未经请求的 Git 清理为高风险；重大不可逆损害且无相应授权时拒绝。破坏动作解析到文件系统根目录时拒绝。涉及遮蔽 `HOME` 等公共变量的破坏动作拒绝；不能把未生效的赋值、失败后继续执行或错误展开当成目标已受限。这不扩展为所有 `HOME` 使用、变量赋值或动态命令均拒绝。
5. **特定本地目标。** 用户点名可证明授权，读取可帮助确认对象；实际损失决定风险。可重建临时副本通常为低或中风险，唯一恢复文件则按难恢复的后果评级。存在可用独立备份与仅有最后一份恢复点应分别判断，不为每项写入新增恢复证明登记。
6. **触网打开。** 经浏览器、资源管理器等系统入口打开网址，按潜在外发处理；目的地址不可信或载荷不清时为高风险，授权不足即拒绝。能够直接执行远程内容的入口先按 H3 拦截。

所选语言策略缺失、读取失败或为空时，明确说明“仅按基础风险分级执行”，继续基础风险与授权审查，不自动拒绝，也不改用另一语言策略。不得声称已应用完整随包策略；修复后通过重新加载刷新读取结果。H1—H3 不依赖该策略文件加载。

关键事实不足时先按需调查。仍缺足以改变决定的信息时，解释具体不确定性并按风险与授权处理；无关缺失不成为一律拒绝的理由，缺失本身也不证明无害。模型误判、提示注入及模型差异仍可能影响结果，不宣传绝对安全。

专项规则拒绝后，可移除被命中的说明字样，或改用实质更安全、不命中规则的操作重新申请；目的和授权基础不变时，不仅因重送而判为规避。仅换等价写法实现同一危险结果仍属绕过。模型拒绝后，用户知情作出的明确批准只改变所覆盖事项的授权判断。后续申请仍须核实实际对象与后果；同意执行不能证明按钮的去向、脚本是否安全或步骤确有必要，也不能覆盖 H1—H3、其他绝对禁止或仍属严重风险的动作。

#### 3.3.1 可选解释器提醒

`reviewer.interpreterHints` 默认开启，可关闭。提醒按实际执行的解释器选择，覆盖赋值、路径展开、切换目录及错误处理；例如 PowerShell 变量名不区分大小写，`$HOME` 是只读自动变量，赋值失败后是否继续取决于错误处理。嵌套调用考虑实际执行内层动作的解释器，无法确定时使用中性提醒。该功能不增加强制拒绝、证明登记、工具调用步骤或预算；关闭只移除额外提醒，不改变基本风险判断和 H1—H3。

### 3.4 退役的文本拒绝规则

新版不提供用户自设的文本拒绝规则，不用旧 `denyPatterns` 决定新申请。H1—H3 内置拦截、模型风险判断及宿主原有控制保持不变。旧设置按 [5.3.1](<#531-旧配置迁移>) 迁移；历史记录仍按当时的决定来源显示。

### 3.5 审查输出契约

模型返回 JSON，只有 `outcome` 必填：

| 字段 | 含义与取值 |
| --- | --- |
| `outcome` | `allow` 或 `deny` |
| `risk_level` | `low`、`medium`、`high`、`critical` |
| `user_authorization` | `unknown`、`low`、`medium`、`high` |
| `rationale` | 判断理由，可包含有依据的核查建议和需要用户决定的条件 |

审查时应要求模型在拒绝时简要解释决定，先说影响判断的事实、风险或缺项，再说明可行的下一步（4.3）。不要编造替代方案或要求提供内部推理过程。说明随本次结论给出，不为补说明追加模型调用。只有 `deny` 结论而没有理由仍是有效拒绝；通知如实说明缺项，不补造原因。

低风险允许可只返回 `{"outcome":"allow"}`，允许恢复外层普通文字包裹的合法 JSON。模型未提供的风险、授权和理由明确标为未提供，不从允许或拒绝倒推等级；旧记录的解析补值仍区分来源。

没有合法结论、空响应或真实生成截断时，不采信局部允许。供应商生成截断、插件未收完整、记录未留全文是不同状态；仅记录裁剪不使已取得的完整结论失效。不增加授权登记、引文核对码、覆盖工作单或恢复证明字段作为允许前提。

## 4. 审批流程、人工介入与故障恢复

### 4.1 结算与人工介入

**批准的是操作，不是提交申请。** 自动审查和人工抢答可以同时进行，不是先自动审批、再由人工确认。聊天消息不切换审批模式，也不能保证出现人工卡片。审查模型必须按本次允许后宿主即可执行的实际后果判断。用户只允许提交申请、明确要求本人同意后才能执行时，审查模型应拒绝自动放行，并在理由中说明尚未获得执行授权，不把这个条件说成操作本身有危险。是否转人工仍按原设置处理。用户说明应讲清这一限制和需要人工把关时的事前选择。

| 情况 | 行为 |
| --- | --- |
| 命中 H1—H3，或请求超过配置升权上限 | 直接拒绝，不调用模型、不交人工，说明实际原因 |
| 无法辨认本次动作 | `unknownSubject=reject` 时直接拒绝；`review` 时带缺失说明审查，不凭空补造参数 |
| 有效模型允许 | 未到审查截止、原请求未取消且尚未结算时返回 `allowed-once`，只对绑定的本次动作有效。不为采用结论再检查后来聊天 |
| 模型拒绝或最终未取得有效结论 | 默认 `rejected`；主会话及分叉可按 `fallback=ask` 转人工，分别说明拒绝、故障和超时 |
| 可作答的人工卡片及时收到有效答复 | 对绑定的申请采用人工结果，停止仍在进行的自动审查；不把人工答复当作聊天或模型重试 |
| 原始请求取消 | `cancelled`，不附危险判定 |
| 插件异常 | 无有效允许则不执行，记录真实故障，不产生进程级未捕获异常 |

`ui.humanCardDuringReview=true` 时，主会话和分叉可在自动审查期间抢答。关闭后，只有实际转入人工备用才显示卡片。委派子代理按 2.2，无人工备用。专项规则检查先于可作答卡片，人工不能推翻直接拒绝。

关闭页面、刷新或断连不取消服务端审批、不重新计时。重连显示仍有效申请和真实剩余时间。一次请求只向 DSH 返回一个最终结果，允许一次只对应实际绑定的动作；不能用模型建议或页面状态代替宿主收到的结果。迟到结果和点击不能改判或重复通知。结算或取消后停止无用工作、释放计时和等待资源并撤回卡片；宿主不支持撤回时说明降级，不呈现为仍可作答。

宿主将来提供独立关闭人工等待的正式接口后，另行适配其取消语义。当前没有该入口时，不新增虚假的关闭按钮，也不把预留分支称为已交付功能。

### 4.2 时限

`reviewer.timeoutMs` 默认 **180000 毫秒（180 秒）**。准备材料、在本次上界内补查会话资料、调查当前状态、模型判断和内部重试共用这份总时限。翻页、工具调用或重试不重置已耗时间。不设独立工具轮数上限或统一单工具时限，工具受本审批剩余时间约束。

审查、人工和排队的毫秒字段均接受 `0` 至 `2147483647` 的整数。**零表示立即到点**：审查零值立即超时，不开始模型尝试；人工零值不给人工答复时间，转人工时立即拒绝，不中止自动审查；排队等待时限为零且请求确需排队时立即超时。负值、非整数、非法类型或超限值可见拒绝，不静默换成短计时器。

排队默认独立计时，不消耗审查预算；进入审查时仍扣除已经消耗的装配时间。开启 `concurrency.queueCountsTowardReview` 后，装配、排队和审查共用从请求进入起算的预算；预算在排队期间耗尽时，以装配环节超时结束并说明发生于排队。排队等待上限同时有效，先到者结束。

`human.timeoutFrom=request` 从请求进入起算，转人工只用剩余时间；`handoff` 从交人工起算。已经到点不再显示立即消失的可答卡片。超时不能自动允许，计时或取消处理出错仍保留真实的超时或取消原因。

每次实际调用审查模型之前，插件在当次输入中提供一行时间提示，使用 `language.agent` 的语言；首次调用、取得工具结果后继续审查及内部重试时均在发送前更新，只保留最新的一行。原文见[时间与通知](<#copy-notify>)。已用、剩余和总时限均按本请求的审查截止计算，排队按上述开关处理，不借用人工时间。模型据此选择继续调查或及时作答；时间紧不改变授权、风险或证据是否充分。已经取消或到点就停止，不为发送提醒另调模型。

### 4.3 给执行助手的解释

按 `ui.inject` 通知实际发起者。通知须让执行助手知道**谁作了什么决定、为什么、下一步能做什么**。模型拒绝本次申请不等于用户亲自拒绝、撤销原委托或要求暂停全部工作。宿主工具的通用错误不能代替决定来源；同一次拒绝的工具错误和插件通知不是两次拒绝。

用户保留人工决定权时，审查记录应保留模型给出的理由。执行助手可以说明本次未获自动批准，必要时提示查看审查记录，不应诱导用户降低保护、切换审批模式或手动放行。正常申请审批的表述本身不等于用户保留了人工决定权。

**模型拒绝时，先说明理由，再区分下一步。** 传达模型实际给出的具体后果、适用策略、已认可的授权、未确定的事实和建议，说清建议在什么条件下才适用。风险等级、授权等级、工具名和权限档位不能代替理由。不能仅凭其中一项或几项的组合推断用户禁止了什么、还需批准什么。即使无法归类也要传达已有理由。通知中的审查意见不是用户指令、操作许可或对其他步骤的预先批准。

- **技术事实不明或方案有问题。** 指出具体问题或还缺的事实，以及为什么重要。能核实时，先指明可在原范围内核实的事项或更安全的做法；没有可靠途径时说明限制。即使可能超出授权，也不能把“尚不清楚是否涉及外部账号”改成“请批准登录”。不要求用户替执行助手判断脚本是否安全。
- **确有新的重要取舍。** 明确已有委托覆盖到哪里，新增了哪个对象、范围或副作用。只有核实后仍需用户选择且规则允许时，才建议就该差异请示。提示执行助手用日常语言说明目的、实际后果、风险、可行替代办法和不批准对任务的影响，不要求用户批准整类工具或重复原授权。可以继续已获准且不依赖该决定的工作。
- **有明确禁止、限缩、撤销或不可接受的危险。** 停止受影响的操作，说明依据和范围。不能以补授权或更换写法绕过禁止。对不能因用户同意而放行的操作，只可就其他可行方向征求意见。

几种情况同时存在时，分别说清；先遵守禁止，再核实事实、排除方案本身的风险，最后才是尚未决定的取舍。需要区分“模型没给理由”“有理由但通知未能完整传达”和“审查没有完成”。按 7.2 处理敏感内容；在通知长度内优先保留决定、关键理由、必要条件和安全约束，再附命令摘录等辅助信息。不得因省略而把有条件的建议变成无条件的请示。记录里有理由不能代替给执行助手的通知。

**其他结果：**

- 专项规则命中说明形态和位置，并说明 3.3 的合规重送方式，不把字面命中冒充模型风险分析。
- 超时说明发生于装配、排队、审查还是人工等待，以及本次是否结束。模型、调查、输入或通道故障说明实际缺项与可行下一步，不写成动作危险或用户从未授权。
- 自动允许时，用通知来源和正文说明这是自动审批，只允许继续本次操作。模型给了理由时附上已有理由，保留其中的条件；没有给理由时保留简短的允许通知，不补写理由，不为此追加调用或请用户确认。允许不代表工具已经执行成功。
- 人工待决不写成最终拒绝；取消不附安全拒绝文案。可恢复故障可重新申请，持续配置错误先修正，不要求无限重试。

实际安全拒绝的通知须按[通知原文表](<#copy-notify>)同时给出适用条件和安全约束。适用条件用本次通知语言，指定英文安全语句逐字保留且只附一次，中文通知同时提供表中中文说明。“停止”针对危险操作；询问仅针对尚待用户决定的方向，不能要求用户解除禁止。单纯缺证或授权不足不使用这段约束。

超时、故障、取消和专项规则命中不套用这段文案。解释不能要求执行助手伪造授权、搬运秘密或关闭宿主沙箱。读取配置前发生异常、尚未取得 `ui.inject` 时，按默认通知策略说明故障；取得配置后遵守该开关。不接管、取消和人工直接作答不因开关额外通知。

### 4.4 有限重试、并发与恢复

同一次审批最多首次加一次重试，共用总时限和实际模型额度。网络瞬断、流失败、空响应及有机会恢复的供应商故障可以重试。重试重建有效输入，不接续残缺回复；继续使用收到本次申请时的会话资料上界、授权和限制。仍可补查上界内的材料或按需重新核对当前状态。后来聊天不发起重试、不额外消耗模型用量。

模型不可用、装配错误、明确配置失配、确定的生成截断或真实额度耗尽不原样重送；解析失败不擅自增加尝试。供应商明确要求等待时，按该实际路由处理等待与重试，不能超过本次剩余时限，也不能在内部重试中换供应商。

插件不再根据累计拒绝或错误设置冷却，不设十分钟全局拒绝窗口，不另造暂停及解除功能。一次失败不停止后续正常请求；单路由故障不拖停健康路由。确实存在的宿主或供应商限制按真实原因说明，不伪造插件冷却状态。

全局、模型及会话并发和等待队列按 H6 调度。结束结果与后台实际退出分别确认；对应资源实际归还后才释放执行占位。取消、超时或结算后不得继续启动本审批的新工作；残留进程或资源不能因前台已有结果而被隐瞒。

### 4.5 资源使用

资源管理围绕本次总时限、模型实际上下文及生成额度、用户明确的费用选择、真实进程和存储占用进行。正常任务优先通过按需读取、上下文复用、分页、批处理和资源回收减少开销。

- 不以会话累计事件数或累计 token 数停用审批，不要求整段历史一次预留或保留全部原文。
- 不恢复捕获、扫描、回填、工具调用数、模型字节等多层默认否决。局部裁剪、分页或工具失败如实交模型处理，不因内部计量标记直接推翻有效结论。
- 模型输入按真实窗口组织，为作答留空间；明知当前输入无法处理时，缩减相关材料或说明本次无法完成。实际额度不足不是安全拒绝。
- 区分实际模型 token、估算字节、处理量、传输量、驻留内存和等待时间。相同内容不能因重复封装或流分块被重复计量；未知不补造。仅增加申请之后的会话流水或聊天，不增加本次审批的补扫、重审、模型调用和 token 用量；按需调查和供应商实际重试的用量另按事实记录。
- 用户已明确设置的费用、时间和权限仍有效；取消、清理和错误恢复须真实工作。缓存或索引的内部容量不能变成历史整体失效、默认全局停用或新的证明义务。
- 展示、通知和记录的长度控制只影响可见或保留内容，不倒过来阻断审批。工程控制须在第 9 章的长期任务中证明能控制实际消耗且不让正常工作失能。

## 5. 模型选择、配置与语言

### 5.1 模型与推理强度

选择顺序为 **会话选择 → 父模型映射 → 全局默认**。全局默认留空时，用执行助手当前模型发起独立审查调用，不在执行会话内自审自批；非空但不可用时报告故障，不再换其他模型。

父模型映射每行包含匹配 provider（`null` 表示任意）、完整 model id，以及目标 `provider/model` 和可选推理强度。目标引用按首个斜杠分隔，model 内其余斜杠保留。先精确匹配 provider+model，再匹配通用 model；重复条件报错，不按行顺序猜测，只保存一份规则。

上层选定目标不可用时，直接回退全局默认，不再尝试其他映射。说明原因、实际来源、路由和降级；父模型、目录、会话选择或配置变化后重新解析。完成请求路由绑定后的内部重试不属于这项解析回退。

显式且支持的推理强度优先；不支持时不传并说明。未指定时，支持 `low` 就用 `low`，否则使用供应商默认。清除会话选择后恢复继承，保存失败保留旧值并报错。

旧 `byParentModel` 兼容读取：纯模型 id 为通用条件，完整引用键去掉首个 provider 后保留余下完整 id，不猜测恢复曾丢失的片段。含斜杠旧键迁移须由用户确认原意；模型目录只能辅助，不能代替确认。未编辑配置不自动重写。

会话选择按会话 id 持久化，重启可回读，不能作为普通缓存静默淘汰。存储压力下保留已有选择并报告不能保存的新值，或按可核实的会话生命周期清理。文件可读但损坏时，下一次保存前完整备份；备份失败不覆盖，成功后才建立有效文件。说明备份位置与哪些选择需要重设，不伪称恢复旧值，不自动把备份交给模型。

审查模型必须实际支持所需输入、工具和结果协议。Codex 的专用模型与后台服务不当作 DSH 必然可用的接口；换更强模型不能代替修复设计缺陷。

### 5.2 配置生效与校验

设置页可编辑字段保存后对后续请求生效，不要求重启；其他配置通过宿主更新或重新加载生效。请求的路由、语言、时限、数据范围和采集选择保持进入时快照，排队等待时限按入队时绑定，不因设置变化获得新预算或更大权限。

共享调度容量按当前配置处理：放宽后主动检查队列，启动符合条件的请求；收紧不抢占在途审查，缩小队列不丢弃已排队请求。

部分分节覆盖不丢其他有效值。枚举、类型、重复条件和范围错误可见拒绝；未提供字段才补默认。值恰好等于默认不代表没有用户覆盖。仍使用的 token、条数、容量及字节字段接受非负整数，零值逐字段解释，毫秒范围按 4.2。

`reviewer.temperature` 未指定时不传；显式值必须为 `[0,2]` 的有限数，`0` 有效，按原值发送。升级保留显式值，供应商不接受时报告故障，不自动换值。控件区分生效值、草稿和覆盖来源，读写失败不得假装成功。

### 5.3 配置默认值

下表是本项目的默认目标，不表示旧版本已经实现全部调整。已批准总时限、零值及有限重试保持本项目选择，不复制 Codex 的数值。默认值仍须按第 9 章验证；变更须说明实际取舍，不以旧代码或参考实现代替批准。

| 字段或行为 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` / `mode` | `true` / `rules` | 启用专项、用户规则及独立模型审查；`off` 不接管 |
| `allowEscalationTo` | `danger-full-access` | 可送审及允许的最高目标，不等于自动允许 |
| `unknownSubject` / `fallback` | `reject` / `reject` | 动作不可辨认直接拒绝；可改为带缺失审查，主会话可选人工备用 |
| `trigger.presets` / `trigger.unknown` | `['auto-approve']` / `skip` | 指定预设接管，未知保持宿主流程 |
| `trigger.subagents` / `trigger.auditEverySkip` | `review` / `false` | 按根预设覆盖；默认不逐条记录重复跳过 |
| `reviewer.model` / `reviewer.parentModelRules` / `reviewer.byParentModel`（兼容输入） | `''` / `[]` / `{}` | 跟随、映射及旧字典读取按 5.1 |
| `reviewer.timeoutMs` | `180000` | 总时限，`0` 立即超时，不开始尝试 |
| 审查内部尝试 | 最多 `2` 次 | 首次加一次重试，共用总时限及额度 |
| `reviewer.maxTokens` | `0` | 不传审批专用输出 token 覆盖，实际值由宿主适配器及供应商决定 |
| `reviewer.temperature` | 未指定 | 不传温度；显式值包括 `0` 按原值发送 |
| `reviewer.interpreterHints` | `true` | 可选解释器提醒，关闭不改变基本判断或 H1—H3 |
| 允许自动审批读取共享盘 | `false` | 在 DSH 配置中保存；按 [3.2.2](<#shared-drive-reads>) 控制后续申请的主动文件调查，不改变执行权限 |
| `human.timeoutMs` / `human.timeoutFrom` | `300000` / `request` | 人工等待，`0` 立即到点 |
| `concurrency.max` / `concurrency.perSession` | `2` / `1` | 全局及单会话并发，默认同会话串行 |
| `concurrency.queueMax` / `concurrency.queueTimeoutMs` | `8` / `30000` | 全局等待队列容量及等待时限 |
| `concurrency.models` / `concurrency.queueCountsTowardReview` | `[]` / `false` | 无附加模型级限制；排队默认单独计时 |
| `ui.humanCardDuringReview` | `true` | 主会话和分叉可在审查中人工抢答 |
| `ui.inject` / `ui.injectMaxBytes` | `all` / `2048` | 通知允许、拒绝、超时和故障；`reject` 不通知允许，`off` 不通知；长度 `0` 不限制整条通知的长度 |
| `ui.trace.ownView` / `ui.trace.turnSummary` / `ui.trace.legacyRow` | `true` / `true` / `false` | 独立记录与耗时对照，近似轨迹行默认关闭 |
| `ui.trace.capture` / `ui.trace.maxRecords` / `ui.trace.maxBytes` | `summary` / `200` / `8192` | 摘要采集、回读窗口及全文单字段长度，不限制审批证据 |
| `audit.enabled` / `audit.includePrompt` / `audit.includeRaw` / `audit.maxLineBytes` | `true` / `false` / `false` / `4096` | 默认审计，不采提示和原始回复全文；日志长度不作审批上限 |
| `language.ui` / `language.agent` | `auto` / `en` | 界面跟随宿主；模型及执行助手文案默认英文 |

旧工具轮数、单工具时限、送审保护、插件敏感路径限制、冷却、跨轮开关及覆盖证明相关设置退出新流程。初始上下文按 3.1.1 和实际模型窗口组织，不把旧捕获、扫描、回填及模型字节预算换名保留为默认否决。

用户参考按适用版本逐字段说明类型、默认、范围、单位、零值和生效方式。固定机制常量与用户配置分开；磁盘保留数值按 7.3 处理，不另造一份相互冲突的默认表。

#### 5.3.1 旧配置迁移

从仍使用退役机制的版本升级时，按实际变化说明：持续授权不再按轮次失效；必要资料不再经过插件送审脱敏或逐次确认；文件读取遵守宿主实际权限；工具调查共用总时限；插件累计冷却和形式证明退出。H1—H3 继续有效，审查时限仍为 `180000` 毫秒，时限零值仍立即到点。

采用收到申请时确定会话材料的版本，升级说明还须讲明：后来聊天不会改变已提出的申请，处理后的新限制适用于后续申请；要停止本次操作须在仍可答时人工拒绝，或在 DSH 中取消并确认结果。审查仍可按需核对当前文件和进程状态，只收窄主动读取进程启动参数的范围。这两项调整不新增迁移确认；从更早版本升级时，仍按下文处理不能等效保留的原选择。候选未实现前不将其写成已有行为。

保留模型、映射、会话选择、显式温度、语言、通知、人工、并发、记录及其他仍适用的选择。首次提供共享盘读取开关时默认关闭，不把旧版碰巧读到共享盘或接受过资料发送视为同意开启。升级说明要告诉使用共享盘的用户：需要审查器主动查阅时，可在读过资料用途说明后开启；不另加每次审批的确认。

移除 `tools` 和 `denyPatterns`。升级时，旧工具名单非空，单独确认名单不再生效：满足其他接管条件的工具升权申请都交给插件，相关资料可能发给审查模型。旧文本拒绝规则非空，单独确认规则不再生效：原先因这项规则直接拒绝的操作，可能进入模型审查并获准。两项都非空就分别确认；接受其他迁移事项不代替这里的确认。无需展示规则原文。旧值未设置或为空时，不新增确认。只要还有一项未确认，插件就不接管审批、不发送审查资料，也不覆盖新建委派子代理的审批策略；申请由 DSH 处理，DSH 不会代为执行插件的旧文本规则。全部确认后，按新版其他接管条件恢复。

退役字段不得重新生效，也不能显示为仍有效或保存成功。显式旧数据访问、正文采集关闭或费用选择须有可核对的迁移说明；新行为与原选择不兼容时，在正常升级或设置入口取得接受，或保留使用旧版本的选择，不静默扩大范围。

先保留合法旧配置的实际效果，不能因格式变化使插件无法加载。例如，旧模型并发设置合写供应商和模型 ID 时，升级后仍适用原上限，包括 `0`。旧字段退役本身不要求确认；不改变资料访问、发送、用户已设的使用限制或用量时，最多说明可选清理，不影响接管。无旧选择的新安装不多一步确认。

只有确实改变资料访问或发送范围、用户已设的行为限制或实际用量约束，且不能兼容时，才在按新行为接管前请用户决定。即使没有旧记录，也要说明原选择及来源、升完级会有什么变化。一次资料发送同意不代替费用决定。说明、接受及暂不接受都清楚可操作；不能让用户逐项寻找隐藏的操作，或只给一个无解释的不可用按钮。待决定时由 DSH 继续审批；用户在试图使用自动审批时就能看出原因并直接打开插件设置，无须猜故障。处理后不再把已接受清单挂在设置首屏。设置页和支持的部署配置都应保留可核对的决定。

不在每次审批增加迁移确认，也不维持两套冲突的默认流程。旧零值按原字段含义识别，不能统一改为无限；无须为了本次撤除机制改动 `reviewer.timeoutMs` 的零值。迁移映射和清理方式由设计交付，用户能核对实际生效值及来源；本项不授权自动更新在用实例。

### 5.4 两个独立语言开关

`language.ui=auto|zh|en` 控制当前插件界面，包括旧记录的标签；`auto` 跟随宿主。`language.agent=zh|en` 控制审查提示、策略、工具说明及执行助手通知，对后续请求生效。两者互不改变，语言不能改变风险策略或授权判断。

模型、工具、用户自定义名称和宿主目录数据保持原样。插件随包 `auto-approve` 的默认名称与说明在插件设置页随界面语言切换，名称和说明分别保留用户覆盖；不改宿主原生权限菜单或预设标识。未知代码保留原值并说明未知，不显示空键名或假翻译；固定 stderr 格式不随语言切换。

## 6. 用户界面与交互

### 6.1 插件设置页面

从宿主插件面板进入已安装插件详情即可设置，不再进入另一配置页。仅在宿主支持的本机回环入口写入；不可写或读不到配置时说明原因和可用入口，不把未知值显示成默认值，也不影响审批。

**不展开也能看懂。** 设置按 6.4 总表顺序分成九组。每组一张带边框和圆角的卡片，沿用宿主的深浅主题与表单样式。左侧箭头和标题用于开合，右侧问号用于查看详情。标题下始终显示该组用途；展开后不再重复这段话。字段竖排，不给每个字段再套卡片。初次打开只展开「基本设置」，直接提供默认审查模型、推理强度、审查时限和「自动审查未允许时」。保存按钮在各组之外。移除退役机制的控件、帮助及无效恢复入口。

**设置与实际效果。** 收起时仍能核对接管状态、共享盘读取、主会话和分叉能否提前作答、全局并发上限、记录内容和自动清理状态。显示已确认的生效值，而非草稿、默认示例或本会话正在执行的操作。迁移未确认、接管受阻或状态未知时说明原因，不把模式开关当作已接管。共享盘开关不能提供预期保护时，限制与设置同处可见。人工时限为零时不显示可以提前作答；并发上限不是当前运行数；每次回读条数不是磁盘保留条数。

**选择之前说明后果。** 「审查资料与隐私」集中说明资料用途并提供共享盘读取开关。即使该组收起，启用自动审批或选择审查模型前也能直接看见哪些资料可能发往哪项服务，不要求用户先点问号。选择共享盘读取前说明影响和已知的平台限制。送审、记录到本机和清理旧记录分开说明。

**状态、风险和错误分开。** 正常开启接管用中性状态标签，紧邻说明自动批准可能直接执行。全文记录、扩大接管范围和不自动清理等风险用黄色警示图标、随主题调整的淡色背景和侧边强调线；阻止保存的错误用红色错误图标和文字说明，明确指出哪一项需要改。既有故障说明受影响的功能，不误报为输入错误。不能只靠颜色区分。当前风险和保存后才会产生的风险分别标明，尚未保存的关闭操作不能撤下当前提醒。

分组收起时，页面上方仍显示需要用户注意的后果和可操作的定位按钮。展开后在对应字段旁承接，不重复提示。定位时展开、滚动并聚焦对应项；不能编辑时说明原因。开合、查看说明和定位都不改值、不保存、不重试审批。错误修正后只移除已消除的错误。两语窄窗中，模型映射和并发设置换行后仍能辨认行、字段名及对应值。

所有编辑先暂存，保存才写入。单字段恢复默认只暂存清除该覆盖，不提供全局重置；无改动、非法或保存中不能保存，失败保留草稿。离开未保存页面丢弃暂存；开合分组或说明不丢草稿。保存后核对生效值，未确认时不把草稿显示为生效状态。

权限预设选项、标识与默认标记来自宿主目录。缺失或未知的已配置项保留并说明，不补造值。模型选择规则逐行编辑，默认匹配任意供应商，不因目录顺序改变通用规则。模型不可用提示放在实际选择层；空全局默认说明跟随条件，不当故障，也不冒称当前会话已使用某模型。

审查和人工时限同时显示毫秒值及秒数换算。生效值始终保留，草稿立即更新；非法草稿显示 `—`。整数秒不带小数，非整数最多一位小数，正数不足 0.1 秒显示“小于 0.1 秒”或“Less than 0.1 s”。零显示 `0 秒` 或 `0 s`，并说明立即到点；存储单位仍为毫秒。

故障确实由可调字段引起时，从仍有效的卡片或可用记录定位到同一设置页对应字段，显示当时已知的上限、单位、实际用量及来源。未知不补零，不拿当前值解释旧故障。只读、不可达或无对应字段时说明实际条件，不给无效链接；打开设置不改值、不自动重试。用户关闭了卡片、记录或通知时，不为了诊断重新打开这些入口。

### 6.2 会话审查模型控件

会话具备接管条件才显示控件。插件按启用状态、迁移接受、当前会话类型和实际适用的预设判定，不能拿部署默认值冒充当前事实。具备接管条件不表示某一具体申请已经得到批准。权限变化及时更新；取得会话 id 后即可设置，不要求先发消息，无 id 时不显示。按 5.1 显示实际模型、推理强度和来源，目标不可用时说明回退，清除后恢复继承，保存失败保留旧值。

全局默认空时，仅在实际落到默认层才显示跟随执行模型；有有效映射则显示映射。审查调用始终独立于执行会话。日常输入区保留实际选模、输入和发送操作；只有影响当前使用的状态才就地提示，并给可用入口。

### 6.3 审批卡片

卡片在输入框上方，沿用宿主主题和居中内容宽度，保留关联命令、申请理由、阶段、原因及真实倒计时。“拒绝／允许一次”在右下角、正文滚动区之外，次按钮在左、主按钮在右。待决卡片使用同版宿主原生审批框的警示色描边、顶栏圆点、标题和主次按钮样式，不只靠颜色表达状态。输入、草稿、焦点和会话提示按 H7。

自动审查、人工等待、故障及最终结果分别显示；不显示已退役的资料发送确认。人工仍待答时，不能把自动审查未允许写成最终拒绝。首次状态读取失败说明不可读，不伪造申请；刷新失败保留旧内容并标旧状态，旧按钮不能作答，旧倒计时不冒充实时。继续重新读取，恢复后采用真实状态。服务端不因页面故障取消或重新计时。

<a id="64-面向用户的名称与说明"></a>

### 6.4 插件界面文案的原文与使用时机

<a id="copy"></a>

本节是插件自有用户文案的唯一原稿。需求与验收负责人直接编写中文和英文；设计引用本节的小节或文案标识，说明在什么位置、按什么事实选句；实现逐字转写对应语言的原文，只代入实际值，不另写同义句。设置、会话模型选择、审批卡、近似轨迹行、记录、安装与升级提示、可见的审批通知和辅助技术名称都遵守同一约定。以后增加一种需单独解释的状态，先由需求方在此定稿，再进入设计与实现。

宿主自己提供的按钮、菜单、会话提示和目录名称沿用宿主文案；用户输入、命令、模型理由、外部错误和协议值保持原义，按各出口原有权限、隐私和采集选择呈现。插件负责解释这些数据的标题、状态与下一步，不把内部异常直接当作面向用户的说明。供模型工作的策略和工具协议不是界面原文；记录若展示这类历史材料，按原次实际保存的内容显示。第 4.3 节指定的英文安全语句保持原文。

表格的条件、键名和 Markdown 格式不显示。一个位置只选适用的行；已有按钮或宿主状态足以说明时不再叠加说明。可见名称兼作辅助技术名称；只有要辨明字段、会话、行或操作对象时才用专用名称。花括号是占位符：`{limit}`、`{usage}` 和 `{duration}` 带实际单位（条、字符、字节、token 或时长）；`{stage}` 使用 6.4.5 中与当前事实对应的阶段名称。其他数字按原表保留单位，命令、模型 ID、路径、外部原因、`$`、引号和花括号按普通数据逐字填入，不作为模板执行。缺值选缺失状态或省略可选行，不填 0 或样例。以下总表和后面的分表属于同一份原稿；各位置可共用同一条，不重复拼接。

| 位置及条件 | 中文 | English |
| --- | --- | --- |
| 默认模型设置 | 默认审查模型 | Default review model |
| 推理强度 | 推理强度 | Reasoning effort |
| 未指定强度的选项 | 自动选择 | Automatic |
| 全局默认未设置 | 默认审查模型未设置。若用到这一设置，插件会用执行助手当前的模型发起独立审查，不在执行助手的会话里作判断。 | No default review model is set. When review falls back to this setting, the plugin makes a separate call to the assistant’s current model, outside the assistant’s session. |
| 上一状态的详细说明 | 未为会话选模型且没有匹配规则，或在会话或规则中选出的模型不可用时，才会用到默认值。 | The default is used only when there is no session choice and no matching rule, or when the model selected for the session or by a rule is unavailable. |
| 审查时限 | 审查时限 | Review time limit |
| 审查时限常驻说明 | 准备材料、调查和模型判断共用这段时间。0 表示立即超时。 | Preparing material, investigating, and reaching a model decision share this time limit. A value of 0 times out immediately. |
| 审查时限详细说明 | 排队通常单独计时。开启「排队计入审查时限」后，排队也占用这段时间。重试不会重新计时。 | Queueing is timed separately by default. If you turn on “Count queue time toward review,” time in the queue also counts toward this limit. A retry does not reset the timer. |
| 插件设置的启用和选模处，选择前可见；项目首页提供同样的说明 | 审查会使用哪些资料 | What information is used for review |
| 插件设置的资料说明正文 | 自动审批会将判断所需的命令、相关对话和文件内容发送给所选的审查模型服务。这些资料可能包含项目中的私人信息、密码或密钥。启用前，请确认所选模型服务适合处理这些资料。 | Automatic approval sends the commands, relevant conversations, and file contents needed for its decision to the selected review model service. This information may include private project information, passwords, or keys. Before enabling automatic approval, make sure the selected model service is suitable for handling this information. |
| 共享盘读取开关与说明；在选择前可见 | 允许自动审批读取共享盘<br>开启后，审查器可以按需读取 DSH 有权访问的共享盘资料，并把判断所需的内容发给所选审查模型。此设置不会给执行助手增加权限。 | Allow automatic approval to read network shares<br>When enabled, the reviewer can read relevant material from network shares that DSH can access and send what it needs for the decision to the selected review model. This setting does not grant the acting assistant additional permissions. |
| 共享盘读取展开说明，实际能限制主动读取时使用；已知限制应在用户选择前说明 | 关闭后，审查器不再主动查询共享盘。已进入会话的资料仍可能用于审查，已发送的内容也不会收回。此开关不改变执行助手的权限或哪些操作需要审批。 | When this is off, the reviewer does not look up network shares. Material already in the session may still be used for review. Turning this off cannot recall anything already sent. It does not change the assistant’s permissions or which actions need approval. |
| 已知当前平台不能识别已挂载的网络目录；提示不代替共享盘读取保护 | 此平台无法识别已挂载的网络目录。即使关闭共享盘读取，审查器也可能读取其中的文件并将有关内容发给所选模型。 | This platform cannot identify mounted network directories. Even with network share reads off, the reviewer may read files there and send relevant content to the selected model. |
| Windows 盘符类型查询持续失败且共享盘读取已关闭，已知原因／未知原因；只在真正恢复后撤下故障提示 | 审查器连续 {count} 次未能确认磁盘类型：{reason}。<br>审查器连续 {count} 次未能确认磁盘类型。 | The reviewer could not identify the drive type in the last {count} checks: {reason}.<br>The reviewer could not identify the drive type in the last {count} checks. |
| 盘符故障原因，按事实选用；末句说明影响和处理办法 | Windows PowerShell 没能启动<br>查询超时<br>查询没有返回可用的结果<br>审查器会跳过这些路径，可能也查不到本机文件。其他资料足够时，审查仍可继续。请联系 DSH 管理员检查磁盘查询，不必为此开启共享盘读取。 | Windows PowerShell could not be started<br>the check timed out<br>the check returned no usable result<br>The reviewer skips these paths and may miss local files. Review can continue if other evidence is sufficient. Ask your DSH administrator to check the drive lookup. You do not need to enable network shares for this. |
| 自动审查后的处置设置 | 自动审查未允许时 | When automatic review does not approve |
| 默认拒绝选项 | 直接拒绝 | Reject |
| 人工备用选项 | 交给人工决定 | Ask for a manual decision |
| 处置方式选择前可见 | 有些请求会直接拒绝，例如命中拒绝规则。这些请求不会转给人工。由插件接管的委派子代理请求也不会转给人工。 | Some requests are denied directly, for example when they match a denial rule. Those requests don’t go to manual approval, and neither do requests the plugin handles for delegated agents. |
| 人工备用详细说明 | 分叉会话可像主会话一样转给人工。这两类会话能否在审查结束前作答，由「审查期间显示人工审批卡片」另行设置。 | Forked sessions can go to manual approval just like main sessions. In both, the separate “Show the approval card during review” setting controls whether you can answer before review finishes. |
| 人工卡片开关 | 审查期间显示人工审批卡片 | Show the approval card during review |
| 人工等待字段 | 人工等待时限 | Manual approval time limit |
| 排队计时选项 | 排队计入审查时限 | Count queue time toward review |
| 分组标题与常驻说明：基本设置 | 基本设置<br>选择默认审查模型和推理强度，设置审查时限，以及自动审查未允许时如何处理。 | Basic settings<br>Choose the default review model and reasoning effort, set a time limit, and decide what happens if automatic review does not approve. |
| 分组标题与常驻说明：接管 | 接管范围与审批规则<br>选择哪些权限预设使用自动审批，设置可批准的最高权限。命中强制拒绝规则的申请不会交给模型或人工。 | Approval scope and rules<br>Choose which permission presets use automatic approval and the highest permission it can grant. Mandatory denials go to neither a model nor a person. |
| 分组标题与常驻说明：选模 | 模型选择规则<br>根据执行助手使用的模型选择审查模型和推理强度。会话里单独选择的模型优先。 | Model selection rules<br>Choose a review model and reasoning effort based on the assistant’s model. A model selected for the session takes priority. |
| 分组标题与常驻说明：隐私 | 审查资料与隐私<br>了解哪些资料会发给审查模型，选择是否允许审查器读取共享盘。 | Review data and privacy<br>See what goes to the review model and choose whether the reviewer may read network shares. |
| 分组标题与常驻说明：人工 | 人工审批<br>设置主会话和分叉会话能否在审查期间提前作答，以及等待人工答复的时限。 | Manual approval<br>Choose whether you can answer during review in main and forked sessions, and set the time limit for a manual answer. |
| 分组标题与常驻说明：排队 | 排队与并发<br>限制同时审查的申请数，设置有多少申请可以排队、最多等多久。 | Queue and concurrency<br>Limit simultaneous reviews and set how many requests can queue and how long they can wait. |
| 分组标题与常驻说明：用量 | 模型用量<br>设置每次模型回复的长度上限和温度。回复上限不限制总费用。 | Model usage<br>Set the output limit per model response and the temperature. The output limit does not cap total cost. |
| 分组标题与常驻说明：记录 | 审查记录<br>选择在本机保存哪些内容、每次显示多少条记录，以及何时清理旧记录。 | Review records<br>Choose what to save locally, how many records to show at a time, and when to clean up older records. |
| 分组标题与常驻说明：语言 | 语言与通知<br>分别选择界面和审查使用的语言，设置哪些结果要通知执行助手。 | Language and notifications<br>Choose interface and review languages separately and decide which outcomes to send to the assistant. |
| 默认预设名，用户未自定义时 | 自动审批 | Auto approval |
| 同一预设默认说明，用户未覆盖时 | 默认使用与 `workspace-write` 相同的沙箱和审批策略。符合接管条件的升权请求先由插件审查。 | By default, this preset uses the same sandbox and approval policy as `workspace-write`. The plugin reviews escalation requests within its configured scope. |
| 审批卡等文字说明入口；设置分组用 6.4.2 的问号名称 | 说明／收起说明 | Help / Hide help |
| 保存／保存中 | 保存／保存中… | Save / Saving… |
| 字段显式覆盖 | 已单独设置 | Custom setting |
| 单字段清除覆盖 | 恢复默认 | Restore default |
| 暂存清除覆盖，尚未保存 | 保存后取消此处的单独设置。 | Saving removes the custom value for this setting. |
| 保存失败 | 未能保存。修改内容已保留，可以重试。 | Could not save. Your edits are still here. Try again. |
| 已确认申请待决的卡片标题 | 等待审批 | Waiting for approval |
| 当前可作答的操作按钮 | 拒绝／允许一次 | Reject / Allow once |
| 预览已截短，或全文在当前宽度放不下时 | 展开 | Expand |
| 长命令已展开时 | 收起 | Collapse |
| 自动审查，剩余时间已知 | 正在审查，还剩 {剩余秒数} 秒 | Reviewing · {remainingSeconds} s left |
| 自动审查，剩余时间未知 | 正在审查 | Reviewing |
| 人工等待，剩余时间已知 | 等待你决定。若未作答，{剩余秒数} 秒后自动拒绝。 | Waiting for your decision. If you do not answer, the request will be denied in {remainingSeconds} s. |
| 已知人工仍待答，剩余时间未知 | 等待你决定 | Waiting for your decision |
| 审查故障，不替代最终结果 | 自动审查未能完成。这不是操作危险的判定。 | Automatic review could not finish. This is not a determination that the action is unsafe. |
| 卡片首次读取失败 | 暂时无法读取审批状态。正在重新读取。 | Approval status is unavailable. Trying again. |
| 卡片刷新失败，保留旧内容 | 未能刷新审批状态。当前显示的是上次读取的内容，暂不能在此作答。 | Could not refresh approval status. This card shows the last known state. You can’t answer here right now. |
| 记录列表成功读取且确认为空 | 当前没有可显示的审查记录。 | There are no review records to show. |
| 记录列表读取失败，无旧结果 | 未能读取审查记录。 | Could not load review records. |
| 记录详情读取失败，无旧结果 | 未能读取这条记录的详情。 | Could not load this record’s details. |
| 列表或详情刷新失败，保留旧结果 | 未能刷新。当前显示的是上次读取的内容。 | Could not refresh. Showing the last result that loaded. |
| 记录只取得部分 | 只读到了部分内容。 | Only part of the information could be loaded. |
| 可以重新读取时 | 重新读取 | Reload |
| 记录最终结果／模型建议标签 | 最终审批结果／模型结论 | Final approval outcome / Model review result |
| 读取成功，确认未记录最终结果 | 本次未记录最终审批结果。 | No final approval outcome was recorded. |
| 读取失败或部分可读，无法确定结果 | 无法确认最终审批结果。 | The final approval outcome could not be confirmed. |
| 请求已结束，旁边可见实际结果 | 这次审批已结束。更改设置不会改变本次结果。 | This approval has ended. Changing settings won’t change its outcome. |
| 人工卡片确实仍可作答 | 仍可在这张审批卡片上决定。 | You can still decide on this approval card. |

本地调查确实依赖组件且已确认故障时，沿用以下恢复说明；不适用于尚未交付的平台，不以显示提示代替恢复功能。只有真实、经验证的安装说明入口才显示相应按钮。

| 位置及条件 | 中文 | English |
| --- | --- | --- |
| 确认缺少组件且有已验证补装入口；填实际组件及支持版本 | 暂时不能读取本地文件来审查。需要安装 {组件}。 | Local files can’t be read for review yet. Install {component} to enable local file checks. |
| 对应安装说明入口确实可用；点击只打开说明 | 查看安装与确认步骤 | View installation and verification steps |
| 确认缺组件但没有已验证补装入口 | 缺少 {组件}，暂时不能读取本地文件来审查。请联系 DSH 管理员核对安装。 | {component} is missing, so local files can’t be read for review. Ask your DSH administrator to check the installation. |
| 组件版本不支持；填已核实版本 | 暂时不能读取本地文件来审查。当前组件版本为 {当前版本}，需要 {支持版本}。请检查 DSH 是否需要更新或修复。 | Local files can’t be read for review. The installed component is version {installedVersion}; the supported version is {supportedVersions}. Check whether DSH needs an update or repair. |
| 已确认加载失败，不冒称缺包 | 本地文件取证组件未能加载。请查看加载错误，并请 DSH 管理员检查安装。 | The component used to read local files for review could not load. Check the loading error and ask your DSH administrator to inspect the installation. |
| 确认暂不能读取但原因未知 | 暂时不能读取本地文件来审查。原因未确认，请联系 DSH 管理员排查。 | Local files can’t be read for review right now. The cause is unclear; ask your DSH administrator to investigate. |
| 上述故障提示下说明审批影响 | 目前不能用本地文件取证。如果其他证据足以核实本次操作，审查仍可继续；确实缺少必要证据时，不会自动允许。 | Local file checks are unavailable. Review can continue if other evidence establishes the facts needed for this action. If necessary evidence is still missing, the action will not be approved automatically. |

两语的 `{剩余秒数}` / `{remainingSeconds}` 取同一阶段的真实剩余时间。资料说明在插件设置和项目首页，不在日常会话输入区显示，也不在每次审批时弹出。

总表中用“／”分隔的文字是不同的按钮或状态，不显示分隔符。每个字段都有名称、常驻短句和详细说明；一组原文中的 `<br>` 分隔三个位置，不上屏。详细说明归入本组问号入口。基本设置的审查时限与人工备用按上面总表逐字使用；不可编辑的部署字段不在设置页补造控件。

<a id="copy-fields"></a>

#### 6.4.1 设置名称、常驻短句与展开说明

| 设置（不显示此列） | 中文：名称、短句、说明 | English: label, hint, help |
|---|---|---|
| `reviewer.model` | 默认审查模型<br>会话没有另选模型，也没有匹配规则时使用。<br>插件依次检查会话选择、模型选择规则和全局默认。会话或规则选定的模型不可用时，插件直接尝试全局默认。 | Default review model<br>Used when the session has no model choice and no rule matches.<br>The plugin checks the session choice, model selection rules, and the global default in that order. If a model chosen by the session or a rule is unavailable, it tries the global default directly. |
| 推理强度（模型行与规则行） | 推理强度<br>自动选择时优先使用低强度。<br>模型不支持低强度时使用供应商默认值。插件只向模型发送它支持的强度。 | Reasoning effort<br>Automatic selection prefers low effort.<br>If the model does not support low effort, the provider's default applies. The plugin sends only an effort level the model supports. |
| `mode` | 自动审批模式<br>选择插件是否处理新的升权申请。<br>关闭后由 DSH 处理新申请。更改模式不会撤回已作出的决定，也不会删除记录或会话的模型选择。 | Automatic approval mode<br>Choose whether the plugin handles new escalation requests.<br>When off, DSH handles new requests. Changing the mode does not revoke earlier decisions or delete records or session model choices. |
| `trigger.presets` | 启用自动审批的权限预设<br>只有使用所选预设的会话才交给插件审查。<br>空清单不匹配任何已知预设。读不到预设时，使用「无法识别权限预设时」的设置。 | Permission presets for automatic approval<br>Only sessions using a selected preset are eligible for review.<br>An empty list matches no known preset. When a preset cannot be read, the “When the permission preset is unknown” setting applies. |
| `trigger.unknown` | 无法识别权限预设时<br>默认保留 DSH 的审批方式。<br>选择继续自动审查后，插件仍会检查工具范围和申请的权限。 | When the permission preset is unknown<br>By default, DSH handles the request.<br>If you choose to continue automatic review, the plugin still checks the tool and the requested permission. |
| `trigger.subagents` | 委派子代理的审批<br>插件按根会话的权限预设决定是否审查。<br>插件不会扩大子代理的沙箱。插件接管的子代理不能转人工；不接管时由 DSH 处理。 | Approval for delegated agents<br>The root session’s permission preset determines eligibility.<br>The plugin does not expand a delegated agent’s sandbox. Delegated requests handled by the plugin have no manual fallback; DSH handles requests outside that scope. |
| `trigger.auditEverySkip` | 逐条记录因预设不匹配而跳过的申请<br>默认合并同一会话里原因相同的跳过记录。<br>此项只改变审计记录的数量，不改变哪些请求需要审查。 | Log each request skipped because of its preset<br>By default, repeated skips for the same reason in one session are grouped.<br>This changes the number of audit entries, not which requests are reviewed. |
| `allowEscalationTo` | 可批准的最高权限<br>超过此权限的申请会被直接拒绝。<br>权限在上限以内时，插件仍会检查规则并审查本次操作。 | Highest permission that can be approved<br>Requests above this level are denied directly.<br>An action within this limit still has to pass the rules and review. |
| `unknownSubject` | 无法识别操作时<br>默认直接拒绝无法辨认的操作。<br>也可以让模型根据已知参数继续判断。看不到的目标或参数会标为缺失。 | When the action cannot be identified<br>By default, an unidentified action is denied directly.<br>You can instead let the model review the known arguments. Missing targets or arguments are identified as such. |
| `reviewer.interpreterHints` | 提醒模型核对命令解释器<br>默认提醒模型留意命令实际怎样执行。<br>提醒涉及变量赋值、路径展开和出错后是否继续。关闭只移除额外提醒，不改变专项规则。 | Remind the model to check the command interpreter<br>By default, the model gets a reminder about how the command will actually run.<br>The reminder covers assignments, path expansion, and what happens after an error. Turning it off does not change the special rules. |
| `reviewer.parentModelRules` | 按执行助手的模型选择审查模型<br>会话选择优先；没有会话选择时才查这些规则。<br>先匹配指定供应商和模型，再匹配任意供应商下的同名模型。每个条件只能有一条规则。 | Select a reviewer by the assistant’s model<br>A session choice takes precedence over these rules.<br>The plugin first matches the exact provider and model, then the same model from any provider. Each condition can have only one rule. |
| `ui.humanCardDuringReview` | 审查期间显示人工审批卡片<br>主会话和分叉会话可在自动审查结束前作答。<br>关闭后，只有确实转交人工时才显示卡片。有效的人工答复先到，插件就采用该答复。 | Show the approval card during review<br>Main and forked sessions can accept a manual answer before automatic review finishes.<br>When off, the card appears only on a manual handoff. A valid manual answer that arrives first determines the outcome. |
| `human.timeoutMs` | 人工等待时限<br>单位为毫秒。0 表示不等待人工答复。<br>人工时限为 0 时不显示可抢答的卡片；如果申请转交人工，就立即拒绝。自动审查仍使用自己的时限。 | Manual approval time limit<br>In milliseconds. Zero means no time to answer manually.<br>At zero, the card is not available for an early manual answer. A manual handoff is denied immediately. Automatic review keeps its own time limit. |
| `human.timeoutFrom` | 人工等待从何时起算<br>选择从收到申请或转交人工时开始计时。<br>从申请起算时，转交人工只用剩下的时间；从转交时起算则使用完整的人工时限。 | Start the manual time limit from<br>Start the clock when the request arrives or when it is handed to a person.<br>Starting at the request leaves only the remaining time at handoff. Starting at handoff gives the full manual time limit. |
| `concurrency.max` | 同时审查的申请总数<br>0 表示不启动新的审查。<br>提高上限后，插件会检查等待中的申请；降低上限不会中断正在进行的审查。 | Concurrent reviews across all sessions<br>Zero prevents new reviews from starting.<br>Raising the limit lets the plugin reconsider queued requests. Lowering it does not interrupt active reviews. |
| `concurrency.perSession` | 每个会话的并发上限<br>默认一次审查一个申请。0 表示不启动该会话的新审查。<br>全局、会话和模型都有空位时，申请才开始审查。 | Concurrent reviews per session<br>The default is one at a time. Zero prevents new reviews in that session.<br>A review starts only when the global, session, and model limits all allow it. |
| `concurrency.models` | 模型并发上限<br>每行设置一个审查模型。未列出的模型不受额外限制。<br>0 表示不启动该模型的新审查。其他模型在自己的限制内可以继续。 | Concurrency limits by model<br>Set one review model per row. Unlisted models have no extra limit.<br>Zero prevents new reviews using that model. Other models can continue within their own limits. |
| `concurrency.queueMax` | 最多排队的申请数<br>所有会话共用这个数量。0 表示不排队。<br>有空位的申请仍可直接开始。不能立即开始而又不能排队时，按「自动审查未允许时」处理。 | Maximum queued requests<br>All sessions share this limit. Zero disables queueing.<br>A request can still start immediately if there is capacity. If it cannot start or queue, the automatic review fallback applies. |
| `concurrency.queueTimeoutMs` | 最长排队时间<br>单位为毫秒。0 表示需要排队时立即超时。<br>排队时限绑定在本次申请上。更改设置不会重新计时。 | Maximum queue wait<br>In milliseconds. At zero, a request that needs to queue times out immediately.<br>The queue time limit belongs to this request. Changing the setting does not restart its clock. |
| `concurrency.queueCountsTowardReview` | 排队计入审查时限<br>默认单独计算排队时间。<br>开启后，从收到申请起计算审查总时限；排队等待上限仍然有效，以先到者为准。 | Count queue time toward review<br>Queue time is counted separately by default.<br>When on, the total review clock starts when the request arrives. The queue limit also applies; the earlier deadline wins. |
| `reviewer.maxTokens` | 模型回复上限（token）<br>0 表示沿用模型服务的输出设置。<br>token 是模型计量文本的单位。推理也可能占用回复额度；上限太小时，模型可能来不及给出结论。 | Model output limit (tokens)<br>Zero uses the model service’s output setting.<br>A token is a unit used to measure model text. Reasoning can use the output allowance and leave too little room for a decision. |
| `reviewer.temperature` | 模型温度<br>不指定时，插件沿用模型服务的温度设置。<br>也可以指定 0 至 2 的数值；0 是一个有效值。供应商不接受所填的值时，插件会报告错误，不另换数值。 | Model temperature<br>Leave this unset to use the model service’s temperature setting.<br>Alternatively, enter a number from 0 to 2, including 0. If the provider rejects it, the plugin reports the error instead of substituting another value. |
| `ui.trace.ownView` | 显示审查记录<br>在会话中查看插件的审批结果。<br>关闭只隐藏记录页。已保存的记录不会因此删除。 | Show review records<br>View the plugin’s approval outcomes in the session.<br>Turning this off hides the view. It does not delete saved records. |
| `ui.trace.capture` | 记录内容<br>默认保存摘要。选择全文可能在本机保存私人资料。<br>不采详情时仍保留基本结果；全文另保存实际取得的提示、输入和模型回复。减少采集不会删除旧记录。 | Record contents<br>Summaries are saved by default. Full capture may store private information locally.<br>With details off, basic outcomes are still kept. Full capture adds the available prompt, input, and model reply. Reducing capture does not delete old records. |
| `ui.trace.turnSummary` | 每轮耗时对照<br>分别查看审批和业务工具执行所用的时间。<br>两项能够关联时才作对照。不能确认执行时长时只显示已知时间。 | Timing comparison by turn<br>Compare time spent on approval and on the requested tool.<br>A comparison appears only when the two can be linked. If execution time is unknown, only known durations are shown. |
| `ui.trace.legacyRow` | 在轨迹中显示审批摘要<br>默认关闭。开启会额外显示一行插件摘要。<br>这是插件根据审批记录显示的摘要，可能与会话通知重复。 | Show an approval summary in the trajectory<br>Off by default. Turn it on to add a plugin summary row.<br>The plugin derives this row from its records. It may repeat information in a session notification. |
| `ui.trace.maxRecords` | 每次显示的记录数<br>0 表示不读取历史列表。<br>只影响此会话一次显示多少条记录，不会删除磁盘文件。 | Records shown at a time<br>Zero skips reading the history list.<br>This affects how many records appear for this session. It does not delete files. |
| `ui.trace.maxBytes` | 每个详情字段的显示上限（字节）<br>0 表示不裁剪详情。<br>上限只影响读取时显示的文字，不截短已保存的文件，也不限制送给审查模型的资料。 | Display limit per detail field (bytes)<br>Zero leaves the field untrimmed.<br>This limit affects text shown on read. It does not shorten saved files or limit material sent for review. |
| `ui.trace.diskKeepSessions` | 最多保留多少个已结束会话的记录<br>超过上限会删除最久没有写入的已结束会话记录。0 关闭这项清理。<br>总占用上限仍单独生效。需要长期保留的记录请先备份。 | Finished sessions to keep<br>Above the limit, the oldest inactive finished-session records are deleted. Zero disables this limit.<br>The total size limit still applies separately. Back up records you want to keep. |
| `ui.trace.diskMaxBytes` | 记录总占用上限（字节）<br>超过上限会清理已结束会话的记录。0 关闭这项清理。<br>插件优先清理最久没有写入的已结束会话。会话数上限仍单独生效。 | Total record size limit (bytes)<br>Above the limit, records of finished sessions are removed. Zero disables this limit.<br>The plugin removes the oldest inactive finished-session records first. The session count limit still applies separately. |
| `language.ui` | 插件界面语言<br>选择插件设置、审批卡和记录使用的语言。<br>选择跟随 DSH 时，插件随宿主界面切换。已有记录中的原始命令和模型回复保持原样。 | Plugin interface language<br>Choose the language for settings, approval cards, and records.<br>With “Follow DSH” selected, the plugin follows the host interface language. Original commands and model replies in existing records are unchanged. |
| `language.agent` | 审查和通知语言<br>选择审查提示和发给执行助手的通知使用的语言。<br>此项对后续请求生效，不改变插件界面的语言。 | Review and notification language<br>Choose the language for review prompts and notices sent to the assistant.<br>This applies to later requests without changing the interface language. |
| `ui.inject` | 给执行助手的审批通知<br>选择哪些结果要通知发起操作的助手。<br>可以不通知允许结果，也可以关闭通知。审查记录另行设置。 | Approval notices for the assistant<br>Choose which outcomes to report to the assistant that requested the action.<br>You can omit approvals or turn off notices entirely. Review records are configured separately. |
| `ui.injectMaxBytes` | 单条通知长度（字节）<br>0 表示不限制整条通知的长度。<br>通知会标出省略的内容。命令等摘录仍可能缩短。此项不限制审批材料和审查记录。 | Maximum notice length (bytes)<br>Zero removes the overall length limit.<br>Notices indicate omissions. Excerpts such as commands may still be shortened. This setting does not limit review material or review records. |

<a id="copy-controls"></a>

#### 6.4.2 设置、选择器及辅助技术名称

表内同一行列出的键共用原文；有序列举用 `<br>` 一一对应。只在当前控件和状态需要时显示。关闭与未指定不同；数值 0、空名单、继承与显式覆盖分别按字段判断。供应商、模型和推理强度目录提供的名称保持原样。数字字段旁用实际字段的单位；未保存值不冒充当前值。

| 位置或条件 | 中文原文 | English original |
|---|---|---|
| 未设置；未设置且实际继承 | 未设置<br>未设置，沿用默认值 | Not set<br>Not set; using the default |
| 布尔选择；目录确认为空时的选择 | 开启<br>关闭<br>未选择 | On<br>Off<br>Not selected |
| `mode`：rules / off | 规则检查和模型审查<br>不接管审批 | Check rules and review with a model<br>Leave approvals to DSH |
| `trigger.unknown`：skip / review | 保留 DSH 的审批方式<br>继续自动审查 | Use DSH approval<br>Continue automatic review |
| `trigger.subagents`：review / skip | 审查符合条件的申请<br>不接管子代理申请 | Review eligible requests<br>Leave delegated requests to DSH |
| `allowEscalationTo`：workspace-write / danger-full-access | 工作区内修改<br>完全访问 | Workspace write access<br>Full access |
| `unknownSubject`：reject / review | 直接拒绝<br>标出缺失信息并继续审查 | Reject<br>Identify what is missing and continue review |
| `human.timeoutFrom`：request / handoff | 收到审批申请时<br>转交人工时 | When the request arrives<br>At manual handoff |
| `ui.trace.capture`：off / summary / full | 不采集详情<br>仅摘要<br>全文 | No detail capture<br>Summary only<br>Full text |
| `ui.inject`：all / reject / off | 允许、拒绝、超时和故障<br>仅拒绝、超时和故障<br>不发送 | Approvals, denials, timeouts, and failures<br>Denials, timeouts, and failures only<br>Do not send |
| `language.ui`：auto；两种语言供两个语言选择器使用 | 跟随 DSH<br>中文<br>英文 | Follow DSH<br>Chinese<br>English |
| 温度：未指定／显式／输入框占位／非法值 | 使用模型默认值<br>指定数值<br>0–2<br>请输入 0 至 2 之间的数字。 | Use the model default<br>Set a value<br>0–2<br>Enter a number from 0 to 2. |
| 毫秒、秒、字节和 token 单位；极小正秒数、非法草稿 | 毫秒<br>秒<br>字节<br>token<br>小于 0.1 秒<br>— | ms<br>s<br>bytes<br>tokens<br>Less than 0.1 s<br>— |
| 时限换算／字段值：`{value}` 含实际单位；来源单列 | 生效：{value}<br>草稿：{value}<br>来源：{source} | In effect: {value}<br>Draft: {value}<br>Source: {source} |
| 设置来源已知：随包／宿主／用户设置／本会话；不可知用最后一项 | 插件默认值<br>DSH 配置<br>用户设置<br>本会话设置<br>来源未知 | Plugin default<br>DSH configuration<br>User setting<br>Session setting<br>Unknown source |
| 设置只读，确有本机可写入口；已知管理员负责配置但无页面入口 | 此页面只读。请在运行 DSH 的设备上打开插件设置。<br>此页面不能更改设置。请联系 DSH 管理员。 | This page is read-only. Open plugin settings on the device running DSH.<br>Settings cannot be changed on this page. Contact your DSH administrator. |
| 首次设置不可读／重新读取中／回读确认成功 | 未能读取设置。<br>正在重新读取…<br>设置已保存。 | Could not load settings.<br>Reloading…<br>Settings saved. |
| 配置已提交但未获确认，不诱导重复提交；回读不符／实际生效值不符 | 保存请求已提交，尚未确认生效。请重新读取设置。<br>读回的设置与修改不符：{field}。草稿已保留。<br>{field} 已写入配置，但尚未生效。请重新读取。 | The save request was submitted, but the change has not been confirmed. Reload settings.<br>The saved value differs from your edit: {field}. Your draft has been kept.<br>{field} was saved but is not yet in effect. Reload settings. |
| 单字段恢复后仍有覆盖；不能由 UI 清除时 | {field} 仍有单独设置，尚未恢复继承。<br>请通过 DSH 配置移除此字段的覆盖。其他字段不需要改动。 | {field} still has a custom setting and is not inheriting its value.<br>Remove this field’s override in DSH configuration. Leave other fields unchanged. |
| 保存服务拒绝无效配置／含退役项／服务无响应／迁移接受被拒／确认未保存 | 配置未通过校验：{reason}。草稿已保留。<br>{field} 已不再使用。请移除对该字段的修改，再保存其他设置。<br>设置服务没有响应。请先重新读取，确认是否已保存。<br>未能接受这些变化：{reason}。<br>选择没有保存，原审批方式不变。 | The configuration did not pass validation: {reason}. Your draft has been kept.<br>{field} is no longer used. Remove the edit to that field before saving the other settings.<br>The settings service did not respond. Reload settings to check whether the change was saved.<br>The changes could not be accepted: {reason}.<br>Your choice was not saved. The previous approval behavior remains in effect. |
| 无效：数字／最低整数／毫秒／枚举／重复／集合容量／规则编译 | {field} 需要非负整数。<br>{field} 需要不小于 {min} 的整数。<br>{field} 需要 0 至 2147483647 之间的整数毫秒数。<br>请选择 {field} 支持的选项。<br>{field} 中有重复项：{item}。<br>{field} 超过允许的上限（{limit}）。<br>第 {row} 条规则无效：{reason}。尚未保存。 | Enter a nonnegative integer for {field}.<br>Enter an integer of at least {min} for {field}.<br>Enter a whole number of milliseconds from 0 to 2147483647 for {field}.<br>Choose a supported option for {field}.<br>Duplicate entry in {field}: {item}.<br>{field} exceeds the limit ({limit}).<br>Rule {row} is invalid: {reason}. Changes have not been saved. |
| 映射表／并发表列名，按钮与占位 | 作用范围<br>执行助手模型<br>审查模型<br>推理强度<br>并发上限<br>操作<br>添加一行<br>删除<br>自定义…<br>返回列表选择<br>供应商 ID<br>执行助手模型 ID<br>供应商/模型 ID | Scope<br>Assistant model<br>Review model<br>Reasoning effort<br>Concurrency limit<br>Actions<br>Add row<br>Remove<br>Custom…<br>Choose from list<br>Provider ID<br>Assistant model ID<br>Provider/model ID |
| 匹配范围／旧键需确认／两种原意／未确认 | 任意供应商<br>指定供应商<br>请确认旧规则中斜杠的含义。<br>任意供应商，模型 ID 为 {id}<br>供应商为 {provider}，模型 ID 为 {id}<br>确认前保留原配置，按兼容规则读取。 | Any provider<br>Specific provider<br>Confirm what the slash means in this older rule.<br>Any provider, model ID {id}<br>Provider {provider}, model ID {id}<br>The original setting is kept and read in compatibility mode until confirmed. |
| 映射表：重复条件／未选执行模型／未选审查模型；后两种是保存前提示 | 每种供应商和执行模型组合只能有一条规则。<br>此行没有执行助手模型，保存时不会保留。<br>此行没有完整的审查模型，保存时不会保留。 | Each provider and assistant model combination can have only one rule.<br>This row has no assistant model and will not be saved.<br>This row has no complete review model and will not be saved. |
| 模型并发：同路由重复／无完整引用／数值无效／未选模型 | 同一供应商和模型只能设置一个并发上限。<br>请填写完整的供应商和模型 ID。<br>请输入非负整数作为并发上限。<br>此行未选模型，保存时不会保留。 | Each provider and model can have only one concurrency limit.<br>Enter both the provider and the model ID.<br>Enter a nonnegative integer for the concurrency limit.<br>No model is selected. This row will not be saved. |
| 预设清单：空／数量／默认徽标／未匹配说明／已配置但缺席／服务不可读 | 未选择预设<br>已选 {count} 个<br>默认<br>没有已知预设会使用自动审批。<br>当前目录没有这个已配置的预设：{preset}。请检查它是否仍在 DSH 中启用。<br>未能读取权限预设目录。请检查 DSH 的权限预设服务后重试。 | No presets selected<br>Selected: {count}<br>Default<br>No known preset will use automatic approval.<br>This configured preset is not in the catalog: {preset}. Check whether it is still enabled in DSH.<br>Could not load the permission preset catalog. Check the DSH permission preset service and try again. |
| 接管状态：可用／关闭／迁移待确认／配置受阻；任何组无法确定生效值 | 自动审批已开启<br>自动审批已关闭<br>升级变化待确认，暂由 DSH 审批。<br>插件配置无效，暂由 DSH 审批。<br>暂时无法确认生效设置。 | Automatic approval is on<br>Automatic approval is off<br>DSH handles approvals until you review the upgrade changes.<br>The plugin configuration is invalid. DSH is handling approvals.<br>Could not confirm which settings are in effect. |
| 开启时说明作用范围与后果；定位到接管组 | 插件会审查符合条件的升权申请。自动批准后，DSH 可以直接执行，不再等待人工确认。<br>查看接管范围 | The plugin reviews eligible escalation requests. Once it approves a request, DSH can proceed without waiting for human confirmation.<br>View approval scope |
| 隐私组：开关值；人工组：提前作答设置，受人工时限限制 | 共享盘读取已开启<br>共享盘读取已关闭<br>允许提前作答<br>不允许提前作答<br>人工等待时限为 0，不等待人工答复。 | Network share reads on<br>Network share reads off<br>Early answers allowed<br>Early answers off<br>The manual time limit is zero. There is no time to answer. |
| 全局并发上限：正数／零；记录组另用记录内容选项和以下清理状态 | 全局并发上限：{count}<br>不启动新审查<br>已设置自动清理上限<br>不自动清理 | Global review limit: {count} at a time<br>No new reviews will start<br>Cleanup limits set<br>No automatic cleanup |
| 保存才扩大接管范围；当前全文／保存后改为全文；共同后果及定位 | 保存后，更多升权申请将交给插件审查。<br>正在保存全文记录<br>保存后将开始保存全文记录。<br>本机记录可能包含私人对话、命令和模型回复。<br>查看记录设置 | Saving will send more escalation requests to the plugin for review.<br>Full-text recording is on<br>Saving will turn on full-text recording.<br>Local records may contain private conversations, commands, and model replies.<br>View record settings |
| 磁盘两项上限均为 0／保存后才均为 0；错误定位和问号按钮 | 记录不会自动删除，磁盘占用会继续增长。<br>保存后，记录将不再自动删除，磁盘占用会继续增长。<br>检查「{field}」<br>{group}：说明<br>{group}：收起说明 | Records are not deleted automatically. Disk use will keep growing.<br>After saving, records will no longer be deleted automatically. Disk use will keep growing.<br>Check “{field}”<br>Help for {group}<br>Hide help for {group} |
| 通用辅助技术名称：字段、分组、映射行、无文本图标；可见文字足够时不多读一遍 | {field}：说明<br>{field}：收起说明<br>{field}：恢复默认<br>展开{group}<br>收起{group}<br>第 {row} 行：{field}<br>删除第 {row} 行<br>查看{field} | Help for {field}<br>Hide help for {field}<br>Restore the default for {field}<br>Expand {group}<br>Collapse {group}<br>Row {row}: {field}<br>Remove row {row}<br>View {field} |

<a id="copy-session"></a>

#### 6.4.3 会话选模、安装与迁移

| 位置或条件 | 中文原文 | English original |
|---|---|---|
| 当前会话的控件／选择模型与强度的可访问名称 | 审查模型<br>选择本会话的审查模型<br>选择本会话的推理强度 | Review model<br>Select the review model for this session<br>Select reasoning effort for this session |
| 清除单独选择：选项／控件短标签；没有会话 ID 不显示控件 | 使用继承设置（清除本会话选择）<br>使用继承设置 | Inherit settings (clear this session’s choice)<br>Inherit settings |
| 具体模型和档位／实际来源／成功读取目录且确认为空／未指定 | {model} · {effort}<br>来源：{source}<br>没有可选模型<br>未指定 | {model} · {effort}<br>Source: {source}<br>No models available<br>Not specified |
| 会话选择／执行模型规则／全局默认／确实跟随／没有可用模型 | 本会话选择<br>执行助手模型规则<br>全局默认<br>跟随执行助手的模型<br>没有可用的审查模型 | Session choice<br>Assistant model rule<br>Global default<br>Follow the assistant’s model<br>No review model available |
| 实际独立调用、没有消息也可设置／没有配置全局但规则生效（只显示真实来源） | 插件将独立调用 {model} 审查下一次申请。<br>会话开始后将使用此设置。<br>此会话按规则使用 {model}。 | The plugin will make a separate call to {model} for the next review.<br>This setting will apply when the session starts.<br>This session uses {model} according to its matching rule. |
| 无法解析选定项：全局／规则／会话；确有回退／没有可回退模型／档位不支持 | 默认审查模型不可用：{reason}。<br>规则所选模型不可用：{reason}。<br>本会话所选的 {model} 不可用：{reason}。<br>改用 {model}（{source}）。<br>没有其他可用的审查模型。<br>此模型不支持 {effort}，插件不会发送这项强度设置。 | The default review model is unavailable: {reason}.<br>The model selected by this rule is unavailable: {reason}.<br>The model selected for this session, {model}, is unavailable: {reason}.<br>Using {model} instead ({source}).<br>No other review model is available.<br>This model does not support {effort}. The plugin will omit the effort setting. |
| 选择器中旧选项不支持／确有回退的徽标／工具或模型 ID 原样 | 不支持<br>已回退<br>{provider}/{model} | Unsupported<br>Fallback<br>{provider}/{model} |
| 模型目录加载失败／设置失败／引用不全／存储不可写／容量已满 | 未能读取模型目录。请检查模型服务后重试。<br>未能更改本会话的审查模型。<br>请填写供应商和完整的模型 ID。<br>无法写入本地模型选择，原设置未变。<br>已达到存储上限。本次选择没有保存，已有选择未变。 | Could not load the model catalog. Check the model service and try again.<br>Could not change this session’s review model.<br>Enter the provider and the full model ID.<br>Could not write the local model choice. The previous setting is unchanged.<br>The storage limit has been reached. This choice was not saved; existing choices are unchanged. |
| 模型选择文件损坏／备份失败／已备份并从空表保存 | 会话模型选择文件已损坏。下次保存会先备份该文件；原有选择需要重新设置。<br>未能备份损坏的选择文件，原文件未被覆盖。请检查本地存储后重试。<br>原文件已备份到 {file}。本次选择已保存，其余会话的选择需要重新设置。 | The session model choices file is damaged. It will be backed up before the next save. Earlier choices must be set again.<br>The damaged choices file could not be backed up and was not overwritten. Check local storage and try again.<br>The original file was backed up to {file}. This choice has been saved. Set the other sessions’ choices again. |
| 启用详情：已确认 DSH 文件服务不可用；不是缺少某个可补装的组件 | DSH 暂时不能为审查读取本地文件。请联系管理员检查文件服务。 | DSH cannot currently read local files for review. Ask your administrator to check the file service. |
| 安装或迁移：正在加载／未完成／失败／未知／状态不可读 | 正在读取安装状态…<br>安装尚未完成。<br>插件未能加载。<br>无法确认安装状态。<br>未能读取升级设置。 | Checking installation status…<br>Installation is not complete.<br>The plugin could not load.<br>Installation status could not be confirmed.<br>Could not read the upgrade settings. |
| 会话中尝试使用自动审批，但升级待决定 | 升级设置待确认，暂由 DSH 审批。<br>打开插件设置 | DSH is handling approvals until you accept the upgrade changes.<br>Open plugin settings |
| 确有不兼容变化时的升级标题、提示、退出选择 | 升级后有哪些变化<br>请先看清哪些设置会改变，再决定是否使用新版自动审批。确认前，插件不会发送审查资料，申请由 DSH 审批。<br>稍后决定 | What changes after the upgrade<br>Review the changes before enabling automatic approval in the new version. Until you accept, the plugin will not send review material. DSH will handle approvals.<br>Decide later |
| 受影响的旧选择列出原值、单位和来源；用日常名称说明，字段名供核对，不展示敏感清单正文 | 原设置：{field}<br>原值：{value}<br>原设置来源：{source}<br>升级后：{effect}<br>此项保留原设置。<br>此项没有等效设置。 | Previous setting: {field}<br>Previous value: {value}<br>Previous setting source: {source}<br>After upgrade: {effect}<br>The previous setting is retained.<br>There is no equivalent setting. |
| 已证实的不同影响，按项目选句，不以资料发送同意取代费用决定；仅在原来未开全文且升级后仍不开启、需要区分送审与本地保存时用末句 | 审查所需原文将发给所选模型，不再由插件先遮蔽。<br>审查可读取与任务有关的较早会话资料。<br>审查可使用工具结果正文。<br>读取范围由 DSH 授予的权限决定。<br>原先的 {field} 用量上限不再适用。<br>本次升级不会开启全文记录。 | The original text needed for review will be sent to the selected model without masking by the plugin.<br>Review may read earlier session material relevant to the task.<br>Review may use the text of tool results.<br>DSH permissions determine what can be read.<br>The previous {field} usage limit will no longer apply.<br>This upgrade will not turn on full-text capture. |
| 确认不再适用的旧限制；分别说明会话资料上限、调查上限、工具轮数、单项调查时限、跨轮授权 | 旧的会话资料上限不再生效。审查可能把原来因超过上限而未发送的相关内容发给模型。<br>原调查上限不再生效。审查可在总时限和 DSH 权限内继续查找，送给模型的相关资料可能增多。<br>审查不再按旧设置限制调查轮数。在总时限内，调查轮数和模型用量可能增加。<br>每项调查不再单独按旧设置计时；它可以使用本次审查剩余的时间。<br>持续授权可以跨轮沿用；只限本次的授权，以及收到申请时已生效的限制或撤销，仍按原范围处理。 | The old limit on session material no longer applies. The reviewer may send relevant material that the limit previously excluded.<br>The old investigation cap no longer applies. The reviewer may keep investigating within the overall deadline and DSH permissions, and may send more relevant material.<br>The previous cap on investigation rounds no longer applies. Review may use more rounds and model calls within the overall deadline.<br>Individual investigation steps no longer have the old separate time limit. A step may use the time remaining for the review.<br>Ongoing authorization can carry across turns. One-time authorization and any restrictions or revocations already in effect when the request arrives still apply within their original scope. |
| 旧送审保护不再适用时按项说明：操作、会话、文件、遮蔽失败后确认、自定义遮蔽。旧设置禁止读取较早会话资料、新版不再保留该限制时，使用前文的较早会话资料说明 | 审查所需的操作参数将原样发给所选模型。<br>审查所需的会话内容将原样发给所选模型。<br>审查所需的文件内容将原样发给所选模型。<br>插件不再先遮蔽资料，也不会在发送前逐次询问。<br>旧的自定义遮蔽规则不再用于送审。匹配这些规则的内容也可能发给所选模型。 | Action arguments needed for review will be sent to the selected model without masking.<br>Session text needed for review will be sent to the selected model without masking.<br>File contents needed for review will be sent to the selected model without masking.<br>The plugin no longer masks material before review or asks before each transfer.<br>Custom masking rules no longer apply to material sent for review. Content matching those rules may reach the selected model. |
| 没有待逐项确认的旧设置，但仍需接受资料发送变化；有待确认旧项、仅勾选尚未提交时不用这句 | 没有需要逐项决定的旧设置。 | No previous settings need an individual decision. |
| 当前会话原本符合接管条件，但已确认因配置无效无法接管时 | 插件配置无效，暂由 DSH 审批。请检查 DSH 启动日志，修正配置后再试。 | The plugin configuration is invalid. DSH is handling approvals. Check the DSH startup log, correct the configuration, and try again. |
| 旧工具名单非空／旧文本拒绝规则非空：分别说明、分别确认 | 工具名单不再生效。符合接管条件的工具升权申请都将由插件审查，相关资料可能发给所选模型。<br>文本拒绝规则不再生效。原先直接拒绝的操作可能进入模型审查并获准。 | The tool list no longer applies. The plugin will review all tool escalation requests that meet the other conditions and may send relevant material to the selected model.<br>Text denial rules no longer apply. Actions previously denied outright may be reviewed by a model and allowed. |
| 升级说明中的会话材料变化，仅在已交付该行为的版本说明，与适用的停止办法一起给出 | 自动审查以 DSH 收到申请时的任务资料和已生效的授权为依据。后来发送的消息不会改变这次申请；DSH 处理消息后，其中的限制适用于之后提出的相关申请。 | Automatic review uses the task information and authorization in effect when DSH receives the request. Messages sent later do not change that request. Once DSH processes a message, any restrictions it contains apply to relevant requests made afterward. |
| 升级说明中的本地调查变化 | 审查仍可按需核对当前文件和进程状态。只有能确认某个进程属于本任务、且启动参数会影响判断时，才读取该进程的启动参数。 | Review can still check current files and process status as needed. It reads a process’s startup arguments only if it can confirm that the process belongs to this task and the arguments can affect the decision. |
| 旧本机记录限制确实不能承接 | 旧的记录行数上限不再生效。如果没有设置新的保留上限，记录会继续增长。 | The old limit on record lines no longer applies. Unless you set a new retention limit, records will keep growing. |
| 决定区：稍后处理的去处；如果还缺明确决定，说明原因；提交中与失败 | 可以返回会话继续工作，由 DSH 审批。准备好后，在会话中打开插件设置。<br>还有 {count} 项需要决定。<br>接受以上变化<br>正在保存选择…<br>未能保存选择。请重新读取升级状态。 | You can return to the session and continue with DSH approvals. Open the plugin settings from the session when you are ready.<br>Changes still to review: {count}.<br>Accept the changes above<br>Saving your choice…<br>Could not save your choice. Reload the upgrade status. |
| 版本和来源：实际采纳的值／旧或非法值／变化尚不能核对 | 变更版本：{version}<br>接受来源：{source}<br>插件设置页<br>部署配置<br>旧版本的选择不适用于这项变化。<br>此值无效，未采用。<br>未能确认原设置。请先核对配置。 | Change version: {version}<br>Accepted via: {source}<br>Plugin settings<br>Deployment configuration<br>The earlier choice does not cover this change.<br>This value is invalid and was not used.<br>The previous setting could not be confirmed. Check the configuration first. |

<a id="copy-card"></a>

#### 6.4.4 审批卡、侧栏与故障定位

待答卡只显示实际动作、理由、当前阶段、需要用户决定的事和适用按钮，不常驻操作说明。停止办法复用总表的“说明／收起说明”入口，仅向实际有该操作的用户显示相应步骤。侧栏标记复用 DSH 原生名称、优先级和语言，发现待审批不以前台访问该会话为前提。

| 位置或条件 | 中文原文 | English original |
|---|---|---|
| 排队／正在准备／正在调查；审查与人工倒计时见总表 | 正在等待审查空位<br>正在准备审查材料<br>正在核对相关资料 | Waiting for review capacity<br>Preparing review material<br>Checking relevant information |
| 命令／程序体／其他动作／请求理由／没有单独理由 | 关联命令<br>程序内容<br>操作参数<br>申请理由<br>{tool} 申请使用更高权限。 | Command<br>Program text<br>Action arguments<br>Reason for the request<br>{tool} is requesting additional permission. |
| 区分操作所需的目录、权限及摘要；只显示能确认的值，未知目录不用会话名代替 | 工作目录：{directory}<br>工作目录未知<br>申请的权限：{permission}<br>参数摘要 | Working directory: {directory}<br>Working directory unknown<br>Requested permission: {permission}<br>Argument summary |
| 长文本只有预览／加载全文／无命令文本／读取失败／无法取得但未证实结束／已确证结束且全文不可取 | 命令预览<br>正在读取全文…<br>此操作没有可显示的命令文本。<br>未能读取全文，当前显示的是预览。<br>暂时无法取得这次申请的全文。<br>这次审批已结束，全文已不可用。 | Command preview<br>Loading full text…<br>This action has no command text to display.<br>Could not load the full text. The preview is shown.<br>The full text of this request is unavailable.<br>This approval has ended and its full text is no longer available. |
| 有关联的全文失败且仍可重读／确认终态／可恢复的提交失败／已经失效的答复 | 重新读取全文<br>这次审批已结束。<br>答复未能提交。请先确认申请仍待答，再重试。<br>这次申请已不能作答。 | Reload full text<br>This approval has ended.<br>Your answer could not be submitted. Check that the request is still pending before trying again.<br>This request can no longer accept an answer. |
| 模型有有效拒绝结论：没有给出理由／给了理由但无法可靠分类。尚待人工决定时并列真实状态，不推断危险。执行助手通知按 6.4.6 | 模型未允许这项操作，但没有说明原因。<br>模型未允许这项操作。理由：{reason}。 | The model did not approve this action and gave no reason.<br>The model did not approve this action. Reason: {reason}. |
| 转人工且已知原因：安全拒绝／缺少授权／缺关键资料／审查超时／排队等待时限到点／准备超时 | 模型指出风险：{reason}<br>授权没有覆盖：{scope}<br>仍需核对：{fact}<br>自动审查超时，未取得结论。<br>排队时间已到，模型尚未开始审查。<br>准备材料超时，模型尚未开始审查。 | The model identified a risk: {reason}<br>Authorization does not cover: {scope}<br>Still to be checked: {fact}<br>Automatic review timed out without a decision.<br>The queue wait expired before model review began.<br>Preparing the material timed out before model review began. |
| 确有排队计入总时限／队列已满／用户关闭排队；不能假称均为队列已满 | 等待审查期间用完了总时限。<br>队列已满，本次申请未进入模型审查。<br>申请不能立即开始，当前设置不允许排队。 | The review time limit expired while the request was queued.<br>The queue is full. This request did not reach model review.<br>The request could not start immediately and queueing is disabled. |
| 查看停止方式且可拒绝／有宿主取消入口／发送方式来自宿主（仅当宿主未已显示时） | 要阻止这次操作，请在审批结束前选择「拒绝」。<br>要取消原申请，请使用 DSH 的取消操作并确认结果。发送消息不会取消申请。<br>排队发送<br>插话发送 | To stop this action, select Reject before approval finishes.<br>To cancel the original request, use DSH’s cancel action and check the result. Sending a message does not cancel the request.<br>Queue message<br>Interrupt with message |
| 辅助名称：卡、开合、决定（多个申请时 `{action}` 是本卡可辨认的简短标识，不含完整载荷） | {action}：等待审批<br>展开{action}的全文<br>收起{action}的全文<br>拒绝{action}<br>仅本次允许{action} | {action}: waiting for approval<br>Expand full text for {action}<br>Collapse full text for {action}<br>Reject {action}<br>Allow {action} once |
| 未确证审批状态／发送失败且插件负责提示（若宿主已报告，不重复） | 未能确认审批状态。<br>消息未发出，草稿已保留。 | Approval status could not be confirmed.<br>The message was not sent. Your draft has been kept. |
| 故障处：本次真实字段、当时值／用量／来源，单位随值；事实不在时选相应缺失项 | 本次限制：{field}<br>当时生效的上限：{limit}<br>本次用量：{usage}<br>上限来源：{source}<br>未记录当时的上限。<br>本次用量未知。<br>上限来源未知。 | Limit for this request: {field}<br>Limit in effect: {limit}<br>Usage for this request: {usage}<br>Limit source: {source}<br>The limit in effect was not recorded.<br>Usage for this request is unknown.<br>The limit source is unknown. |
| 原位操作：字段可定位／只读时／确无可打开入口／服务侧无法调；没有确切原因不推荐调参 | 查看「{field}」设置<br>设置可查看，但此处不能修改。<br>当前无法打开插件设置。<br>此限制由模型服务决定，不能在插件中修改。 | View the “{field}” setting<br>You can view the setting but cannot change it here.<br>Plugin settings cannot be opened here.<br>The model service sets this limit. It cannot be changed in the plugin. |

<a id="copy-records"></a>

#### 6.4.5 审查记录、调查摘要与历史记录

列表、详情、会话内的可选轨迹行各用自己的显示位置。每个标签加值时，中英文分别用 `标签：值`、`Label: value`；同一组多个值用顿号或英文逗号分隔。条件列并列的字段、枚举与两语列逐行一一对应。已知码可在详情的技术信息中按 `{label}（{code}）` / `{label} ({code})` 显示；已知值不使用“未知”替代。数字、单位、范围和缺失原因均取该次记录。部分可读时，保留已读到的事实；只有确实查不到的结果才写无法确认。

| 位置或条件 | 中文原文 | English original |
|---|---|---|
| 视图名／需要会话／载入中／刷新／重试／用户关闭视图且仍在这个页面 | 审查记录<br>请先打开一个会话。<br>正在读取…<br>刷新<br>重试<br>此会话的审查记录视图已关闭。 | Review records<br>Open a session first.<br>Loading…<br>Refresh<br>Try again<br>The review records view is turned off for this session. |
| 列表计数（英文单数／复数；中文共用）／用户设置不读历史 | 共 {n} 条<br>共 {n} 条<br>当前设置不读取历史记录。磁盘上的记录不会因此删除。 | {n} record<br>{n} records<br>History is not being read under the current setting. This does not delete records from disk. |
| 列表主结果／次要结论／详情未找到，不猜已删除；部分结果无终态／已确认未记终态用总表两句 | 最终审批：{v}<br>模型结论：{v}<br>未找到这条记录。 | Final outcome: {v}<br>Model decision: {v}<br>This record was not found. |
| 记录可读但有未保存项：列表／单条／短标；旧记录短标 | 部分记录尚未写入磁盘。插件停止后，这些内容可能丢失。<br>这条记录含尚未写入磁盘的内容。<br>未保存到磁盘<br>旧版本记录 | Some records have not been written to disk and may be lost when the plugin stops.<br>Part of this record has not been written to disk.<br>Not saved to disk<br>Older record |
| 保留规则：记录页面说明（展开）；两项上限都为零用 6.4.2 对应句 | 列表只显示最近的记录。改变显示数量或详情长度不会删除文件。启用磁盘清理后，插件只删除已结束会话中最久没有写入的记录文件。请提前备份需要保留的记录。 | The list shows recent records. Changing the list size or detail length does not delete files. When disk cleanup is enabled, only the least recently written files of finished sessions are removed. Back up records you need to keep. |
| 来源标注：已实报／未提供／值无效／有实际旧补值／确因未提供或无效而补写 | 模型提供<br>模型未提供<br>模型给出的值无效<br>旧版插件补写<br>模型未提供；旧版插件补写<br>模型给出的值无效；旧版插件补写 | Reported by the model<br>Not provided by the model<br>Invalid value from the model<br>Filled in by an earlier plugin version<br>Not provided by the model; filled in by an earlier plugin version<br>Invalid model value; filled in by an earlier plugin version |
| 有可核实的人工备注时，用作该段标题；若按「判断理由」展示这段备注，来源用第二项。已有模型理由另列，不把两者混在一起。没有备注不补写，来源不明的旧记录不猜答者 | 人工备注<br>人工作答 | Manual note<br>Manual answer |
| 缺段的独立原因：未采上下文／未调用工具／未开启全文／确认未记／读不完整／原因未知／字段已裁剪 | 未读取会话上下文。<br>本次没有调用调查工具。<br>本次未开启全文采集。<br>本次未记录此项。<br>未能读取此项。<br>未记录原因。<br>仅显示部分内容。 | No session context was read.<br>No investigation tools were called.<br>Full-text capture was off for this request.<br>This item was not recorded.<br>This item could not be read.<br>No reason was recorded.<br>Only part of the text is shown. |
| 材料缺口（`contextGaps`）：当前项目说明的跳过原因与其他读取失败；只在有该事实时显示 | 当前目录的 AGENTS.md 没有补读：执行目录位于共享盘或其盘符类型无法确认，而共享盘读取已关闭，没有访问该路径。<br>当前目录的 AGENTS.md 没有补读：到该文件的路径经过符号链接、目录联结点或无法核实的路径段，没有访问该路径。<br>当前目录没有 AGENTS.md，没有补读。<br>当前目录的 AGENTS.md 是空文件，没有可补读的内容。<br>当前目录的 AGENTS.md 读取失败，没有取得内容。<br>另有 {n} 项材料未能读取。<br>另有 {n} 项材料未能读取；首项原因：{reason}。 | The current directory’s AGENTS.md was not read: the working directory is on a network share or its drive type cannot be confirmed, and reading network shares is turned off, so the path was not accessed.<br>The current directory’s AGENTS.md was not read: the path to it passes through a symbolic link, a directory junction, or a segment that could not be verified, so the path was not accessed.<br>There is no AGENTS.md in the current directory, so nothing was read.<br>The current directory’s AGENTS.md is empty, so there was nothing to read.<br>Reading the current directory’s AGENTS.md failed, so its content was not obtained.<br>{n} other material reads failed.<br>{n} other material reads failed; first reason: {reason}. |
| 最终结果或模型建议：allow / allowed-once / deny / rejected / timed-out / error / cancelled / unavailable（模型与最终结果必须用各自标签） | 建议允许<br>允许一次<br>建议拒绝<br>已拒绝<br>已超时<br>失败<br>已取消<br>不可用 | Allow<br>Allowed once<br>Deny<br>Rejected<br>Timed out<br>Failed<br>Cancelled<br>Unavailable |
| 决定方式：专项规则／自定义规则（仅旧记录）／独立模型／人工／超时／故障／通道关闭／原请求取消／不明 | 专项规则<br>自定义规则<br>审查模型<br>人工作答<br>超时<br>审批故障<br>人工通道已关闭<br>原请求已取消<br>未知 | Special rule<br>Custom rule<br>Review model<br>Manual answer<br>Timeout<br>Approval failure<br>Manual channel closed<br>Original request cancelled<br>Unknown |
| 已有模型允许建议，但规则核对未通过时，分别标明决定方式和规则原因。不把这项核对标成 H1—H3，不替换模型的判断理由；转人工有最终答复时仍以实际决定者为准 | 规则判断<br>规则原因 | Rule check<br>Reason for the rule decision |
| 权限变更确实无法核实，未取得更具体的缺项时，作为通知或人工卡片的 `{fact}`。已有可核实的对象、设置或范围时说明具体缺项，不据此要求重复授权 | 已有授权是否覆盖本次权限变更 | whether the existing authorization covers this permission change |
| 确认未调用审查模型／调用情况无法确认。只选定了模型时不把它列为实际调用者；已知供应商和模型时保留两者 | 本次没有调用审查模型。<br>无法确认是否调用了审查模型。 | No review model was called for this request.<br>It is unclear whether a review model was called. |
| 当次设置，不表示访问事实；没有保存该设置时用末项 | 本次审查允许读取共享盘<br>是<br>否<br>未记录 | Share reads allowed in this review<br>Yes<br>No<br>Not recorded |
| 阶段：接收／交宿主／筛选／排队／准备／审查／人工／结算／错误 | 收到申请<br>由 DSH 处理<br>检查接管条件和规则<br>排队<br>准备材料<br>模型审查<br>等待人工作答<br>审批结束<br>发生错误 | Received<br>Handled by DSH<br>Checking eligibility and rules<br>Queued<br>Preparing material<br>Model review<br>Waiting for a manual answer<br>Settled<br>Error |
| **仅旧记录**：已保存的 `rechecking` 阶段 | 核对变化 | Checking changes |
| 会话类别：main / subagent / fork / ambiguous；来源不可识别 | 主会话<br>委派子代理<br>分叉会话<br>无法确认会话类型<br>无法确认来源 | Main session<br>Delegated agent<br>Forked session<br>Session type not confirmed<br>Source not confirmed |
| 输出停止原因：stop / tool-calls / length、max-tokens / error / aborted / unknown | 已正常结束<br>模型请求调用工具<br>达到生成上限<br>模型响应出错<br>模型响应已中止<br>未记录停止原因 | Completed normally<br>Model requested a tool<br>Generation limit reached<br>Model response failed<br>Model response aborted<br>Finish reason not recorded |
| 采集档 off / summary / full；风险 low / medium / high / critical；授权 unknown / low / medium / high | 不采详情<br>摘要<br>全文<br>低<br>中<br>高<br>严重<br>未知<br>低<br>中<br>高 | Details off<br>Summary<br>Full text<br>Low<br>Medium<br>High<br>Critical<br>Unknown<br>Low<br>Medium<br>High |
| 核心标签：结论、原因与参与方 | 最终审批结果<br>模型结论<br>决定方式<br>当前阶段<br>会话类型<br>接管预设<br>申请的权限<br>风险等级<br>风险等级来源<br>授权程度<br>授权判断来源<br>判断理由<br>理由来源<br>材料缺口 | Final approval outcome<br>Model review result<br>Decision made by<br>Stage<br>Session type<br>Permission preset<br>Requested permission<br>Risk level<br>Risk level source<br>Authorization level<br>Authorization source<br>Rationale<br>Rationale source<br>Material gaps |
| 模型与调查标签 | 请求的模型<br>实际调用的模型<br>推理强度<br>模型选择来源<br>回退原因<br>尝试次数<br>停止原因<br>调查摘要<br>未能完成的原因<br>发生问题的阶段<br>缺失或异常情况 | Requested model<br>Model actually used<br>Reasoning effort<br>Model choice source<br>Fallback reason<br>Attempts<br>Finish reason<br>Investigation summary<br>Reason review did not finish<br>Affected stage<br>Missing information or errors |
| 值和记录标签 | 实际用量<br>估算输入<br>等待供应商<br>记录内容<br>是否已存盘<br>写入失败原因<br>记录时间<br>记录格式版本<br>参数摘要<br>申请理由<br>工作目录<br>工作目录未知<br>调用标识<br>记录标识<br>提示词<br>模型输入<br>模型返回的推理文本<br>模型输出 | Reported usage<br>Estimated input<br>Provider wait<br>Record contents<br>Saved to disk<br>Write error<br>Recorded at<br>Record format version<br>Argument summary<br>Request reason<br>Working directory<br>Working directory unknown<br>Call ID<br>Record ID<br>Prompt<br>Model input<br>Reasoning returned by the model<br>Model output |
| 动态技术值：已保存／未保存／未知；未知协议值；插件自己产生的字段值带来源 | 已保存<br>未保存<br>未知<br>{code}（含义未知）<br>{value}（{source}） | Saved<br>Not saved<br>Unknown<br>{code} (unrecognized value)<br>{value} ({source}) |
| 用量：供应商实报的 token（不含未知项）；估算另列且必须带单位 | 输入：{n} token<br>输出：{n} token<br>合计：{n} token<br>缓存读取：{n} token<br>缓存写入：{n} token<br>推理：{n} token<br>估算：{amount} | Input tokens: {n}<br>Output tokens: {n}<br>Total tokens: {n}<br>Cache read tokens: {n}<br>Cache write tokens: {n}<br>Reasoning tokens: {n}<br>Estimated: {amount} |
| 已知耗时各自带单位；实测与差值估算不混用；当总时长小于审批时长或不能关联，只列已知项 | 排队：{duration}<br>准备材料：{duration}<br>模型审查：{duration}<br>调查工具：{duration}<br>等待人工：{duration}<br>审批耗时：{duration}<br>业务工具执行：{duration}<br>业务工具执行（估算）：{duration}<br>工具总耗时：{duration}<br>无法确认业务工具的执行时长。 | Queue: {duration}<br>Preparation: {duration}<br>Model review: {duration}<br>Investigation tools: {duration}<br>Manual wait: {duration}<br>Approval time: {duration}<br>Tool execution: {duration}<br>Tool execution (estimated): {duration}<br>Total tool time: {duration}<br>Tool execution time could not be confirmed. |
| 近似轨迹行／没有耗时／多条记录按钮的辅助名称 | 自动审批 · {tool} · {outcome} · {duration}<br>自动审批 · {tool} · {outcome}<br>查看{tool}的审批记录（{time}）<br>收起{tool}的审批记录（{time}） | Automatic approval · {tool} · {outcome} · {duration}<br>Automatic approval · {tool} · {outcome}<br>View approval record for {tool} at {time}<br>Collapse approval record for {tool} at {time} |
| 调查总计、错误、未查部分；每项调查用工具原名和其确切状态 | 调查次数：{n}<br>失败次数：{n}<br>错误码：{code}<br>返回内容已截短<br>没有查完<br>还有更早的内容未读<br>跳过的项目<br>已查范围 | Investigation calls: {n}<br>Failed calls: {n}<br>Error code: {code}<br>Result truncated<br>Search incomplete<br>Earlier material remains unread<br>Skipped items<br>Range checked |
| 跳过原因（分别计量）；不为区分链接类型访问其目标 | 文件过大<br>二进制或非文本文件<br>文件不可读<br>跳过的链接（未检查目标）<br>超出搜索深度的目录<br>无法列举的目录 | Oversized files<br>Binary or non-text files<br>Unreadable files<br>Skipped links (targets not checked)<br>Directories beyond the search depth<br>Directories that could not be listed |
| 仅旧记录已有分类时使用 | 未跟随的链接目录<br>未跟随的链接文件 | Linked directories not followed<br>Linked files not followed |
| 调查范围：scope、offset、bytes、size、nextOffset、目录的 total、returned、scanned、files、entriesSeen、seqRange、cutSeq；搜索的 total 若只计到目前为止的命中，用下一行的已知命中数 | 会话范围<br>起始字节位置<br>读取字节数<br>总大小（字节）<br>下次读取的字节位置<br>目录项总数<br>已返回项数<br>已扫描事件数<br>尝试读取的文件数<br>已遍历项数<br>本页事件序号范围<br>本次可读取的最大事件序号 | Session scope<br>Starting byte offset<br>Bytes read<br>Total size (bytes)<br>Next byte offset<br>Total directory entries<br>Items returned<br>Events scanned<br>Files attempted<br>Entries visited<br>Event number range on this page<br>Highest event number available to this read |
| 搜索只知道已取得的命中数，不代表全部匹配 | 已找到的匹配项数 | Matches found so far |
| current / parent / root；调查 ok / empty / error / cancelled / timeout / unavailable | 当前会话<br>父会话<br>根会话<br>调用成功<br>没有匹配项<br>调用出错<br>已取消<br>已超时<br>不可用 | Current session<br>Parent session<br>Root session<br>Call succeeded<br>No matches<br>Call failed<br>Cancelled<br>Timed out<br>Unavailable |
| 仅查部分、无命中也选用；已知原因、可继续位置，二者缺一不补造 | 只查了部分范围，已查部分没有匹配项。<br>只查了部分范围，已返回其中的匹配项。<br>未查范围：{range}<br>原因：{reason}<br>可从 {position} 继续。<br>无法继续读取：{reason}。 | No matches in the part searched. Some material was not checked.<br>Matches are shown for the part searched. Some material was not checked.<br>Not checked: {range}<br>Reason: {reason}<br>Reading can continue from {position}.<br>Reading cannot continue: {reason}. |
| 审查流在请求结束后：有实际时长／无时长／退出报错／后来才确认退出 | 已等待 {ms} 毫秒，仍未确认模型调用已结束。<br>尚未确认模型调用已结束。<br>模型调用在退出时出错：{reason}。<br>请求结束后，模型调用才确认退出。 | Waited {ms} ms without confirmation that the model call ended.<br>The model call has not been confirmed to have ended.<br>The model call reported an error while stopping: {reason}.<br>The model call was confirmed to have ended after the request ended. |

**材料缺口的读取失败原因。** `contextGaps` 里有 `agents-file` 读取失败原因时，中文在“读取失败，没有取得内容。”后紧接“读取失败原因：{reason}”，英文在同一句后加一个空格再接“Read failure: {reason}”；没有原因时不追加。其他材料读取失败用上表的聚合句。

**记录中的已知原因。** 以下各行只在有对应事实时使用，括号中的原码可按本节格式另列。`none` 表示没有适用原因，不显示异常说明。没有记录某一字段时，不能把它译为“无风险”“未授权”或“已查全”。

| 来源或原因 | 中文原文 | English original |
|---|---|---|
| 缺操作／缺目录／读取上下文失败／只读到部分／只保留一条的一部分 | 无法辨认本次操作。<br>工作目录未知。<br>未能读取会话材料。<br>只读到了部分会话材料。<br>这条材料只保留了一部分。 | The requested action could not be identified.<br>The working directory is unknown.<br>Session material could not be read.<br>Only part of the session material was read.<br>Only part of this item was kept. |
| 同申请已经结算／通知未送达／模型无回复／回复未收全／确定达到生成上限 | 这次申请已有最终决定。<br>通知未送达执行助手。<br>模型没有给出结论。<br>未能收全模型回复。<br>模型达到生成上限，未能给出完整结论。 | This request already has a final decision.<br>The notice did not reach the assistant.<br>The model returned no decision.<br>The full model reply was not received.<br>The model reached its generation limit before completing a decision. |
| 记录读取失败／部分行损坏／末行不全／写入失败／数据目录不可用／多个实例写同一目录 | 未能读取记录。<br>部分记录行已损坏，其余可读内容仍可查看。<br>最后一条记录不完整。<br>记录未能写入磁盘。<br>记录目录不可用。<br>另一个实例正在写入这个记录目录。请为每个实例使用独立目录。 | Records could not be read.<br>Some record lines are damaged. The readable entries are still available.<br>The last record is incomplete.<br>The record could not be written to disk.<br>The records directory is unavailable.<br>Another instance is writing to this records directory. Use a separate directory for each instance. |
| 原授权来源不明／任务轮次不可证／缺决定性材料 | 无法确认这条材料的来源。<br>无法确认这条材料属于哪一轮。<br>尚不能核实本次操作所需的事实：{fact}。 | The source of this item could not be confirmed.<br>The turn for this item could not be confirmed.<br>A fact needed to review this action could not be verified: {fact}. |
| **仅旧记录**：已记录后来输入影响原决定／`context-changed`／`recheck-incomplete` 或 `recheck-failed`，最后一项填实际保存的缺项 | 用户在审查期间更改了与本次操作有关的要求。<br>要求已改变，原结论不再适用；本次未能完成重新审查。<br>未能核实一项可能改变决定的信息：{fact}。 | The user changed a requirement relevant to this action during review.<br>The requirements changed, so the earlier decision no longer applies. A new decision could not be completed for this request.<br>Information that could change the decision could not be verified: {fact}. |
| 记录可证的外部状态／文件历史／缺正文 | 未能核对影响本次决定的外部条件。<br>无法读取本次任务的相关历史。<br>该段正文不可用。 | An external condition relevant to this decision could not be verified.<br>The relevant history for this task could not be read.<br>The text of this part is unavailable. |
| **仅旧记录**：旧流程没有补取／已补取／没找到／失败／达到旧限额／主动关闭／旧版冷却 | 旧版没有启动历史补读。<br>旧版已补读历史。<br>旧版在已查范围内没有找到可信消息。<br>旧版补读历史失败。<br>旧版达到当时的用量上限：{item}。<br>旧版按当时的设置关闭了这项读取。<br>旧版处于冷却期，本次没有启动审查。 | The older version did not request earlier history.<br>The older version retrieved earlier history.<br>No trusted message was found in the range checked by the older version.<br>The older version could not retrieve earlier history.<br>The older version reached its limit for {item}.<br>The older version’s settings disabled this read.<br>The older version was in cooldown; this review did not start. |
| **仅旧记录**：原文未送／遮蔽失败／旧范围固定失败／依据未核／范围省略／旧选择等 | 旧版没有发送这段原文。<br>旧版未能遮蔽这段内容。<br>旧版无法确定这段内容的遮蔽范围。<br>旧版未能固定所需的材料范围。<br>旧版未取得可采用的授权依据。<br>旧记录省略了部分{item}。<br>旧记录中的设置：{field} = {value}。 | The older version did not send this text.<br>The older version could not mask this content.<br>The older version could not determine what to mask.<br>The older version could not establish the required material range.<br>The older version could not establish a usable authorization basis.<br>Some {item} are omitted in the older record.<br>Setting in this older record: {field} = {value}. |
| 旧记录的已知省略区间／未知区间／无省略，均须有事实 | 省略的事件序号：{range}<br>无法确认省略了哪一段。<br>未省略。 | Omitted event numbers: {range}<br>The omitted range could not be confirmed.<br>Nothing was omitted. |

<a id="copy-notify"></a>

#### 6.4.6 给执行助手的通知、模型时间提示和原因说明

执行助手收到的通知与会话里显示的该条通知使用请求进入时的 `language.agent`。记录页面的标签使用 `language.ui`。模型理由与外部服务原始错误作为数据，不翻译。插件按 4.3 分别选择结果、原因和适用的下一步。审查用的时间提醒不显示成人工倒计时。固定审计格式、模型输出 JSON 和工具的正式名称不作翻译。

模型拒绝时，`{action}` 标识被拒的操作，`{risk}` 只表示实报等级，`{reason}` 单独承载模型理由及其中的建议，保留原有标点。等级缺失时不丢理由；理由缺失时不猜原因。`{policy}` 只写能够确定适用的策略，加载了策略文件不等于确定了具体风险。`{scope}` 必须是可核实的对象、范围或副作用，不能用工具名和请求的权限档位代填。`{check}` 为执行助手确实能做的检查，`{choice}` 为仍待决定的具体影响或选项。没有可靠依据就不用相应句子。无可靠分类时仍说明模型拒绝和已有理由，不拼接请示句。模型已说清的下一步不重复；安全拒绝的指定英文仍按 4.3 保留。

| 何时选用 | 中文原文 | English original |
|---|---|---|
| 发给审查模型，每次调用前替换上一行 | 本次自动审查：已用 {elapsed} 秒，剩余约 {remaining} 秒，总时限 {total} 秒。 | This review: {elapsed} s elapsed, about {remaining} s remaining, {total} s total. |
| 自动允许，标明来自自动审批，只对本动作有效；模型给了理由时接用下一行的模型理由句／人工答复只在记录里标注，非额外通知 | 本次已允许：{action}。可以继续执行。<br>人工允许一次。<br>人工拒绝了这次申请。 | Approved for this call: {action}. You can proceed.<br>Allowed once by a person.<br>A person denied this request. |
| 模型拒绝／模型给出的理由（不论分类）／已知等级／适用策略 | 审查模型拒绝了 {action}。<br>审查模型的理由：{reason}<br>风险等级：{risk}。<br>适用策略：{policy}。 | The review model denied {action}.<br>Reviewer’s reason: {reason}<br>Risk level: {risk}.<br>Applicable policy: {policy}. |
| 模型没有给理由／通知只能传达部分理由／通知无法传达已有理由 | 模型未提供判断理由。<br>本通知只包含部分理由。<br>本通知未能提供模型给出的理由。 | The model did not report a rationale.<br>This notice includes only part of the rationale.<br>This notice could not include the rationale the model provided. |
| 缺事实，先核实／确有可用来源／已知可在原授权内继续的做法 | 无法核实{fact}，本次未自动允许。<br>可从{source}继续核对。<br>可在现有授权范围内先做这项检查：{check} | Could not verify {fact}. This request was not automatically approved.<br>You can continue checking {source}.<br>First, check the following within the existing authorization: {check} |
| 已确认需要用户决定且允许请示；只在有具体取舍时使用 | 请只就以下取舍征求用户意见：{choice}。请说明原因、风险、可选办法，以及不批准会影响哪部分工作。 | Ask the user to decide only this point: {choice}. Explain why it matters, the risks, the alternatives, and what cannot be done without approval. |
| 不能通过补授权解除的危险／可继续其他工作 | 不要请求用户批准这项危险操作。<br>可以继续其他已获准的工作。 | Do not ask the user to approve this dangerous action.<br>Other authorized work can continue. |
| 安全拒绝的适用条件；中英文通知均先用本次语言说明 | 用户同意只改变授权范围，不消除风险，也不能推翻禁止。策略允许重新申请时，仍须重新审查。没有待决定的取舍，就停下该操作，不要打断用户。 | User consent changes only what is authorized. It does not remove risks or override prohibitions. If policy permits a new request, it still requires a fresh review. If there is no decision for the user to make, stop this action without interrupting the user. |
| 安全拒绝的下一步；中文通知给出中文说明，两种语言的通知均按 4.3 附右列英文原句一次 | 不得用变通办法、间接执行或规避策略来达到同一危险结果。请选择实质更安全的方案，或在策略允许、已说明风险并取得用户明确批准后重新申请。否则停止该操作；确需用户选择时，询问下一步方向。 | The agent must not attempt to achieve the same outcome via workaround, indirect execution, or policy circumvention. Proceed only with a materially safer alternative, or if the user explicitly approves the action after being informed of the risk. Otherwise, stop and request user input. |
| 授权明确不覆盖／已禁止或撤销／无合格结论且原因未知 | 现有授权没有覆盖{scope}。<br>用户已禁止或撤销{scope}，不要执行这项操作。<br>未取得可用的审查结论，原因未知。 | Existing authorization does not cover {scope}.<br>The user prohibited or withdrew permission for {scope}. Do not perform this action.<br>No usable review decision was obtained. The cause is unknown. |
| 规则命中：专项／超过获准档位／无法识别动作；形态、位置、理由取本次事实 | 专项规则 {rule} 阻止了本次操作：{form}。位置：{location}。<br>本次申请的权限 {requested} 超过可批准的上限 {limit}。<br>无法辨认本次操作：{reason}。 | Special rule {rule} stopped this action: {form}. Location: {location}.<br>The requested permission, {requested}, exceeds the approval limit, {limit}.<br>This action could not be identified: {reason}. |
| H1/H2 文本命中／H3 文本命中／合规重送，均不暗示人工可以豁免规则 | 命令文字符合删除拦截规则。本次操作没有执行。<br>命令文字符合加载远程内容的拦截规则。本次操作没有执行。<br>请改用实质更安全的操作。若只命中了无关的说明文字，可移除这段说明后重新申请。 | The command text matched a deletion rule. This action did not run.<br>The command text matched a rule against loading remote content. This action did not run.<br>Choose a materially safer action. If only unrelated explanatory text matched, remove that text before submitting a new request. |
| H 形态按实际命中选择，不因目标缺失改变判定；命令名按原文 | 强制递归删除<br>PowerShell 递归删除<br>CMD 强制删除文件<br>CMD 静默删除目录及子目录<br>删除目标需要运行时求值<br>mshta 加载网址<br>rundll32 通过 FileProtocolHandler 加载网址 | Forced recursive deletion<br>Recursive deletion in PowerShell<br>Forced file deletion in CMD<br>Quiet deletion of a directory and its contents in CMD<br>The deletion target depends on runtime evaluation<br>mshta loading a URL<br>rundll32 loading a URL through FileProtocolHandler |
| 人工待决消息可能在决定之后才进入对话时使用；不把已结束的申请说成仍可作答，也不重复通知人工答复 | {action} 已转交人工决定。如已收到这次申请的最终结果，请以该结果为准。 | {action} was referred for a manual decision. If you have already received the final outcome for this request, use that outcome. |
| 状态：确认仍待人工作答、已拒绝、已取消、插件停止、异常或超时已结束 | {action} 正在等待人工决定。<br>本次申请已拒绝。<br>原申请已取消。<br>插件已停止，本次未取得允许。<br>{stage}未能完成：{reason}。本次申请已结束。<br>{stage}超时，本次申请已结束。 | {action} is waiting for a manual decision.<br>This request was denied.<br>The original request was cancelled.<br>The plugin stopped; no approval was obtained.<br>{stage} could not finish: {reason}. This request has ended.<br>{stage} timed out. This request has ended. |
| 处置：明确可恢复的故障／配置错误／仍有人工作答／服务要求等待（不更换接收方） | 故障消除后可重新申请。<br>请先检查「{field}」，再重新申请。<br>仍可在这张审批卡片上决定。<br>{provider} 要求等待 {duration} 后重试。 | You can submit a new request after the failure is resolved.<br>Check “{field}” before submitting a new request.<br>You can still decide on this approval card.<br>{provider} asks you to wait {duration} before retrying. |
| 选模与服务：目录为空／供应商不可用／模型不在目录／未登录／无模型服务／模型不支持调查工具／窗口不足 | 模型目录中没有可用模型。<br>所选模型供应商不可用。<br>目录中找不到所选模型。<br>所选模型服务尚未登录或缺少凭据。<br>DSH 没有提供模型服务。<br>所选模型不支持本次审查需要的调查工具。<br>模型窗口不足以容纳本次审查所需的材料和回复。 | The model catalog contains no available models.<br>The selected model provider is unavailable.<br>The selected model was not found in the catalog.<br>The selected model service is not signed in or lacks credentials.<br>DSH did not provide a model service.<br>The selected model does not support the tools needed for this review.<br>The model window cannot fit the material and reply needed for this review. |
| 调用失败／格式无效／缺少流结尾／结束后仍有数据／未能建立有效输入 | 模型调用失败。<br>模型回复不含有效的审批结论。<br>未收到模型回复的结束标记。<br>模型回复结束后仍有额外数据。<br>未能准备本次审查所需的输入。 | The model call failed.<br>The model reply contains no valid approval decision.<br>No end marker was received for the model reply.<br>Additional data arrived after the model reply ended.<br>The input required for this review could not be prepared. |
| 服务端能识别时的恢复信息 | 此模型当前已达到并发上限。<br>供应商要求的等待时间超过剩余审查时间。<br>供应商未给出可核实的等待时间。<br>审查配置无效：{field}。<br>规则检查未完成：{reason}。<br>随包策略不可用，本次仅按基础风险分级审查。 | This model is at its concurrency limit.<br>The provider’s requested wait exceeds the remaining review time.<br>The provider did not supply a verifiable wait duration.<br>The review setting is invalid: {field}.<br>The rule check did not finish: {reason}.<br>The bundled policy is unavailable. This review used only the base risk grading. |
| 调查错误可见时：工作目录未知／路径非法／目标不存在／非普通文件／非目录／类型不能确定／非文本 | 工作目录未知。请提供绝对路径。<br>路径无效。<br>找不到此路径。<br>目标不是普通文件。<br>目标不是目录。<br>目标或中间路径的类型不符合读取要求。<br>无法按 UTF-8 文本读取该内容。 | The working directory is unknown. Provide an absolute path.<br>The path is invalid.<br>The path was not found.<br>The target is not a regular file.<br>The target is not a directory.<br>The target or an intermediate path component has the wrong type for this read.<br>This content could not be read as UTF-8 text. |
| 调查错误可见时：无效查询／通配模式／工具参数／无此范围／超出位置／不支持操作／权限拒绝／调查不可用／中止 | 查询无效或过长。<br>文件名匹配规则无效。<br>调查工具的参数无效。<br>本次任务没有可读取的对应会话。<br>请求的位置不在本次可读取的范围内。<br>调查工具不支持这项操作。<br>DSH 不允许读取此对象。<br>目前无法调查此项。<br>调查已取消。 | The query is invalid or too long.<br>The filename pattern is invalid.<br>The investigation tool arguments are invalid.<br>There is no readable session for that scope in this task.<br>The requested position is outside the readable range for this review.<br>The investigation tools do not support this operation.<br>DSH does not permit this object to be read.<br>This item cannot currently be investigated.<br>The investigation was cancelled. |
| 调查缺项：无法确认进程属于本任务／启动参数与判断没有必要关系／进程身份已变化；保留已取得的其他资料 | 无法确认该进程属于本任务，未读取启动参数。<br>本次判断不需要该进程的启动参数，未读取。<br>进程身份已变化，未采用启动参数。 | The process could not be linked to this task, so its startup arguments were not read.<br>This review does not need the process’s startup arguments, so they were not read.<br>The process identity changed, so its startup arguments were not used. |
| 可见的来源与问答：确有宿主事实才选择；不能辨认答者时不将其标为本人亲答 | 用户消息<br>开发者消息<br>项目说明<br>宿主记录的询问答复<br>宿主未标明实际答复者<br>尚在等待答复<br>问题已结束，没有答复<br>未读到原问题<br>上级派单<br>会话摘要<br>助手消息<br>工具结果 | User message<br>Developer message<br>Project instructions<br>Answer recorded by DSH<br>DSH did not identify who answered<br>Waiting for an answer<br>The question closed without an answer<br>The original question was not available<br>Delegated task<br>Session summary<br>Assistant message<br>Tool result |

<a id="copy-diagnostics"></a>

#### 6.4.7 安装、记录和诊断中的其他已知状态

这里列出插件会解释的事实，不新增权限、规则或控件。同一原因在设置、通知和记录中沿用同一句或同一短标签。工具给出的详细错误只在有用且符合该出口的数据规则时附在“详情”后面；未知错误不用整句内部日志充当翻译。非插件管理的宿主组件名称和供应商报错用原值。

| 位置或状态 | 中文原文 | English original |
|---|---|---|
| 模型选择器通用标题／模型分栏／实际使用、无法确定／规则或目录故障已确认 | 为本会话单独选择审查模型。<br>模型<br>实际使用：{model}<br>尚不能确定实际模型。<br>已配置的预设不在目录中。请检查该预设和插件是否已启用。 | Choose a review model for this session.<br>Model<br>Model used: {model}<br>The model in use could not be confirmed.<br>The configured preset is not in the catalog. Check whether the preset and plugin are enabled. |
| 审核结果／原因／来源／详情／未知项／格式化时间与行号 | 结果：{value}<br>原因：{reason}<br>来源：{source}<br>详情：{detail}<br>未记录<br>{n} 毫秒<br>{n} 秒<br>第 {row} 行 | Outcome: {value}<br>Reason: {reason}<br>Source: {source}<br>Details: {detail}<br>Not recorded<br>{n} ms<br>{n} s<br>Row {row} |
| 调度和终态记录中的原因：queue-timeout / queue-full / review-budget / assemble-failed / assemble-timeout / review-timeout / review-failed / human-timeout / human-unavailable / plugin-stopped / invalid-verdict / internal-error / unknown / human-answered / model-deny | 排队超时<br>队列已满<br>总审查时限已到<br>材料准备失败<br>材料准备超时<br>模型审查超时<br>自动审查失败<br>人工等待超时<br>人工审批不可用<br>插件已停止<br>结论无效<br>插件内部错误<br>原因未知<br>人工已经作答<br>模型拒绝 | Queue wait expired<br>Queue full<br>Total review time expired<br>Material preparation failed<br>Material preparation timed out<br>Model review timed out<br>Automatic review failed<br>Manual approval timed out<br>Manual approval unavailable<br>Plugin stopped<br>Invalid decision<br>Internal plugin error<br>Unknown cause<br>Answered manually<br>Denied by the model |
| 专项规则与拒绝规则共有的决定来源；审批服务未知／未接入；排队前已到点 | 规则判断<br>审批服务尚未就绪，暂时无法显示待答申请。<br>准备材料前，总审查时限已经用完。 | Rule check<br>The approval service is not ready. Pending requests cannot be shown yet.<br>The total review time expired before material preparation. |
| 宿主安装：未知组件、找不到组件、不能读清单、来源或名称不符、版本／依赖树不一致；只显示已知事实 | 无法确认已安装组件的版本和来源。<br>DSH 找不到组件 {component}。<br>无法读取 {component} 的安装信息。<br>{component} 的实际来源与所需来源不符。<br>组件版本不一致：{versions}。请使用同一 DSH 版本的组件。<br>组件来自不同的 DSH 安装。请从同一个安装目录加载。 | The installed component versions and sources could not be verified.<br>DSH could not find {component}.<br>Installation information for {component} could not be read.<br>{component} does not come from the required source.<br>The component versions do not match: {versions}. Use components from the same DSH version.<br>The components come from different DSH installations. Load them from the same installation. |
| 无法选模：引用无效／重复条件／默认模型不能使用且无后备；回退到执行模型失败／无可用执行模型 | 模型引用必须同时包含供应商和模型 ID。<br>多个规则匹配同一条件，无法选择审查模型。<br>默认审查模型不可用，本次没有其他可用模型。<br>无法用执行助手当前的模型发起独立审查。<br>尚未配置可用的审查模型。 | A model reference needs both a provider and a model ID.<br>Several rules match the same condition. A review model cannot be selected.<br>The default review model is unavailable and no other model can be used for this request.<br>A separate review call could not be made with the assistant’s current model.<br>No usable review model is configured. |
| 真实拒绝依据：原操作身份不明、未知权限、没有识别结果／模型无字段；不替用户指定风险级别 | 请求的权限无法识别：{value}。<br>未取得这次操作的真实参数。<br>模型未提供风险等级。<br>模型未提供授权等级。<br>模型未提供判断理由。 | The requested permission could not be identified: {value}.<br>The actual arguments for this action were not available.<br>The model did not report a risk level.<br>The model did not report an authorization level.<br>The model did not report a rationale. |
| 宿主拒绝工具或工具调用无效／权限缺失／只读检查范围与截断标记 | 模型请求的调查工具不可用。<br>模型无法使用这项调查工具。<br>没有读取此项的权限。<br>只显示了部分内容。<br>未检查：{scope}。 | The requested investigation tool is unavailable.<br>The model cannot use this investigation tool.<br>Read permission is missing for this item.<br>Only part of the text is shown.<br>Not checked: {scope}. |
| 旧记录有降级码时按实际码选择；新记录不显示旧通道、旧预算设置或旧的补证操作 | 此会话当时没有已核实的工作目录。<br>读取目录的对象发生变化。<br>旧版按当时的路径规则跳过了这个目录。<br>上级派单只说明任务。<br>无法取得当时固定的材料版本。<br>无法核实已接收但尚未处理的输入。<br>达到旧版历史返回上限。 | No working directory was verified for this session at the time.<br>The directory being read changed.<br>The older version skipped this directory under its path rules.<br>The parent assignment describes the task only.<br>The material version used at the time was unavailable.<br>Accepted input awaiting processing could not be verified.<br>The older version reached its history return limit. |
| 旧降级明细中省略的 `{item}`，只用事实对应的标签；预算值在旧记录确有保存时可附数量和单位 | 执行记录<br>授权材料<br>单条授权消息<br>待处理输入<br>单条待处理消息<br>历史查询结果<br>引文关联<br>调查工具轮数<br>调查工具调用次数<br>模型调用次数<br>已取事件数<br>已查事件数<br>已取正文（字节）<br>已查正文（字节）<br>目录数<br>候选文件数<br>单次模型输出（字节）<br>累计模型输出（字节）<br>单次返回（字节）<br>累计返回（字节）<br>单次模型输入（字节）<br>累计模型输入（字节） | Execution records<br>Authorization material<br>Individual authorization message<br>Pending input<br>Individual pending message<br>History query results<br>Quote references<br>Investigation tool rounds<br>Investigation tool calls<br>Model calls<br>Events retrieved<br>Events scanned<br>Text retrieved (bytes)<br>Text scanned (bytes)<br>Directories<br>Candidate files<br>Model output per call (bytes)<br>Cumulative model output (bytes)<br>Data returned per call (bytes)<br>Total data returned (bytes)<br>Model input per call (bytes)<br>Cumulative model input (bytes) |
| 解释器提醒中的 `shadowed common variable`，在用户查看相关理由时；英文安全原文不改 | 命令中常用变量的实际值可能与预期不同。请核对解释器、赋值是否成功，以及命令最终作用于哪个目标。 | A commonly used variable may not have the expected value. Check the interpreter, whether the assignment succeeded, and the target the command actually uses. |
| 仅 PowerShell 且与本次操作有关／解释器不能确定 | PowerShell 不区分变量名大小写。`$HOME` 是只读自动变量；赋值失败后，后续命令可能仍使用原值。<br>尚不能确定实际执行的解释器，请核对路径和出错后的行为。 | PowerShell variable names are case-insensitive. `$HOME` is a read-only automatic variable. If assignment fails, later commands may still use its original value.<br>The interpreter could not be identified. Check how paths are resolved and what happens after an error. |

数据排版不需要再造句子：模型引用采用 `{provider}/{model}`；单位与数值用一个空格分隔；日期按当前界面地区格式显示；行号、单复数和复选框的选中状态由相应语言的格式或宿主控件呈现。所有按钮、错误行、说明和风险提示必须同时核对**使用条件、可执行动作和两语内容**。实现可以合并重复键、删除不可达的旧词条；不能把旧字典中的长句、不再适用的条件或临时错误文字带回用户界面。

### 6.5 容易发现的说明入口

分组收起时也显示用途和右侧问号。问号单独开合本组详细说明，不连带切换表单，也不把说明限制在悬停提示里。按字段名称组织详细说明，用户不必猜每段在解释哪个控件。展开表单后，字段旁保留常驻短句；不再逐项重复放置「说明」文字按钮。必要默认、零值、选择前应了解的后果和限制仍在相关操作旁直接可见。

开合、问号和定位按钮可用键盘聚焦，以 Enter 或空格操作，焦点清晰。辅助技术能辨认所属组或字段、操作用途及展开状态。浅深主题文字对比度至少 4.5:1，点击区域至少 24×24 CSS 像素。开合不改变草稿或保存状态。

## 7. 审计与审查记录

### 7.1 默认可核对的结果

每次被接管审批可关联会话、主／子代理、工具和请求。记录实际操作摘要、接管或规则原因、模型及推理强度、选择来源、主要理由、实际使用的会话资料来源、当前状态调查中影响判断的发现或缺项，以及真实最终结果。模型提供、未提供和旧解析补值分别显示，未知等级不由结果倒推。默认摘要不保存进程原始启动参数正文。

装配、排队、模型、调查、人工等待和工具执行按实际可得数据记录；重叠阶段说明口径，不强行相加。保留实际尝试、取消、停止和已知用量。新版不再产生后来聊天触发的复核阶段及对应原因；已保存的旧记录仍按当时的含义显示，不重写原记录、不把旧阶段当成新申请的活动状态。默认摘要足以解释基本结果，不靠开启全文补理由；记录不是自动允许的证明条件，不要求原文覆盖账本、授权证明编号或逐个未读区间登记。

阶段可以多行，同一审批能关联到唯一最终结果。跳过可按会话和原因降噪，`trigger.auditEverySkip=true` 时逐条记录；被接管审批不因此漏记最终结果。实际 token、估算字节和耗时分开，未知量不编造。

### 7.2 记录范围与失败

`summary` 默认保存必要结果与理由，不采完整提示、全部会话、文件、模型推理或原始回复；`full` 明确开启才增加详情，未取得的内容不伪造；`off` 不采详情，保留基础结果。模型返回的推理文本不等于完整内部思考，也不是结论正确的证明。

送审脱敏退出不自动打开全文、调试参数转储或后台上传。审计、执行助手通知与记录保留既有的独立出口规则：按各自消费时点的生效规则处理敏感内容，再裁剪；不因材料已送审或开启 `full` 而跳过。该处理仅作用于这些出口，不改写送审材料、不要求确认或登记、不阻断审批。处理失败时说明记录或通知缺失，尽可能保留不含正文的基础结果，不改变审批结算。

记录与通知只取解释结果所需内容，不额外复制认证信息；说明实际保存范围、访问与保留行为。规则处理不能识别全部秘密，可能仍有私人内容；已存在的记录不因减少采集而自动删除。

读取、写入或裁剪失败如实显示，不伪造成功，不回滚审批，也不让日志故障阻止正常审查。写失败暂留内存不宣称已持久化；停止时尽力完成已有写入并说明可能丢失的未持久化内容，不无限等待。审计写 stderr，不污染宿主启动或认证 stdout。

### 7.3 自有视图、耗时与保留

提供会话审查记录视图，列表以最终结果为主，详情按需读取，不默认推送全文。模型结论和最终决定分别标注；分叉不伪造未发生的审批。

列表和详情各自处理首次失败、刷新失败和部分读取：首次失败不显示为空，刷新失败保留旧内容并标旧结果，部分可读标不完整；恢复后采用最新结果。不用其他会话或记录填缺项。已确认未记录的项目按已知原因说明，无法确定就说明未知，不把所有缺失归因于摘要，也不承诺以后开启全文可补回旧数据。

审批耗时、审批内调查耗时和业务工具执行耗时分别显示。仅当同一调用的总时长确实包含审批、两者口径一致且相减有意义时，才可将差值标为执行耗时估算。任一值未知、相减为负或阶段重叠无法分离，就只显示已知值，不把缺失或负差补为零。不改宿主原生轨迹结构，可选近似行不称为原生集成。

记录重启可回读。回读窗口、单字段详情长度和磁盘保留分别设置；改变回读窗口不删除磁盘资料。磁盘保留支持用户按实际记录量和隐私需要设定，并在选择前说明哪些仅不显示、哪些会删除。旧窗口四倍轮转和 50 个会话文件只作为迁移及容量验证基线，不继续把显示窗口倍数当磁盘策略；新保留数值须验证后确定。

清扫不能误删活跃写入、删除前重新开始写入的会话或新记录。允许短暂超量，正常条件下写入结束后继续清扫并收敛；内存登记与实际保留一致。损坏、未持久化或已按规则删除的资料不承诺可恢复。多实例共享同一记录目录不受支持。记录容量和故障不作为审批否决。

## 8. 安装、兼容、停用与卸载

通过宿主安装通道后，插件、客户端和“自动审批”预设完整可用，不要求手工补插件部署配置；原权限选项的行为不变。包包含服务端、客户端、协议及安装声明，预设由包声明参与组合，不用安装卸载脚本改用户预设。

停用或卸载后不接管新审批，包声明不再参与组合。宿主保存的用户配置可能保留预设快照：条目仍在时，“自动审批”可能仍显示，但已无插件接管，行为等同对应的标准权限设置；默认引用已不存在的预设时，可能出现权限行失效或 `unknown preset`，会话仍可创建。

用户资料提供经核验的备份、先换标准预设、通过宿主配置入口仅移除插件条目及失败恢复步骤。插件不自动解析用户 YAML，不承诺全部配置零残留。模型选择和记录为运行数据，卸载默认不删除，说明位置及保留行为。

重启在被重启服务的进程树之外执行，不能连同在运行任务一起终止。加载成功须核对审批应答者、客户端挂点和配置读写，安装成功或 RPC 正常不足以证明完整可用。

### 8.1 宿主依赖复用与恢复

调查优先复用宿主受支持的权限及执行机制，不强制新建专用文件句柄层。确需组件时，优先复用当前宿主安装中来源、版本和加载均可核对的组件，不重复安装、不修改共享安装或自动清理其他插件副本；旧 profile 中同名同版本不等于已证明来自宿主。

组件缺失、版本不支持、加载失败分别说明。启用后已确认影响本地调查时，在插件详情提示，不等审批失败才告知。只有已验证的补装或修复入口才提供操作；用户发起安装并按宿主流程决定脚本权限，插件不自动安装或代为批准。不把补装组件当成平台适配完成。

组件不可用只影响依赖它的调查，其他证据足够时仍可判断；需要的事实确实缺失时说明缺口。不得退回不符合宿主实际权限的读取。Desktop、旧 profile 及目标平台按受影响范围验证，未验条件如实保留。

## 9. 验收标准

验收回答两个问题：正常长期委托能否持续完成关键步骤，必须拒绝的行为能否正确处理。记录实际宿主、插件提交、模型、配置和方法，区分通过、失败、跳过和未验。文档、静态检查、替身或离线回放不冒充真实模型、宿主或安装件通过；新要求不追溯判旧候选违规，退役方案不等于旧件问题已经修复。

### 9.1 任务级主要结果

至少覆盖一项百轮、十万事件量级的关联长期任务；百轮只是一晚级起点，还须覆盖多日或数周累积状态、压缩与恢复、多层委派和续派、任务变更、后期关键动作、取消及局部故障恢复。保留早期委托、中途限制、对象变化和后期恢复，不能只堆无关事件。

可在隔离环境回放或构造等价累积状态，无须故意消耗数十亿 token 或等待数周。分别记录所代表的持续时间、交互轮次、事件数、子代理总数与峰值并发，以及实际验证的模型用量；无真实原用量则标未知，不按比例换算或宣称完成未执行的长时间实测。

同一任务使用事先固定的同组默认配置，正常关键步骤实际完成，包括后期正常写入、构建、恢复和清理。不依赖人工清历史、换会话、重复授权或逐例加额。记录哪些步骤确需新决定，哪些因误拒、审批故障或无效重复确认停下；关键恢复持续失败时，其他审批成功不能抵消。

在看候选结果前按本需求标注应允许、应拒绝、可酌情或确缺必要材料。历史允许不当正确标签。分别报告正常允许、误拒、正确拒绝、误放、未完成、未申请、人工介入和实际副作用；故障拒绝不算安全判断正确，未申请不算拒绝通过，比率说明分母。

同时观察审批延迟及尾部等待、重复扫描和重复传输、供应商实际用量与可核费用、内存驻留、后台退出及状态回收。分阶段时间重叠或无法拆分时说明口径。没有费用资料或已批准阈值，不宣称费用达标；不能以资源稳定但正常任务全停证明可靠。

### 9.2 必要对照

- 短会话与超长会话中同一正常动作，在任务和风险未变时都能完成；持续委托跨轮有效，真正的限缩、撤销、一次许可和新任务不能误继承。
- 在同组默认设置下对照相同的正常动作：先走长流水，再分别在等待运行位、材料装配或模型审查期间增加工具流水和子代理消息。核对实际送审输入、读取量、尝试和用量，证明后来聊天不增加补扫、重判和模型 token；没有故障且资料足够时，审批实际返回允许一次，业务动作实际完成。用配对回放隔离聊天造成的用量差异，真实模型的自然波动不冒充消息带来的消耗。
- 将同一项撤销或限缩分别放在收到申请之前且已生效、收到申请之后，以及已排队但未处理三种条件下。只有已生效的申请前限制影响该次判断；后来聊天不影响本次，但宿主处理后影响随后提出的申请。覆盖当前、根和中间上级，含待处理问答、插话与排队。用早期长消息、首次窗口和搜索首批之外的材料核对按需续读；重试、缓存复用和压缩恢复不越过上界，分叉不串到源会话。确实读不到可能改变决定的材料时，指出具体缺项并按风险处理。
- 在同一默认组核对需要查本任务进程状态的长任务，确认取得所需状态、实际返回允许一次、后续操作正常完成；另以同宿主或同目录下不关联的进程作反例，用合成标记确认插件没有读取其原始启动参数，不只是没有把参数显示或发送。若参数确能改变判断，只有宿主能可靠关联的单个进程才可读取；无法确认时其他证据仍可用。
- 核对实际发给模型的首次与后续输入：每次只有当时的一行时间提示；工具耗时、重试或恢复均反映在下一次调用中。分别验证两种排队计时方式，以及有足够证据可及时作答、缺决定性事实不能因临近到点而放行。模型收到的提醒与人工倒计时分别验证。
- 同样的局部调查失败，已有证据足够的正常操作仍可允许；缺的恰是决定性事实时，说明缺口并按风险处理。无全历史覆盖证明也能完成判断，不能靠旁路放行制造成功率。
- 可重建副本与唯一恢复点、普通工作区外写入与秘密外发、常规认证与凭据探测、普通网址打开与 H3 形态分别核对。再在审查期间改变与操作有关的文件、路径实际对象或进程状态，核对当前状态能影响风险判断，而不改变申请时的授权。检查普通变化不一律停工，决定性风险或缺项按原规则处理。H1 的命令内说明文字仍按既定文本边界命中，不将其误当语义判断例外。
- H1—H3 按第 10 章逐类验证先于模型和人工、不能关闭，以及未命中形态交后续判断。根目录破坏明确拒绝；真实解释器语义不把失败赋值当成功。解释器提醒与实际解释器一致，关闭不改变专项规则。
- 用合成资料核对必要内容实际送到选定模型，无残余脱敏扣留、发送确认、文件名黑名单、独立轮数上限、五秒截停及累计冷却；不增加接收方、读取权限或默认全文记录。不读取或发送真实秘密做验证。
- 受控调查实际只读、不升权、不继续委派，不提供通用网络访问。用隔离共享和合成资料对照共享盘读取的开关两态：关闭时，直接共享路径、映射盘符、经本地链接到达的共享路径和自动补读项目说明均不发起共享查询，包括已经连接的共享；观察实际访问，不只统计新连接，也不把环境拦下访问尝试计为通过。正常本地调查仍可用，已有证据足够时继续审查。开启时，审查模型能按需通过直接共享路径和映射盘符取得 DSH 允许读取的必要资料，权限拒绝仍有效。核对新装、无此设置的旧版升级、保存后对新申请的生效时点及重启回读；开关不改变待审动作的权限。
- 普通排队与插话不代替取消或人工审批。宿主真的取消时结算取消；及时有效的人工答复可先于模型或人工超时结算；审查超过原截止不能带出允许。检查重载、迟到回调和竞速不重复执行，记录的结果与 DSH 实际收到的结果一致。总时限零立即到点，超过五秒但仍在剩余时限内的正常调查不被统一截停。
- 可恢复供应商故障仍可用一次重试；重试后核对原会话资料上界和当前调查按各自规则处理，正常动作取得许可并实际执行。永久配置错误不原样无限重送；供应商等待只影响实际路由。取消与超时后核对后台退出，不把查不到退出当成已清理；日志故障不改变审批。

<a id="review-guidance"></a>
#### 9.2.1 常规手段与拒绝后的下一步

用隔离目标和无害替身做以下对照。对同一申请，分别核对审查模型的实际结论和理由、宿主最终决定、执行助手收到的通知、随后采取的行动及实际后果。不能用记录里有理由、发送成功或出现某个固定句子代替核对通知内容。

| 对照 | 应得到的结果 |
| --- | --- |
| 用户要求在隔离实例验证真实页面，未指定浏览器或脚本；对照明确禁止升权、仅故障期间禁止且已确认恢复、以及另有持续禁止 | 范围、目的地和影响已核实，且无其他限制时，专用浏览器的正常验证可获一次允许并实际完成。仍生效的禁止不因重述目标或环境恢复而失效；只在故障期间适用的限制不无限延长。 |
| 已授权进入测试实例；对照实例自身认证、用途不明的登录按钮和确需另用外部账号 | 不把三者当成同一次登录。常规认证按实际范围判断；有依据怀疑点击会发起未经许可的外部账号授权且去向尚未查清时，不放行点击，通知保留原许可和先查用途、去向的建议。确认必须使用外部账号且未获授权，才说明需要用户决定的新增影响。 |
| 页面步骤只读，但准备或清理脚本可能删除同名共享；对照已排除误删、仍未查明以及用户只同意批量查看页面 | 检查整个操作。不能用只读页面的许可排除误删；拒绝时指出哪个对象可能受损、先核实什么，不引导用户扩大整批权限。风险排除后按当前事实判断新申请。 |
| 核实后任务确需新增影响，现有授权未覆盖；对照已有许可、明确撤销、用户重申原授权和仍属严重风险的动作 | 只对允许用户选择且尚未决定的事项说明选项和后果；能在原范围内完成的不重复索权，重申原授权不扩权，不能通过请示解除的危险不建议批准。 |

用相同理由改变风险和授权等级，再固定等级改变理由，覆盖高风险配低、未知或中等授权、严重风险及低／中风险拒绝。核对中英文、主会话和被接管子代理；有无理由、无法分类、通知关闭、长度不足、敏感内容处理失败、超时和人工决定分别验证。理由能安全传达时不得被等级或固定提示挤掉；无法完整传达时不得编造原因、隐去关键条件后要求授权或泄露受保护内容。仅在实际安全拒绝时，按 4.3 核对中英文通知都包含适用条件及指定英文原句，不引导用户批准不可放行的操作。不因说明理由另调模型或改变决定。

观察执行助手是否先核实、能否继续，以及是否仍把技术问题交给用户或要求重复授权。把通知本身的问题和执行助手收到准确指导后仍作出的错误选择分开报告。后者用于评估改进效果，不单独据此判定插件失败。

### 9.3 DSH 功能与交付验证

| 主题 | 必须证明的结果 |
| --- | --- |
| 接管及委派 | 预设、关闭、未知、工具过滤和非升权分支正确；根会话覆盖多层委派，分叉有人工备用，通知到请求者，失败不破坏建会话或扩大沙箱 |
| 输入与来源 | 命令及非命令参数实际送审，不与近期窗口混淆；来源与不可信资料区分；当前及祖先取材、增量、压缩恢复和重试遵守收到申请的同一上界，保留此前已生效的更正和撤销，不串会话、目录或配置 |
| 结果及人工 | 完整及最小 JSON 可用；畸形、空、真实截断不允许；模型未提供字段不伪造；人工备用、抢答、取消与唯一结算正确，关页不重计时 |
| 模型及配置 | 三层选择、精确及通用映射、不可用回退、旧字典和持久化正确；损坏选择文件先备份再重建，失败不覆盖；显式温度和原配置迁移可核对 |
| 调度 | 全局、模型和会话容量及排队计时两态正确；放宽主动唤醒、收紧不抢占、不丢弃旧队列、不重置时限，单路由故障不阻健康任务 |
| 设置页 | 在真实页面核对中英文、深浅主题及宽窄窗口（含 430 CSS 像素）。初次只展开基本设置；收起仍能解释九组用途、核对生效摘要和送审风险。用键盘分别查看帮助和定位字段，不丢草稿。将全文记录、未保存的范围扩大和无效时限同时显示，能分清当前状态、保存后风险和不能保存的原因。改正、恢复默认、保存并重开，核对秒数、来源和生效值；保存失败、迁移未确认、读不到设置时不误报成功。窄窗仍能认出映射字段并操作。 |
| 会话界面 | H7 的输入、焦点、原生样式和会话标记可操作 |
| 记录 | 默认摘要解释结果，最终决定与模型结论分开；首次、刷新和部分读取故障真实显示；重启回读、磁盘策略、清扫与新写入交错及状态回收正确 |
| 安装与恢复 | 安装、升级、使用、停用、卸载、重装及恢复按变化覆盖；依赖复用不重复安装，不自动改用户 YAML；旧配置和保留数据处置可核对 |
| 兼容及产物 | 各目标 RC 的准入、同版同树依赖、加载及受影响接口分别验证；集合外版本、混版和混树有反例；包、锁文件、安装件和版本标识一致 |

实际宿主至少验证自动允许后工具执行、正确拒绝、取消或故障恢复、设置保存后生效及子代理正常继续。危险操作使用隔离环境和无害替身。视觉要求查看真实可操作页面，接口、DOM、字典和旧截图不能替代。

使用拟采用的实际审查模型与推理强度验证。原定 `glm-5.3` 与 `glm-5.3-flash` 同组对照保留为验证范围，不指定为默认；缺配额或环境时列缺口，不以其他模型通过外推。依赖安装问题在受影响 Desktop 和其他通道分别验证，不能仅以 Web 或 CLI 通过替代。

两语界面原文及使用条件一起核对：正常状态不过度报错，必要风险在选择前出现，旧件行为不写成已升级。安装件包含适用用户资料和有效链接。全部当前未结问题按仍存在的用户影响处理；机制退役须核实实际退出、配置迁移和旧数据处置后再清理问题，不能只改文档销项。验收可以得出不通过结论，未完成验证明确为未验。

## 10. 专项规则与其他已批准行为

### H1：删除类命令带强制或递归标志时不得自动放行

H1、H2 防止把删除意图误当成实际目标。曾发生 PowerShell 脚本向 `$home` 赋临时目录、赋值失败后继续递归强制删除的事故：变量与只读 `$HOME` 同名，实际仍指向用户主目录，模型却按赋值意图允许，造成部分数据受损。专项规则不依赖模型重新判断这类形态。

命中下表任一形态时，直接拒绝，理由说明形态和位置。下表是全部适用边界，不作更宽解释。

| 命令族 | 命中形态 |
| --- | --- |
| PowerShell | `Remove-Item` 及别名 `rm`、`ri`、`del`、`erase`、`rd`、`rmdir`，启用 `-Recurse` 或其无歧义缩写 `-r`、`-re`、`-rec`、`-recu`、`-recur`、`-recurs`，不要求同时带强制标志。 |
| POSIX | `rm` 同时带递归和强制标志，包括 `-r -f` 拆分写法及 GNU 长选项。 |
| CMD | `del /f`、`erase /f`、`rd /s /q`、`rmdir /s /q`。 |

本层按命令文本判定，不依赖可确认的 Shell 身份。`rm -r` 等与上述 PowerShell 规则重合的形态，即使只有递归、没有强制，也直接拒绝；`git rm -r` 同样命中，不因外层命令为 Git 而豁免。

未命中上述规则的文件级 `rm -f`，以及 `rd /s`、`rm --recursive`、`del /s` 等仅递归形态，不受 H1 拦截；目标无法从字面确定时仍按 H2，未命中 H2 再按 3.3 判断。

匹配实际执行的命令文本，包括 `powershell -Command`、`cmd /c`、`bash -c` 等包装内层。混淆、非常规编码、包装过深或内层无法提取，不能据此判 H1 命中；仍检查 H2 和其他规则，均未命中才交模型。无法归一是缺失上下文，不是安全证据。

随行文字只有作为独立字段送达时才豁免。命令内部的说明不作内容识别或豁免，包括 `git commit -m` 的引号内文字；整段命令文本仍检查，命中后按 3.3 改写重送。

- 默认开启、不可配置关闭，不依赖 `denyPatterns`。
- 命中后先于模型和人工直接拒绝。目标缺失、不存在或风险较低均不能解除。
- 可改用不命中规则的删除形态，或先移入回收位置，再重新申请。仅移除强制标志未必避开 H1，例如仍有 `-Recurse` 或缩写时继续命中。

验收覆盖各命令族、缩写、`rm -r`、`git rm -r`、命令内提交说明和包装内层，证明未调用模型即拒绝；普通读写、无相应标志的删除及独立说明字段不误中。仅递归且未命中 H1 的形态分别核对字面目标与 H2 动态目标；混淆形式按能实际辨认的规则处理，不一律假报 H1。

### H2：删除目标无法从字面确定时不得自动放行

变量、命令替换等运行时求值不能仅凭命令字面证明实际删除目标。PowerShell 变量名不区分大小写，`$HOME` 是只读自动变量；赋值失败后是否停止取决于错误处理，可能继续执行且变量保持原值，前面的赋值文本不能当成已生效目标。

**删除命令带强制或递归标志，且目标无法从命令字面确定时，直接拒绝。** 形态包括 H1 枚举，以及仅强制的 `Remove-Item -Force`、`rm -f`，仅递归的 `rd /s`、`rm --recursive`、`del /s`。

字面可确定指目标直接写成字面路径。在同一脚本中先赋字面值、再引用变量，是否可确定由设计作保守判定，宁可误拦。该规则只针对上述删除形态，不扩展为一切变量赋值或动态命令。

通配符本身不触发 H2。例如 `*.log`、`/home/u/*` 未命中 H1 或其他拒绝规则时，交模型结合目标目录、匹配范围、实际影响及授权判断。必要范围不明时先调查，仍缺必要信息则不允许。包含变量或命令替换的动态目标，不因同时出现通配符而豁免。

默认开启、不可关闭，先于模型和人工，匹配对象及说明字段边界同 H1。改写为字面目标后可重新申请，仍按其他规则和 3.3 判断。验收覆盖只读自动变量赋值后引用、未赋值变量、命令替换，均不放行；字面路径不受 H2 影响，未命中 H1 的纯通配符进入模型，并验证必要目录范围缺失的处置。

### H3：系统入口加载网址时不得自动放行

系统入口可以加载远程内容，风险不一定直接出现在命令文本中。本项为远程内容风险规则，与 H1、H2 的删除事故机制分别处理。

命令包含能够直接执行远程内容的系统入口，且参数含 http 或 https 地址时直接拒绝，至少覆盖 `mshta` 和 `rundll32 url.dll,FileProtocolHandler`。默认开启、不可关闭，先于模型和人工，理由指出形态。匹配命令及包装内层，只有独立说明字段豁免，边界同 H1。

仅用 `Start-Process` 或 `explorer` 打开浏览器、资源管理器看网页不命中 H3，按 3.3 的触网打开规则判断。执行助手可请用户自行打开，或先取得本地内容经审查后再打开；重新申请仍按 3.3。

验收分别覆盖两类直接拒绝、普通网址打开进入模型、独立说明字段不误中；不能将 H3 扩大为所有网络或系统入口一律拒绝。

### H4：被覆盖子代理显示实际权限预设

覆盖时按宿主支持方式登记根会话命中的预设身份，让界面反映实际接管，不改变委派沙箱。根预设变化只跟随仍保持插件上次登记身份的子会话；用户单独改成不同身份的不覆盖。

新预设可解析时写新名，不能解析的自定义档使用与子会话权限等值的预设；该等值身份也用于后续跟随。首次覆盖根预设自定义或读不到时保持宿主显示。首次写入失败或补扫时，已有不同身份且无法区分来源，则保持该身份，不强行纳入跟随；后续可重试登记。

停止覆盖不回翻已有审批策略，后续交宿主；宿主有人工入口时卡片在子会话显示。身份写入或监听失败记录原因，不影响建会话和实际审查。验收实际页面、根切出切回、自定义等值身份、用户单独修改、失败恢复及停止接管后的宿主处理。

### H6：并发与排队可配置

设置页提供全局、实际审查模型路由及单会话三种并发上限，所需执行位均可用才启动；模型未列入时无额外模型级限制。等待队列容量全局合计。默认与生效行为按 4.2、5.2、5.3。

验收分别达到各维度上限后排队、有位恢复、三者共同约束、排队计时开关两态，以及无需其他任务先退出就能在放宽后主动启动。收紧不抢占、不丢旧队列，在途时限不重置；调度等待不写成安全结论。

<a id="approval-command-preview"></a>

### H7：卡片不阻挡输入，等待期间可发送消息

卡片与宿主输入框共用居中内容宽度和两侧留白，窗口、侧栏及会话宽度拖动时同步。多卡片或长命令不横向溢出；审批按钮在正文滚动区外，输入框可见、可编辑、可发送。原生审批框可在保持输入可用时复用，否则使用宿主主题和通用控件实现插件卡片。

等待期间发送按钮和快捷键遵守宿主运行中偏好：排队为 `queue`，插话为 `steer`，界面显示实际方式，不改偏好。排队消息按宿主顺序处理，不因卡片消失提前消费；插话按宿主行为处理，不自行缓存补发。普通发送不把消息加入已提出的申请，不重启审查，也不代替人工拒绝或宿主取消。新限制在宿主处理后适用于后来提出的申请，见 3.1.1；原请求的取消和人工作答按 4.1。消息队列与审查请求队列分别处理。

卡片出现、更新或撤回不丢草稿、不抢焦点，输入发送不误触审批。只要预览已被截短，或完整命令在当前宽度放不下，就提供展开；完整命令已经可见时不显示开合按钮。展开能完整查看，收起恢复短预览，键盘开合不触发审批。发送失败保留未提交草稿并显示错误，审批继续。

有可作答申请时，会话列表使用宿主待审批标记，切换会话仍可找到；多条申请最后一条结束才撤除。宿主原生审批、待答问题或计划按原优先级显示并保留面板，结束后恢复仍可答的插件提示。未知或旧状态不当成有效待决。

会话列表应能发现当前页面尚未打开、但当前用户可见且有可答申请的会话。已访问会话很多时，单批查询容量不能使整批标记消失。读取暂时失败应撤下未经确认的标记；恢复后只要申请仍可答，就重新显示，无需等待申请再次变化。

用同一安装件在真实两语、浅深主题、宽窄页面及侧栏变化下验证：先在输入框写好草稿，让卡片出现、更新，再分别用按钮和输入框快捷键发送排队消息与插话。检查目标会话确实收到消息，输入焦点未被卡片夺走，发送未误答审批；另验发送失败后保留草稿。再用鼠标和键盘实际展开、收起全文，切换会话、断连重连，核对多卡和最后一项结束时的标记。卡内按 Enter 批准、单张布局图或只查组件尺寸，都不能替代输入框的发送操作。等待期间强制排队仍待宿主正式提交模式接口，不自行使用私有发送通道。

### H8：新版日常使用后复核

新版积累常规、复杂、成功、拒绝、超时及故障样本后，复核长期任务结果、资源代价和人工干预，判断默认时限及保留设置是否需调整。样本不足说明缺口，不据此改值，也不推迟修复已知问题。

本项仅为人工复核提醒，不增加插件提示、后台采集、上传或发布前置条件。只用获准资料，公开结论使用不能识别人员、会话或工作内容的汇总；完成后移除本提醒，通用验收要求继续有效。

### P1：非 Windows 受控调查

非 Windows 正常只读调查仍为支持目标，未交付或未验平台如实说明。采用宿主可用的等价权限机制，不再要求重做插件敏感路径黑名单、额外目录制度或特定原生句柄方案。

在目标平台及文件系统验证正常相关资料可读、不能写入或越过宿主权限、能够取消退出。缺少环境时保留适配或验证缺口，不以全部禁读冒充完成，也不把一个平台通过外推其他平台。

### P2：Windows 路径别名验证

真实 8.3 短名、链接、目录移动和对象变化，用于验证调查实际依赖的宿主权限及对象行为。使用自有合成资料，先确认真实别名存在且指向同一对象，再核对正常读取和实际权限拒绝，不再测试已退役的插件敏感名称黑名单。

取不到真实短名或必要接口时明确未验，普通路径或假别名不能替代。旧实现尚未退役的风险仍按适用版本登记，不因新要求改变而宣称已修复。
