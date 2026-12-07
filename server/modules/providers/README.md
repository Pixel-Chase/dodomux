# Providers module

Everything DodoMux knows about Claude Code and Codex running in tmux: finding
their panes, proving which pane and process an action is for, reading their
transcripts, recognizing their prompts, and starting a new agent. Other modules
import it through `index.ts` only.

## Map

| Area | Files (under `services/`) |
| --- | --- |
| Pane discovery | `host-discovery-snapshot` (one shared `tmux list-panes` + `ps` capture), `local-tmux-discovery` (explicit sockets, see `docs/TMUX-DISCOVERY.md`), `external-cli-sessions/*` (classification, transcript binding, Codex thread inference), `discovery-collector` (snapshots with presence grace) |
| Verification and actions | `tmux-fresh-verifier` (the only place a `VerifiedTmuxActionTarget` is created), `tmux-pane-actions` (capture, text, keys, raw input), `tmux-runner`, `tmux-view-session` (private grouped sessions for the full terminal), `attach-capability`, `pane-output-stream` |
| Prompts | `tmux-interactive-prompt` (approvals, plan confirmations, questions), `tmux-ask-selection` (free-text answer screens), `tmux-output-activity-monitor` + `tmux-input-occurrence` (screen-based "needs input" detection) |
| Transcripts | `provider.registry` with `list/claude` and `list/codex`, `sessions.service`, `sessions-watcher` + `session-indexing-scheduler`, `external-session-activity` (RUN/WAIT/READY from transcript activity), `transcript-change` |
| Starting an agent | `provider.routes.ts` (`POST /sessions/external/spawn`, `GET /fs/dir-suggestions`), `external-cli-sessions/inference-and-spawn`, `tmux-spawn-scope`, `full-access-spawn-policy`, `tmux-session-name`, `home-dirs` |

## Rules

- Only `tmux-fresh-verifier` mints verified targets, from one uncached discovery
  scan, and every action re-reads the pane identity before sending a key. A test
  enforces that no other file mentions the factory.
- A pane's transcript binding is `tagged` (DodoMux spawn tag), `observed`
  (process-bound evidence) or `inferred` (cwd and time only). An inferred
  binding is never shown as the pane's conversation and never turned into input.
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
  screenshots, Codex's `view_image`) are kept on the tool result only when the
  transcript embeds them (`server/shared/tool-result-images.ts`): PNG, JPEG,
  GIF or WebP whose bytes match the type. A file path or URL is never opened.
  The phone gets references and loads each image from
  `GET /api/dodo/sessions/:id/tool-images/:toolId/:index`, which serves only
  a verified transcript's images.
- Claude Code question parsers follow screens captured from Claude Code
  2.1.337. A form of several questions is answered one question at a time: a
  multi-select question moves on with its `Next` row, never `Right` (which
  opens the next question, so the following `Enter` would answer it), and the
  form's "Review your answers" tab is a prompt of its own.
- Codex prompt parsers follow screens captured from Codex 0.174.
  `request_user_input` has no multi-select (its schema has no such field); the
  last question of a form says "enter to submit all". An asynchronous question
  (`request_user_input_async`) waits behind a summary (`? 1 question` /
  `shift+← to answer`): that summary is a prompt whose only choice sends
  Shift+Left, and it cannot be cancelled because Esc would interrupt the
  running turn. In the opened panel "Other" is an in-place text field; a custom
  answer is pasted only while that row is focused and still reads "Other".

## Providers

Each provider in `list/<provider>/` exposes two facets (`server/shared/interfaces.ts`):

- `sessions`: `normalizeMessage` and `fetchHistory`, turning the agent's native
  transcript into `NormalizedMessage`s. Keep message ids unique and stable, and
  keep paging consistent (`limit: null` means everything). Both providers keep
  the normalized history of recently read transcripts and, while a transcript
  only grows, process just the appended records; a rewrite, a record that
  belongs earlier, or a changed subagent transcript rebuilds it.
  `sessionsService.fetchHistoryPage` returns one cursor page and prepares only
  that page for transport.
- `sessionSynchronizer`: `synchronize` and `synchronizeFile`, indexing
  transcripts into `sessionsDb` so a pane's session id resolves to its history.

| Provider | Transcripts | Notes |
| --- | --- | --- |
| Claude | `~/.claude/projects/**/*.jsonl` | Titles from `~/.claude/history.jsonl` and trailing title records |
| Codex | `~/.codex/sessions/**/*.jsonl` | Titles from `~/.codex/session_index.jsonl` |

Adding an agent means a provider folder, an entry in `provider.registry.ts`,
the CLI in `shared/external-cli-spawn.ts` and `LLMProvider`, process
classification in `external-cli-sessions/process-classification.ts`, and
prompt parsers in `tmux-interactive-prompt.service.ts`, each with tests.

## Codex standalone startup

New Codex sessions default to standalone mode. If the installed CLI advertises
`--no-daemon`, DodoMux passes it for that launch. Selecting the default Codex
runtime uses the CLI's own daemon settings. Older versions and failed probes
keep their native arguments. Neither choice changes global Codex settings.

Codex history and structured conversation actions require the pane runtime to
hold exactly one rollout and one matching Codex thread writer lock. After
`/new`, a second lock may appear before the new thread writes its first
message. Multiple locks, conflicting IDs, and CLIs without these locks fall
back to the terminal. An argv resume ID, launch tag, recent file,
or similar screen text cannot establish the currently displayed thread.
Shared or ambiguous sessions keep their verified live terminal and screen
attention hints. Exiting the frontend may leave shared background work running.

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
