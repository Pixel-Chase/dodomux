# Codex 任务详情与 Claude 会话界面对齐：实施方案

## 状态与范围

- 状态：用户已确认要做，交由实施者按本文执行。阶段边界、默认取舍和待验证项见下文。
- 记录时间：2026-12-07。
- 代码快照：`9ac586c`（分支 `fix/session-navigation`，尚未合入 `main`）。其中已包含"已保存任务目录"改动（`/codex-tasks/catalog`、`CodexTask.unloaded`、`Attachment.send` 对已保存任务先 `thread/resume` 再 `turn/start`），本文以这批改动的行为为准。
- 核对环境：WSL2、Codex CLI `0.174.0`。
- 本次核对全部只读：阅读源码，用 `codex app-server generate-json-schema --experimental` 导出协议 schema。没有连接 Codex 后台，没有运行测试，没有改动代码。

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

要统一的是**外观和输入能力**，不是**安全语义**。Codex 任务按 thread id 寻址、没有 tmux 窗格身份，这条边界不变（见 AGENTS.md "Product scope"、`server/modules/codex-tasks/README.md`）。

## 结论

- 协议层没有障碍：0.174 的 app-server 原生支持技能输入、图片输入和中断（F1–F3）。差距全部在 DodoMux 实现上：服务端只发纯文本（F4），前端是一套独立的简化界面（F5）。
- 分两个 PR 做：
  1. **阶段 1：纯前端统一**。不改协议，Codex 详情页改用 Claude 会话的共享组件；技能和图片按钮先隐藏。
  2. **阶段 2：补技能、图片、中断**。后端新增/扩展三个接口，前端打开对应按钮，加运行中提示和停止按钮。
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

- `server/modules/codex-tasks/index.ts` 的 `Attachment.send` 组装的 `input` 固定为 `[{ type: 'text', text }]`。
- `server/routes/codex-tasks.ts` 的 `POST /:id/messages` 只读取 `attachment`、`text`、`expectedTurnId`。
- 没有技能接口和中断接口。
- `presentation.ts` 把用户消息里的 `image` / `localImage` 只算成 `imageCount`，不提供图片内容。

### F5：前端是一套独立的简化界面

**证据等级：静态确认。** 对比 `src/screens/CodexTaskScreen.tsx` 与 `src/screens/SessionScreen.tsx` → `src/components/ConversationPane.tsx` → `src/components/ConversationComposer.tsx`、`src/components/PromptPanel.tsx`：

| 项目 | Claude 会话 | Codex 任务（现状） |
| --- | --- | --- |
| 输入框 | `ConversationComposer`：自动增高、可展开、Enter 发送规则、草稿与暂存图片持久化 | 两行 `textarea` + 文字"发送"按钮 |
| 技能 | `/` 按钮打开选择器 + 行内自动补全，选中后显示为标签 | 无；草稿里 `selectedSkills` 固定存 `[]` |
| 图片 | 选择或粘贴，最多 4 张，缩略图可删除 | 无 |
| 运行中 | "运行中"提示 + 停止按钮（二次确认） | 无提示，不能中断 |
| 批准 / 提问 | `PromptPanel`：琥珀色左边框卡片、图标标题、按钮分主次和危险色 | `Decision`：浏览器原生单选框，按钮都是同一种样式 |
| 消息列表 | `groupTranscriptTurns` 把工具调用折叠成组；"回到底部"按钮；空状态 | 逐条平铺，不分组，没有回到底部按钮 |
| 头部 | `ProviderIcon` + 状态点 + 标题 | 标题 + 右侧 `StatusBadge`（已保存任务显示"可继续"） |
| 版式 | 列表 `px-5`、`space-y-6` | `px-4`、`space-y-4` |
| 出错 | 显示具体错误 | 一律显示 `task.actionError` |

### F6：Claude 侧可复用的图片与技能实现

**证据等级：静态确认。**

