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
- A request this module cannot render is `unsupported` and is left for the
  client that can; it is never answered with a guess.
- Thread paths, the socket path and message bodies do not go to logs.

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

Not verified against a live daemon: whether a running turn continues, and its
pending requests stay answerable, after the last subscriber disconnects (the
idle timeout in `Attachment.touch`, or a DodoMux stop).
