# Codex 共享后台问题：处理方案与对原审查的复核

## 状态与范围

- 状态：待用户交叉比对；本文是方案建议，不授权实施。
- 记录时间：2026-12-06。
- 对应问题记录：[codex-shared-daemon-review.md](../issue/codex-shared-daemon-review.md)（下称"原审查"），沿用其 SHD-01 – SHD-08 与 D1 – D5 编号。
- 代码快照：`6ad6432`，分支 `fix/codex-transcript-runtime`，含未提交的 `--no-daemon` 补丁。
- 核对环境：WSL2、Codex CLI `0.174.0`。
- 本次核对全部为只读：阅读源码、查看 CLI 帮助、导出 app-server 协议 schema、对 Codex 日志库做脱敏统计。没有启动、停止或连接任何 Codex 后台，没有运行测试，没有改动代码。

本文不记录会话 ID、PID、transcript 路径、socket 路径或日志正文。

证据等级沿用原审查，并增加一项：

| 等级 | 含义 |
| --- | --- |
| 本次核对 | 本次只读检查中直接看到的事实，限于上述版本和本机 |
| 静态确认 | 源码调用链可直接确认 |
| 待验证 | 推导得出，未经运行证明 |
| 设计假设 | 方案成立所依赖、尚未验证的前提 |

## 结论

建议分两层处理：

1. **第一层（建议现在做）**：DodoMux 新建的 Codex 会话默认独立模式并提供显式选择；通知链路按绑定等级放行；移除共享后台下的推测式匹配；对无法验证的会话明确说明原因并保留终端。
2. **第二层（仅在需要官方 App 共用运行中会话时做）**：在窗格内放一个桥接进程，由它写出"当前 thread"的进程绑定回执。先做隔离原型，验证通过再实现。

不建议继续在共享后台上扩展推测式匹配，也不建议用 hooks、日志或屏幕文字作为绑定来源。

需要用户决定的只有一件事：**官方 App 接管 DodoMux 启动的运行中会话，是否为必须需求。** 不是，则第一层即终点；是，则追加第二层。第一层的步骤 1、2 不受此决定影响。

## 本次核对到的事实

### F1：0.174 的 app-server 协议不提供"连接 → 当前 thread"的关联

**证据等级：本次核对。**

用 `codex app-server generate-json-schema --experimental` 导出协议后检查：

- `thread/loaded/list` 的响应只有线程 ID 数组和分页游标。
- `server/diagnostics` 的响应只有进程信息和计量值。
- `initialize` 的客户端信息只有 `name`、`title`、`version`，没有 PID 或终端标识。
- 请求与通知列表中没有列出连接、订阅者或"某客户端当前查看的 thread"的方法。`remoteControl/client/list` 面向远程控制配对的客户端，未见其与本地 TUI 连接有关（未实际调用，待验证）。

含义：原审查 D4 中"原生运行时凭据或身份事件"这一来源，在该版本里不能靠作为第二个客户端去查询后台获得。只是连接后台并读取接口，解决不了 SHD-01。

### F2：共享模式下 TUI 进程自己的日志不能充当回执

**证据等级：本次核对（样本为本机日志库中 3 个共享模式 TUI 进程）。**

对 `logs_2.sqlite` 做按进程、按 target 的计数统计：共享模式的 TUI 进程主要写入渲染增量（`codex_tui::markdown_stream` 等），`thread_id` 列几乎全部为空。带线程 ID 的记录只在翻阅历史页（`codex_tui::app::history_pagination`）时出现，3 个样本中 2 个各有 1 条，1 个没有。

含义：不存在"TUI 进程稳定记录自己当前 thread"的日志行。现有 `readCodexRenderAnchor` 只能取渲染文本做内容比对，这正是它只能得出 `inferred` 的原因。

### F3：`inferred` 只在对话路由被拦截，通知链路没有绑定判断

**证据等级：静态确认。与原审查 SHD-03 一致。**

- 全仓库非测试代码中，对 `'inferred'` 的判断只有一处：`server/routes/dodo-takeover.ts` 的 `scanHostSessions`（`ext.binding === 'inferred'` → `transcript = 'unverified'`）。
- `server/modules/notifications/`、`external-session-activity.service.ts`、`completion-target-identity.service.ts` 的非测试代码中没有出现 `binding`。
- `provider-runtime-inference.ts` 的 `applyInferredProviderSessionIds` 对推测结果同样写入 `providerSessionId`，只是把等级标为 `inferred`。

含义：推测得到的会话 ID 会随 `providerSessionId` 进入通知和活动解析。这一条对所有 `inferred` 来源成立，不限于共享后台。

### F4：共享后台推测匹配的产出没有合法的展示消费方

