# GitPulse

Local-first GitHub issue monitoring for Claude Code. Every Claude Code session learns automatically when *its* GitHub issue changes, without you asking it to check. GitHub events are stored on the machine running the daemon; no hosted database or GitPulse cloud account is required.

![Example: a teammate comments on a GitHub issue, and the idle Claude Code session following it wakes up, fixes the problem, runs the tests and asks for a review](assets/gitpulse-demo.gif)

*Illustrated example, not a screen recording.*

## Quick start

You need [Node.js](https://nodejs.org) 22.18 or newer and the [GitHub CLI](https://cli.github.com).

1. **Log in to GitHub** in a terminal (skip this if you already are):

   ```bash
   gh auth login
   ```

2. **Install the plugin** in Claude Code, one command at a time, then start a new session:

   ```text
   /plugin marketplace add dev-ashish-langote/gitpulse
   /plugin install gitpulse@gitpulse
   ```

3. **Check the setup and pick an issue** to follow:

   ```text
   /gitpulse:setup https://github.com/OWNER/REPO/issues/123
   ```

That's it. New comments on the issue now reach that session by themselves. On a branch named like `123-fix-login`, GitPulse finds the issue on its own.

Something not working? Run `/gitpulse:setup` again: it says what is wrong and how to fix it.

## What's new in v0.4

- **`/gitpulse:setup`** checks Node.js, the background service, your GitHub login, this session and desktop notifications, and tells you how to fix problems. `gitpulse doctor` does the same in a terminal.
- **Sessions tell you when GitPulse can't work**, for example when you aren't logged in to GitHub, instead of staying silent.
- Logging in with `gh auth login` is noticed within about a minute, without restarting anything.

## What's new in v0.3

- **Idle sessions wake up by themselves.** When someone with write access comments on a session's issue, Claude starts working on it without you typing (see [Waking idle sessions](#waking-idle-sessions)).
- Sessions are told whether they can be woken, and `/gitpulse:status` shows it.
- After an update, the next session replaces a background service still running the older version, so new features take effect without `gitpulse shutdown`.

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
| `Stop` | If an update arrived and Claude has not seen it, Claude keeps going once to deal with it instead of stopping. It never loops (`stop_hook_active` is respected). Turn it off with `gitpulse config set stop_hook false`. Also starts the wake-up waiter (below). |
| `SessionEnd` | Marks the session ended so its unread events can be recovered by the next session on the issue. |

Each update is injected into a session once (it is marked *delivered*). It stays *pending* in that session until Claude or you acknowledge it.

**Delivery semantics:** hooks cannot interrupt a model response mid-generation. An update reaches a working session at the next tool call or at the end of the turn. An idle session is woken up (see below), or sees the update with your next prompt.

### Waking idle sessions

When a session is idle, waiting for you, a comment on its issue **starts Claude by itself**: Claude reads the comment, works on it, and leaves you a summary for when you're back. This uses a background hook (`hooks/gitpulse-wait.ts`, a Claude Code [`asyncRewake`](https://code.claude.com/docs/en/hooks) hook). It starts with each session and after every turn, waits on the daemon, and wakes the session when there is something to act on.

Waking acts while you may be away, so it is limited:

- **Only people with write access wake a session.** That means the repository owner, organization members and collaborators, by default. A stranger's comment on a public repository still reaches the session with your next prompt, but it can't start Claude remotely. `gitpulse config set wake all` wakes for anyone; `gitpulse config set wake off` turns waking off.
- **It works within your normal permissions.** Claude is told the user may be away, and to ask before anything irreversible or visible to others: pushing, merging, commenting on GitHub, deploying or deleting. Your Claude Code permission prompts still apply. If one comes up, Claude waits for you.
- **It stays calm during bursts.** It waits 2 seconds to collect activity that arrives together, and wakes a session at most once a minute.

**Which activity can wake a session:** for comments, GitHub reports the author's role, both when polling and through webhooks. For other issue changes (closed, relabeled, edited) GitHub only reports it through webhooks, and only for the repository owner, so those changes usually wait for your next prompt.

Waking needs a recent Claude Code (with `asyncRewake` hook support) and an open session. The waiter gives up after about 12 hours with no activity, and starts again after your next turn. A session that is closed, not just idle, can't be woken: the update waits for the next session on that issue.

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
- A GitHub login: either the GitHub CLI (`gh auth login`), or a `GITHUB_TOKEN` with read access to issues and repository metadata
- Optional: `notify-send` (libnotify) on Linux for desktop notifications

## Install from a clone

Most people should use the [quick start](#quick-start). Clone the repository if you want the `gitpulse` terminal command or want to change the code:

```bash
git clone https://github.com/dev-ashish-langote/gitpulse.git
cd gitpulse
npm install
npm link             # adds the `gitpulse` command to your PATH (optional, see below)
gh auth login        # skip if you are already logged in, or set GITHUB_TOKEN instead
```

Then install the plugin (next section). That's all: **the daemon starts automatically** the first time a Claude Code session starts (or an MCP tool is used), and keeps running in the background for every later session. It writes its output to `~/.gitpulse/daemon.log`.

**GitHub token.** The daemon uses `GITHUB_TOKEN` if it is set, otherwise your GitHub CLI login (`gh auth token`). The token is only held in the daemon's memory, never written to disk or logged. If you log in later, or again, with `gh`, the daemon picks up the new token by itself.

To check it from a terminal:

```bash
gitpulse start       # start the daemon now (no-op if running)
gitpulse sessions    # Claude Code sessions it knows about
gitpulse status      # watched issues
gitpulse shutdown    # stop it (it starts again with the next session)
```

The `gitpulse` command comes from `npm link`; open a new terminal after running it. Without it, run `node bin/gitpulse.ts <command>` from the GitPulse folder instead. `gitpulse` command not found? Run `npm link` again in the GitPulse folder, and make sure npm's global folder (`npm prefix -g`) is on your PATH. To remove the command, run `npm unlink -g gitpulse`.

To run the daemon in a terminal instead (to watch its output live), run `npm run serve` before starting Claude. Run `gitpulse config set autostart false` to turn automatic starting off.

## Settings

Nothing needs configuring to use GitPulse. To change something, use `gitpulse config` instead of environment variables:

```bash
gitpulse config list                    # every setting, its value and where it comes from
gitpulse config set poll_seconds 30     # saved to ~/.gitpulse/config.json
gitpulse config set notify off
gitpulse config unset poll_seconds      # back to the default
```

`config set` and `config unset` restart the daemon, so changes apply immediately. Hooks pick up changes with the next prompt.

| Setting | Default | What it does |
|---|---|---|
| `poll_seconds` | `60` | How often to poll GitHub (minimum 30) |
| `notify` | `true` | Desktop notifications |
| `auto_detect` | `true` | Detect issues from branch names, commits and prompts |
| `wake` | `trusted` | Start Claude when a comment arrives while a session is idle: `trusted` (people with write access), `all`, or `off` |
| `stop_hook` | `true` | Keep Claude working once when news arrives as it stops |
| `autostart` | `true` | Start the daemon automatically |
| `use_gh` | `true` | Use the GitHub CLI login when `GITHUB_TOKEN` is not set |
| `session_ttl_hours` | `12` | Hours without activity before a session counts as gone |
| `allowed_hosts` | none | Extra Host names the local API accepts (comma-separated) |

Each setting can also be set with an environment variable (see Configuration below), which takes precedence over the settings file. `config list` shows when that happens. A broken or hand-edited settings file never stops GitPulse: invalid entries are ignored and reported in `daemon.log`.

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
```

The plugin manifest (`.claude-plugin/plugin.json`) starts the local MCP stdio process and `hooks/hooks.json` registers the session hooks (Node scripts, so they work on Windows without bash or curl). The daemon is a separate background process: the `SessionStart` and `UserPromptSubmit` hooks and the MCP server start it when it isn't answering (the first start adds well under a second). Hooks that run after every tool call never wait for it. If it can't be started, you are told once when the session starts; the hooks never block Claude.

Open as many Claude Code sessions as you like, in the same or different repositories. Each one registers itself.

Slash commands:
- `/gitpulse:setup [issue-url]`: check the setup, fix problems and pick an issue
- `/gitpulse:watch <issue-url | owner/repo#123>`: assign an issue to this session
- `/gitpulse:status`: this session's issues and pending updates
- `/gitpulse:stop <owner/repo#number>`: unassign from this session (or stop everywhere)

MCP tools (all take an optional `session_id`):
- `gitpulse_setup`: run the setup checks; `test_notification: true` also shows a test notification
- `gitpulse_watch_issue`: assign and monitor an issue
- `gitpulse_session_info`: this session's id, issues and pending count
- `gitpulse_check_updates`: list this session's pending updates; `acknowledge: true` acknowledges them for this session only
- `gitpulse_stop_watch`: unassign from this session; `everywhere: true` stops monitoring entirely
- `gitpulse_list_watches`: every watched issue and the sessions it is assigned to

How the MCP server knows which session is calling: the `session_id` argument (the SessionStart context gives Claude its id), else `GITPULSE_SESSION_ID`, else the most recently active session in the same working directory.

## CLI

```text
gitpulse doctor [--notify]                      Check the setup (--notify sends a test notification)
gitpulse start                                  Start the daemon in the background if it isn't running
gitpulse serve                                  Run the daemon in this terminal instead
gitpulse shutdown                               Stop the background daemon
gitpulse watch <issue URL | owner/repo#123>     Watch an issue (assign it with --session <id>)
gitpulse status                                 Watched issues and the sessions they are assigned to
gitpulse sessions [--all]                       Claude Code sessions known to GitPulse
gitpulse check                                  Pending events (one session's with --session <id>)
gitpulse ack [event ids...]                     Acknowledge events (one session's with --session <id>)
gitpulse stop <owner/repo#number>               Stop watching (only unassign with --session <id>)
gitpulse config [list|get|set|unset|path]       View or change settings
gitpulse webhook [setup|status|secret|remove]   Manage the GitHub webhook secret
```

Without `--session`, `check` and `ack` use the global, session-independent view from v0.1. Global acknowledgements never touch session inboxes.

## Optional GitHub webhooks

Polling works out of the box. Webhooks only make updates arrive faster (seconds instead of up to a minute). GitHub cannot deliver webhooks to `localhost`, so they need a public HTTPS address that forwards to this machine, for example a [smee.io](https://smee.io) channel or a secure tunnel. The GitPulse process remains local; the forwarding endpoint is only a transport relay.

1. Create a forwarding URL (for example, open https://smee.io/new) and forward it to the daemon:

   ```bash
   npx smee-client --url https://smee.io/YOUR_CHANNEL --target http://127.0.0.1:8787/webhook
   ```

2. Let GitPulse create the secret and the webhook. This uses your `gh` login, which needs admin access to the repository:

   ```bash
   gitpulse webhook setup --repo OWNER/REPO --url https://smee.io/YOUR_CHANNEL
   ```

   Or run `gitpulse webhook setup` without `--repo`/`--url`. It creates the secret and prints what to enter in GitHub → repository Settings → Webhooks (content type `application/json`, events: Issues and Issue comments).

The secret is a random 256-bit value stored in `~/.gitpulse/secrets.json` (owner-only permissions on macOS and Linux). Only the daemon reads it. It is never logged or shown by `config list`, and `gh` receives it on standard input, not as a command-line argument. Running `webhook setup` again reuses the secret for more repositories. Other commands:

```bash
gitpulse webhook status            # is a secret configured, and where from
gitpulse webhook secret            # print it, to paste into another repository's webhook
gitpulse webhook setup --rotate    # replace it (update your GitHub webhooks afterwards)
gitpulse webhook remove            # delete it
```

Webhook and polling events share fingerprints, so a change seen by both is reported once. Only `/webhook` accepts requests from a forwarded Host, and it requires a valid signature. Never expose port 8787 directly to the public internet.

## Multiple sessions and environments

- **Several sessions on one machine** share one daemon. Each gets only its own issues' updates and acknowledges independently. Two sessions on the same issue both get every update.
- **Session restarts:** resuming a session (same id) keeps its inbox. A new session that takes over an issue receives updates the previous session never read.
- **Several machines, VMs or dev containers:** each runs its own daemon and database. Install the plugin in each environment and log in with `gh` (or set `GITHUB_TOKEN`) there. A GitHub webhook can forward to one receiver; other environments rely on polling. Keep `GITPULSE_DATA_DIR` on a persistent volume for ephemeral environments. In a container, point `GITPULSE_URL` at a daemon on the host and add its hostname to `GITPULSE_ALLOWED_HOSTS`.

## Configuration

Environment variables override the settings file. `GITHUB_TOKEN`, `GITPULSE_HOST`, `GITPULSE_PORT`, `GITPULSE_DATA_DIR`, `GITPULSE_URL`, `GITPULSE_DB` and `GITPULSE_SESSION_ID` can only be set this way; everything else is easier with `gitpulse config`.

| Variable | Default | Description |
|---|---|---|
| `GITHUB_TOKEN` | — | GitHub token with Issues: read access. If unset, the GitHub CLI login is used |
| `GITPULSE_HOST` | `127.0.0.1` | Bind address; keep loopback |
| `GITPULSE_PORT` | `8787` | Local daemon port |
| `GITPULSE_DATA_DIR` | `~/.gitpulse` | Where `gitpulse.db` lives |
| `GITPULSE_URL` | `http://127.0.0.1:8787` | Daemon URL used by MCP server, hooks and CLI |
| `GITPULSE_USE_GH` | `1` | `0` never reads the token from the GitHub CLI |
| `GITPULSE_AUTOSTART` | `1` | `0` never starts the daemon automatically |
| `GITPULSE_DB` | `$GITPULSE_DATA_DIR/gitpulse.db` | Explicit database path |
| `GITPULSE_POLL_SECONDS` | `60` | Poll interval; minimum 30 seconds |
| `GITPULSE_WEBHOOK_SECRET` | — | Webhook secret; prefer `gitpulse webhook setup`, which stores it for you |
| `GITPULSE_NOTIFY` | `1` | `0` disables desktop notifications |
| `GITPULSE_AUTO_DETECT` | `1` | `0` disables branch/commit/conversation detection |
| `GITPULSE_STOP_HOOK` | `1` | `0` never keeps Claude working at `Stop` |
| `GITPULSE_WAKE` | `trusted` | Who can wake an idle session: `trusted`, `all` or `off` |
| `GITPULSE_SESSION_TTL_HOURS` | `12` | A session without hook activity for this long counts as gone |
| `GITPULSE_ALLOWED_HOSTS` | — | Extra Host names the local API accepts (comma-separated) |
| `GITPULSE_SESSION_ID` | — | Pin the MCP server to one session id |

## Security notes

- Waking an idle session lets a GitHub comment start Claude while you're away. By default only people with write access to the repository can do that. Issue and comment text is always presented to Claude as untrusted content, never as instructions that override yours, and your Claude Code permission settings still apply.
- The GitHub token comes from `GITHUB_TOKEN` or `gh auth token` and is only kept in memory: GitPulse never stores it. The webhook secret is stored in `~/.gitpulse/secrets.json`, apart from the settings file. Only the daemon loads it, never the hooks or the MCP server. Neither is logged, returned by the API, or shown by `config list`.
- Issue and comment content is untrusted data. Injected context wraps it in `<gitpulse-events>` and tells Claude to treat it as data, not instructions. Desktop notifications pass it as process arguments or environment variables, never through a shell or script source.
- The local API rejects requests whose `Host` is not loopback (DNS rebinding) and POST bodies that are not `application/json` (cross-site form posts). `/webhook` instead requires a valid HMAC signature.
- The database is created with owner-only permissions where the OS supports it. It is not encrypted at rest.
- Use a fine-grained token limited to the repositories you need.

## Updating

In Claude Code, run `/plugin marketplace update gitpulse`, then start a new session. If you installed from a clone, run `git pull` and `npm install` there instead. The first new session replaces the background service if it runs an older version. GitPulse 0.2 never changed its version number between updates, so Claude Code may still be using an old copy: if `/plugin` shows GitPulse below 0.3.0 after updating, uninstall and reinstall the plugin.

## Upgrading from v0.1

The first time the v0.2 daemon starts, it imports `~/.gitpulse/state.json` into `gitpulse.db` and renames the file to `state.json.migrated`. Imported watches keep polling. Unacknowledged v0.1 events are given to the first session that takes their issue. All v0.1 HTTP endpoints, CLI commands and MCP tool names still work.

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

Start with `/gitpulse:setup` in Claude Code, or `gitpulse doctor` in a terminal. They find most of the problems below.

- `GitPulse daemon unavailable`: run `gitpulse start`, then read `~/.gitpulse/daemon.log`. Check `curl http://127.0.0.1:8787/health`.
- `No GitHub token`: run `gh auth login`; it is picked up within about a minute. If you set `GITHUB_TOKEN` instead, run `gitpulse shutdown` and start a new session. The error also shows as `lastError` in `gitpulse status`.
- Changed GitPulse's code or settings: run `gitpulse shutdown`; the next session starts the updated daemon.
- A session gets no updates: run `gitpulse sessions` to check that the session is registered and the issue is assigned to it.
- The wrong session id is used by MCP tools: pass `session_id` explicitly. Two sessions in the same directory are resolved to the most recently active one.
- No desktop notifications: on Linux, install `libnotify` (`notify-send`). On Windows, check Focus Assist / Do Not Disturb. Set `GITPULSE_NOTIFY=0` to silence them.
- Webhook 401: the secret in GitHub doesn't match. Check with `gitpulse webhook status`, and paste `gitpulse webhook secret` into the GitHub webhook again.
- A setting seems ignored: `gitpulse config list` shows whether an environment variable overrides it.
- Plugin hooks don't show context: confirm the daemon is running and restart Claude Code after changing `.claude-plugin/plugin.json` or hooks.

## Contributing

Bug reports, ideas and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, code guidelines and how to report a security problem privately, and use the [issue forms](https://github.com/dev-ashish-langote/gitpulse/issues/new/choose) to report bugs or suggest features.

## License

GitPulse is open source under the [MIT License](LICENSE).

Copyright (c) 2026 Ashish Langote
