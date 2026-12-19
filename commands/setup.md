---
description: Check that GitPulse is set up correctly and fix what isn't
argument-hint: "[issue URL to follow]"
---

Help the user get GitPulse working. Be brief and use plain language.

1. Call the `gitpulse_setup` MCP tool with `test_notification: true`. Pass the GitPulse `session_id` from the SessionStart context if you have it.
2. If the tool is not available, the plugin's server did not start. Run `node --version`: GitPulse needs 22.18 or newer. If Node is missing or older, tell the user to install a current version from https://nodejs.org and restart Claude Code. If Node is new enough, suggest reinstalling the plugin (or running `npm install` in the GitPulse folder, for a local clone) and starting a new session. Stop here.
3. Summarize the result in a few lines. For each failed check or warning, give its fix. Don't install software, log in to GitHub or change settings yourself unless the user asks: `gh auth login` is interactive, so the user runs it in their own terminal. Offer to run the check again afterwards.
4. Ask whether the test notification appeared, if one was sent.
5. If this session follows no issue yet: when the user passed an issue with this command, assign it with `gitpulse_watch_issue`. Otherwise ask which GitHub issue to follow.
6. When everything passes, finish with one sentence on what happens next: new comments on the issue reach this session by themselves.
