# WebSocket module

The server-side WebSocket gateway, created by `createWebSocketServer(server, dependencies)`
in `server/index.js`. It serves two paths; any other path is closed.

| Path | Used by | Purpose |
| --- | --- | --- |
| `/ws` | the phone app (`useDodoSocket`, `usePaneMirror`) | Server push (`dodo_event`: `transcript_changed`, `session_updated`), verified pane mirrors (`pane.subscribe`) and the discovery stream (`discovery.subscribe`) |
| `/shell` | the interactive terminal (`TerminalPane`) | A PTY that attaches to one verified tmux pane through a private grouped session (typed attach), or a plain shell |

## Services

| File | Responsibility |
| --- | --- |
| `websocket-server.service.ts` | Creates the server, authenticates upgrades, routes by path, sends `server_hello`, runs the 25 s ping heartbeat |
| `websocket-auth.service.ts` | Upgrade authentication (same cookie/bearer rules as the HTTP API) and the per-socket re-authorization check |
| `authorized-websocket.ts` | A `WebSocket` subclass that drops incoming messages and outgoing frames once authorization is gone |
| `chat-websocket.service.ts` | The `/ws` gateway: registers the socket in `connectedClients` and dispatches pane and discovery messages; the retired `chat.*` messages get a protocol error |
| `discovery-stream.service.ts` | Snapshot/delta stream of discovered panes with heartbeats and resync |
| `shell-websocket.service.ts` | `/shell` PTY lifecycle, reconnect buffering, typed attach leases |
| `websocket-state.service.ts` | The shared `connectedClients` set |

Pane mirrors themselves live in `providers/services/pane-output-stream.service.ts`;
every subscription is minted through the fresh pane verifier and revoked when
discovery no longer shows the pane.

## Authorization

A socket keeps its admitted principal for life. Every message and every frame
re-checks it (`AuthorizedWebSocket`), and a logout or token revocation
re-checks every open socket at once (`onTokenRevocation`). A socket whose
principal changed, whose token was revoked, or whose auth store cannot be read
is closed with code 1008 before anything else is delivered. The cross-site
check (`Origin` must equal `PUBLIC_ORIGIN`) runs before any credential is read.

## `/shell`

The first message is `init`. A typed attach (`targetClass: 'local-agent'`)
names the exact tmux pane and process generation of an agent; the server
verifies them with the fresh pane verifier before the PTY starts, and refuses on
tmux < 3.2 or when the agent pane is not the active pane of a split window. The
PTY session is leased to that principal and target, so a reconnect cannot be
redirected to another pane. Single-pane windows size dynamically to the phone
client while open (`fit-client`) and restore the desktop's window size as soon
as the client sends `detach` (or after a short 5 s disconnect grace period);
split windows attach with `ignore-size` (`preserve-window`) so sibling panes
keep their layout. Closing or detaching never stops the agent in tmux.

Input to a typed attach is written only after the same checks pass again (keys
that arrive during one check are written together after the next). When the
desktop makes another pane active, the agent exits or is replaced, or the
target cannot be confirmed, the server sends `error` with code
`SHELL_TARGET_CHANGED`, ends the phone's attach client and closes the socket;
the phone asks the user to choose the session again. The tmux session and its
agent keep running.

## Tests

`tests/` covers the protocol, socket leases, typed attach and revocation
(`websocket-revocation.live.test.ts` runs a real server and client).
