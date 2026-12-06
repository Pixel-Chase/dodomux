# DodoMux PWA 特性与移动端使用者体验增强需求文档

- **状态**：Draft / 待排期拆解
- **基线版本**：DodoMux `2.0.0`
- **适用范围**：React/Vite PWA 前端（`src/`、`public/`）、手机端接口（`server/routes/dodo-takeover.ts`、`server/routes/settings.js`）及 tmux/通知支撑模块（`server/modules/providers/`、`server/modules/notifications/`）

---

## 1. 背景与目标

DodoMux 已完成核心架构闭环：Passkey 认证、严密的 tmux pane 与进程代际（generation）校验、结构化对话（含图片与 Skill 补全）、自适应 `/shell` 交互式终端与 Web Push 通知。

结合当前代码现状与手机端高频使用场景（**后台并跑多个 Claude Code / Codex 会话 → 锁屏收通知 → 快速识别并切换 → 审批/回复/终端应急 → 管理或关闭已结束任务**），本需求文档整合两大方向的增强：

1. **会话辨识与全生命周期管理**：Agent 专属品牌图标、会话别名、受控会话关闭（含列表左滑触发）。
2. **PWA 原生能力与移动端交互提效**：补齐现有 PWA 半成品闭环、释放后端已有未接入能力、打磨手机长对话与终端交互细节。

### 必须遵守的产品与安全边界

所有需求实现均须严格遵循仓库安全不变量：

- 仅支持 **Claude Code** 与 **Codex**，不引入其他 Agent 或脱离 tmux 的运行路径。
- **tmux 与 Agent transcript 保持权威**；任何写操作、重命名、关闭动作必须在动作边界重新校验完整 tmux 四元组（`socketPath`、`sessionId`、`windowId`、`paneId`）与进程代际（`pid` + `startedAtMs`），身份陈旧或不确定时 **fail-closed（拒绝执行）**。
- 禁止在公开描述符、未认证缓存、推送载荷或日志中暴露凭证、Token、本地敏感路径或未脱敏诊断信息。
- DodoMux 自身异常、重启或升级绝不连带终止用户的 tmux 工作；会话关闭仅能由用户显式操作并二次确认触发。

---

## 2. 会话辨识与生命周期管理（核心新增需求）

### F1. 会话列表与多视图展示 Claude / Codex 专属图标

#### 现状与痛点
- [SessionListScreen.tsx](../../src/screens/SessionListScreen.tsx) 与 [SessionScreen.tsx](../../src/screens/SessionScreen.tsx) 仅以灰色小号文字标注 `Claude` / `Codex`，快速扫视多会话时识别度不足。
- [NewSessionScreen.tsx](../../src/screens/NewSessionScreen.tsx) 与 [TranscriptTurnView.tsx](../../src/components/TranscriptTurnView.tsx) 使用通用的 Material Symbols（`smart_toy` / `code`），语义弱且与列表页不统一。

#### 功能设计
1. **统一图标组件**：新增 `src/components/ProviderIcon.tsx`，以内联 SVG 方式提供高辨识度、离线可用、适配深色模式的专属标识：
   - **Claude**：暖橙/陶土标识色（如 `#D97757` 搭配低透明底色容器）+ 星芒几何标识。
   - **Codex**：独立冷色调标识色（与现有 `success` 绿与 `mint` 主色区分，如青蓝/靛青系）+ 几何徽章标识。
2. **全视图统一覆盖**：
   - 会话列表卡片（`SessionListScreen`）：标题左侧或左上角展示 `ProviderIcon` 徽章，与会话名、状态徽章形成清晰视觉锚点。
   - 会话详情页顶栏（`SessionScreen`）：标题旁展示紧凑型 `ProviderIcon`。
   - 对话消息头（`TranscriptTurnView`）：替换当前 `smart_toy` / `code` 通用图标。
   - 新建会话页（`NewSessionScreen`）：Agent 选择卡片替换为 `ProviderIcon`。
3. **可选筛选增强**：在会话列表筛选栏支持按 Provider 快速过滤（或与状态筛选组合），方便同时混跑两种 CLI 时快速定位。

