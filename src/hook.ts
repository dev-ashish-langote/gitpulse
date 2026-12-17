// Logic for the GitPulse Claude Code hook (entry point: hooks/gitpulse-hook.ts).
import { BASE_URL } from "./common.ts";
import { detectIssues } from "./detect.ts";
import type { ClaudeHookInput, Detection, HookOutput, HookRequest } from "./types.ts";
import type { DetectOptions } from "./detect.ts";

const DETECT_ON = new Set(["SessionStart", "UserPromptSubmit"]);

export interface RunHookOptions {
  baseUrl?: string;
  detect?: (opts: DetectOptions) => Detection;
  timeoutMs?: number;
}

export async function runHook(
  input: Partial<ClaudeHookInput> | null | undefined,
  { baseUrl = BASE_URL, detect = detectIssues, timeoutMs = 2500 }: RunHookOptions = {}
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
  const res = await fetch(`${baseUrl}/hook`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) return null;
  const out = (await res.json()) as HookOutput;
  return out && Object.keys(out).length ? out : null;
}