**证据等级：静态确认调用关系；"无其他消费方"待实施前复核。**

`inferSharedCodexForkIds`（`codex-fork-inference.ts`，397 行）只被 `inference-and-spawn.ts` 调用，结果恒为 `inferred`。结合 F3：对话展示用不上它，它的实际去向是 F3 所述的通知与活动链路。它读取 `state_5.sqlite`、`logs_2.sqlite`、rollout 尾部和 tmux 屏幕，文件名、表结构和日志 target 都是硬编码的内部格式。

该文件的注释写的是"display-only binding"，说明它原本用于展示；现行安全约束（AGENTS.md）已不允许按文字推测展示对话。两者已经不一致。

### F5：CLI 侧可用的启动形态

**证据等级：本次核对（仅 `--help` 输出）。**

- `codex --no-daemon`：不使用共享后台，即使后台已在运行。
- `codex --remote <ADDR>`：TUI 连接指定的 app-server 端点，支持 `unix://PATH`。
- `codex app-server --listen unix://PATH`：独立监听的 app-server。
- `codex app-server proxy`：把 stdio 字节转发到运行中后台的控制 socket。
- 协议中存在 `turn/interrupt`、`thread/start`、`thread/resume`、`thread/fork`、`thread/unsubscribe`，通知中存在 `turn/started`、`turn/completed`、`thread/started`、`thread/closed`、`serverRequest/resolved`。

这些只说明接口存在，不说明其行为。第二层方案依赖它们，见"设计假设"。

## 对原审查的复核意见

| 编号 | 复核结论 | 说明 |
| --- | --- | --- |
| SHD-01 | 同意，并补充 | 根因成立。补充 F1、F2：该版本没有可供被动读取的可信来源，所以修复方向只能是"改变启动方式"或"接受未验证"。 |
| SHD-02 | 同意 | 独立模式下由现有的打开文件证据处理；共享模式下没有任何切换信号，只有第二层能覆盖。 |
| SHD-03 | 同意，建议提高为最优先 | 见 F3。这是当前唯一不依赖产品决策、范围也超出共享后台的正确性缺口。 |
| SHD-04 | 同意 | 第一层只做命名和说明；thread 级中断需要第二层。 |
| SHD-05 | 同意，建议第一层不处理 | 现有窗格保护仍有效。默认独立模式后，跨客户端并发在 DodoMux 启动的会话上不成立；手动共享会话没有对话视图和审批卡片，也不产生旧卡片问题。 |
| SHD-06 | 同意，建议直接排除 hooks | hooks 由后台执行、环境属于后台，方向上无法证明窗格归属，不值得做原型。 |
| SHD-07 | 部分不同意 | 见下文"与原审查的分歧"。 |
| SHD-08 | 同意，建议以移除代替维护 | 见 F4。与其为没有合法消费方的匹配承担升级成本，不如删除。 |

### 与原审查的分歧

**D1 的默认值。** 原审查建议"若需要与官方 App 共用运行时，保留默认共享模式，把独立模式作为显式兼容选项"。本文建议相反：DodoMux 新建的会话默认独立模式，共享模式作为显式选项。理由：

- DodoMux 的定位是手机上的控制与观察面，对话展示是核心功能；按 F1、F2，共享模式下该功能在当前版本无法成立。
- 默认共享意味着 DodoMux 自己创建的会话默认只有终端可用，而用户并未做任何选择。
- 默认独立不修改用户配置，不影响用户手动启动的 Codex，也不停止已有后台；影响范围只是 DodoMux 自己启动的进程。

这一分歧取决于产品目标。如果官方 App 接管是必须需求，原审查的默认值更合理，并且应当做第二层。

**D4 的优先顺序。** 原审查把"原生运行时凭据"、"经过验证的 hook 关联"、"专用 app-server/TUI 接入流程"并列为待原型的候选。本文认为前两项可以直接排除（F1、SHD-06），只有第三项值得做原型，且形态应是窗格内的桥接进程，而不是让 DodoMux 服务端充当客户端。

## 第一层方案

目标：不依赖 Codex 内部格式；独立模式下功能完整，共享模式下明确降级；删除的代码多于新增的。

| 步骤 | 内容 | 对应问题 | 是否依赖 D1 |
| --- | --- | --- | --- |
| 1 | 通知链路按绑定等级放行 | SHD-03、D5 | 否 |
| 2 | 移除共享后台推测匹配 | SHD-08、SHD-01 | 否 |
| 3 | 启动方式改为显式选项，默认独立 | SHD-07、D1 | 是 |
| 4 | 未验证会话说明原因 | SHD-01 | 否 |
| 5 | 关闭操作在共享模式下改名和说明 | SHD-04、D3 | 否 |