#### 验收标准
- 无需外网资源，离线/弱网下图标正常渲染。
- 在深色背景（`bg-canvas` / `bg-surface`）下具备清晰对比度；附带 `aria-hidden` 或准确 `aria-label`（无障碍可读）。

---

### F2. 会话别名功能

#### 可行性与技术方案选型
经核查 [session-id.ts](../../server/modules/dodo/session-id.ts) 与 [dodo-takeover.ts](../../server/routes/dodo-takeover.ts)：
- DodoMux 的会话 ID 由不可变的 tmux 坐标 ID（`socketPath` 哈希 + `$sessionId` + `@windowId` + `%paneId`）生成，修改显示名称**不会**破坏 `/session/<id>` 链接或推送跳转。
- **直接 `tmux rename-session` 的局限**：
  1. 当多个 pane 共享同一个 tmux session（如左右分屏分别跑 Claude 与 Codex）时，`rename-session` 会导致所有 pane 名称被一起覆盖，反而更混乱。
  2. tmux session 名称要求同 server 内唯一，且禁用 `:`、`.` 等目标分隔符，对中文长别名不友好。
- **tmux 原生 pane 级自定义选项完全支持**：tmux 支持以 `@` 开头的 pane 级用户选项（DodoMux 已在 [inference-and-spawn.ts](../../server/modules/providers/services/external-cli-sessions/inference-and-spawn.ts) 使用 `tmux set-option` 写入 `PANE_TAGS`）。

**最终采用方案（tmux pane 选项为主 + 单 pane 可选联动）**：

1. **主存储（全场景权威存储）**：使用 tmux pane 级自定义选项 `@dodomux_alias`（执行 `tmux -S <socket> set-option -p -t <paneId> @dodomux_alias <value>`；清空别名时执行 `set-option -p -u -t <paneId> @dodomux_alias`）。
   - 精确绑定到单个 pane，多 pane 分屏互不干扰。
   - 支持中英文、空格与常规标点（建议长度限制 `1~60` 字符，过滤控制字符与换行）。
   - 权威状态随 tmux 存活，DodoMux 重启不丢失，pane 关闭后自动清理无孤儿数据。
2. **可选联动（仅单 pane session）**：当该 tmux session 仅包含当前 1 个 pane 时，弹窗中提供可选勾选项“同时同步到 tmux 会话名”（默认关闭或仅在名称符合 tmux 命名规则时启用），调用 `tmux rename-session -t <sessionId> <name>`；若遇重名或非法字符（含 `:` / `.`），明确提示并保留 `@dodomux_alias` 生效。
3. **标题解析优先级**：
   `pane @dodomux_alias` > 非纯数字的 `tmux session_name` > 工作目录名（basename） > `${provider} (${paneId})`。
4. **全链路透出**：
   - `GET /api/dodo/sessions` 返回 `title`（最终展示名）、`alias: string | null`（显式别名）以及原始 `tmux.sessionName`。
   - 列表搜索支持同时匹配 `alias`、`title`、`tmux.sessionName` 与 `projectPath`。
   - Web Push 通知标题（[notification-orchestrator.service.js](../../server/modules/notifications/services/notification-orchestrator.service.js)）优先使用该别名，让锁屏通知一眼分辨任务。
5. **后端接口与校验**：
   - 新增 `PUT /api/dodo/sessions/:id/alias`（请求体含 `{ alias: string | null, syncTmuxSessionName?: boolean, tmux, generation }`）。
   - 必须经过 `verifyActionTarget` 严格核验 pane 身份与进程代际，陈旧身份返回 `409`。
6. **前端交互入口**：
   - 会话详情页顶栏点击标题 / 编辑图标触发重命名弹窗。
   - 会话列表卡片通过左滑动作区或更多操作菜单触发重命名弹窗，支持一键清除恢复默认名。

#### 验收标准
- 多 pane 同 session 下分别为不同 pane 设置别名互不覆盖。
- 重启 DodoMux 服务后别名依然保留；推送通知标题显示别名。
- 传入过期 generation 或不匹配的 URL session id 时服务端返回 `409` 拒绝写入。

