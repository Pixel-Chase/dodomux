# Codex 共享后台兼容性问题与设计审查

## 状态与审查范围

- 状态：待用户审查；本文记录问题、证据、候选方向和验收条件，不授权执行后续修复。
- 记录时间：2026-12-06（America/New_York；对应 UTC 2026-12-07）。
- 代码快照：`6ad6432`，分支 `fix/codex-transcript-runtime`，包含尚未提交的 Codex 独立运行兼容补丁。
- 排查环境：WSL2、Node `26.13.0`、Codex CLI `0.174.0`；使用过本机真实 tmux 会话进行只读排查。
- 关注范围：共享后台下的窗格与会话绑定、对话展示、状态与通知、输入与审批、停止语义，以及官方 App 共用运行中会话的兼容性。

本文不记录真实会话 ID、PID、transcript 路径、tmux socket 路径或原始私有日志。下文出现的用户目录均为产品通用位置，复核时应使用审查者自己的隔离环境。

证据等级：

| 等级 | 含义 |
| --- | --- |
| 真实复现 | 本次对话中已在真实运行时观察到的行为，不等于所有客户端的端到端验收 |
| 静态确认 | 当前调用链或条件检查可以直接确认的实现事实 |
| 待验证风险 | 从结构或调用链推导出的场景，尚未证明实际发生故障 |
| 外部文档 | 官方或产品公开文档说明，需按安装版本复核；不等于已审查其源码 |

## 结论与模型变化

共享后台将终端前端与任务运行时分开：tmux 窗格中的 TUI 进程不一定持有或执行该 thread 的 transcript 和 turn。一个后台可以承载多条 thread；后端 thread 身份与某个窗格当前显示的 thread 不能相互替代。

当前项目按 tmux 窗格提供控制与观察入口，许多功能沿着“窗格 → CLI 进程 → transcript”组织。共享模式需要额外的可信关联：“窗格及进程代次 → 当前 thread → transcript/turn”。

