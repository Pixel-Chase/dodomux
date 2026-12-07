# Codex 任务详情与 Claude 会话界面对齐：实施方案

## 状态与范围

- 状态：方案已按审查结论修订，功能待实施。阶段验收区分现有基线、模拟回归和真实 Codex 会话验证。
- 记录时间：2026-12-07。
- 行为基线：`fix/session-navigation` 的 `9ac586c`，包含已保存任务目录和原线程续发。方案初稿见 `2c2117f`。
- 核对环境：WSL2、Codex CLI `0.174.0`。
- 既有证据：基线已在真实会话验证过卸载后发送纯文本，两轮归属同一线程。后续审查核对了源码、0.174.0 schema 和官方文档，8 项现有定向测试通过；另用两条运行中命令复现了错误折叠。技能、图片和中断的真实行为仍按下文验收。

本文不记录会话 ID、socket 路径、技能路径、上传路径或消息正文。

证据等级：

| 等级 | 含义 |
| --- | --- |
| 本次核对 | 本次只读检查中直接看到的事实，限于上述版本和本机 |
| 静态确认 | 源码调用链可直接确认 |
| 待验证 | 推导得出，未经运行证明；实施时必须先验证 |

## 需求

手机上打开一个 Codex 任务，应当和打开一个 Claude 会话的体验一致，不能看起来像两个产品：

1. 能调用技能（skill）。
2. 能附带图片（"上传文件"在本文中指图片，原因见"范围之外"）。
3. 界面一致：输入框、消息列表、批准/提问卡片、运行中状态、头部、错误提示用同一套组件和视觉。

共享组件负责呈现和收集输入。Codex 页面和服务端负责按线程、连接、轮次和审批请求校验操作目标。相关边界见 [项目约定](../../AGENTS.md) 与 [Codex 任务模块说明](../../server/modules/codex-tasks/README.md)。

## 结论

- 0.174.0 的 schema 声明了技能、图片和中断所需的输入。实际执行、删除图片后的续聊和多端状态变化分别验收。
- 分两个阶段。阶段 2 的中断和丰富输入各自验证、各自提交：
  1. **阶段 1：共享对话界面**。复用输入框和列表，保留旧会话发送契约，修正 Codex 工具状态映射。技能和图片入口暂时隐藏。
  2. **阶段 2A：停止当前轮次**。在阶段 1 上独立交付。**阶段 2B：技能与图片**。按 V1、V3、V4、V6 验证后开放相应输入。
- 以下几处有意保持不同，不算割裂：不加终端按钮、不加关闭按钮、不加单任务通知铃；停止只有一个按钮（见"有意保持不同的地方"）。

## 本次核对到的事实

### F1：`turn/start` 与 `turn/steer` 的输入支持技能和图片

**证据等级：本次核对（schema）。**

`TurnStartParams.input` 和 `TurnSteerParams.input` 都是 `UserInput[]`，`UserInput` 的变体有：

| type | 字段 | 本文用途 |
| --- | --- | --- |
| `text` | `text`，可选 `text_elements`（字节区间 + 占位文字） | 正文 |
| `image` | `url` 或 `fileId`，可选 `detail` | 备选（见 V3） |
| `localImage` | `path`，可选 `detail` | 图片，首选 |
| `skill` | `name`、`path` | 技能 |
| `mention` | `name`、`path` | 不在本次范围 |
| `audio` / `localAudio` | — | 不在本次范围 |

`TurnSteerParams` 的必填字段是 `threadId`、`input`、`expectedTurnId`。

### F2：`skills/list` 能按工作目录列出技能

**证据等级：本次核对（schema）。**

- 请求：`{ cwds?: string[], forceReload?: boolean }`，`cwds` 为空时用会话的工作目录。
- 响应：`{ data: [{ cwd, errors, skills: SkillMetadata[] }] }`。
- `SkillMetadata` 必有 `name`、`description`、`enabled`、`path`、`scope`；可选 `shortDescription`、`interface`（含 `displayName`、`shortDescription`、图标）、`pluginId`、`dependencies`。
- `scope` 取值：`user`、`repo`、`system`、`admin`。

