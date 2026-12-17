// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
// Logic for the background wake-up hook (entry point: hooks/gitpulse-wait.ts).
//
// Claude Code runs the hook with `asyncRewake`: it runs in the background, and exiting with code 2
// wakes the session and shows the hook's stderr to Claude. This waits on the daemon until there is
// something to wake the session for, then returns that text.
import { BASE_URL } from "./common.ts";
import { ensureDaemon } from "./autostart.ts";
import { MAX_WAIT_MS } from "./wake.ts";
import type { EnsureResult } from "./autostart.ts";

export interface WaitOptions {
  baseUrl?: string;
  /** Give up after this long in total (Claude Code's hook timeout is a little longer). */
  maxTotalMs?: number;
  /** Length of each long-poll request. */
  pollMs?: number;
  /** Pause after a failed request (the daemon may be restarting). */
  retryMs?: number;
  ensure?: () => Promise<EnsureResult>;
  now?: () => number;
}

/** 11.5 hours: just under the 12-hour timeout set in hooks/hooks.json. */
export const MAX_TOTAL_MS = 11.5 * 60 * 60 * 1000;

/** Resolves with the wake-up text, or null when there is nothing to do (superseded, session ended, disabled, timed out). */
export async function waitForWake(sessionId: string | undefined, {
  baseUrl = BASE_URL, maxTotalMs = MAX_TOTAL_MS, pollMs = MAX_WAIT_MS - 10_000, retryMs = 5000,
  ensure = () => ensureDaemon({ baseUrl }), now = Date.now
}: WaitOptions = {}): Promise<string | null> {
  if (!sessionId || process.env.GITPULSE_WAKE === "off") return null;
  const deadline = now() + maxTotalMs;
  let failures = 0;
  while (now() < deadline) {
    const timeout = Math.max(100, Math.min(pollMs, deadline - now()));
    try {
      const res = await fetch(`${baseUrl}/wait?session_id=${encodeURIComponent(sessionId)}&timeout_ms=${timeout}`, {
        signal: AbortSignal.timeout(timeout + 15_000)
      });
      if (res.status === 404) return null; // the daemon doesn't know this session (e.g. its database was reset)
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { wake?: boolean; reason?: string; context?: string };
      failures = 0;
      if (body.wake && body.context) return body.context;
      if (body.reason !== "timeout") return null; // superseded by a newer waiter, session ended, or waking disabled
    } catch {
      // Daemon restarting (`gitpulse config set`), stopped or crashed: start it if needed, then try again.
      if (++failures % 3 === 0) await ensure().catch(() => "failed");
      await new Promise(r => setTimeout(r, retryMs));
    }
  }
  return null;
}