---

### F3. 会话关闭功能（列表左滑触发 + 分级安全确认）

#### 可行性评估
经核查 [tmux-pane-actions.service.ts](../../server/modules/providers/services/tmux-pane-actions.service.ts)，底层已具备经过完整安全验证的三个终止原语，只需封装路由与手机端交互：
- `stopAgentProcess`：向 Agent 进程组发送 `SIGTERM → SIGKILL` 并按启动时间确认退出，保留宿主 shell 与历史。
- `killTmuxPane`：二次校验四元组坐标后执行 `tmux kill-pane -t <paneId>`。
- `killTmuxSession`：校验同一 session 是否包含其他 pane（`otherPanes.length > 0` 且未传 `allowOtherPanes: true` 时返回 `409 TMUX_SESSION_HAS_OTHER_PANES` 拒绝误杀），同时清理 grouped phone view session。

#### 功能设计
1. **后端受控接口**：
   - 新增 `POST /api/dodo/sessions/:id/close`（请求体含 `{ mode: 'stop-agent' | 'kill-pane' | 'kill-session', allowOtherPanes?: boolean, tmux, generation }`）。
   - 强制经 `verifyActionTarget` 重新校验 URL session ID、四元组坐标与进程代际（`pid` + `startedAtMs`）。
   - 关闭成功后主动触发一次 discovery 刷新并广播 `dodo_event`，让所有在线端即时移除该会话。
2. **移动端手势与兜底入口**：
   - **列表左滑**：在 [SessionListScreen.tsx](../../src/screens/SessionListScreen.tsx) 的会话卡片上支持水平左滑露出操作区（如“别名” + 红色“关闭”按钮）。
     - 严格区分横向滑动与纵向滚动角度，避免正常上下滑列表时误触。
     - 同一时刻仅允许展开一张卡片；点击列表其他区域或滚动时自动收起。
     - **严禁全滑直接删除**：左滑仅露出按钮，必须显式点击“关闭”并经过弹窗确认。
   - **非手势兜底入口**：在 [SessionScreen.tsx](../../src/screens/SessionScreen.tsx) 顶栏更多菜单（以及桌面鼠标端卡片悬浮菜单）提供同样的“关闭会话”入口，保证桌面 PWA 与无障碍用户可用。
3. **分级安全确认弹窗**：
   - 弹窗清晰展示：目标会话别名/标题、Provider 图标、tmux paneId 与当前状态。
   - 若会话处于 `RUN` 或 `WAIT` 状态，显示醒目警告（“该会话仍在运行 / 等待确认，关闭可能中断未完成工作”）。
   - 根据 `session.windowSize?.windowPanes`（及后端返回的 `otherPanes` 信息）区分默认动作：
     - **单 pane 会话**：提供主选项“关闭 tmux 会话（`kill-session`）”与次选项“仅停止 Agent 保留终端（`stop-agent`）”。
     - **多 pane 共享会话**：默认仅提供“仅关闭此窗格（`kill-pane`）”与“仅停止 Agent（`stop-agent`）”；如需关闭整个 session 必须明确告知“将同时关闭其余 N 个窗格”并要求显式二次确认（传 `allowOtherPanes: true`）。

#### 验收标准
- 左滑顺滑且不干扰页面上下滚动，不会出现误滑直接杀进程的情况。
- 多 pane 窗口下默认关闭不会误杀同 session 内的编辑器、日志或其他 Agent pane。
- 陈旧 generation / 已被替换的进程发起关闭请求时，服务端 fail-closed 返回 `409` 并刷新提示。

---

## 3. PWA 原生能力与生命周期增强

### F4. Service Worker 更新检测与平滑激活
- **现状缺口**：[sw.js](../../public/sw.js) 已支持 `dodomux:activate` 触发 `skipWaiting()`，但 [main.tsx](../../src/main.tsx) 未监听更新，Standalone PWA 长期滞留旧前端。
- **需求**：
  - 新增 `useServiceWorkerUpdate` Hook：监听 `registration.waiting`、`updatefound`、`controllerchange`，并在页面从后台恢复前台时调用 `registration.update()`。
  - 检测到新版本就绪时，在界面顶部或底栏上方展示非阻塞提示条（“发现新版本 · 点击刷新”）；点击后发送 `dodomux:activate` 并在新 SW 接管后自动 `window.location.reload()`。