### F3：`turn/interrupt` 按 turn id 中断

**证据等级：本次核对（schema）。**

请求 `{ threadId, turnId }`，两者必填；响应为空对象。

### F4：服务端现在只发纯文本

**证据等级：静态确认。**

- `Attachment.sendMessage` 当前只组装 `[{ type: 'text', text }]`。
- `POST /:id/messages` 已读取 `attachment`、`text`、`expectedTurnId` 和 `lastStoredTurnId`。已卸载线程缺少最后一个字段会返回 409；恢复后还会复核最后一轮。
- 没有技能接口和中断接口。
- `presentation.ts` 把用户消息里的 `image` / `localImage` 只算成 `imageCount`，不提供图片内容。

### F5：前端是一套独立的简化界面

**证据等级：静态确认。** 对比 `src/screens/CodexTaskScreen.tsx` 与 `src/screens/SessionScreen.tsx` → `src/components/ConversationPane.tsx` → `src/components/ConversationComposer.tsx`、`src/components/PromptPanel.tsx`：

| 项目 | Claude 会话 | Codex 任务（现状） |
| --- | --- | --- |
| 输入框 | `ConversationComposer`：自动增高、可展开、Enter 发送规则；文字和技能存入 sessionStorage，暂存图片在当前页面内存中按会话保存 | 两行 textarea 和发送按钮 |
| 技能 | `/` 按钮打开选择器 + 行内自动补全，选中后显示为标签 | 无；草稿里 `selectedSkills` 固定存 `[]` |
| 图片 | 选择或粘贴，最多 4 张，缩略图可删除 | 无 |
| 运行中 | "运行中"提示 + 停止按钮（二次确认） | 无提示，不能中断 |
| 批准 / 提问 | `PromptPanel`：琥珀色左边框卡片、图标标题、按钮分主次和危险色 | `Decision`：浏览器原生单选框，按钮都是同一种样式 |
| 消息列表 | `groupTranscriptTurns` 把工具调用折叠成组；"回到底部"按钮；空状态 | 逐条平铺，不分组，没有回到底部按钮 |
| 头部 | `ProviderIcon` + 状态点 + 标题 | 标题 + 右侧 `StatusBadge`（已保存任务显示"可继续"） |
| 版式 | 列表 `px-5`、`space-y-6` | `px-4`、`space-y-4` |
| 出错 | 显示具体错误 | 操作有通用失败提示，草稿目标变化另有复核提示 |

### F6：Claude 侧可复用的图片与技能实现

**证据等级：静态确认。**

- 图片校验和落盘在 `server/modules/dodo/image-uploads.ts`，经 `server/modules/dodo/index.ts` 导出：`validateIncomingImages`（只在内存中校验，拒绝 SVG 和文件头不符的数据，最多 4 张、每张 10 MiB），`persistValidatedImages(key, images, rootDir)`（写入 `0700` 目录、`0600` 文件，后续上传触发清理超过 24 小时的文件）。上传根目录是 `defaultDodoUploadRoot()`。
- `readUserTurnImage` 的规则是：只提供记录里内联的 `data:` 图片，**从不按记录里写的路径去读主机文件**。
- Claude 技能接口 `GET /api/dodo/sessions/:id/skills` 不返回主机路径（`server/routes/dodo-takeover.ts`）。
- Claude 发送技能的方式是把 `/name` 拼到正文前面（`src/utils/composerInput.ts` 的 `composePromptMessage`）。
- `SkillTrigger` 目前只有 `'/'`，`detectSkillQuery` 写死识别 `/`。
- 全局 JSON 请求体上限是 25 MiB，覆盖 Base64、正文和 JSON 外壳。两张各 10 MiB 的 GIF 均可通过单图检查，编码后合计约 26.7 MiB，超过该上限。

