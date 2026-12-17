---
description: Show this session's GitHub issues and pending updates
---

Call `gitpulse_session_info` and `gitpulse_check_updates` (pass the GitPulse `session_id` from the SessionStart context if you have it). Summarize the issues assigned to this session and how each was assigned (manual, branch, commit, conversation), last check time, any polling errors from `gitpulse_list_watches`, and pending events. Do not acknowledge events unless the user asks. Do not claim real-time delivery if the local daemon is unavailable.

Also report waking from `gitpulse_session_info`: `wake` is who can wake this session while it is idle (trusted, all, off), and `waiting` is whether its background wake-up hook is connected right now. When `wake` is not off and `waiting` is true, the session will start by itself on new activity: say so, and don't claim that updates only arrive with the next message. If `waiting` is false, the hook has not started yet (it starts at session start and after each turn) or this Claude Code version does not support `asyncRewake` hooks. If `wake` is missing, the daemon runs an older GitPulse: tell the user to run `gitpulse shutdown` (it restarts with the new version on the next message).
