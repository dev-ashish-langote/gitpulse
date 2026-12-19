// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
// Setup problems a session is told about when it starts, instead of GitPulse silently not working.
import type { GithubProblem } from "./common.ts";
import type { HookOutput } from "./types.ts";

export type SetupProblem = GithubProblem | "daemon-failed";

const MESSAGES: Record<SetupProblem, string> = {
  "no-token": "GitPulse isn't checking GitHub: you're not logged in. Run `gh auth login` in a terminal (or set GITHUB_TOKEN), then /gitpulse:setup to check.",
  "rejected": "GitPulse can't read GitHub: your GitHub login was rejected (expired or revoked). Run `gh auth login` again (or replace GITHUB_TOKEN), then /gitpulse:setup to check.",
  "daemon-failed": "GitPulse's background service isn't running yet, so issue updates may not arrive. Run /gitpulse:setup to check it."
};

export const problemMessage = (p: SetupProblem): string => MESSAGES[p];

/** What Claude is told about the problem. The user sees problemMessage() directly. */
export const problemContext = (p: SetupProblem): string =>
  `GITPULSE SETUP PROBLEM: ${MESSAGES[p]} Mention this once, briefly, then continue with the user's request. Until it is fixed, don't say that issue updates will arrive automatically.`;

export const problemOutput = (p: SetupProblem): HookOutput => ({
  systemMessage: problemMessage(p),
  hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: problemContext(p) }
});