## 设计决定

这些决定已经定下，实施时按此执行；如果待验证项推翻了某条前提，按该项写明的回退方案改。

### 前端

1. **`ConversationComposer` 去掉 tmux 依赖。** 用 `draftKey`（草稿存储键）、`agentLabel` 和 `inputLabel` 替换 `sessionId` / `provider` / `paneId`。Claude 继续用会话 id 作 `draftKey`；Codex 用 `'codex/' + threadId`，与现在的草稿键一致，已有草稿不会丢。
2. **技能的两种发送方式。** 输入框新增属性 `skillMode: 'text' | 'structured'`：
   - `'text'`（Claude）：保持现在的行为，用 `composePromptMessage` 把技能拼进正文。Claude 的发送内容必须和改动前逐字节一致。
   - `'structured'`（Codex）：输入框交出正文和选中的技能标识。发送适配器按 V1 组装正文中的 `$name` 和结构化 `skill` 项，处理正文已有同一引用和仅选技能的情况。
   `SendTurnInput` 增加可选的 `skillIds?: string[]`。Codex 标签按选择标识去重，Claude 仍沿用现有的文本拼接。
3. **技能前缀按 agent 区分。** `SkillTrigger` 扩展为 `'/' | '$'`，`detectSkillQuery` 改为接收前缀参数。Codex 用 `$`（用户已确定，2026-12-07），工具栏上的技能按钮显示对应前缀字符。选择器、标签、自动补全的样式两边完全一样。
4. **能力开关。** 输入框增加 `skillsEnabled`、`imagesEnabled` 属性，为 false 时不渲染对应按钮，也不响应粘贴图片。阶段 1 中 Codex 两项都设为 false。
5. **在开始编辑时绑定草稿目标。** 共享输入框在草稿从空变为非空时同步通知调用方，覆盖首次输入文字、选择技能、选择或粘贴图片。异步图片处理在用户选择或粘贴时捕获目标。Codex 页面记录 `threadId`、`attachment`、`activeTurnId` 和 `lastStoredTurnId`，轮询不更新这份快照。清空整份草稿或发送成功后解除绑定。
   - 发送前比较快照和最新详情。目标变化就保留正文、技能和图片，展示最新轮次，首次提交不发请求；用户核对并再次明确发送后才使用新目标。恢复已有草稿而缺少可核对的目标时也需先复核。连接 token 仅在内存使用。
   - 服务端返回 409、413、503 或发送结果未确认时，`onSend` 返回 false，保留草稿并说明原因，不自动重发。
6. **抽出共享消息列表。** 把 `ConversationPane` 中的滚动区域（`groupTranscriptTurns` 分组、跟随底部、加载更早时保持阅读位置、回到底部按钮、空状态）抽成一个与数据来源无关的组件，Claude 和 Codex 都用它。`TaskMessage` 现在已经直接传给 `TranscriptTurnView`，结构上兼容；如果类型检查不通过，在 Codex 侧做一个显式的映射函数，不要放宽 `TranscriptTurn`。Codex 没有 `sessionId`，工具图片和用户图片按现在的方式只显示数量。
   - 阶段 1 同步修正 `server/modules/codex-tasks/presentation.ts` 的映射。当前 `item/started` 已带上 `toolResult`，共享分组会把相邻运行中命令折叠。按实际生命周期和终态生成结果：运行中单独展示，失败单独展示，只有连续两项以上成功且无图片的工具调用参与折叠。实时事件与分页历史使用一致的判定。
