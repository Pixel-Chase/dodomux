# Codex shared tasks

A phone-side client of the Codex app-server that is already running on this
machine. A task is addressed by the daemon's thread id and has no tmux identity:
nothing here discovers, binds or controls a pane. Pane sessions stay in
`server/modules/providers`.

| File | Role |
| --- | --- |
| `connection.ts` | One JSON-RPC WebSocket over the daemon's control socket; maps failures to `CODEX_OFFLINE` (503), `CODEX_UNSUPPORTED` (502), `CODEX_FAILED` (502) and `CODEX_STALE` (409) |
| `index.ts` | `CodexTasks`: the live list, saved catalog, and one connection per open task |
| `presentation.ts` | Thread → task summary, item → message, server request → prompt, answer → response |
| `images.ts` | 会话图片引用解析、目录边界和栅格文件校验 |
| `../../routes/codex-tasks.ts` | `/api/dodo/codex-tasks` |

## Rules

- The catalog pages non-archived interactive threads visible to the current account.
  Group by the daemon's project assignment, falling back to the full working directory.
  Reading a saved thread leaves it unloaded. Sending from that view revalidates its
  catalog membership, resumes the selected thread ID and checks its live state
  before starting a turn. A draft binds to the attachment, active turn and latest
  stored turn at its first edit. The phone checks all three again on submit,
  including when another client completed an entire turn between polls.
  A restored draft or changed target requires a separate explicit send.
- Every write names the attachment token it was shown with. A reconnect mints a
  new token, so a stale screen gets `409` instead of acting on a new connection.
- Input to a running turn goes through `turn/steer` with the turn id the phone
  saw; `turn/start` is used only for an idle task.
- A prompt is answered by the daemon's own request id, once. `serverRequest/resolved`
  does not say which client decided, so the phone reports that the request was
  handled, never which decision won.
