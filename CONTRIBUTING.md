# Contributing to GitPulse

Thanks for helping improve GitPulse! Bug reports, ideas, documentation fixes and code are all welcome.

- **Found a bug or have an idea?** [Open an issue](https://github.com/dev-ashish-langote/gitpulse/issues/new/choose). The forms ask for the details that make it quick to act on.
- **Found a security problem?** Please don't open a public issue. See [Security](#security) below.
- **Want to change code?** For anything bigger than a small fix, open an issue first so we can agree on the approach before you spend time on it.

## Development setup

You need Node.js 22.18 or newer, git, and optionally the [GitHub CLI](https://cli.github.com/) (`gh`).

```bash
git clone https://github.com/dev-ashish-langote/gitpulse.git
cd gitpulse
npm install
npm run check        # type-check + all tests; run this before every pull request
```

To try your changes in Claude Code, install the plugin from your clone (see [Load the Claude Code plugin](README.md#load-the-claude-code-plugin)). A local marketplace loads your files in place, so new sessions pick up code changes. The background daemon keeps running the old code, though: run `node bin/gitpulse.ts shutdown` after changing anything under `src/`, and the next session starts the new version.

While developing, it helps to keep your test daemon apart from the one you use day to day:

```bash
export GITPULSE_DATA_DIR=/tmp/gitpulse-dev GITPULSE_PORT=18787 GITPULSE_URL=http://127.0.0.1:18787
npm run serve        # runs the daemon in this terminal so you can watch its output
```

## How the code is organized

| Path | What it does |
|---|---|
| `src/daemon.ts` | Daemon entry point: wires the store, poller, notifier and HTTP API together |
| `src/app.ts` | Local HTTP API: sessions, hook responses, webhooks, routing |
| `src/store.ts` | SQLite persistence: watches, events, sessions, subscriptions, per-session deliveries |
| `src/poller.ts` | GitHub polling with ETags, change detection |
| `src/detect.ts` | Issue detection from branches, commits and prompts |
| `src/hook.ts`, `hooks/` | The Claude Code hook (SessionStart, UserPromptSubmit, PostToolUse, Stop, SessionEnd) |
| `src/mcp-server.ts` | MCP tools |
| `src/autostart.ts` | Starting the daemon on demand |
| `src/config.ts`, `src/cli-settings.ts` | Settings file, secrets, `gitpulse config` and `gitpulse webhook` |
| `src/doctor.ts`, `src/setup-problems.ts` | Setup checks (`/gitpulse:setup`, `gitpulse doctor`) and warnings at session start |
| `src/notify.ts` | Desktop notifications |
| `src/token.ts` | GitHub token from `GITHUB_TOKEN` or `gh auth token` |
| `src/types.ts` | Shared types |
| `bin/gitpulse.ts` | The `gitpulse` CLI |

## Writing code

GitPulse is TypeScript **without a build step**: Node runs the `.ts` files directly, and `tsc` only type-checks. That means:

- Use only TypeScript that Node can strip: no `enum`, `namespace`, or constructor parameter properties. `tsconfig.json` (`erasableSyntaxOnly`) reports these.
- Import local files with the `.ts` extension (`import { Store } from "./store.ts"`), and use `import type` for type-only imports.
- Keep `strict` type checking clean. Prefer real types over `any`; data from outside (HTTP bodies, GitHub payloads, files) should be treated as untrusted and checked.
- No new runtime dependencies without discussing it in an issue first. GitPulse deliberately uses Node built-ins (`node:sqlite`, `node:http`, `fetch`) so installing the plugin stays fast and nothing needs compiling.
- New source files start with the license header:

  ```ts
  // SPDX-License-Identifier: MIT
  // Copyright (c) 2026 Ashish Langote
  ```

- Match the style of the surrounding code, and keep comments to the *why*.

### Things GitPulse must never do

These are the project's core promises. A pull request that weakens one won't be merged:

- **Never expose secrets.** GitHub tokens and the webhook secret must never be logged, returned by the API, shown by `config list`, passed as command-line arguments, or sent anywhere except GitHub.
- **Never trust issue content.** Issue titles, bodies and comments are written by strangers. They must not reach a shell or script source, and text injected into Claude's context stays wrapped and labelled as untrusted data.
- **Never block Claude.** Hooks must exit quickly when anything goes wrong (daemon down, bad input, slow network), and quietly, except for one setup warning when a session starts. The `PostToolUse` hook runs after every tool call, so keep it fast.
- **Stay local-first.** Everything works on one machine with no cloud service. Any network service beyond GitHub must be optional.
- **Keep sessions independent.** One session's acknowledgements or actions must never consume another session's notifications.

## Tests

Tests use Node's built-in test runner and live in `test/*.test.ts`.

```bash
npm test                          # all tests
node --test test/store.test.ts    # one file
npm run typecheck                 # types only
```

Every behavior change or bug fix needs a test, ideally one that fails before your change. Tests must be self-contained:

- **No real GitHub calls.** Use the fake GitHub in `test/poller.test.ts` or inject a `githubGet` / `gh` runner.
- **Don't touch the user's GitPulse.** Use a temporary data directory and a free port for anything that starts a daemon, and always shut it down in a `finally`.
- **No desktop notifications.** Set `GITPULSE_NOTIFY=0` (or `notify: false`) for any daemon a test starts.
- **Work on macOS, Linux and Windows.** Use `path.join` and `os.tmpdir()`, and skip a test with a reason only when a feature genuinely doesn't exist on a platform.

## Pull requests

1. Fork the repository and create a branch from `main` (for example `fix/poll-etag` or `feat/gitlab`).
2. Make your change, with tests and any README updates it needs.
3. Run `npm run check` and make sure it passes.
4. Open a pull request that explains **what** changed and **why**, and how you tested it. Link the issue it addresses (`Fixes #123`).

Keep pull requests focused: one change per PR is much faster to review than several mixed together.

**Commit messages:** a short summary line in the imperative ("Fix duplicate events after a webhook retry", not "fixed stuff"), then a blank line and a body explaining why, when it isn't obvious.

## Security

If you find a vulnerability (for example a way to leak a token, make the daemon run commands, or bypass webhook signature checks), please report it privately through GitHub's [private vulnerability reporting](https://github.com/dev-ashish-langote/gitpulse/security/advisories/new) rather than in a public issue. You'll get a response as soon as possible, and credit in the fix if you'd like it.

## License

By contributing, you agree that your contributions are licensed under the project's [MIT License](LICENSE).