7. **批准卡片只共享外观。** 从 `PromptPanel` 抽出卡片外壳（琥珀色左边框、图标 + 标题、正文区）和按钮配色函数，`PromptPanel` 和 Codex 的 `Decision` 都用它。Codex 的答复语义不变：仍按 daemon 的请求 token 提交 `accept` / `decline` / `cancel`，或提交 `{ [questionId]: 选项或文字 }`。**不要**把 Codex 的请求改造成 `PromptPanel` 的"按编号选菜单"模型：Claude 的编号对应屏幕上的菜单行，Codex 的是 daemon 的结构化请求，两者不能互相套用。
   - 配色：`accept` 用主色（mint），`decline` 用危险色，`cancel` 用中性色。权限请求的 `accept` 仍显示"仅本轮允许"。
   - 提问：原生单选框改成和 `PromptPanel` 一样的可选项按钮列表；`freeText` 用和 `PromptPanel` 自定义回答相同样式的文本框。
8. **头部。** 和 Claude 会话视图一样，用 `ProviderIcon`（codex）+ 状态点 + 标题。已保存任务保留"可继续"标识，放在状态点的位置。
9. **错误提示。** 按 `apiFetch` 抛出的 `status` / `code` 显示具体原因，新增 i18n 键（`zh` 和 `en` 都要加）：
   - `409` / `CODEX_STALE`：任务状态已变化，请看清最新内容后再发送（保留草稿）。
   - `503` / `CODEX_OFFLINE`：沿用 `task.offline`。
   - `400` / `INVALID_TASK_INPUT`、`UNKNOWN_SKILL`、图片错误码（`TOO_MANY_IMAGES`、`INVALID_IMAGE_PAYLOAD` 等）：对应的具体说明。
   - HTTP 413：提示附件和正文合计超过请求上限，用户可移除附件后重试。
   - `draftTarget` 不一致：任务有了新进展，请核对后再发送。
   - 其他：沿用 `task.actionError`。

### 后端（阶段 2）

10. **技能接口** `GET /api/dodo/codex-tasks/:id/skills?attachment=<token>`
    - 按 token 取到对应的 attachment（与其他读写一样，token 不符返回 409），用该任务的 `cwd` 调 `skills/list({ cwds: [cwd] })`，已加载任务和已保存任务都适用。
    - 只返回启用项，每项含 `{ id, name, description, scope, trigger: '$' }`。服务端生成不含路径、可在同一任务重新列举时核对的选择标识；同名的不同来源有不同标识。说明依次取 `interface.shortDescription`、`shortDescription`、`description`。选择器展示可区分来源的信息。
    - scope 映射：`repo` → `project`，`user` → `user`，`system` 和 `admin` → `builtin`。
    - **不返回** `path`、`pluginId`、图标路径或 `errors` 里的内容。`errors` 非空时只在服务端计数，不写路径到日志。
11. **发送接口扩展** `POST /api/dodo/codex-tasks/:id/messages`，请求体为 `{ attachment, text, expectedTurnId, lastStoredTurnId?, skillIds?, images? }`。已加载线程沿用现有字段语义。已卸载线程必须显式提交 `expectedTurnId: null` 和页面看到的 `lastStoredTurnId`：有历史时为最后一轮 ID，无历史时为 `null`。缺失与显式 `null` 分别处理。
    - 先做内存校验：正文最多 16000 字符，技能标识最多 8 个且去重，图片复用 `validateIncomingImages`。有效正文、技能、图片至少有一项。客户端按实际序列化的 UTF-8 JSON 字节数预检 25 MiB，计入 Base64、正文和其余字段；预检超限提示减量，服务端保留现有请求体上限及 413。
    - 先核对 attachment 与任务，解析技能。打开旧会话、列技能均保持线程卸载。用户明确发送时复核已保存线程资格，按原 ID 执行 `thread/resume`，检查返回的线程 ID、空闲状态及最后一轮与 `lastStoredTurnId` 一致。缺字段、换连接或另一端已推进轮次均返回 409，不启动或引导任何轮次。
    - 发送时按任务当前 `cwd` 重查选择标识对应的启用项，只使用服务端解析出的 `name` 和 `path`。未知、失效或无法唯一解析的标识返回 400，不调用 `turn/*`。客户端提交的路径不能参与解析。
    - 图片校验通过、目标已确认后，以 `persistValidatedImages('codex/' + threadId, images, uploadRoot)` 暂存本次附件，再构造 `localImage`。上传根目录通过构造参数注入。传输和清理策略以 V3、V4 的实际内容验证为准。
    - 技能的文本引用和结构化项按 V1 核实的格式组装。查技能和写图片都可能耗时，在提交 turn 前再次核对目标和轮次状态；状态变化返回 409，保留草稿。
    - 之后按现有逻辑走 `turn/steer`（运行中）或 `turn/start`（空闲）。