- 图片校验和落盘在 `server/modules/dodo/image-uploads.ts`，经 `server/modules/dodo/index.ts` 导出：`validateIncomingImages`（只在内存中校验，拒绝 SVG 和文件头不符的数据，最多 4 张、每张 10 MiB），`persistValidatedImages(key, images, rootDir)`（写入 `0700` 目录、`0600` 文件，24 小时后清理）。上传根目录是 `defaultDodoUploadRoot()`。
- `readUserTurnImage` 的规则是：只提供记录里内联的 `data:` 图片，**从不按记录里写的路径去读主机文件**。
- Claude 技能接口 `GET /api/dodo/sessions/:id/skills` 不返回主机路径（`server/routes/dodo-takeover.ts`）。
- Claude 发送技能的方式是把 `/name` 拼到正文前面（`src/utils/composerInput.ts` 的 `composePromptMessage`）。
- `SkillTrigger` 目前只有 `'/'`，`detectSkillQuery` 写死识别 `/`。
- 全局 JSON 请求体上限 25 MB（`server/index.js`），`/api/dodo/codex-tasks` 同样适用。

## 设计决定

这些决定已经定下，实施时按此执行；如果待验证项推翻了某条前提，按该项写明的回退方案改。

### 前端

1. **`ConversationComposer` 去掉 tmux 依赖。** 用 `draftKey`（草稿存储键）、`agentLabel` 和 `inputLabel` 替换 `sessionId` / `provider` / `paneId`。Claude 继续用会话 id 作 `draftKey`；Codex 用 `'codex/' + threadId`，与现在的草稿键一致，已有草稿不会丢。
2. **技能的两种发送方式。** 输入框新增属性 `skillMode: 'text' | 'structured'`：
   - `'text'`（Claude）：保持现在的行为，用 `composePromptMessage` 把技能拼进正文。Claude 的发送内容必须和改动前逐字节一致。
   - `'structured'`（Codex）：正文原样发送，技能名放在单独的 `skills: string[]` 里。
   `SendTurnInput` 增加可选字段 `skills?: string[]`。
3. **技能前缀按 agent 区分。** `SkillTrigger` 扩展为 `'/' | '$'`，`detectSkillQuery` 改为接收前缀参数。Codex 用 `$`（用户已确定，2026-12-07），工具栏上的技能按钮显示对应前缀字符。选择器、标签、自动补全的样式两边完全一样。
4. **能力开关。** 输入框增加 `skillsEnabled`、`imagesEnabled` 属性，为 false 时不渲染对应按钮，也不响应粘贴图片。阶段 1 中 Codex 两项都设为 false。
5. **发送失败时保留草稿。** `onSend` 返回 false 时，输入框保留正文、技能和图片。现在 Codex 的"草稿必须对应开始输入时的 attachment 和 turn"检查（`draftTarget`）挪进 Codex 自己的 `onSend` 实现里，不进共享组件。
6. **抽出共享消息列表。** 把 `ConversationPane` 中的滚动区域（`groupTranscriptTurns` 分组、跟随底部、加载更早时保持阅读位置、回到底部按钮、空状态）抽成一个与数据来源无关的组件，Claude 和 Codex 都用它。`TaskMessage` 现在已经直接传给 `TranscriptTurnView`，结构上兼容；如果类型检查不通过，在 Codex 侧做一个显式的映射函数，不要放宽 `TranscriptTurn`。Codex 没有 `sessionId`，工具图片和用户图片按现在的方式只显示数量。
7. **批准卡片只共享外观。** 从 `PromptPanel` 抽出卡片外壳（琥珀色左边框、图标 + 标题、正文区）和按钮配色函数，`PromptPanel` 和 Codex 的 `Decision` 都用它。Codex 的答复语义不变：仍按 daemon 的请求 token 提交 `accept` / `decline` / `cancel`，或提交 `{ [questionId]: 选项或文字 }`。**不要**把 Codex 的请求改造成 `PromptPanel` 的"按编号选菜单"模型：Claude 的编号对应屏幕上的菜单行，Codex 的是 daemon 的结构化请求，两者不能互相套用。
   - 配色：`accept` 用主色（mint），`decline` 用危险色，`cancel` 用中性色。权限请求的 `accept` 仍显示"仅本轮允许"。
   - 提问：原生单选框改成和 `PromptPanel` 一样的可选项按钮列表；`freeText` 用和 `PromptPanel` 自定义回答相同样式的文本框。
