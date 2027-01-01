# Repository Guidelines

## Project overview

DodoMux is a self-hosted, passkey-protected mobile web app (PWA) for following and answering Claude Code and Codex sessions that keep running in tmux on your own machine. The phone is a control and observation surface. The existing Codex app-server owns shared tasks, while tmux and process-bound transcripts own pane sessions.

DodoMux is derived from [devswha/chatmux](https://github.com/devswha/chatmux) (see `NOTICE`). Most of ChatMux's scope has been removed: other agents, SDK-driven runs, fleet federation, the desktop editor UI and the Rust core.

## Product scope

- Agents: Claude Code and Codex only.
- Codex is followed the way the ChatGPT app follows it: as tasks of the Codex app-server, addressed by thread id (the Codex tab). A Codex tmux pane is a terminal only: DodoMux reads no Codex transcript, parses no Codex screen, and binds no pane to a thread.
- Phone UI: session list, conversation view built from a Claude pane's verified transcript, Codex task approvals and questions, Claude prompts handled in the terminal, a raw terminal (key bar and full xterm attach over `/shell`), push notifications, and a Status page (machine resources and Claude/Codex usage limits).
- Keep the `/shell` web terminal and starting a new agent in tmux.
- Every path that parses an agent's screen or transcript must leave a parser-independent way to reach the real terminal: agent UIs change without notice.
- Publishing is transport-agnostic (Caddy, nginx, frp, Cloudflare Tunnel, Tailscale, …) but HTTPS-only and fail-closed: the server refuses to start with an unsafe configuration.

## Read before changing behavior

- Install, upgrade, rollback, uninstall: `docs/INSTALL.md`
- Public access contract (reverse proxies, tunnels): `docs/DEPLOY.md`
- Release artifact and self-hosting conventions: `docs/SELF-HOST.md`
- Explicit tmux sockets: `docs/TMUX-DISCOVERY.md`
- Taking changes from upstream ChatMux: `docs/UPSTREAM.md`
- Contributor setup: `CONTRIBUTING.md`

## Safety invariants

- Shared Codex task views select the exact app-server thread. Saved conversations are read without resuming; explicit input may resume that same eligible thread. Bind decisions to the live connection and pending request. A thread does not establish tmux pane identity.
- A matching working directory never authorizes input, termination, or another destructive action.
- Revalidate the exact tmux pane identity (socket, session, window, pane) and the agent's process generation (pid + start time) at the action boundary. Fail closed when identity is stale or uncertain.
- Show a pane's conversation only from a process-bound transcript binding (runtime receipt, resume id, open file). Nothing is guessed from a working directory or a time window: a pane without that evidence has no conversation.
- Fall back to the verified terminal when a transcript or prompt cannot be verified. Do not infer an unsafe mapping.
- Never send keys to a different pane than the one the user chose: a missing or ended session is shown as gone, not replaced.
- DodoMux failure, restart, removal, or upgrade must not terminate the underlying tmux work.
- Do not expose or persist credentials, passkey/token material, private keys, transcript paths, sockets, or unredacted private diagnostics in public descriptors, logs, push payloads, or release assets.
- Preserve `LICENSE` (AGPL-3.0-or-later), `NOTICE`, and the upstream attribution. `npm run check:identity` enforces these boundaries.

## Architecture map

- `src/` — React/Vite PWA. `src/main.tsx` → `src/App.tsx`; screens in `src/components`, hooks in `src/hooks`, small pure helpers (with `node:test` tests) in `src/utils`. `public/sw.js` is the service worker (offline page, push, notification clicks).
- `server/index.js` — Express and WebSocket wiring.
- `server/routes/dodo-takeover.ts` — the phone API under `/api/dodo` (sessions, detail, send, raw input).
- `server/routes/dodo-status.ts` — the Status page API under `/api/dodo/status` (readings, Claude usage capture and question hook on/off).
- `server/routes/auth.js`, `server/security/`, `server/middleware/` — passkeys, pairing, origin and transport guards, trusted proxies.
- `server/modules/providers/` — tmux discovery of Claude/Codex panes, Claude transcript binding and indexing, pane verification (`tmux-fresh-verifier`), pane actions, Claude runtime status, and `/api/providers/sessions/external/spawn` (starting a new agent). Its `README.md` maps the services.
- `server/modules/codex-tasks/`, `server/routes/codex-tasks.ts` — shared Codex tasks under `/api/dodo/codex-tasks`: a client of the running Codex app-server, addressed by thread id and independent of tmux. Its `README.md` holds the rules.
- `server/modules/dodo/` — phone-facing helpers: session ids and links, transcript → turns, screen heuristics.
- `server/modules/notifications/` — Claude pane turn monitor and input-required detection, shared Codex task monitor, Web Push outbox, Status page alerts, opt-in notification previews (masked by `shared/notification-preview.ts`, never stored).
- `server/modules/status/` — machine readings from /proc, Codex usage limits from its rollout files, and the opt-in Claude status-line capture (restores the previous `statusLine` when turned off), and the opt-in, read-only `PreToolUse` hook that records Claude's pending question for display (`claude-questions.ts`; it never returns a decision). Upgrades and uninstall also remove legacy DodoMux event hooks from Claude settings. `shared/server-status.ts` holds the contract and alert levels.
- `server/modules/websocket/` — `/ws` (pane streams, DodoMux events) and `/shell` (typed terminal attach); see its `README.md`.
- `server/modules/database/` — SQLite schema, migrations and repositories. Migrations are append-only: tables of removed features (fleet) stay so existing databases keep migrating.
- `server/cli.js`, `server/cli-commands/` — the `dodo` CLI (setup, service, doctor, …).
- `shared/` — client/server contracts; `shared/tmux.ts` is the pane identity surface.
- `scripts/release/`, `install.sh` — release bundle and one-line installer.

Prefer existing modules and contracts. Cross-module imports go through `server/modules/<module>/index.ts` (enforced by ESLint).

## Runtime and conventions

- Use npm and the committed `package-lock.json`.
- Node `>=24.23.0`；CI 验证 Node 24.23.0 和 26.13.0。原生模块（`better-sqlite3`、`node-pty`）必须为运行测试的 Node 版本构建；切换主版本后重新运行 `npm ci`。
- ESM throughout. Server TypeScript is checked by `server/tsconfig.json`, where `@/` means `server/`.
- Do not add a dependency when an existing dependency or platform API already does the job.
- Tests use `node:test` through `tsx`, beside the code or in `server/tests`. `npm test` runs every `*.test.*` file under `server`, `shared`, `scripts` and `src`; real-tmux tests need `tmux` on `PATH`.
- When a change makes code unreachable, delete it and its tests in the same change.
- `npm install` installs the git hooks: lint-staged (ESLint on staged files) before a commit, commitlint (Conventional Commits) on the message.

## Working safely

- Treat unexpected changes as another contributor or session's work. Never reset, stash, rewrite, or delete them.
- Use one worktree and one branch per parallel editing session.
- Base work on `main`. Use focused `feat/*`, `fix/*`, or `docs/*` branches.
- Submit every change through a pull request whose title follows Conventional Commits (CI checks it). Rerun the required checks against the latest `main` before squash merge.
- Before pushing a shared branch, fetch and prove the remote tip is an ancestor of the proposed tip. Never force-push shared history.

## Verification

Run the smallest test that directly covers the changed behavior first. Significant behavior changes need observable branch, edge, error, and stale-identity coverage where it applies.

`npm run verify` 是完整检查（CI 在 Node 24 和 26 上运行）：前后端类型检查、ESLint、身份扫描、`npm test` 和生产构建。

- `npm test` — every test file (about 15 s; needs `tmux`).
- `npm run typecheck` — client and server TypeScript.
- `npm run lint` — ESLint (`server`, `shared`, `scripts`, `src`).
- `npm run check:identity` — product, provenance and legal-file identity scan.
- `npm run build` — client and server build.
- `npm run server:bundle` — the canonical release archive.

Real-tmux tests (`*.e2e.test.ts`) start their own tmux server under a temporary `TMUX_TMPDIR` and never touch the user's sessions. Tests must not write to the real `HOME` or `~/.dodomux`: set `DATABASE_PATH` (and `HOME` where needed) to a temporary directory before importing modules that open the database.

## Release changes

- `.github/workflows/release.yml`, run on `main`, is the only publisher. It refuses a version that is not greater than the latest published release, and a version whose tag or release already exists.
- `.github/workflows/release-guard.yml` turns a release published any other way (the web page, a personal token) back into a draft, so it never becomes "Latest" without assets.
- Assets: `dodomux-server-<version>-linux-x64-node24.tar.gz`, its `.sha256`, and the root `install.sh`.
- A version change keeps `package.json` and both version fields of `package-lock.json` aligned.
- Never treat a source checkout, an npm registry package, a container image, or upstream ChatMux as the DodoMux release payload.
