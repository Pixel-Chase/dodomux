# DodoMux 架构审查台账

审查基线为 `main` 的 `5ad69f8`（2.0.0）。四项问题经代码走查均确认存在，已在同一分支修复。修复后 `npm run verify` 在 Node 22.22.2 下通过，共 632 项测试。每项末尾列出尚未覆盖的部分。

## 01　手机切换会话或进程换代后，页面是否仍对应原先选择

**结论：存在，已修复。**

- 页面把同一个 `activeSession.generation` 同时当作预期值和实际值，比较恒为真。Agent 在同一窗格重启后会话 ID 不变，输入会跟随新进程。
- 详情与历史分页的响应直接写入页面状态，旧会话的迟到响应会显示在当前会话下。
- 操作路由只验证请求体里的窗格与进程代际，不核对 URL 中的会话 ID。

**处理**

- 打开会话时对窗格和进程代际拍快照，之后的列表刷新只与快照比较，不采用新值。代际变化时输入停用并提示，用户点“Use this process”或重新选择该会话后才绑定新进程。发送、审批、自定义回答和原始输入均以快照为目标。[选择快照](../../src/utils/sessionSelection.ts) · [页面接入](../../src/App.tsx)
- 详情、历史分页和操作的响应在写入前核对当前会话，不一致则丢弃。
- 四个操作路由统一经 `verifyActionTarget`：URL 会话、窗格、进程代际须指向同一目标，否则返回 409 `SESSION_TARGET_MISMATCH`，不发送任何按键。[操作路由](../../server/routes/dodo-takeover.ts)

**验证。** [路由测试](../../server/tests/dodomux-takeover-routes.test.ts)覆盖目标一致、URL 与请求体不一致、代际不一致三种情况下的四个操作；[快照测试](../../src/utils/sessionSelection.test.ts)覆盖换代、PID 复用、会话消失后重现。

**未覆盖。** 页面丢弃迟到响应的逻辑没有组件级自动化测试，也未在真机浏览器上手动验证。

## 02　完整终端连接期间，输入目标变化能否及时停止写入

**结论：存在，已修复。** `/shell` 只在接入时验证目标，之后的输入直接写入 PTY。

**处理。** typed attach 的每批输入在写入前重跑接入时的全部检查（进程代际、受保护目标、分屏活动窗格；attach-only 另验租约）。检查期间到达的按键合并到下一次检查之后写入，顺序不变。检查失败或无法确认时，服务端发送 `SHELL_TARGET_CHANGED`、结束手机侧的 attach 客户端并关闭连接；手机显示提示和“Choose session”按钮。tmux 会话与 Agent 不受影响。普通 shell 仍直接写入。[输入守卫](../../server/modules/websocket/services/shell-websocket.service.ts) · [手机提示](../../src/components/FullTerminal.tsx)

本机实测一次重验约 16–30 ms，即每批按键增加的延迟。

**验证。** [协议测试](../../server/modules/websocket/tests/shell-websocket-protocol.test.ts)覆盖目标有效时按序写入、桌面切换活动窗格、Agent 退出或换代、发现失败、窗格移到其他窗口，以及普通 shell 不受影响。

**未覆盖。** 测试使用假 PTY，未对真实 tmux attach 做端到端验证。手机用户在完整终端内用 tmux 快捷键自行切换窗口的情况不在守卫范围内。

## 03　单会话详情刷新会重复扫描其他窗格

**结论：存在，已修复其中三点。**

- 详情接口对所有窗格逐个验证、抓屏、读尺寸，再取其中一个。
- 提示解析对同一窗格再抓一次屏。
- 发现失败时返回空列表，与“没有会话”无法区分。

**处理**

- 详情接口只处理 URL 指定的窗格，其他窗格不验证、不抓屏。
- 提示解析复用刚抓到的屏幕，每个窗格每次刷新只抓一次。
- 列表响应新增 `discovery: 'ok' | 'unavailable'`；发现失败时详情返回 503 `DISCOVERY_UNAVAILABLE`。手机保留上次的会话列表并显示“状态未知”提示，不再把会话显示为已结束。

**验证。** [路由测试](../../server/tests/dodomux-takeover-routes.test.ts)断言：刷新 A 的详情时发现 1 次、只抓 A 一次、对其他窗格抓屏数为零；列表刷新每个窗格抓屏一次；发现失败时列表标记未知、详情返回 503 且无抓屏。

**未处理。** 列表接口仍对每个窗格调用一次新鲜验证，每次验证包含一轮完整发现，N 个窗格共 N+1 轮；详情为 2 轮。展示侧未改为复用 `discovery-collector` 的快照，这需要另行设计展示用与控制用目标的边界。

## 04　读取最近 100 条对话时，Claude 会规范化整段历史

**结论：存在，已修复。**

**处理**

- Claude Provider 按会话缓存规范化后的历史，文件只追加时仅处理新增记录。文件被改写、新记录的时间早于已读记录、或子 Agent 记录文件变化时整段重建。缓存最多 4 个会话、共 96 MB，与 Codex 一致。[Claude 历史缓存](../../server/modules/providers/list/claude/claude-sessions.provider.ts)
- 新增 `sessionsService.fetchHistoryPage`，详情路由按游标取一页，只对这一页做传输前处理。此前每次请求会复制整段历史并逐条计算工具输出预览。[分页服务](../../server/modules/providers/services/sessions.service.ts)

合成纯文本记录，取最近 100 条，修复后的处理量与耗时：

| 合成记录数 | 读取方式 | 经过规范化的记录数 | 耗时 |
| ---: | --- | ---: | ---: |
| 1,000 | 首次读取 | 1,000 | 12.8 ms |
| 1,000 | 文件未变时重读 | 0 | 0.3 ms |
| 1,000 | 追加一条后重读 | 1 | 1.1 ms |
| 10,000 | 首次读取 | 10,000 | 55.2 ms |
| 10,000 | 文件未变时重读 | 0 | 0.3 ms |
| 10,000 | 追加一条后重读 | 1 | 1.4 ms |

**验证。** [Provider 测试](../../server/modules/providers/tests/claude-sessions.test.ts)断言上述处理量，并覆盖追加工具结果、乱序记录、半行写入、文件改写、子 Agent 文件变化和 `/clear`；其中追加、工具配对、乱序和半行写入的结果与无缓存读取逐字段比较。`cursorLost` 语义由[分页测试](../../server/tests/dodomux-takeover.test.ts)和路由测试覆盖。

**行为变化。** 没有 `uuid` 的记录在缓存有效期内 ID 保持不变，此前每次读取都会重新生成。记录改为按 `\n` 分行读取，不再使用 `readline`；JSONL 记录内不含裸换行，结果不变。
