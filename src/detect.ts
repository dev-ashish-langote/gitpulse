// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
// Detect which GitHub issues a Claude Code session is working on.
import { execFileSync } from "node:child_process";
import type { DetectedRef, Detection, IssueRef } from "./types.ts";

const NAME = "[A-Za-z0-9_.-]+";

type Repo = { owner: string; repo: string };

/** "https://github.com/o/r.git", "git@github.com:o/r.git", "ssh://git@github.com/o/r" → { owner, repo } */
export function parseRemote(url: string | null | undefined): Repo | null {
  const m = String(url || "").trim().match(new RegExp(`github\\.com[:/](${NAME})/(${NAME}?)(?:\\.git)?/?$`));
  return m?.[1] && m[2] ? { owner: m[1], repo: m[2] } : null;
}

/**
 * Issue numbers encoded in a branch name, e.g. "123-fix-login", "issue-123", "issue/123",
 * "feature/123-foo", "fix/gh-123", "bugfix/#123", "user/issue123-thing".
 * Deliberately ignores digits that look like versions ("release/1.2.3") or dates.
 */
export function issueNumbersFromBranch(branch: string | null | undefined): number[] {
  if (!branch) return [];
  const out = new Set<number>();
  for (const seg of String(branch).split("/")) {
    if (/^v?\d+\.\d+/.test(seg)) continue; // version
    let m = seg.match(/^(?:issues?|gh|bug|fix|feat|feature|task|ticket)?[-_#]?(\d{1,7})(?:$|[-_])/i);
    if (m && !/^\d{4}[-_]\d{2}/.test(seg)) { out.add(Number(m[1])); continue; }
    m = seg.match(/(?:^|[-_])(?:issues?|gh)[-_#]?(\d{1,7})(?:$|[-_])/i);
    if (m) out.add(Number(m[1]));
  }
  return [...out].filter(n => n > 0);
}

/**
 * Issue references in free text (prompts, commit messages).
 *  - full URLs: https://github.com/o/r/issues/12 (any repository)
 *  - cross-repo shorthand: o/r#12
 *  - same-repo shorthand with intent: "issue #12", "fixes #12", "closes #12", "working on #12", "GH-12"
 */
export function refsFromText(text: string | null | undefined, defaultRepo: Repo | null): IssueRef[] {
  const refs: IssueRef[] = [];
  const s = String(text || "");
  const add = (owner: string | undefined, repo: string | undefined, number: string | undefined) => {
    const n = Number(number);
    if (owner && repo && n > 0) refs.push({ owner, repo: repo.replace(/\.git$/, ""), number: n });
  };
  for (const m of s.matchAll(new RegExp(`https?://github\\.com/(${NAME})/(${NAME})/issues/(\\d+)`, "g"))) add(m[1], m[2], m[3]);
  const withoutUrls = s.replace(/https?:\/\/\S+/g, " ");
  for (const m of withoutUrls.matchAll(new RegExp(`(?:^|[\\s(\\[,])(${NAME})/(${NAME})#(\\d+)\\b`, "g"))) add(m[1], m[2], m[3]);
  if (defaultRepo) {
    const re = /\b(?:issues?|fix(?:e[sd])?|close[sd]?|resolve[sd]?|working on|work on|look at|ticket|bug)\s*:?\s*#(\d+)\b|\bGH-(\d+)\b/gi;
    for (const m of withoutUrls.matchAll(re)) add(defaultRepo.owner, defaultRepo.repo, m[1] || m[2]);
  }
  return dedupe(refs);
}

export function dedupe<T extends IssueRef>(refs: T[]): T[] {
  const seen = new Set<string>();
  return refs.filter(r => {
    const k = `${r.owner}/${r.repo}#${r.number}`.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1500, windowsHide: true }).trim();
  } catch { return null; }
}

/** Repository and branch context for a working directory. Never throws. */
export function gitContext(cwd: string | undefined): { repo: Repo | null; branch: string | null } {
  if (!cwd) return { repo: null, branch: null };
  const remotes = (git(cwd, ["remote"]) || "").split(/\r?\n/).filter(Boolean);
  // Issues usually live in the upstream repository when working from a fork.
  const order = ["upstream", "origin", ...remotes].filter((r, i, a) => remotes.includes(r) && a.indexOf(r) === i);
  let repo: Repo | null = null;
  for (const r of order) { repo = parseRemote(git(cwd, ["remote", "get-url", r])); if (repo) break; }
  let branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch === "HEAD") branch = null;
  return { repo, branch };
}

/** Commit messages that exist only on this branch (relative to the remote default branch). */
function branchCommitMessages(cwd: string): string {
  const base = git(cwd, ["rev-parse", "--abbrev-ref", "origin/HEAD"]);
  if (!base) return "";
  return git(cwd, ["log", "--max-count=30", "--format=%B", `${base}..HEAD`]) || "";
}

export interface DetectOptions {
  cwd?: string;
  prompt?: string;
  includeCommits?: boolean;
}

/** Everything GitPulse can detect for a session. */
export function detectIssues({ cwd, prompt, includeCommits = true }: DetectOptions = {}): Detection {
  const { repo, branch } = gitContext(cwd);
  const refs: DetectedRef[] = [];
  if (repo && cwd) {
    for (const n of issueNumbersFromBranch(branch)) refs.push({ ...repo, number: n, source: "branch" });
    if (includeCommits) {
      for (const r of refsFromText(branchCommitMessages(cwd), repo)) refs.push({ ...r, source: "commit" });
    }
  }
  if (prompt) for (const r of refsFromText(prompt, repo)) refs.push({ ...r, source: "conversation" });
  return { repo: repo ? `${repo.owner}/${repo.repo}` : null, branch, refs: dedupe(refs) };
}