12. **中断接口** `POST /api/dodo/codex-tasks/:id/interrupt`，请求体 `{ attachment, expectedTurnId }`。
    - 首版仅允许已加载、状态为 `RUN`、有进行中轮次且无待处理请求的任务。服务端在操作边界核对连接 token、待处理请求和 `thread/turns/list` 的进行中轮次。任一条件失效返回 409，不恢复线程、不发送中断。
    - 使用首次点击时固定的轮次调用 `turn/interrupt({ threadId, turnId: expectedTurnId })`。RPC 应答表示请求已受理；按该轮最终的 `interrupted` 状态显示停止结果。
    - 与发送共用同一 attachment 的操作锁。其他客户端仍可推进轮次，跨设备竞争由目标轮次校验处理。
13. **共享契约。** 在 `shared/codex-tasks.ts` 中加入 `TaskSkill` 和发送/中断请求体类型，服务端和前端都从这里引用。
14. **日志。** 不记录技能路径、上传路径、图片数据或正文，与 README 中现有规则一致。

### 前端（阶段 2）

15. Codex 详情页打开 `skillsEnabled`、`imagesEnabled`。技能列表在进入页面、拿到 attachment 后请求一次，attachment 变化时重新请求。
16. **运行中提示和停止按钮。** 按第 12 条的条件显示停止按钮。首次点击时固定 `{ threadId, attachment, expectedTurnId: activeTurnId }`，打开二次确认。轮次结束或更换、连接重建、出现待处理请求或离开该任务时撤销确认。确认请求只使用首次点击的快照，服务端 409 后刷新详情，用户需重新选择操作。

## 有意保持不同的地方

| 项目 | 原因 |
| --- | --- |
| 不加终端按钮 | Codex 任务没有 tmux 窗格身份；终端在终端标签页里另行打开（AGENTS.md "Product scope"） |
| 不加关闭按钮 | 结束 Claude 进程和归档 / 结束 Codex thread 是不同的操作，本次不做 |
| 不加单任务通知铃 | `codex-task-monitor` 设计上没有单任务静音（`server/modules/codex-tasks/README.md` "Notifications"）；要加需要先改后端 |
| 停止只有一个按钮 | `turn/interrupt` 只有一种语义 |
| 保留 409 过期语义 | 重连会生成新 token，旧页面不能在新连接上执行操作 |
| 已保存任务可以输入 | 首次发送时先 resume，再 `turn/start`（以前置改动的行为为准） |

## 待验证

以下真实验证在实施对应阶段时执行。使用获准的本机后台和临时目录中的一次性线程，结束后归档验收线程。用户已有任务不作为实验对象。V2 是既定交互选择。

