---
description: Show this session's GitHub issues and pending updates
---

Call `gitpulse_session_info` and `gitpulse_check_updates` (pass the GitPulse `session_id` from the SessionStart context if you have it). Summarize the issues assigned to this session and how each was assigned (manual, branch, commit, conversation), last check time, any polling errors from `gitpulse_list_watches`, and pending events. Do not acknowledge events unless the user asks. Do not claim real-time delivery if the local daemon is unavailable.
