// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
import os from "node:os";
import path from "node:path";
import type { GithubGetResult, IssueRef } from "./types.ts";
import { createTokenProvider, type TokenProvider, type TokenSource } from "./token.ts";

export const VERSION = "0.4.0";
export const HOST = process.env.GITPULSE_HOST || "127.0.0.1";
export const PORT = Number(process.env.GITPULSE_PORT || 8787);
export const BASE_URL = process.env.GITPULSE_URL || `http://${HOST}:${PORT}`;

export function expandHome(p: string): string {
  return p.replace(/^~(?=$|[\\/])/, os.homedir());
}
export const DATA_DIR = expandHome(process.env.GITPULSE_DATA_DIR || path.join(os.homedir(), ".gitpulse"));
/** v0.1 JSON state, migrated into SQLite on first start. */
export const stateFile = path.join(DATA_DIR, "state.json");
export const dbFile = path.join(DATA_DIR, "gitpulse.db");

export function issueKey(owner: string, repo: string, number: number | string): string {
  return `${owner}/${repo}#${number}`.toLowerCase();
}

const NAME = "[A-Za-z0-9_.-]+";

export function parseIssueUrl(value: string): Required<IssueRef> {
  let u: URL;
  try { u = new URL(value); } catch { throw new Error("Provide a valid GitHub issue URL."); }
  if (u.hostname !== "github.com") throw new Error("Only github.com issue URLs are supported.");
  const m = u.pathname.match(new RegExp(`^/(${NAME})/(${NAME})/issues/(\\d+)/?$`));
  if (!m) throw new Error("Expected URL format: https://github.com/owner/repo/issues/123");
  const [, owner = "", rawRepo = "", num = ""] = m;
  const repo = rawRepo.replace(/\.git$/, "");
  return { owner, repo, number: Number(num), url: `https://github.com/${owner}/${repo}/issues/${num}` };
}

/** Accepts an issue URL or "owner/repo#123". */
export function parseIssueRef(value: unknown): Required<IssueRef> {
  const s = String(value ?? "").trim();
  const m = s.match(new RegExp(`^(${NAME})/(${NAME})#(\\d+)$`));
  if (m) {
    const [, owner = "", repo = "", num = ""] = m;
    return { owner, repo, number: Number(num), url: `https://github.com/${owner}/${repo}/issues/${num}` };
  }
  return parseIssueUrl(s);
}

/** The token provider used by githubGet. The daemon sets it once at startup. */
let tokenProvider: TokenProvider = createTokenProvider();
export function setTokenProvider(p: TokenProvider): void { tokenProvider = p; }

export type GithubProblem = "no-token" | "rejected";
let tokenRejected = false;
/** Why GitHub can't be read right now, as far as is known without asking GitHub; null when nothing is wrong. */
export function githubProblem(): GithubProblem | null {
  if (tokenProvider.source() === "none") return "no-token";
  return tokenRejected ? "rejected" : null;
}

export interface GithubCheck { ok: boolean; source: TokenSource; problem: GithubProblem | "unreachable" | null; error?: string }
/** Re-reads a missing login and asks GitHub whether the token works. Never returns the token. */
export async function checkGithub(): Promise<GithubCheck> {
  if (!tokenProvider.get()) tokenProvider.refresh();
  try {
    await githubGet("https://api.github.com/rate_limit"); // free: does not use up the rate limit
    return { ok: true, source: tokenProvider.source(), problem: null };
  } catch (e) {
    return { ok: false, source: tokenProvider.source(), problem: githubProblem() ?? "unreachable", error: clean(errorMessage(e), 200) };
  }
}

export async function githubGet<T = unknown>(url: string, etag?: string | null): Promise<GithubGetResult<T>> {
  const token = tokenProvider.get();
  if (!token) throw new Error("No GitHub token: set GITHUB_TOKEN, or log in with the GitHub CLI (gh auth login).");
  const headers: Record<string, string> = {
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Authorization": `Bearer ${token}`,
    "User-Agent": `GitPulse/${VERSION}`
  };
  if (etag) headers["If-None-Match"] = etag;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  if (res.status !== 401) tokenRejected = false;
  if (res.status === 304) return { notModified: true, etag };
  // A gh token can change when the user logs in again: pick up the new one and retry once.
  if (res.status === 401 && tokenProvider.refresh()) return githubGet<T>(url, etag);
  if (res.status === 401) tokenRejected = true;
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub API ${res.status}: ${body.slice(0, 300)}`);
  }
  return { data: (await res.json()) as T, etag: res.headers.get("etag") };
}

/** Collapse whitespace, strip control characters and cap length for text shown to Claude or the desktop. */
export function clean(text: unknown, max = 500): string {
  const s = String(text ?? "").replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