| 编号 | 内容 | 默认做法 | 验证方法 | 不成立时 |
| --- | --- | --- | --- | --- |
| V1 | 所选技能是否生效 | 以官方示例的正文 `$name` 加结构化 `skill` 项为起点 | 用一次性技能定义只有该技能提供的可观察响应；分别经 `turn/start` 和带原轮次 ID 的 `turn/steer` 调用，核对实际结果。通过 `thread/items/list`（旧格式用 `thread/turns/list`）检查输入项、引用次数和顺序。若与本机官方客户端有差异，再对照同一版本 TUI 的记录 | 修正输入组装，重测两条路径；对应路径通过后再开放 |
| V2 | （已决定）Codex 的技能前缀 | 用户已确定用 `$`，不需要验证 | — | — |
| V3 | 后台是否实际收到图片内容 | 先验证 `localImage` | 发送有随机图形和随机标记的测试图，文件名、正文均不含答案。分别通过新轮发送和运行中补充输入要求识别图形，核对实际回答 | 改用 `image` 内联 data URL，重复相同内容验证 |
| V4 | 清理暂存文件并卸载后能否继续使用旧图 | 使用 V3 通过的传输方式 | 第一轮只问图形，把随机标记留作下一轮答案；确认此前的文本对话中没有该标记。删除本次测试源图和暂存副本，确认线程 `notLoaded`。在手机打开原线程，不重新传图，发送下一条任务要求读出标记；核对答案正确、同一 `threadId` 下新增一轮 | 改用经验证的内联传输并复测；仍失败则暂缓图片交付，另行明确持久附件的容量、保留期限和删除方式 |
| V5 | 能否只停止最初选中的轮次 | 只允许 RUN 且无待处理请求 | 在一次性线程停止一个运行轮次，确认该轮最终为 `interrupted`。用可控回归场景在确认期间让 A 结束、B 开始，检查 B 收到零次中断 | 保留中断入口关闭，修正目标绑定后再测。WAIT 和有待处理请求的中断留待单独设计 |
| V6 | 工作目录已不存在时能否区分技能不可用与后台离线 | 显式使用任务的 `cwd` | 在测试目录移除后读取技能列表，并与后台断连的结果分别核对 | 对目录不可用返回对应提示；连接错误沿用离线提示 |

