# GitPulse

Local-first GitHub issue monitoring for Claude Code. Every Claude Code session learns automatically when *its* GitHub issue changes, without you asking it to check. GitHub events are stored on the machine running the daemon; no hosted database or GitPulse cloud account is required.

## What's new in v0.2

- **Session-aware monitoring.** Each Claude Code session registers itself with the daemon through plugin hooks. Issues are assigned to individual sessions.
- **Smart event routing.** An update is delivered only to the sessions assigned to the affected issue.
- **Independent acknowledgements.** Every session has its own inbox. Acknowledging in one session never consumes another session's notification.
- **SQLite persistence.** `~/.gitpulse/gitpulse.db` (WAL mode, built-in `node:sqlite`, no native build). A v0.1 `state.json` is migrated automatically on first start.
- **Automatic issue detection** from the git branch name, commits on the branch and the conversation.
- **Desktop notifications** on macOS, Linux, Windows and WSL.
- **Recovery.** Pending events survive daemon restarts and session restarts: events that arrive while no session is assigned, or that a session ended without reading, are handed to the next session that takes the issue (within 7 days).
- **Smarter polling.** Reports what actually changed (state, title, description, labels, assignees, milestone), detects edited comments, and no longer misses comments on issues with more than 100 comments.

## How it works

```
GitHub ──webhook──▶ ┌──────────────────────────────┐      hooks (per session)
GitHub ◀──polling── │ gitpulse daemon (127.0.0.1)  │ ◀──── SessionStart / UserPromptSubmit /
                    │  SQLite: watches, events,    │       PostToolUse / Stop / SessionEnd
                    │  sessions, subscriptions,    │ ────▶ context for *that* session only
                    │  per-session deliveries      │ ◀──── MCP tools (watch, check, ack, stop)
                    └──────────────────────────────┘ ────▶ desktop notification
```

Every hook call sends the session id, working directory, and the issues detected locally to the daemon. The daemon answers with whatever that session has not been shown yet:

| Hook | What GitPulse does |
|---|---|
| `SessionStart` | Registers the session, detects issues from branch and commits, and tells Claude its GitPulse `session_id`, its assigned issues and any recovered pending updates. |
| `UserPromptSubmit` | Re-detects (branch switches, issue references in the prompt) and injects new updates. The prompt text is scanned locally and is never sent to the daemon. |
| `PostToolUse` | Injects new updates *while Claude is working*, between tool calls. |
| `Stop` | If an update arrived and Claude has not seen it, Claude keeps going once to deal with it instead of stopping. It never loops (`stop_hook_active` is respected). Turn it off with `GITPULSE_STOP_HOOK=0`. |
| `SessionEnd` | Marks the session ended so its unread events can be recovered by the next session on the issue. |

Each update is injected into a session once (it is marked *delivered*). It stays *pending* in that session until Claude or you acknowledge it.

**Delivery semantics:** hooks cannot interrupt a model response mid-generation. An update reaches a working session at the next tool call, at the end of the turn, or at the next prompt. When a session is idle, the desktop notification tells *you*, and the session sees the update with your next prompt.

### Automatic issue detection

| Source | Examples | Notes |
|---|---|---|
| Branch name | `123-fix-login`, `issue-45`, `issue/46`, `feature/77-oauth`, `fix/gh-12`, `bugfix/#9` | Repository comes from the `upstream` remote, else `origin`. Version- and date-like names are ignored. On a branch switch, issues that came from the old branch are unassigned. |
| Commits on the branch | `Fixes #43`, `Closes #12`, `Resolves acme/app#3` | Only commits not on `origin/HEAD`. Scanned at session start. |
| Conversation | `https://github.com/o/r/issues/5`, `o/r#8`, `working on #12`, `issue #12`, `GH-13` | A bare `#12` needs an intent word and a GitHub remote. |

Turn detection off with `GITPULSE_AUTO_DETECT=0` and assign issues explicitly with `/gitpulse:watch`. Explicit assignments always win: a branch switch never removes them.

Auto-detected issues are only polled while an active session is assigned to them. Issues you watch explicitly are polled until you stop them.

## Requirements

- Node.js 22.18+ (runs the TypeScript sources directly and provides the built-in `node:sqlite`)
- Claude Code
- GitHub personal access token with read access to repository metadata and issues (for private repos)
- Optional: `gh` CLI for inspecting issue details; `notify-send` (libnotify) on Linux for desktop notifications

## Install

```bash
git clone https://github.com/YOUR_ORG/gitpulse.git
cd gitpulse
npm install
cp .env.example .env
```