8. **头部。** 和 Claude 会话视图一样，用 `ProviderIcon`（codex）+ 状态点 + 标题。已保存任务保留"可继续"标识，放在状态点的位置。
9. **错误提示。** 按 `apiFetch` 抛出的 `status` / `code` 显示具体原因，新增 i18n 键（`zh` 和 `en` 都要加）：
   - `409` / `CODEX_STALE`：任务状态已变化，请看清最新内容后再发送（保留草稿）。
   - `503` / `CODEX_OFFLINE`：沿用 `task.offline`。
   - `400` / `INVALID_TASK_INPUT`、`UNKNOWN_SKILL`、图片错误码（`TOO_MANY_IMAGES`、`INVALID_IMAGE_PAYLOAD` 等）：对应的具体说明。
   - `draftTarget` 不一致：任务有了新进展，请核对后再发送。
   - 其他：沿用 `task.actionError`。

### 后端（阶段 2）

10. **技能接口** `GET /api/dodo/codex-tasks/:id/skills?attachment=<token>`
    - 按 token 取到对应的 attachment（与其他读写一样，token 不符返回 409），用该任务的 `cwd` 调 `skills/list({ cwds: [cwd] })`，已加载任务和已保存任务都适用。
    - 只返回 `enabled` 的技能，每项只含 `{ name, description, scope, trigger: '$' }`。`description` 依次取 `interface.shortDescription`、`shortDescription`、`description`。
    - scope 映射：`repo` → `project`，`user` → `user`，`system` 和 `admin` → `builtin`。
    - **不返回** `path`、`pluginId`、图标路径或 `errors` 里的内容。`errors` 非空时只在服务端计数，不写路径到日志。
11. **发送接口扩展** `POST /api/dodo/codex-tasks/:id/messages`，请求体为 `{ attachment, text, expectedTurnId, skills?, images? }`。
    - 先在内存中校验，不碰 daemon：`text` 长度不超过 16000；`skills` 是去重后的字符串数组，最多 8 个，每个名字匹配保守的正则（例如 `^[\w.:-]{1,128}$`）；`images` 交给 `validateIncomingImages`（经 `@/modules/dodo/index.js` 引入，遵守跨模块导入规则）。`text`、`skills`、`images` 至少一项非空。
    - 然后在 `Attachment.send` 里沿用现有流程：确认任务当前状态（已保存任务先 resume），检查 `expectedTurnId`。
    - 技能：用 `skills/list` 按任务的 `cwd` **重新查找**，要求名字完全一致且 `enabled`，用查到的 `path` 组装 `{ type: 'skill', name, path }`。查不到就返回 400 `UNKNOWN_SKILL`，什么都不发送。**客户端永远不能提供路径。**
    - 图片：任务状态确认之后、发送 turn 之前调用 `persistValidatedImages('codex/' + threadId, images, uploadRoot)`，组装成 `{ type: 'localImage', path }`（见 V3）。上传根目录和 Claude 共用 `defaultDodoUploadRoot()`，通过 `CodexTasks` 的构造参数注入，方便测试使用临时目录。
    - `input` 的顺序：正文（非空时）、图片、技能。如果 V1 验证发现官方客户端用的顺序或写法不同，以官方客户端为准。
    - 之后按现有逻辑走 `turn/steer`（运行中）或 `turn/start`（空闲）。
