# Contributing to DodoMux

Thanks for your interest in contributing to DodoMux! Before you start, please take a moment to read through this guide and [AGENTS.md](AGENTS.md), which lists the product scope and the safety rules every change must keep.

## Before You Start

- **Search first.** Check [existing issues](https://github.com/Pixel-Chase/dodomux/issues) and [pull requests](https://github.com/Pixel-Chase/dodomux/pulls) to avoid duplicating work.
- **Discuss first** for new features. Open an [issue](https://github.com/Pixel-Chase/dodomux/issues/new) to discuss your idea before investing time in implementation.
- **Bug fixes are always welcome.** If you spot a bug, feel free to open a PR directly.

## Prerequisites

- [Node.js](https://nodejs.org/) `>=24.23.0`（CI 验证 24.23.0 和 26.13.0；切换主版本后需重新运行 `npm ci`，以安装匹配的原生模块）
- npm
- Git
- tmux
- Claude Code and/or Codex, to have sessions to look at

## Getting Started

1. Fork the [repository](https://github.com/Pixel-Chase/dodomux).
2. Clone your fork:
   ```bash
   git clone https://github.com/<your-username>/dodomux.git
   cd dodomux
   ```
3. Install dependencies (this also installs the git hooks):
   ```bash
   npm ci
   ```
4. Start the development server (Vite and the API on `http://127.0.0.1:3000`):
   ```bash
   npm run dev
   ```
   It needs no configuration: it keeps its own database in `.dodomux-dev/` and
   reads only the repository's `.env` (both untracked), never an installed
   service's `~/.dodomux`. Pair a browser with `npm run dev:pair`.
5. Create a branch for your changes:
   ```bash
   git checkout -b feat/your-feature-name
   ```

## Project Structure

```
dodomux/
├── src/              # React PWA (Vite + Tailwind): App.tsx, components/, hooks/, utils/
├── public/           # Service worker, icons, PWA manifest
├── server/           # Express + WebSocket backend
│   ├── routes/       # HTTP routes: dodo-takeover.ts (phone API), auth.js, settings.js (push)
│   ├── security/     # Passkeys, origin and transport guards
│   ├── modules/      # providers (tmux discovery, pane actions), dodo, notifications,
│   │                 # websocket (/ws, /shell), database
│   └── cli-commands/ # The `dodo` CLI
├── shared/           # Contracts shared by client and server
└── scripts/release/  # Release bundle
```

[AGENTS.md](AGENTS.md) has a more detailed map.

## Development Workflow

- `npm run dev` — the frontend and the backend together, for development
- `npm run dev:pair` — generate a one-time Passkey pairing code and link for local development
- `npm test` — every test file (needs `tmux`; real-tmux tests use their own tmux server)
- `npm run typecheck` — client and server TypeScript
- `npm run lint` — ESLint
- `npm run build` — production build
- `npm run verify` — all of the above; CI runs this on every PR

Commits run ESLint on the staged files and check the commit message (husky, lint-staged, commitlint).

## Making Changes

### Bug Fixes

- Reference the issue number in your PR if one exists
- Describe how to reproduce the bug in your PR description
- Add a test that fails without the fix
- Add a screenshot or recording for visual bugs

### New Features

- Keep the scope focused — one feature per PR
- Include screenshots or recordings for UI changes

### Documentation

- Documentation improvements are always welcome
- Keep language clear and concise
- Keep installation and self-hosting instructions aligned with [INSTALL.md](docs/INSTALL.md), [DEPLOY.md](docs/DEPLOY.md) and [SELF-HOST.md](docs/SELF-HOST.md)

## Commit Convention

We follow [Conventional Commits](https://conventionalcommits.org/) to generate release notes automatically. Every commit message should follow this format:

```
<type>(optional scope): <description>
```

Use imperative, present tense: "add feature" not "added feature" or "adds feature".

### Types

| Type | Description |
|------|-------------|
| `feat` | A new feature |
| `fix` | A bug fix |
| `perf` | A performance improvement |
| `refactor` | Code change that neither fixes a bug nor adds a feature |
| `docs` | Documentation only |
| `style` | CSS, formatting, visual changes |
| `chore` | Maintenance, dependencies, config |
| `ci` | CI/CD pipeline changes |
| `test` | Adding or updating tests |
| `build` | Build system changes |

### Examples

```bash
feat: answer Codex approvals from the phone
fix: open the right session when a notification is tapped
perf: skip unchanged tmux scans
docs: update the deployment guide
```

### Breaking Changes

Add `!` after the type or include `BREAKING CHANGE:` in the commit footer:

```bash
feat!: require HTTPS for every deployment
```

## Pull Requests

- Give your PR a clear, descriptive title following the commit convention above (CI checks it)
- Fill in the PR description with what changed and why
- Link any related issues
- Include screenshots for UI changes
- Make sure `npm run verify` passes
- Keep PRs focused — avoid unrelated changes

## Branching & Release Policy (Maintainers)

DodoMux uses trunk-based development: `main` plus short-lived branches. There is no long-lived `dev` branch — `main` must stay releasable at all times, and releases are cut from it by explicit workflow dispatch.

1. **Every change goes through a PR**, including documentation and release bookkeeping, even from maintainers. Create a short-lived branch (`fix/...`, `feat/...`), open a PR, let CI pass, then squash-merge and delete the branch. Release notes are generated from merged PR titles.
2. **Group related small fixes into one PR**; keep unrelated changes out.
3. **Never batch-merge a long-lived integration branch into `main`.** If a change is too big for one PR, land it as a series of PRs that each keep `main` green.
4. **合并检查**：`PR policy`、`Verify Node 24`、`Verify Node 26` 和 `Canonical server bundle` 必须在最新 `main` 上通过，才能合并 PR。

## Releases

1. Bump the version in one PR (`npm version X.Y.Z --no-git-tag-version`, which keeps `package.json` and both `package-lock.json` version fields aligned). GitHub-generated release notes are canonical.
2. Merge it only after the required checks run on latest `main`.
3. Dispatch the **Release DodoMux Server** workflow from `main` (`gh workflow run "Release DodoMux Server" --ref main`). It rejects duplicate and non-increasing versions, runs `npm run verify`, builds `dodomux-server-<version>-linux-x64-node24.tar.gz`, installs it with `install.sh` on Ubuntu 22.04 and 24.04 (setup, fail-closed start, `/health`, HSTS and Host checks), and then publishes the archive, its `.sha256` and `install.sh` as a GitHub Release.
4. Do not create or publish a release on the GitHub page. It would have no server archive, yet as the latest release it would break `install.sh` and `dodo update`. The **Guard manual releases** workflow (`release-guard.yml`) turns such a release back into a draft; delete it and its tag (`gh release delete vX.Y.Z --cleanup-tag --yes`) before dispatching the release workflow. Release notes can still be edited by hand after the workflow publishes.

To run a source checkout as a background service instead of a release, build it (`npm run build`) and use `node dist-server/server/cli.js setup` followed by `node dist-server/server/cli.js service install`; the service then runs that checkout's compiled CLI. Canonical installs come only from the GitHub Release artifacts described in [INSTALL.md](docs/INSTALL.md).

## License

By contributing, you agree that your contributions will be licensed under the [AGPL-3.0-or-later License](LICENSE), including the additional terms specified in Section 7 of the LICENSE file.