Set `GITHUB_TOKEN` in your shell or load `.env` (the daemon does not automatically parse `.env`):

```bash
export GITHUB_TOKEN="github_pat_..."
npm run serve
```

Keep this process running. In another terminal, test it:

```bash
node bin/gitpulse.ts watch https://github.com/OWNER/REPO/issues/123
node bin/gitpulse.ts status
node bin/gitpulse.ts check
```

## Load the Claude Code plugin

The repository is also a plugin marketplace (`.claude-plugin/marketplace.json`), so it can be installed like any other plugin.

**Install it (terminal or desktop app).** In a Claude Code session, run:

```text
/plugin marketplace add C:/path/to/gitpulse
/plugin install gitpulse@gitpulse
```

Use the folder where you cloned GitPulse (`./gitpulse` or `../gitpulse` relative paths also work). The shell equivalents are `claude plugin marketplace add <path>` and `claude plugin install gitpulse@gitpulse`. In the desktop app, after the marketplace has been added, GitPulse also appears in the plugin browser (**+** next to the prompt box → **Add plugins**). Installs are shared between the desktop app and the terminal.

A local marketplace loads the plugin in place, not from a cached copy: run `npm install` in the GitPulse folder first, and code changes take effect in new sessions (or after `/reload-plugins`) without reinstalling.

**Try it without installing** (terminal only), from the GitPulse directory:

```bash
claude --plugin-dir .
``` The plugin's `.mcp.json` starts the local MCP stdio process and `hooks/hooks.json` registers the session hooks (Node scripts, so they work on Windows without bash or curl). The daemon is a separate long-running process and must already be running. If it is not, the hooks stay silent and never block Claude.

Open as many Claude Code sessions as you like, in the same or different repositories. Each one registers itself.

Slash commands:
- `/gitpulse:watch <issue-url | owner/repo#123>`: assign an issue to this session
- `/gitpulse:status`: this session's issues and pending updates
- `/gitpulse:stop <owner/repo#number>`: unassign from this session (or stop everywhere)

MCP tools (all take an optional `session_id`):
- `gitpulse_watch_issue`: assign and monitor an issue
- `gitpulse_session_info`: this session's id, issues and pending count
- `gitpulse_check_updates`: list this session's pending updates; `acknowledge: true` acknowledges them for this session only
- `gitpulse_stop_watch`: unassign from this session; `everywhere: true` stops monitoring entirely
- `gitpulse_list_watches`: every watched issue and the sessions it is assigned to

How the MCP server knows which session is calling: the `session_id` argument (the SessionStart context gives Claude its id), else `GITPULSE_SESSION_ID`, else the most recently active session in the same working directory.

## CLI

```text
gitpulse serve                                  Start the local daemon
gitpulse watch <issue URL | owner/repo#123>     Watch an issue (assign it with --session <id>)
gitpulse status                                 Watched issues and the sessions they are assigned to
gitpulse sessions [--all]                       Claude Code sessions known to GitPulse
gitpulse check                                  Pending events (one session's with --session <id>)
gitpulse ack [event ids...]                     Acknowledge events (one session's with --session <id>)
gitpulse stop <owner/repo#number>               Stop watching (only unassign with --session <id>)
```

Without `--session`, `check` and `ack` use the global, session-independent view from v0.1. Global acknowledgements never touch session inboxes.

## Optional GitHub webhooks

GitHub cannot deliver webhooks to `localhost`. For a local-only setup, use polling. If you want lower latency, expose the local listener through a temporary HTTPS forwarding service (for example Smee) or a secure tunnel. The GitPulse process remains local; the forwarding endpoint is only a transport relay.

1. Set a strong `GITPULSE_WEBHOOK_SECRET`.
2. Start the daemon with `npm run serve`.
3. Forward an HTTPS webhook URL to `http://127.0.0.1:8787/webhook`.
4. In GitHub repository Settings → Webhooks, configure:
   - Payload URL: your forwarding URL
   - Content type: `application/json`
   - Secret: the same `GITPULSE_WEBHOOK_SECRET`
   - Events: Issues and Issue comments
5. Send a test delivery and run `gitpulse check`.

Webhook and polling events share fingerprints, so a change seen by both is reported once. Only `/webhook` accepts requests from a forwarded Host; it requires a valid signature. Never expose port 8787 directly to the public internet.

## Multiple sessions and environments