### 步骤 1：通知链路按绑定等级放行

- 把绑定等级传入完成目标解析和活动解析；`inferred` 不解析 thread 级活动，不生成完成通知，不生成指向具体对话的跳转。
- 仅依赖窗格本身的提示（例如由屏幕判定的"需要输入"）不受影响，仍指向该窗格的终端。
- 涉及：`completion-target-resolver.service.ts`（`resolveExternalCompletionTarget`、`hasMappedActivityEvidence`）、`external-turn-monitor.service.ts`、`external-session-activity.service.ts`（`resolveExternalSessionActivityUncached`）、`completion-target-identity.service.ts`。
- 测试：无绑定、`inferred`、`observed`、`tagged` 四种情况；绑定等级在监控期间由 `observed` 变为 `inferred` 时已有游标和去重状态的处理。

实施前需确认：现有"需要输入"检测中，哪些分支来自屏幕、哪些来自 transcript。只有前者可以在 `inferred` 下保留。

### 步骤 2：移除共享后台推测匹配

- 删除 `codex-fork-inference.ts`、其测试 `codex-fork-inference.test.ts`，以及 `inference-and-spawn.ts` 中的调用。
- 结果：手动启动的共享模式 TUI 没有 `providerSessionId`，直接显示为未验证，终端入口不变。
- 实施前需复核两点：
  - 除对话路由和通知链路外，是否还有地方使用推测得到的 `providerSessionId`（例如列表标题、会话去重）。
  - 该模块对"已有 resume ID 的会话在 TUI 内 fork"的处理，移除后是否由独立模式的打开文件证据覆盖；共享模式下该场景将显示启动时的 resume ID 对应的会话，需决定是否同时把它降为未验证（见"未决问题"）。

如果用户希望保留该匹配以备后用，替代做法是保留代码但确保步骤 1 完成，此时它不再有任何效果，仍承担 SHD-08 的维护成本。不建议。

### 步骤 3：启动方式显式化

- 新建 Codex 会话的接口和界面增加运行方式选项：独立（默认）或共享后台。
- 独立：沿用当前补丁，探测到 `--no-daemon` 支持时添加；旧版本或探测失败时不添加。
- 共享：不添加参数，界面注明"此模式下只提供终端，不显示对话"。
- 当前补丁的静默自动添加改为受该选项控制；`server/modules/providers/README.md` 中的说明同步更新。
- 测试：两种选项、旧版本、探测失败；界面不得在共享模式下宣称可显示对话。

### 步骤 4：未验证原因

- 会话列表和详情在 `unverified` 或无绑定时给出原因，而不是空对话。Codex 窗格且存在共享后台进程时，说明"此会话运行在共享后台，无法确认对话归属，请使用终端"。
- 原因的判定只用于文案，不得用于授权任何展示或写操作。
- 不在响应中暴露 transcript 路径、socket 或进程信息。

### 步骤 5：关闭操作

- 共享模式下 `stop-agent` 的界面文案改为"退出前端"，并说明后台任务可能继续运行。
- 不提供 thread 级中断；用户可在终端中按 Esc。
- 不通过停止共享后台来停止任务。
- 行为本身不变，只改命名和说明；"退出 TUI 后后台任务是否继续"仍需按原审查矩阵在隔离环境验证后再写入文案。

### 第一层的代价

- DodoMux 启动的独立会话不能被官方 App 接管为运行中会话。保存的历史和按 ID 恢复不受影响（待验证，原审查 SHD-07 同样未验收）。
- 手动启动的共享模式 TUI 只有终端，没有对话视图和 thread 级通知。
- SHD-02 在独立模式下仍依赖现有 `selectObservedCodexThread` 的选择策略，其真实切换场景仍待验证，本层不改变。

## 第二层方案：窗格内桥接进程与回执

仅在官方 App 共用运行中会话为必须需求时进行。

### 思路

让绑定由构造保证，而不是事后推断。与现有 Claude 运行时回执是同一模型，AGENTS.md 已将 runtime receipt 列为合法绑定来源。

1. DodoMux 在窗格中启动一个小的桥接进程，而不是直接启动 `codex`。
2. 桥接进程创建该窗格专用的 unix socket，再启动 `codex --remote unix://<专用 socket>`，把双向流量原样转发到共享后台的控制 socket。
3. 桥接进程只被动识别少数方法：`thread/start`、`thread/resume`、`thread/fork`、`thread/unsubscribe`、`turn/started`、`turn/completed`、审批类请求和 `serverRequest/resolved`。其余字节不解析、不修改。
4. 它把"该 TUI 当前的 thread"写入回执文件，回执带桥接进程和 TUI 的 PID 与启动时间。
5. DodoMux 服务端只读取回执，按现有规则核对窗格身份和进程代次。