核实协议与记录真实执行结果时，分别标明 CLI 版本、调用路径及是否通过，写入 `server/modules/codex-tasks/README.md` 的兼容性一节。只记录结论。参考 [Codex App Server 技能调用](https://learn.chatgpt.com/docs/app-server#start-a-turn-invoke-a-skill) 和 [同名技能的来源](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills)。

## 实施阶段

### 阶段 0：前置

- `fix/session-navigation` 上的已保存任务目录改动（`9ac586c`）先合入 `main`。
- 各实现分支以包含上述行为的最新 `main` 为基线。阶段 1 合入后，2A 和 2B 可分别提交；2A 只依赖中断验证 V5。并行编辑遵守仓库的独立 worktree 约定。

### 阶段 1：共享对话界面与旧会话续发回归

改动：设计决定 1–9，含 Codex 工具消息的生命周期映射。本阶段只开放纯文本发送。

验收：

- Codex 详情页和 Claude 会话的对话视图使用同一个输入框组件、同一个消息列表组件和同一个卡片外壳；在 375 px 宽的手机视口截图对比，内外边距、圆角、字号、按钮形态一致。
- 把两条运行中命令经 Codex 映射后送入实际分组函数，两条都应单独显示；完成一条、第二条失败时仍分别显示，两条均成功且无图才折叠。实时与历史各测一次。上翻加载时保持阅读位置，可返回底部。
- 批准和提问卡片的答复内容与改动前一致，并通过现有审批回归用例。
- Claude 的发送内容逐字节不变：`composePromptMessage` 的已有测试通过，`skillMode: 'text'` 走原来的路径。
- 在 A 轮开始编辑，另一端开启 B 或连接 token 更新，首次提交发出零次写请求，草稿保留，复核后可显式发送。覆盖清空、恢复草稿及服务端 409、503。
- 真实纯文本续聊回归：从列表打开 `notLoaded` 会话，浏览后仍保持卸载，从页面直接发送，核对新轮完成且前后 `threadId` 相同。模拟后台补测两类结果：无历史时显式传 `null` 可启动第一轮；缺失 `lastStoredTurnId`、旧轮次 ID 或过期 token 均返回 409，后台收到零次 `turn/start` 和 `turn/steer`。

### 阶段 2A：独立交付停止当前轮次

实现设计决定 12、16 及对应请求类型。以下为本阶段验收条件，V5 随中断功能独立验证。

- 手机首次点停止后取消，后台收到零次中断；确认时仍为原连接和 A 轮，只向 A 发一次中断，并观察到该轮最终状态。
- 在确认框打开期间分别模拟 A 结束后 B 开始、连接重建、进入 WAIT、出现审批请求。确认框失效，B 收到零次中断；重放过期确认请求应得 409。已卸载任务的中断请求也应得 409，线程保持卸载。
- 同一连接并发发送与中断只允许一项进入；在另一客户端推进轮次的场景独立验证目标绑定。

### 阶段 2B：技能与图片输入

实现设计决定 2、4、5、10、11、13–15 中的丰富输入部分。以下为本阶段验收条件，技能对应 V1、V6，图片对应 V3、V4。

- **旧会话续发。** 从已卸载的会话分别发送纯文本、仅技能、仅图片以及技能加图片。打开和读取技能列表后仍为 `notLoaded`；有效发送恢复原线程并新增一轮，核对相同 `threadId`、不同 turn ID 与实际回复。在另一端先完成新一轮并再次卸载的场景，旧快照得到 409，原草稿保留。
- **草稿目标。** 用户的首个动作分别为选技能和贴图片，随后电脑端开始新轮次。手机首次提交不发送，正文、已选技能和图片均保留；图片准备期间发生轮次变化也应覆盖。
- **技能身份与效果。** 设置两个同名且可区分效果的技能，逐项选择后验证实际使用所选来源。列表不暴露路径；禁用、删除和未知选择返回明确错误，后台无 turn 调用。仅选技能即可发送，带正文时引用不重复；V1 的新轮与运行中补充两条路径均要有执行证据。
- **图片传输与清理。** 有效图片走 V3 通过的传输路径。走暂存路径时核对目录 0700、文件 0600；V4 核对删除源文件后在原线程读出标记。写入或传输失败时记录结果，明确未提交的临时文件应清理。
- **图片边界。** 非法格式、超单图限制、超过四张均在校验阶段拒绝，无 daemon 调用或文件写入。分别测试编码后完整请求略低于和超过 25 MiB；用两张各 10 MiB 的 GIF 验证页面能在发送前提示总量超限，直接提交超限请求得到 HTTP 413，草稿和附件保留。
- 更新模块 README，记录新接口、技能标识、图片传输及清理规则，以及真实验证通过的 Codex 版本和路径。

## 测试

先运行直接覆盖改动的基线测试：

```sh
node_modules/.bin/tsx --test server/tests/codex-task-takeover.test.ts src/utils/composerInput.test.ts src/utils/groupTranscriptTurns.test.ts
```

- **模拟后台**：扩展接管测试，记录被调用的 thread ID、turn ID 和调用次数。覆盖已卸载续发、连接换代、历史轮次变化、选择标识失效、图片拒收和中断竞争。图片总量的 413 测试需经过真实 JSON 解析中间件。数据库、上传目录和需要的 HOME 均使用隔离目录。
- **前端交互**：通过实际共享输入框触发首个编辑动作，控制轮询更新，再点击发送或确认停止。断言发出的请求、草稿内容和确认框状态。纯函数测试补充触发前缀、技能去重、工具分组、请求大小与错误提示映射。
- **真实会话**：按各阶段验收核对同一线程的前后轮次、技能可观察结果、图片标记和停止终态；与模拟测试证据分别记录。各实现 PR 提交前运行 `npm run verify`。

## 范围之外

- **任意文件上传。** Claude 那边现在也只支持 png/jpeg/gif/webp 图片，Codex 协议没有通用文件输入。如果要做，应该两边一起另立计划（例如上传到受控目录，Claude 发路径文本，Codex 用 `mention`）。
- **历史消息里显示用户图片缩略图。** Codex 历史里的 `localImage` 只有路径，按 F6 的规则不能按记录里的路径读主机文件，所以继续只显示数量。内联 `data:` 图片的显示可以以后单独评估。
- `mention`（引用文件）、模型 / effort / 审批策略切换、音频输入。
- 单任务通知铃、终端入口、关闭任务。