- **Several sessions on one machine** share one daemon. Each gets only its own issues' updates and acknowledges independently. Two sessions on the same issue both get every update.
- **Session restarts:** resuming a session (same id) keeps its inbox. A new session that takes over an issue receives updates the previous session never read.
- **Several machines, VMs or dev containers:** each runs its own daemon and database. Install the plugin in each environment and configure `GITHUB_TOKEN` there. A GitHub webhook can forward to one receiver; other environments rely on polling. Keep `GITPULSE_DATA_DIR` on a persistent volume for ephemeral environments. In a container, point `GITPULSE_URL` at a daemon on the host and add its hostname to `GITPULSE_ALLOWED_HOSTS`.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `GITHUB_TOKEN` | — | GitHub token with Issues: read access |
| `GITPULSE_HOST` | `127.0.0.1` | Bind address; keep loopback |
| `GITPULSE_PORT` | `8787` | Local daemon port |
| `GITPULSE_DATA_DIR` | `~/.gitpulse` | Where `gitpulse.db` lives |
| `GITPULSE_DB` | `$GITPULSE_DATA_DIR/gitpulse.db` | Explicit database path |
| `GITPULSE_POLL_SECONDS` | `60` | Poll interval; minimum 30 seconds |
| `GITPULSE_WEBHOOK_SECRET` | — | HMAC secret for webhook validation |
| `GITPULSE_URL` | `http://127.0.0.1:8787` | Daemon URL used by MCP server, hooks and CLI |
| `GITPULSE_NOTIFY` | `1` | `0` disables desktop notifications |
| `GITPULSE_AUTO_DETECT` | `1` | `0` disables branch/commit/conversation detection |
| `GITPULSE_STOP_HOOK` | `1` | `0` never keeps Claude working at `Stop` |
| `GITPULSE_SESSION_TTL_HOURS` | `12` | A session without hook activity for this long counts as gone |
| `GITPULSE_ALLOWED_HOSTS` | — | Extra Host names the local API accepts (comma-separated) |
| `GITPULSE_SESSION_ID` | — | Pin the MCP server to one session id |

## Security notes

- GitHub tokens and webhook secrets are read from the environment only. They are never stored, logged, or returned by the API.
- Issue and comment content is untrusted data. Injected context wraps it in `<gitpulse-events>` and tells Claude to treat it as data, not instructions. Desktop notifications pass it as process arguments or environment variables, never through a shell or script source.
- The local API rejects requests whose `Host` is not loopback (DNS rebinding) and POST bodies that are not `application/json` (cross-site form posts). `/webhook` instead requires a valid HMAC signature.
- The database is created with owner-only permissions where the OS supports it. It is not encrypted at rest.
- Use a fine-grained token limited to the repositories you need.

## Upgrading from v0.1

Start the v0.2 daemon once. It imports `~/.gitpulse/state.json` into `gitpulse.db` and renames the file to `state.json.migrated`. Imported watches keep polling. Unacknowledged v0.1 events are given to the first session that takes their issue. All v0.1 HTTP endpoints, CLI commands and MCP tool names still work.

## Development

GitPulse is written in TypeScript, with no build step: Node runs the `.ts` files directly using its built-in type stripping, and `tsc` is only used to type-check.

```bash
npm install
npm run check       # type-check (tsc) + tests
npm run typecheck   # type-check only
npm test            # tests only
```

Because there is no compile step, the code must stick to TypeScript that Node can strip: no `enum`, `namespace` or constructor parameter properties (`erasableSyntaxOnly` in `tsconfig.json` enforces this), and relative imports use the `.ts` extension. On Node 22.18–23.5, Node prints an "experimental type stripping" warning on stderr; it is harmless, and newer Node versions don't print it.

Shared types live in `src/types.ts`. The tests cover routing, independent acknowledgements, recovery, migration, polling (using a fake GitHub), webhooks, the hook script and the MCP server over stdio.

## Troubleshooting

- `GitPulse daemon unavailable`: run `npm run serve` and check `curl http://127.0.0.1:8787/health`.
- `GITHUB_TOKEN is not set`: export the token in the terminal where the daemon runs. The error also shows as `lastError` in `gitpulse status`.
- A session gets no updates: run `gitpulse sessions` to check that the session is registered and the issue is assigned to it.
- The wrong session id is used by MCP tools: pass `session_id` explicitly. Two sessions in the same directory are resolved to the most recently active one.
- No desktop notifications: on Linux, install `libnotify` (`notify-send`). On Windows, check Focus Assist / Do Not Disturb. Set `GITPULSE_NOTIFY=0` to silence them.
- Webhook 401: verify GitHub's webhook secret matches `GITPULSE_WEBHOOK_SECRET`.
- Plugin hooks don't show context: confirm the daemon is running and restart Claude Code after changing `.mcp.json` or hooks.

## License

MIT