这不代表全部终端功能失效，也不代表必须重写为 SDK 驱动运行。首先需要明确产品边界和绑定证据。官方 app-server 的历史与事件接口可改善数据读取，但列出后台已加载的 thread 不能证明某个窗格正在显示哪一条。参见 [app-server API](https://learn.chatgpt.com/docs/app-server#api-overview)。

必须保留 [AGENTS.md](../../AGENTS.md) 的现有约束：

- 对话展示需要进程绑定证据，目录、时间或屏幕文字推测不能直接放行。
- 写操作在边界处复核精确窗格身份和进程代次。
- 绑定或解析不确定时保留真实终端入口。
- DodoMux 的停止、重启和移除不应终止底层 tmux 工作。

## 已有观察与验证边界

| 观察 | 结果 | 能证明什么、不能证明什么 |
| --- | --- | --- |
| 手动启动的真实共享模式 Codex | 列表能发现 TUI；发现逻辑找到候选 transcript，但绑定为 `inferred`；对话 API 的对应分支会返回空消息 | 支持本次空对话的绑定层原因；不能将候选匹配本身当成可信身份凭据 |
| 单独读取上述候选 transcript | 使用内存数据库，成功生成 21 条 mobile turns | 说明候选数据可解析；不单独证明它属于选定窗格 |
| 用户退出后以 `--no-daemon resume <session-id>` 恢复 | 后续只读扫描得到 `observed`；对应 TUI 进程直接持有一份 rollout | 独立模式下该样本可以获得进程绑定证据；未在本记录中确认用户浏览器最终展示效果 |
| 隔离的真实 Codex/tmux → DodoMux API 检查 | 通过修改后的启动函数创建原生 CLI；API 返回 HTTP 200、`transcript: verified` 和一条消息 | 验证启动、绑定、API 读取路径；隔离环境使用不可用的本地模型端点，没有真实模型回复，不证明审批或跨 App 接管成功 |
| 前序 `npm run verify` | 当时工作区通过，包含 835 项测试、类型检查、lint、身份扫描及构建 | 属于本次对话前序补丁检查；不能替代后续基线变化后的复验，也不构成共享模式全场景验收 |

临时验证环境已清理；私有原始输出未落入本记录。本文的静态源码结论按上述代码快照重新核对，真实场景仍需依照文末矩阵复核。

## 问题清单

### SHD-01：共享后台使窗格到 transcript 的可信绑定缺失

**证据等级：真实复现、静态确认。建议优先级：高。**

当前 `inferOpenCodexThreadIds` 从窗格进程树中的 Codex runtime 读取打开的 rollout。共享后台不属于该 TUI 的进程树时，这条证据链不可用。共享兼容分支 `inferSharedCodexForkIds` 会结合屏幕文字、候选 transcript 和其他条件匹配，但其结果保留为 `inferred`。

`scanHostSessions` 将 `inferred` 标记为 `unverified`；detail 路由只在 `verified` 时读取历史，因而即使有候选数据也返回空消息。这是当前保护逻辑的结果，不能通过删除该保护直接修复。

源码：

- [Codex runtime 绑定](../../server/modules/providers/services/external-cli-sessions/codex-runtime-inference.ts)：`inferOpenCodexThreadIds`。
- [共享后台候选匹配](../../server/modules/providers/services/external-cli-sessions/codex-fork-inference.ts)：`inferSharedCodexForkIds`。
- [绑定等级应用](../../server/modules/providers/services/external-cli-sessions/provider-runtime-inference.ts)：`applyInferredProviderSessionIds`。
- [对话 API](../../server/routes/dodo-takeover.ts)：`scanHostSessions`、`GET /sessions/:id/detail`。

验收条件：共享模式下能为选定窗格得到可复核的当前 thread 证据；同目录多 TUI、多个后台 thread、DodoMux 重启和绑定缺失时不串会话；证据不足时继续回退终端。

### SHD-02：进程身份不变，当前 thread 仍可能改变

**证据等级：静态确认选择策略；真实切换错误待验证。建议优先级：高。**

`/new`、`/resume`、`/fork` 以及其他客户端的会话操作，需要与 TUI 的 PID 和启动时间分开考虑。启动参数中的 resume ID 只能证明启动时指定了哪条会话，不能无限期代表当前选择。

当前 `selectObservedCodexThread` 会参考新打开文件、文件修改情况、此前选择及启动提示。同一进程持有多份主会话 transcript 时，“进程持有该文件”仍不能单独证明它是当前可见 thread。共享后台的多 thread 情况会进一步放大这个区别。

源码：[会话选择策略](../../server/modules/providers/services/external-cli-sessions/session-correlation.ts)，`selectObservedCodexThread`、`selectMostRecentCodexThreadId`。

验收条件：对真实 `/new`、`/resume`、`/fork` 和已加载会话间切换分别记录切换前后身份；旧历史、旧状态、旧审批卡片不能沿用到新 thread；选择不明确时不得仅按最近修改时间宣称当前会话已验证。

### SHD-03：对话展示与通知链路采用不同的绑定可信度检查

**证据等级：静态确认调用链差异；实际漏报、错报待验证。建议优先级：高。**

对话路由显式拦截 `inferred`，通知链路中当前核对到的是：

1. `completionExternalGenerationIdentityFromSession` 构造精确窗格与进程代次身份，没有检查 `binding`。
2. `resolveExternalCompletionTarget` 按 `providerSessionId` 查找 app session；`hasMappedActivityEvidence` 检查 transcript 路径存在且可读，没有使用传入的会话绑定等级。
3. `external-turn-monitor` 调用活动解析器；`resolveExternalSessionActivityUncached` 以 provider 和会话 ID 查找数据，没有接收、判断 `binding`。

因此，对话被隐藏不等于通知链路也拒绝了同一推测关联。已有代次、唯一映射、游标和去重保护仍然存在；目前不能直接据此宣称已经发生错发，但 transcript 可读不等于它属于当前窗格。

源码：

- [通知代次身份](../../server/modules/database/services/completion-target-identity.service.ts)：`completionExternalGenerationIdentityFromSession`。
- [通知目标解析](../../server/modules/notifications/services/completion-target-resolver.service.ts)：`hasMappedActivityEvidence`、`resolveExternalCompletionTarget`、`resolveCompletionTargetsFromDetailedScan`。
- [完成监控](../../server/modules/notifications/services/external-turn-monitor.service.ts)：`deps.resolve` 调用处。
- [活动解析](../../server/modules/providers/services/external-session-activity.service.ts)：`resolveExternalSessionActivityUncached`。

验收条件：分别覆盖无绑定、`inferred`、可信绑定及切换 thread；确认允许的窗格级提示与需要可信 thread 的完成通知边界；推测关联不得生成错误会话的完成状态、通知或跳转。

### SHD-04：退出前端、关闭窗格与停止后台任务的含义分离

**证据等级：静态确认当前实现；共享模式任务后续行为待验证。建议优先级：高。**

当前 close API 提供 `stop-agent`、`kill-pane`、`kill-session`。`stopAgentProcessInPane` 操作窗格内选定进程或进程组，必要时将窗格替换为 shell；它没有按 Codex thread/turn 调用后台中断接口。

共享模式下，不能据此认定后台 turn 已被终止。反过来，为停止一个任务去结束整个共享后台，可能影响其他会话和客户端。当前列表与监控从 tmux roster 出发：TUI 退出后如果后台任务继续运行，也需要决定它是否仍属于 DodoMux 的追踪范围。

源码：[关闭路由](../../server/routes/dodo-takeover.ts)，`POST /sessions/:id/close`；[窗格进程控制](../../server/modules/providers/services/tmux-pane-actions.service.ts)，`stopAgentProcessInPane`。

验收条件：在可丢弃的独立环境中分别验证中断当前 turn、退出 TUI、关闭 pane、关闭 session；核对后台任务是否继续、列表与通知如何变化；任何单任务操作均不得停止其他会话。DodoMux 重启不得成为后台运行时的退出条件。

### SHD-05：多客户端并发操作需要 thread 级过期校验

**证据等级：现有窗格保护静态确认；跨客户端并发风险待验证。建议优先级：高。**

当前 fresh verifier 验证精确窗格和 TUI 进程代次；回答审批前会重新抓屏、核对 prompt ID，原始输入也会复核目标。共享后台不会自动让这些保护失效。

但是，另一客户端可能先回答审批、切换会话或改变 turn 状态。PID 未变化时，旧对话视图或卡片不一定仍对应当前 thread。后续如果接入原生协议，更需要按 thread、turn、审批请求身份处理过期与重复回答，不能以窗格进程身份替代。

源码：[fresh verifier](../../server/modules/providers/services/tmux-fresh-verifier.service.ts)，`assertFreshExternalTmuxTarget`；[屏幕审批](../../server/modules/providers/services/tmux-interactive-prompt.service.ts)，`answerTmuxInteractivePrompt`；[手机写操作](../../server/routes/dodo-takeover.ts)，`verifyActionTarget`。

验收条件：在目标客户端确实支持共同访问同一运行时的前提下，验证另一端先回答、同时回答、切换 thread 后提交旧卡片；拒绝过期操作或明确报告已处理；不能将旧选择发送到新会话。不能用屏幕静态快照代替并发验收。

### SHD-06：hooks 的终端环境在共享模式下不能直接充当身份证据

**证据等级：外部文档；DodoMux 候选设计风险，当前未实施。建议优先级：中。**

Moshi 文档说明，其遇到的共享后台执行 hooks、持有 transcript，并沿用启动后台的终端环境，造成多会话被归到第一个终端。因此，未来即使取得 hook 的 `session_id`，也不能未经验证就与 `$TMUX_PANE` 拼接为可信绑定。

Codex 官方 hooks 文档提供 `session_id`、`transcript_path` 等字段，但它们本身不足以证明当前 TUI、窗格和进程代次。需要验证事件执行者及其终端上下文来自哪里，能否随当前 TUI 的 thread 变化更新。

依据：[Moshi 共享后台故障说明](https://getmoshi.app/guides/codex#codex-0157-background-server)、[Codex hook 输入字段](https://learn.chatgpt.com/docs/hooks#common-input-fields)。Moshi 的结论来自公开文档，本次未审查其源码。

验收条件：多窗格同目录、后台由另一个终端先启动、TUI 重启及 thread 切换时，hook 事件仍能证明正确归属；未知归属不得授权展示或写操作；hook 缺失时终端入口继续可用。

### SHD-07：独立运行补丁带来跨 App 接入方面的产品取舍

**证据等级：补丁行为静态确认、独立绑定路径已验证；官方 App 同会话接管待验收。建议优先级：高，发布默认行为前决定。**

当前尚未提交的补丁在 `spawnExternalCliSession` 中探测 Codex `--help`，支持时自动添加 `--no-daemon`；旧 CLI 或探测失败时保留原启动参数。探测与启动使用相同 runtime PATH，不修改用户 Codex 配置，也不停止现有共享后台。

它解决了独立模式下的进程绑定问题，但使新建实例脱离共享后台。官方说明该交互式参数不能与 `--remote`、`codex agents` 组合使用，不能据此承诺官方 App 与这个独立进程共同控制同一运行中会话。

这不表示 ChatGPT 普通聊天或账号登录会失效；历史可读、恢复同一个保存 ID、共同接管同一个运行时是不同验收目标。另外，`codex remote-control --no-daemon` 是以前台方式运行远程控制 app-server，含义不同，不能与本补丁的交互式启动混为一谈。

源码：[启动逻辑](../../server/modules/providers/services/external-cli-sessions/inference-and-spawn.ts)，`spawnExternalCliSession`；[补丁测试](../../server/modules/providers/tests/external-cli-sessions.service.test.ts)；[运行方式说明](../../server/modules/providers/README.md)。

依据：[官方全局参数](https://learn.chatgpt.com/docs/developer-commands#global-flags)、[remote-control 命令](https://learn.chatgpt.com/docs/cli/reference#codex-remote-control)。

验收条件：先决定默认启动策略；如需官方 App 共用运行中会话，应按安装版本和实际客户端完成验证。支持参数的单元测试及独立 API 验证不能替代此项。

### SHD-08：共享兼容匹配依赖内部格式，维护成本增加

**证据等级：静态确认依赖面；实际性能或升级故障待验证。建议优先级：中。**

共享候选匹配当前读取 Codex 状态数据库、日志数据库、rollout 尾部及 tmux 屏幕，依赖内部文件名、表结构、日志 target 和渲染文本。即使修复了展示授权，这些输入在升级、权限或格式变化时仍可能不可用。

这属于兼容适配成本，不是已测得的性能瓶颈。现有有界扫描与缓存仍有作用，不能将多数据源读取直接描述为已发生高负载。

源码：[共享候选匹配](../../server/modules/providers/services/external-cli-sessions/codex-fork-inference.ts)，`inferSharedCodexForkIds`、`readCodexRenderAnchor`、`readCodexForkTranscript`。

验收条件：输入格式或权限不兼容时降级而不误绑定；验证缓存失效、部分写入和后台重启；如声称改善性能，应提供相同真实场景下的测量。评估原生接口时，身份绑定与消息读取分别验收。

## 保持可用的能力与边界

- 发现 TUI 窗格、验证窗格身份、`/shell` 和原始输入不以 transcript 绑定成功为前提，不能将共享模式归类为全部不可控制。
- 屏幕菜单回答已经有重新抓屏与 prompt ID 检查；SHD-05 要补充的是跨客户端和 thread 切换验收。
- 本次候选 transcript 的解析路径正常；解析器支持和身份绑定是独立问题。
- 当前 Codex 额度读取按近期 rollout 的限额事件取值，不依赖某个窗格的可信 thread 绑定。共享后台本身不必然破坏该功能；格式、更新时机和账号边界仍受现有实现限制。源码：[codex-quota.ts](../../server/modules/status/codex-quota.ts)。
- 精确送达窗格与显示正确对话必须同时满足。前者成立，不足以让用户基于错误对话做出正确操作。

## 待用户审查的决策

以下均为候选方向，未视为获准实施；建议以官方 App 共用运行中会话是否为必要需求来判断。

| 决策 | 可选方向 | 当前分析与建议 |
| --- | --- | --- |
| D1：默认启动方式 | 保留 Codex 默认共享模式；独立模式默认；提供显式选择 | 若需要与官方 App 共用同一运行时，建议保留默认共享模式，把独立模式作为显式兼容选项。当前自动添加参数的补丁需要据此复审 |
| D2：跟踪对象 | 仅跟随 tmux 当前可见 thread；同时管理无 TUI 的后台 thread | 前者更接近现有产品范围。后者会增加后台会话列表、生命周期与控制模型，应明确扩展范围后再设计 |
| D3：停止操作含义 | 继续只操作终端前端；区分中断 turn、退出前端、关闭窗格 | 共享模式下建议分别命名和授权。停止当前 turn 不应通过终止共享后台实现 |
| D4：可信绑定来源 | 原生运行时凭据或身份事件；经过验证的 hook 关联；专用 app-server/TUI 接入流程 | 优先做小范围原型，证明能识别当前 TUI 的当前 thread。原生历史 API 可以另行评估；增加读取接口本身不能替代绑定证据 |
| D5：无可信 thread 时的通知 | 仅保留有明确窗格证据的提示；允许部分 thread 通知；全部暂停该目标通知 | 建议区分窗格级与 thread 级通知，先消除 SHD-03 的证据标准差异；具体保留哪些提示由产品边界决定 |

不建议通过全局关闭共享后台来隐藏兼容性问题。Moshi 的处理会修改 `features.daemon_auto_start` 并停止既有后台及 updater，影响范围大于单次 `--no-daemon`；仅修改自动启动配置也不等于已经退出运行中的后台。是否提供此类显式配置能力，应另行决定，不作为本记录的自动修复动作。

## 后续复核矩阵

| 场景 | 主要检查点 | 对应问题 |
| --- | --- | --- |
| 同目录两个手动 TUI，连接同一共享后台 | 每个窗格的 thread、历史、状态和通知均独立正确；不确定时隐藏 | SHD-01、SHD-03、SHD-06 |
| 同一 TUI 执行 `/new`、`/resume`、`/fork` | PID 不变时绑定随当前 thread 更新，旧数据和旧卡片失效 | SHD-02、SHD-05 |
| 官方客户端与 TUI 共同访问目标运行时 | 先证实客户端支持该组合；验证消息、审批和状态一致性，另一端先回答时旧请求不误执行 | SHD-05、SHD-07 |
| 任务运行中退出 TUI 或关闭窗格 | 确认后台任务实际是否继续，列表与通知按选定范围处理 | SHD-04 |
| 中断选定 turn，同时另一个 turn 运行 | 只影响选定目标，不停止共享后台或其他会话 | SHD-04、SHD-05 |
| 后台重启，或 TUI 进程换代 | 旧绑定与旧控制目标失效，重新验证；不靠同目录自动替代 | SHD-01、SHD-02 |
| DodoMux 重启或停止 | 底层工作不被终止；恢复后重新建立绑定和监控基线 | SHD-01、SHD-04 |
| 数据库、日志或 transcript 不可读及格式变化 | 清楚降级，不串会话；保留终端入口 | SHD-01、SHD-08 |
| 独立模式、旧版本和参数探测失败 | 启动行为与选定策略一致，界面不错误宣称具备共享接管能力 | SHD-07 |

涉及退出、关闭、中断、后台重启的复核只能使用隔离或明确可丢弃的运行时；不得为复现问题中断用户正在进行的任务。测试应隔离 `HOME`、Codex 数据目录、`DATABASE_PATH` 和 tmux server。

## 审查结果回填

| 项目 | 当前状态 |
| --- | --- |
| 用户确认的产品边界与 D1–D5 决策 | 待审查 |
| SHD-01–SHD-08 的处置结论与负责人 | 待审查 |
| 共享模式真实复核记录 | 待安排，不能用独立模式结果替代 |
| 现有独立运行补丁保留、调整或撤回 | 待决策，当前未提交 |
| 后续实现与发布授权 | 未由本文建立 |

回填时保留“已复现、静态确认、待验证”的区别，记录复核版本、实际客户端、结果与可公开证据，不附用户凭据、真实 transcript 路径或未脱敏诊断。