### F5. iOS / Android PWA 安装引导与推送前置说明
- **现状缺口**：[usePWAInstall.ts](../../src/hooks/usePWAInstall.ts) 已返回 `isIosSafari` 与 `isInstalled`，但前端未接入 UI；iOS 非 Standalone 模式下开启推送仅提示“不支持”。
- **需求**：
  - 首次登录且 `!isInstalled` 时，在会话列表顶部展示可关闭（记住关闭状态）的轻引导卡：
    - Android / Desktop Chrome：一键触发 `promptInstall()`。
    - iOS Safari：展示清晰步骤提示（“点击分享 → 添加到主屏幕，即可启用独立窗口与锁屏推送”）。
  - 在 [SettingsScreen.tsx](../../src/screens/SettingsScreen.tsx) 的通知区块，当 `isIosSafari && pushPermission === 'unsupported'` 时，将通用不支持文案替换为“添加到主屏幕后即可开启 iOS 推送”指引。

### F6. Manifest 能力补全（横屏支持 + App Shortcuts）
- **现状缺口**：[manifest.json](../../public/manifest.json) 锁定 `"orientation": "portrait"`，导致 Android Standalone 下无法横屏看终端。
- **需求**：
  - 移除强制竖屏限制（改为 `"orientation": "any"` 或省略该字段），配合 [TerminalPane.tsx](../../src/components/TerminalPane.tsx) 现有的 resize 自适应字号逻辑，释放横屏终端与代码浏览体验。
  - 在 `manifest.json` 增加 `shortcuts`：
    - **新建会话**：`url: "/#/new"`
    - **待处理会话**：`url: "/?filter=WAIT"`（前端 [SessionListScreen.tsx](../../src/screens/SessionListScreen.tsx) 初始化时读取 `filter` query 参数并同步默认筛选）。

### F7. 桌面图标角标（Badging API）实时同步
- **需求**：
  - 前台监听 `sessions` 变化，将 `status === 'WAIT'`（可选含 `ERROR`）的数量通过 `navigator.setAppBadge(count)` 同步至桌面图标，数量为 `0` 时调用 `navigator.clearAppBadge()`。
  - [sw.js](../../public/sw.js) 收到 `action_required` 推送时若运行环境支持 `self.navigator.setAppBadge`，同步设置未读角标，用户打开 App 后按实时列表校准。

### F8. Web Push 稳定性与前台去噪
- **需求**：
  - **前台同会话抑制**：`sw.js` 收到 `push` 时遍历 `clients.matchAll({ type: 'window' })`，若已有可见窗口停留在同一 `navigation.href` 会话页，不弹出系统通知横幅，改为向窗口发送消息触发应用内轻提示/刷新。
  - **订阅自动续期**：在 `sw.js` 监听 `pushsubscriptionchange`，当浏览器轮换 push endpoint 时自动使用新订阅重新上报服务端。
  - **绑定状态校对与测试通知**：在设置页接入后端 `device.registered` 检查，并提供“发送测试通知”按钮（新增轻量后端端点 `POST /api/settings/push/test`），方便用户完成部署/配对后即时验证通道是否畅通。

### F9. 离线页自动重连与字体资源本地化
- **需求**：
  - 优化 [sw.js](../../public/sw.js) 离线降级页：提供中英双语友好提示、“立即重试”按钮，并监听 `online` 事件及间隔探测 `/health`，隧道恢复后自动重载页面。
  - 将 [index.html](../../index.html) 依赖的 `JetBrains Mono` 等宽字体（常用字重）本地化打包进静态资源或由 SW 缓存，减少弱网与跨境网络下 Google Fonts 外链导致的渲染延迟与终端字体回退。

