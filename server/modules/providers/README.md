# Providers module

Everything DodoMux knows about Claude Code and Codex running in tmux: finding
their panes, proving which pane and process an action is for, and starting a
new agent. For Claude Code it also reads the transcript and recognizes the
prompts on screen. A Codex pane is a terminal only: Codex conversations,
approvals and notifications belong to `server/modules/codex-tasks`, which talks
to the Codex app-server and knows nothing about tmux. Other modules import this
one through `index.ts` only.

## Map

| Area | Files (under `services/`) |
| --- | --- |
| Pane discovery | `host-discovery-snapshot` (one shared `tmux list-panes` + `ps` capture), `local-tmux-discovery` (explicit sockets, see `docs/TMUX-DISCOVERY.md`), `external-cli-sessions/*` (classification, Claude transcript binding), `discovery-collector` (snapshots with presence grace) |
| Verification and actions | `tmux-fresh-verifier` (the only place a `VerifiedTmuxActionTarget` is created), `tmux-pane-actions` (capture, text, keys, raw input), `tmux-runner`, `tmux-view-session` (private grouped sessions for the full terminal), `attach-capability`, `pane-output-stream` |
| Prompts | `tmux-interactive-prompt` (approvals, plan confirmations, questions), `tmux-ask-selection` (free-text answer screens), `tmux-output-activity-monitor` + `tmux-input-occurrence` (screen-based "needs input" detection) |
| Transcripts | `provider.registry` with `list/claude`, `sessions.service`, `sessions-watcher` + `session-indexing-scheduler`, `external-session-activity` (RUN/WAIT/READY from transcript activity; an ended turn whose background tasks still run stays RUN), `transcript-change` |
| Starting an agent | `provider.routes.ts` (`POST /sessions/external/spawn`, `GET /fs/dir-suggestions`), `external-cli-sessions/inference-and-spawn`, `tmux-spawn-scope`, `full-access-spawn-policy`, `tmux-session-name`, `home-dirs` |
| Claude models | `claude-model-catalog` (the `/model` list read from the installed Claude Code, served at `GET /api/dodo/claude/models`) |

## Rules

- Only `tmux-fresh-verifier` mints verified targets, from one uncached discovery
  scan, and every action re-reads the pane identity before sending a key. A test
  enforces that no other file mentions the factory.
- A pane has a transcript only when its own process names the session: a
  resume id in its argv, a runtime receipt, or a transcript file it holds open.
  That is the single binding level (`observed`). Nothing is guessed from a
  working directory or a time window, and DodoMux writes no session id onto a
  pane: the only pane tags are `cli_kind` and `full_access`, set at spawn.
- A Codex pane never gets a session id, a conversation, a parsed prompt, or a
  push. It is listed, verified and attached like any agent pane, and messages
  and prompt answers to it are refused (`PANE_IS_TERMINAL_ONLY`); raw terminal
  input still works.