- `item/tool/call` invokes a dynamic tool in its owning client (e.g. Codex
  0.177.3's `update_running_summary`). It is never answered by the phone,
  added to pending prompts, or used to block an interrupt.
- A human request this module cannot render is `unsupported` and is left for the
  client that can; it is never answered with a guess.
- Thread paths, the socket path and message bodies do not go to logs.

### 技能和图片

`GET /api/dodo/codex-tasks/:id/skills?attachment=…` 按当前任务的工作目录列出启用技能，
返回选择标识、名称、说明、作用域和触发符。已卸载的任务在浏览和列举技能后保持卸载。
同名来源使用不同标识。发送前，服务端强制刷新技能目录、核对标识，再取出选定来源的路径。

`POST /api/dodo/codex-tasks/:id/messages` 接受正文及可选的 `skillIds`、`images`。
支持只选技能或只发图片。每次最多 8 个技能、4 张图片，每张图片最多 10 MiB。
手机按完整 JSON 的 UTF-8 字节数预检 25 MiB 上限。技能目录加载失败时单独提示，输入框仍可编辑正文和图片。
草稿在首次选技能或开始读取图片时即绑定轮次，校验失败时保留正文和附件。

图片沿用 Claude 的栅格图片校验及 24 小时暂存清理，暂存目录权限为 0700，文件为 0600。
发送边界会再次核对目标。明确未提交的暂存图片会删除；请求发出后连接中断时，保留至常规清理。
`GET /api/dodo/codex-tasks/:id/item-image` 只接受线程、轮次、消息和图片引用，不接受客户端指定文件名。
回复中的本地 Markdown 图片用 `kind=markdown` 和图片在正文中的起始字符偏移定位；服务端重新解析原消息，排除代码片段、普通链接和远程地址。
对于 `view_image`，服务端从 app-server 指定的该线程记录中按线程、轮次和调用 ID 读取工具实际返回的图片。
批量调用的多张图片按原始顺序显示在外层工具的结果卡中。工具和附件可读取上传暂存目录，普通 Markdown 不可读取该目录。
相对路径按当前任务工作目录解析。目录外的图片必须在会话中明确给出规范绝对路径，位于 `WORKSPACES_ROOT`（默认服务用户主目录）或系统临时目录下，归服务用户所有且没有软链接或额外硬链接。
取图时校验普通文件、大小（最多 20 MiB）和文件头，只返回 PNG、JPEG、GIF 或 WebP。

### 模型与内置指令

`GET /api/dodo/codex-tasks/:id/models?attachment=…` 列出当前账号可见的非隐藏模型及支持的推理强度；
空闲任务发送新轮次（`turn/start`）时可通过 `model` 与 `effort` 覆盖本轮及后续轮次设置。
`POST /api/dodo/codex-tasks/:id/commands` 支持三项内置动作：`clear`（在独立任务连接上调用 `thread/start` 于同工作目录新建并直接订阅空白会话，在首条消息落盘前按空历史返回详情并允许首发 `turn/start`）、
`compact`（空闲态调用 `thread/compact/start`）与 `review`（空闲态调用 `review/start`）。

### 停止当前轮次

手机首次点停止时固定线程、连接和轮次。用户确认后，手机调用
`POST /api/dodo/codex-tasks/:id/interrupt`，提交 `attachment` 和 `expectedTurnId`。
服务端在当前连接重新读取运行状态和最近轮次，仅在已加载、RUN、该轮仍在进行且没有待处理请求时调用
`turn/interrupt`。校验期间收到状态变化也返回 409。中断和发送共用同一连接的操作锁。
请求受理后，页面等待后台报告该轮进入 `interrupted` 才显示已停止。

## Notifications

`server/modules/notifications/services/codex-task-monitor.service.ts` reads the
task list every few seconds and pushes when a task starts waiting for the user
or a running task finishes its turn. It uses the list only (`thread/loaded/list`
and `thread/read` on a short-lived connection) and never subscribes to a thread,
so it cannot keep a thread loaded or change who receives its requests. It does
not contact the daemon while no device is registered for push. The pushes follow
the existing "waiting for input" and "turn finished" settings and the
do-not-disturb switch; there is no per-task mute.

With notification previews on, a push quotes what the agent said last in its
current turn (`latestReply`: `thread/read`, then one page of items, also without
subscribing). The command of an approval is sent to subscribers only, so a push
cannot name it.

## Codex compatibility

The control socket (`$CODEX_HOME/app-server-control/app-server-control.sock`)
and the app-server protocol are Codex internals marked experimental. The method
names used here were checked against the schema exported by Codex CLI `0.174.0`
(`codex app-server generate-json-schema --experimental`). Check them again after
a Codex upgrade. A missing socket or a failed handshake is reported as offline
and does not affect pane sessions.

Codex CLI `0.174.0` 的导出 schema 声明 `turn/interrupt` 接受 `threadId` 和 `turnId`。
已用真实后台和手机视口验证，取消产生零次中断，确认产生一次中断，目标轮最终为 `interrupted`。
另一端换轮后，重放旧确认返回 409，新轮正常完成。

Codex CLI `0.174.0` 已用一次性真实线程验证以下行为：

- `turn/start` 使用正文中的 `$name` 和结构化 `skill` 项。对 `turn/steer`，仅发送同名引用与结构化项时，
  后台虽保存所选路径，模型仍可能询问使用哪个来源。运行中追加改用服务端生成的带来源链接的引用和结构化项。
  两个同名技能分别返回了各自的校验词；手机端在发送及展示用户消息时只使用公开标识和名称。
- `turn/start` 和 `turn/steer` 的 `localImage` 均通过图形内容识别。删除源文件和暂存副本、
  确认线程卸载后，从手机在原线程续发仍能读出此前未在文本中出现的图中标记。
- 对缺失目录，`skills/list` 仍可能返回全局技能且没有错误。服务端单独检查任务目录，
  用 422 区分目录不可用，后台连接断开返回 503。

Not verified against a live daemon: whether a running turn continues, and its
pending requests stay answerable, after the last subscriber disconnects (the
idle timeout in `Attachment.touch`, or a DodoMux stop).