12. **中断接口** `POST /api/dodo/codex-tasks/:id/interrupt`，请求体 `{ attachment, expectedTurnId }`。
    - token 不符、任务是已保存状态、任务不在 `RUN` / `WAIT`，或用 `thread/turns/list` 读到的进行中 turn 和 `expectedTurnId` 不一致：一律返回 409，不调用 `turn/interrupt`。
    - 通过后调用 `turn/interrupt({ threadId, turnId: expectedTurnId })`。
    - 与 `send` 共用 `sending` 锁，防止同时发送和中断。
13. **共享契约。** 在 `shared/codex-tasks.ts` 中加入 `TaskSkill` 和发送/中断请求体类型，服务端和前端都从这里引用。
14. **日志。** 不记录技能路径、上传路径、图片数据或正文，与 README 中现有规则一致。

### 前端（阶段 2）

15. Codex 详情页打开 `skillsEnabled`、`imagesEnabled`。技能列表在进入页面、拿到 attachment 后请求一次，attachment 变化时重新请求。
16. **运行中提示和停止按钮。** 任务为 `RUN`、有 `activeTurnId` 且没有待处理请求时，显示和 Claude 一样的"运行中"提示和"停止"按钮；点击后二次确认，确认后调用中断接口并带上当前 `activeTurnId`。Codex 只有一个"停止"选项，没有 Esc / Ctrl-C 二选一。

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

实施者需要先验证这些项（V2 已决定，不用验证）再写依赖它们的代码。验证要连接用户正在运行的 Codex 后台，并新建一个一次性任务（放在临时目录、不在用户项目里）：**动手前先征得用户同意**，验证完把该任务归档。不要在用户已有的任务里做实验。

| 编号 | 内容 | 默认做法 | 验证方法 | 不成立时 |
| --- | --- | --- | --- | --- |
| V1 | `skill` 输入项和正文的关系：官方客户端在正文里是否也写 `$name`，是否用 `text_elements` 标出区间，`input` 的顺序 | 正文原样发送，技能只作为 `skill` 项 | 在一次性任务里用官方 Codex TUI 调用一次技能，再用 `thread/read` 看该条 `userMessage` 的 `content` 结构（只看结构，不记录正文） | 按官方客户端的写法组装 |
| V2 | （已决定）Codex 的技能前缀 | 用户已确定用 `$`，不需要验证 | — | — |
| V3 | daemon 能否读取 DodoMux 上传目录里的 `localImage`（同一用户，目录权限 0700） | `localImage` | 在一次性任务里发一张图，看 turn 是否正常、模型是否看到图片 | 改用 `image` + `data:` URL，并验证 daemon 接受 data URL |
| V4 | 上传文件 24 小时后被清理，是否影响已发送 turn 的历史或之后的 resume | 不影响（预期发送时图片已编码进记录） | 发图后删除该文件，再 `thread/read` 并 resume | 该 thread 的上传文件不参与 TTL 清理，并在 README 记录 |
| V5 | turn 带着待处理批准请求时被中断，daemon 是否发出 `serverRequest/resolved` | 是；界面靠下一次刷新更新 | 在一次性任务里触发命令批准，然后中断 | 中断成功后主动丢弃该 turn 的待处理请求 |
| V6 | 工作目录已不存在时 `skills/list` 的行为 | 返回空列表或 `errors`，不抛错 | 对一个不存在的目录调用 | 捕获错误，返回空列表 |

验证结论记到 `server/modules/codex-tasks/README.md` 的 "Codex compatibility" 一节（只写结论，不写路径和正文），并把 `skills/list`、`turn/interrupt` 加进"已对照 0.174.0 schema 核对"的方法列表。

## 实施阶段

### 阶段 0：前置

- `fix/session-navigation` 上的已保存任务目录改动（`9ac586c`）先合入 `main`。
- 从最新的 `main` 开分支，一个阶段一个分支：`feat/codex-task-ui-parity`、`feat/codex-task-input-parity`。按 AGENTS.md "Working safely"，并行工作要用独立的 worktree，新 worktree 先执行 `npm ci`。

