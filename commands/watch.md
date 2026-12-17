---
description: Assign a GitHub issue to this Claude Code session and monitor it
argument-hint: <https://github.com/owner/repo/issues/123 | owner/repo#123>
---

Assign the issue supplied by the user to this session with the `gitpulse_watch_issue` MCP tool. Pass the GitPulse `session_id` from the SessionStart context if you have it. If no issue was supplied, ask for the GitHub issue URL. Confirm the repository, issue number and that it is now assigned to this session, then explain that updates on it will be reported in this session automatically (and as a desktop notification).