- A Claude runtime receipt (`~/.claude/sessions/<pid>.json`) names its pane
  as `<session>:@<window>.%<pane>`, and Claude records it once, at startup
  (checked with Claude Code 2.1.337). The session part goes stale: the session
  can be renamed later (DodoMux's rename does that), and if the phone's full
  terminal is open at startup, tmux names the pane through DodoMux's view
  session. A receipt is therefore matched on `@<window>.%<pane>` only. It is
  read only for processes in the pane's own tree, and its process generation
  and working directory must still match.
- A pane running GJC is skipped entirely (`isGjcProcessArgs`), so a Claude or
  Codex child of GJC is never offered as a target.
- Screen parsers fail closed: an unrecognized screen yields no prompt, and the
  phone falls back to the raw terminal.
- Images a tool returned to the agent (Claude's Read of an image, MCP
  screenshots) are kept on the tool result only when the
  transcript embeds them (`server/shared/tool-result-images.ts`): PNG, JPEG,
  GIF or WebP whose bytes match the type. A file path or URL is never opened.
  The phone gets references and loads each image from
  `GET /api/dodo/sessions/:id/tool-images/:toolId/:index`, which serves only
  a verified transcript's images.
- The Claude model list comes from Claude Code, not from DodoMux: the
  catalog starts `claude -p` on the stream-json interface with no session file,
  hooks or MCP servers, sends only the `initialize` control request, and keeps
  the version and `models` of the answer (never the account). It is cached in
  memory and read again after 24 hours, when the `claude` binary on PATH
  changes, or when a transcript shows a full model id the list lacks (at most
  every ten minutes, and only after the list was first asked for). On failure
  the last good list stays; with none, the long-standing aliases are offered.
  A pane switches only to a value of that list, typed as `/model <value>`.
- Claude Code question parsers follow screens captured from Claude Code
  2.1.337 and 2.1.340. A form of several questions is answered one question at
  a time: a multi-select question moves on with its `Next` row, never `Right`
  (which opens the next question, so the following `Enter` would answer it),
  and the form's Submit tab ("Review your answers" on 2.1.337) is a prompt of
  its own. 2.1.340 puts a question under an `Ask` header (`Ask · Color`, or
  `Ask  Lang ✔   Checks   Submit` for a form), names its free-text row "Type
  something else", drops "Chat about this", wraps a long question behind `│`
  bars, toggles a multi-select option with Space and submits a single
  multi-select question with its own `Submit` row. Its approval footer reads
  "Tab to amend · … · Esc to cancel".
- Claude Code 2.1.340 writes an `AskUserQuestion` or `ExitPlanMode` call to
  the transcript only once it is answered, together with the text before it.
  While such a prompt is open, the conversation ends at the previous record
  until the user answers. A Bash or file approval is written before it is answered.
- [Claude 结构化事件](../../../docs/CLAUDE-EVENTS.md) 可在会话记录写入前补全提示内容。
  `claude-runtime-status` 复核正在等待的进程和窗格，`status/claude-hooks` 只在本机内存中保存事件。
  普通回答仍由原有菜单校验后发送按键，Channels 原型的决定只发回对应的 MCP 请求。

## Providers

Each provider in `list/<provider>/` exposes two facets (`server/shared/interfaces.ts`):

- `sessions`: `normalizeMessage` and `fetchHistory`, turning the agent's native
  transcript into `NormalizedMessage`s. Keep message ids unique and stable, and
  keep paging consistent (`limit: null` means everything). The provider keeps
  the normalized history of recently read transcripts and, while a transcript
  only grows, processes just the appended records; a rewrite, a record that
  belongs earlier, or a changed subagent transcript rebuilds it.
  `sessionsService.fetchHistoryPage` returns one cursor page and prepares only
  that page for transport.
- `sessionSynchronizer`: `synchronize` and `synchronizeFile`, indexing
  transcripts into `sessionsDb` so a pane's session id resolves to its history.

| Provider | Transcripts | Notes |
| --- | --- | --- |
| Claude | `~/.claude/projects/**/*.jsonl` | Titles from `~/.claude/history.jsonl` and trailing title records |

Adding an agent whose transcript DodoMux reads means a provider folder, an
entry in `provider.registry.ts`, the CLI in `shared/external-cli-spawn.ts` and
`LLMProvider`, process classification in
`external-cli-sessions/process-classification.ts`, and prompt parsers in
`tmux-interactive-prompt.service.ts`, each with tests. An agent that is only a
terminal, like Codex, needs the CLI entry and the classification.

## Starting an agent

A new agent starts the way the user's own CLI would: DodoMux adds no runtime
flag and probes nothing, so a Codex started here uses the user's Codex daemon
settings and its task appears in the Codex tab.

## Full-access startup

A spawn request may ask for the agent's own auto-approval mode with
`fullAccess: true`. It is off by default, not persisted, and never applied to
an existing session. `shared/external-cli-spawn.ts` lists the supported CLIs;
the route validates the flag and passes only fixed, server-owned arguments to
tmux. Never accept launch arguments from the client.

| Provider | Arguments |
| --- | --- |
| Claude | `--dangerously-skip-permissions` |
| Codex | `--dangerously-bypass-approvals-and-sandbox` |

The two modes are not the same sandbox boundary; describe them as
"auto-approval / full-access" rather than as equivalent. A full-access pane is
tagged `@dodomux_full_access=1` and discovery reports it. Set
`DODOMUX_DISABLE_FULL_ACCESS=1` to refuse full-access spawns for the whole
deployment (any non-empty value except `0`/`false`).

## Validation

```bash
npx tsc --noEmit -p server/tsconfig.json
npx eslint server/modules/providers
npx tsx --test server/modules/providers/tests/<file>.test.ts
```

Real-tmux tests (`*.e2e.test.ts`) start their own tmux server under a temporary
`TMUX_TMPDIR` and never touch your sessions.
