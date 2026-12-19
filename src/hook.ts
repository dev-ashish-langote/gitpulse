// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
// Logic for the GitPulse Claude Code hook (entry point: hooks/gitpulse-hook.ts).
import { BASE_URL } from "./common.ts";
import { detectIssues } from "./detect.ts";
import { problemOutput } from "./setup-problems.ts";
import { ensureDaemon, replaceOutdatedDaemon, type EnsureResult, type ReplaceResult } from "./autostart.ts";
import type { ClaudeHookInput, Detection, HookOutput, HookRequest } from "./types.ts";
import type { DetectOptions } from "./detect.ts";

const DETECT_ON = new Set(["SessionStart", "UserPromptSubmit"]);
/** Events where a missing daemon is started. PostToolUse is skipped to keep tool calls fast. */
const AUTOSTART_ON = new Set(["SessionStart", "UserPromptSubmit"]);

export interface RunHookOptions {
  baseUrl?: string;
  detect?: (opts: DetectOptions) => Detection;
  timeoutMs?: number;
  /** Starts the daemon when it is not answering (injectable for tests). */
  ensure?: () => Promise<EnsureResult>;
  /** At SessionStart: replace a daemon left running by an older GitPulse (injectable for tests). */
  replaceOutdated?: () => Promise<ReplaceResult>;
}

export async function runHook(
  input: Partial<ClaudeHookInput> | null | undefined,
  { baseUrl = BASE_URL, detect = detectIssues, timeoutMs = 2500, // A busy computer (just switched on) can need seconds; the hook itself may take 10.
    ensure = () => ensureDaemon({ baseUrl, waitMs: 5000 }),
    replaceOutdated = () => replaceOutdatedDaemon({ baseUrl }) }: RunHookOptions = {}
): Promise<HookOutput | null> {
  if (!input?.session_id || !input.hook_event_name) return null;
  const event = input.hook_event_name;
  const body: HookRequest = {
    hook_event_name: event,
    session_id: input.session_id,
    cwd: input.cwd,
    transcript_path: input.transcript_path,
    source: input.source,
    stop_hook_active: !!input.stop_hook_active
  };
  if (DETECT_ON.has(event) && process.env.GITPULSE_AUTO_DETECT !== "0") {
    try {
      // The prompt text is only scanned locally for issue references; it is never sent to the daemon.
      const d = detect({ cwd: input.cwd, prompt: event === "UserPromptSubmit" ? input.prompt : undefined, includeCommits: event === "SessionStart" });
      body.detected = { repo: d.repo, branch: d.branch, refs: d.refs, branchScanned: !!d.repo };
    } catch { /* detection is best effort */ }
  }
  if (event === "SessionStart") await replaceOutdated().catch(() => "failed");
  const send = (ms = timeoutMs) => fetch(`${baseUrl}/hook`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ms)
  });
  let res: Response;
  try {
    res = await send();
  } catch (e) {
    // Daemon not running: start it (first session after login, or after a crash) and retry once.
    if (!AUTOSTART_ON.has(event)) throw e;
    const started = await ensure();
    if (started === "failed" && event === "SessionStart") return problemOutput("daemon-failed");
    if (started !== "started" && started !== "waited" && started !== "running") throw e;
    res = await send(timeoutMs + 1500); // a daemon that just started may still be reading the gh login
  }
  if (!res.ok) return null;
  const out = (await res.json()) as HookOutput;
  return out && Object.keys(out).length ? out : null;
}