### 阶段 1：纯前端统一（PR 1）

改动：设计决定 1–9。

验收：

- Codex 详情页和 Claude 会话的对话视图使用同一个输入框组件、同一个消息列表组件和同一个卡片外壳；在 375 px 宽的手机视口截图对比，内外边距、圆角、字号、按钮形态一致。
- Codex 的工具调用折叠成组；离开底部时出现"回到底部"按钮；加载更早消息时阅读位置不跳。
- 批准和提问卡片的答复内容与改动前一致（已有服务端测试不需要修改）。
- Claude 的发送内容逐字节不变：`composePromptMessage` 的已有测试通过，`skillMode: 'text'` 走原来的路径。
- 发送失败（409、503、`draftTarget` 不一致）时草稿保留，显示具体原因。
- 已保存任务可以输入，首次发送后状态正常切换。

### 阶段 2：技能、图片、中断（PR 2）

改动：设计决定 10–16，先完成 V1 和 V3–V6。

验收：

- 技能接口的响应不包含任何路径；不在 `enabled` 中的技能不出现。
- 发送未知技能名返回 400，daemon 不收到任何 `turn/*` 调用。
- 无效图片在任何 daemon 调用和磁盘写入之前就返回 400。
- 有效图片写入上传根目录下以 `codex/<threadId>` 哈希命名的子目录，文件权限 0600，作为 `localImage` 发出（若 V3 不成立则按回退方案）。
- 中断时 turn id 不符、token 过期或任务是已保存状态，都返回 409，且不调用 `turn/interrupt`。
- 中断和发送不能同时进行。
- README 更新：接口表、规则（技能在服务端按名字解析、路径不出服务端；图片的校验与存放；中断绑定 turn id）和兼容性说明。

## 测试

先运行直接覆盖改动的最小测试（本仓库的 `npx` 是 pnpm 包装，请直接用本地 `tsx`）：

```sh
node_modules/.bin/tsx --test server/tests/codex-task-takeover.test.ts
node_modules/.bin/tsx --test src/utils/composerInput.test.ts
```

提交前运行完整检查：`npm run verify`。

需要新增的测试：

- **服务端**（在 `server/tests/codex-task-takeover.test.ts` 的假 daemon 上扩展，补上 `skills/list`、`turn/interrupt` 的模拟）：
  - 技能接口：去掉路径和未启用的技能；scope 映射正确；token 过期返回 409。
  - 发送：未知技能返回 400 且没有 turn 调用；技能项使用服务端查到的路径；图片校验失败时没有 daemon 调用、没有写文件；图片写入临时上传目录且权限为 0600；已保存任务带技能和图片发送时，先 resume 再 `turn/start`，且 `input` 内容完整；运行中任务走 `turn/steer` 且 `expectedTurnId` 一致。
  - 中断：turn id 不符、token 过期、已保存任务都返回 409，且没有 `turn/interrupt` 调用；正常情况只用页面看到的 turn id 中断一次；与发送互斥。
  - 测试不能写到真实的 `HOME` 或 `~/.dodomux`；上传根目录用临时目录。
- **前端纯函数**（`node:test`）：`detectSkillQuery` 支持 `$` 前缀；`structured` 模式下正文不拼技能；`text` 模式下结果与原来一致；错误码到 i18n 键的映射。

## 范围之外

- **任意文件上传。** Claude 那边现在也只支持 png/jpeg/gif/webp 图片，Codex 协议没有通用文件输入。如果要做，应该两边一起另立计划（例如上传到受控目录，Claude 发路径文本，Codex 用 `mention`）。
- **历史消息里显示用户图片缩略图。** Codex 历史里的 `localImage` 只有路径，按 F6 的规则不能按记录里的路径读主机文件，所以继续只显示数量。内联 `data:` 图片的显示可以以后单独评估。
- `mention`（引用文件）、模型 / effort / 审批策略切换、音频输入。
- 单任务通知铃、终端入口、关闭任务。
