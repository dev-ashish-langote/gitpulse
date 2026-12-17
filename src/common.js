import os from "node:os";
import path from "node:path";

export const VERSION = "0.2.0";
export const HOST = process.env.GITPULSE_HOST || "127.0.0.1";
export const PORT = Number(process.env.GITPULSE_PORT || 8787);
export const BASE_URL = process.env.GITPULSE_URL || `http://${HOST}:${PORT}`;

export function expandHome(p) {
  return p.replace(/^~(?=$|[\\/])/, os.homedir());
}
export const DATA_DIR = expandHome(process.env.GITPULSE_DATA_DIR || path.join(os.homedir(), ".gitpulse"));
/** v0.1 JSON state, migrated into SQLite on first start. */
export const stateFile = path.join(DATA_DIR, "state.json");
export const dbFile = path.join(DATA_DIR, "gitpulse.db");

export function issueKey(owner, repo, number) {
  return `${owner}/${repo}#${number}`.toLowerCase();
}

const NAME = "[A-Za-z0-9_.-]+";

export function parseIssueUrl(value) {
  let u;
  try { u = new URL(value); } catch { throw new Error("Provide a valid GitHub issue URL."); }
  if (u.hostname !== "github.com") throw new Error("Only github.com issue URLs are supported.");
  const m = u.pathname.match(new RegExp(`^/(${NAME})/(${NAME})/issues/(\\d+)/?$`));
  if (!m) throw new Error("Expected URL format: https://github.com/owner/repo/issues/123");
  const repo = m[2].replace(/\.git$/, "");
  return { owner: m[1], repo, number: Number(m[3]), url: `https://github.com/${m[1]}/${repo}/issues/${m[3]}` };
}

/** Accepts an issue URL or "owner/repo#123". */
export function parseIssueRef(value) {
  const s = String(value || "").trim();
  const m = s.match(new RegExp(`^(${NAME})/(${NAME})#(\\d+)$`));
  if (m) return { owner: m[1], repo: m[2], number: Number(m[3]), url: `https://github.com/${m[1]}/${m[2]}/issues/${m[3]}` };
  return parseIssueUrl(s);
}

export async function githubGet(url, etag) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is not set. Copy .env.example to .env and configure a GitHub token.");
  const headers = {
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Authorization": `Bearer ${token}`,
    "User-Agent": `GitPulse/${VERSION}`
  };
  if (etag) headers["If-None-Match"] = etag;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  if (res.status === 304) return { notModified: true, etag };
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub API ${res.status}: ${body.slice(0, 300)}`);
  }
  return { data: await res.json(), etag: res.headers.get("etag") };
}

/** Collapse whitespace, strip control characters and cap length for text shown to Claude or the desktop. */
export function clean(text, max = 500) {
  const s = String(text ?? "").replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