### 覆盖范围

| 问题 | 覆盖方式 |
| --- | --- |
| SHD-01 | 回执是进程绑定证据，同目录多个 TUI 各有各的桥和回执 |
| SHD-02 | `/new`、`/resume`、`/fork` 都经过桥，回执随之更新 |
| SHD-03 | thread 级通知以回执中的 thread 为准 |
| SHD-05 | 审批请求有请求 ID，另一端先回答时可见 `serverRequest/resolved` |
| SHD-07 | 会话仍在共享后台，官方 App 可接入 |
| SHD-04 | 可选：经桥发送 `turn/interrupt`。这是写操作，需单独授权和验收，不随回执一并上线 |

### 设计假设（全部未验证）

- `--remote unix://PATH` 连接共享后台时，行为与默认直连一致，包括启动、恢复、审批和断线表现。
- 共享后台的控制 socket 可由桥接进程连接，帧格式可在不理解全部协议的前提下逐帧转发。
- 桥接进程能可靠区分属于"当前可见 thread"的事件，尤其是 TUI 同时订阅多条 thread 时。
- 桥接进程退出时，TUI 的表现可接受，且后台任务不受影响。

### 约束

- 桥接进程必须活在窗格的进程树内，不依赖 DodoMux 服务端存活；DodoMux 重启、升级、卸载不得中断它。
- 识别失败、帧格式不符、回执过期时，回执置为未知，回退终端，不猜测。
- 回执放在权限受限的私有目录，不进入日志、推送内容或公开描述。
- 只覆盖经桥接启动的会话。用户手动启动的共享 TUI 仍为未验证。
- 协议标注为 experimental，每次 Codex 升级后需复核被识别的方法。

### 原型验收（隔离环境）

隔离 `HOME`、Codex 数据目录、`DATABASE_PATH` 和 tmux server，使用可丢弃的后台：

1. 经桥启动的 TUI 能正常开始、恢复、分叉会话，输入和审批与直连无差别。
2. 回执在 `/new`、`/resume`、`/fork` 后各自更新为正确的 thread。
3. 同目录两个经桥启动的 TUI 回执互不串扰。
4. 终止桥接进程：记录 TUI 表现，确认后台 turn 是否继续。
5. 终止并重启 DodoMux 服务端：桥和 TUI 不受影响，恢复后回执仍可读且通过代次校验。
6. 官方客户端接入同一 thread 并先回答审批：桥能看到已处理事件。此项以实际客户端支持为前提。

任何一项不成立，第二层不进入实现。

## 对 D1 – D5 的建议

| 决策 | 建议 | 与原审查 |
| --- | --- | --- |
| D1 默认启动方式 | 显式选择，默认独立模式 | 不同，见"与原审查的分歧" |
| D2 跟踪对象 | 只跟随 tmux 窗格当前可见的 thread | 一致 |
| D3 停止操作 | 分别命名；第一层不提供 thread 级中断 | 一致，范围更小 |
| D4 可信绑定来源 | 排除 hooks、日志和屏幕文字；需要时做窗格内桥接回执 | 候选范围收窄 |
| D5 无可信 thread 时的通知 | 区分窗格级与 thread 级，`inferred` 只给窗格级 | 一致 |

## 未决问题

1. 官方 App 接管 DodoMux 启动的运行中会话是否为必须需求。决定是否做第二层，并影响 D1 默认值。
2. 步骤 2 是删除还是保留推测匹配代码。
3. 共享模式下，启动参数带 resume ID 的 TUI 目前可获得进程绑定证据，但按 SHD-02，在 TUI 内切换后该证据会过期且没有信号。是否在检测到共享模式时把这类绑定也降为未验证，需要决定；降级更安全，代价是手动 `codex resume <id>` 的共享会话失去对话视图。
4. 步骤 4 中"存在共享后台进程"的判定方式和文案。

## 建议的实施顺序

1. 步骤 1，独立 PR，附四种绑定等级的测试。
2. 步骤 2，独立 PR；先完成"无其他消费方"的复核。
3. 用户确定 D1 后：步骤 3、4、5，并处理当前未提交补丁。
4. 如需第二层：先做原型验收并回填结果，再另行评审实现方案。

每一步先运行直接覆盖改动的最小测试，再运行 `npm run verify`。

## 本文未做的事

- 未运行任何测试，未复验原审查中的真实复现结果。
- 未连接或操作任何 Codex 后台，F1 只基于导出的 schema，F5 只基于帮助输出。
- 未审查通知模块内部全部分支，F3 基于关键字检索和原审查列出的调用链。
- 未验证第二层的任何设计假设。
- 未核对官方文档链接的当前内容。
