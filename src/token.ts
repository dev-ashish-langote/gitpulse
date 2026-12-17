// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
// Where the GitHub token comes from: GITHUB_TOKEN, else the GitHub CLI's login (`gh auth token`).
// The token is only kept in this process's memory; it is never written to disk or logged.
import { execFileSync } from "node:child_process";

export type TokenSource = "env" | "gh" | "none";

export interface TokenProvider {
  /** The current token, or null when none is available. */
  get(): string | null;
  /** Where the current token came from. */
  source(): TokenSource;
  /**
   * Called after GitHub rejected the token (401). Re-reads it from gh (e.g. after `gh auth login`).
   * Returns true when a different token is now available.
   */
  refresh(): boolean;
}

/** Runs `gh auth token`; returns null when gh is missing, not logged in, or slow. */
export type GhTokenReader = () => string | null;

export const readGhToken: GhTokenReader = () => {
  try {
    const out = execFileSync("gh", ["auth", "token", "--hostname", "github.com"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, windowsHide: true
    }).trim();
    return out || null;
  } catch {
    return null;
  }
};

export function createTokenProvider({ env = process.env, readGh = readGhToken }: { env?: Record<string, string | undefined>; readGh?: GhTokenReader } = {}): TokenProvider {
  let token: string | null = null;
  let source: TokenSource = "none";
  let loaded = false;
  const load = () => {
    loaded = true;
    if (env.GITHUB_TOKEN) { token = env.GITHUB_TOKEN; source = "env"; return; }
    if (env.GITPULSE_USE_GH === "0") { token = null; source = "none"; return; }
    token = readGh();
    source = token ? "gh" : "none";
  };
  return {
    get() { if (!loaded) load(); return token; },
    source() { if (!loaded) load(); return source; },
    refresh() {
      if (!loaded) load();
      if (source === "env") return false; // an explicit token is the user's choice; don't second-guess it
      const before = token;
      load();
      return token !== null && token !== before;
    }
  };
}