### F10. 屏幕常亮（Screen Wake Lock）与轻触觉反馈
- **需求**：
  - 在 [TerminalPane.tsx](../../src/components/TerminalPane.tsx) 提供可选的“保持屏幕常亮”开关（使用 `navigator.wakeLock.request('screen')`，后台自动释放、回到前台自动重新申请，不支持的浏览器优雅隐藏），解决手机架桌边监工时频繁息屏触发终端 detach 的问题。
  - 在支持 `navigator.vibrate` 的设备上，对关键确认动作（审批提交、关闭确认、`Ctrl+C`）提供极克制的短震动反馈（如 `12ms`）。

---

## 4. 使用者视角的核心交互与效率优化

### F11. 单会话通知开关（Session Bell）与全局免打扰
- **现状缺口**：后端 [settings.js](../../server/routes/settings.js) 已完整实现 `POST /api/settings/completion-notifications/status` 与 `PUT /api/settings/completion-notifications`（含 `globalPaused` 与带 revision 校验的 per-session watch），但前端尚未接入。
- **需求**：
  - 会话详情页顶栏及会话列表卡片提供单会话通知开关（铃铛图标），允许静音正在电脑前操作的会话，仅保留需要手机盯守的后台长任务提醒。
  - 设置页通知区增加全局“暂停所有通知（免打扰）”快捷开关，复用后端 `globalPaused` 能力。

### F12. 对话草稿与待发附件防丢失
- **现状缺口**：在 [SessionScreen.tsx](../../src/screens/SessionScreen.tsx) 中从“对话”切换到“原始终端”会直接卸载 [ConversationComposer.tsx](../../src/components/ConversationComposer.tsx)，导致已输入的 Prompt、已选 Skill 与已选图片全部清空。
- **需求**：
  - 按 `sessionId` 将文本草稿与已选 Skills 缓存在内存/ `sessionStorage` 中（退出登录时统一清理，避免敏感信息残留）。
  - 同会话内切换“对话 ↔ 原始终端”时保留草稿与待发送图片附件，切回后无缝继续编辑。

### F13. 多会话审批流与长对话浏览提效
1. **“下一个待处理”快捷流转**：在 `SessionScreen` 中当存在其他 `status === 'WAIT'` 会话时，顶部或审批完成后的状态区展示“下一个待处理 (N) →”快捷胶囊，一键跳转到下一个待审批会话。
2. **吸底“回到底部 / 新审批到达”浮标**：在 [ConversationPane.tsx](../../src/components/ConversationPane.tsx) 向上翻阅历史时，若不在底部则显示“回到底部”悬浮按钮；若此时底部存在待确认 `pendingPrompt` 或新消息到达，浮标高亮为琥珀色提示“有待处理审批 ↓”，点击平滑滚动直达。
3. **连续工具调用卡片折叠**：将连续的多条已完成 `tool` turns 聚合成单个可展开卡片（如“已执行 8 个工具 · 全部成功”），存在运行中或失败项时默认展开，大幅降低手机端翻屏负担。
4. **运行中快捷中断**：`session.status === 'RUN'` 时，在对话底部状态栏旁提供“停止”快捷按钮（带轻量二次确认，底层走受控 `/api/dodo/sessions/:id/input` 发送 `Escape` 或 `Ctrl+C`），无需为打断跑偏任务刻意切去终端。
5. **Assistant 整段复制**：在 [TranscriptTurnView.tsx](../../src/components/TranscriptTurnView.tsx) 为每条 Assistant 回复增加“复制全文”按钮，补充当前仅代码块支持复制的不足。

### F14. 移动端原始终端（TerminalPane）进阶打磨
1. **iOS `visualViewport` 软键盘适配**：监听 `window.visualViewport` 的 `resize` / `scroll` 动态更新视口高度 CSS 变量，解决 iOS Safari 不完整支持 `interactive-widget=resizes-content` 导致的键盘弹出顶飞顶栏或遮挡底行问题。
2. **终端偏好持久化**：将 `fontSize`、`wrap`、`appendEnter` 持久化到 `localStorage`，切会话或重进终端后保持用户习惯。
3. **粘滞 `Ctrl` 键 + 方向键/退格长按连发**：在键条增加可切换点亮的 `Ctrl` 粘滞键（激活后输入软键盘任意字母发送对应控制字符），并为 `↑`/`↓`/`←`/`→`/`⌫` 支持长按连续触发。
4. **终端内链接识别**：支持在终端视图中识别并安全点击输出里的 HTTPS URL（如 PR 链接、构建报告链接）。

### F15. 会话列表信息密度、手动刷新与多端适配
1. **真实采集并展示 Git 分支**：目前 [dodo-takeover.ts](../../server/routes/dodo-takeover.ts#L435) 将 `branch` 硬编码为 `'main'` 且卡片未渲染。后端改为基于 `cwd` 轻量读取当前 Git 分支（带短 TTL 缓存，非 Git 目录返回空字符串），前端在 [SessionListScreen.tsx](../../src/screens/SessionListScreen.tsx) 卡片路径旁以紧凑标签展示。
2. **手动下拉刷新 / 触发重连**：因 [index.css](../../src/index.css) 禁用了 `overscroll-behavior-y`，需在列表页提供应用内下拉刷新手势，并支持点击 [ConnectionPill.tsx](../../src/components/ConnectionPill.tsx) 立即触发一次重连与状态同步。
3. **宽屏 / 平板 PWA 布局适配**：针对 iPad、折叠屏与桌面 Standalone PWA 放宽 `max-w-md` 阅读宽度（如 `md:max-w-2xl`），后续可扩展宽屏左列表右详情的双栏布局。
4. **按压微动效类名修正**：将多处 Tailwind v4 无效缩放写法 `active:scale-0.98` / `active:scale-0.99` 统一修正为 `active:scale-98` / `active:scale-99`（或 `active:scale-[0.98]`）。

---

## 5. 刻意不做的边界（反模式清单）

以下常见 PWA 特性与 DodoMux 安全原则冲突，**明确不在实施范围内**：

1. **不在锁屏通知上提供“一键批准（Approve）” Action**：系统通知无法保障用户看到了最新终端上下文且极易误触；所有审批必须回到应用内对照 `promptId` 与进程代际确认。
2. **不在 Service Worker 中缓存 `/api/dodo/*` 业务数据或对话内容**：保持 API `Cache-Control: no-store`，避免源码片段与会话记录持久化在浏览器离线缓存中。
3. **不做离线输入队列自动重放（Background Sync 发送消息/按键）**：网络恢复后静默补发几分钟前的输入或审批可能命中完全不同的终端状态，必须保持显式失败与手动确认。

---

## 6. 分阶段交付路线图

建议按以下三个阶段拆分独立 `feat/*` PR 落地，每阶段均需补齐单元测试 / 路由测试并通过 `npm run verify`：

| 阶段 | 纳入功能 | 核心目标 |
| :--- | :--- | :--- |
| **Phase 1：高频刚需与半成品闭环** | **F1**（Claude/Codex 图标）、**F2**（会话别名）、**F3**（左滑+安全确认关闭会话）、**F4**（SW 更新提示）、**F5**（iOS 安装与推送引导）、**F6**（解除竖屏锁死 + Shortcuts）、**F12**（草稿/附件防丢失） | 解决“多会话分不清、关不掉、横屏卡死、切终端丢草稿、PWA 不更新”等最直接痛点 |
| **Phase 2：通知掌控与多任务提效** | **F7**（桌面角标）、**F8**（推送前台去噪/续期/测试推送）、**F11**（单会话通知开关 + 全局免打扰）、**F13**（下一个待处理 + 吸底浮标 + 整段复制 + 运行中中断）、**F15**（真实 Git 分支展示 + 下拉刷新 + 样式修正） | 释放后端现成通知控制能力，让多会话并跑与连续审批体验质变 |
| **Phase 3：终端与弱网深度打磨** | **F9**（离线页自动恢复 + 字体离线化）、**F10**（Wake Lock + 轻触觉反馈）、**F13.3**（连续工具折叠组）、**F14**（iOS `visualViewport` + 终端偏好持久化 + 粘滞 `Ctrl`/长按连发 + URL 点击）、**F15.3**（平板/桌面宽屏布局） | 打磨重度终端操作、iOS 软键盘、弱网及多端屏幕下的原生级质感 |
