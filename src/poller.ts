// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
// GitHub REST polling fallback (conditional requests with ETags).
import { githubGet as defaultGet, clean, errorMessage } from "./common.ts";
import type { Store } from "./store.ts";
import type { GithubComment, GithubGet, GithubIssue, IssueSnapshot, RoutedEvent, NewEvent, Watch, WatchUpdate } from "./types.ts";

const MAX_SEEN_COMMENTS = 500;

/** The issue fields whose changes are worth telling a session about. */
export function snapshotIssue(issue: GithubIssue): IssueSnapshot {
  return {
    title: issue.title ?? "",
    state: issue.state ?? "",
    stateReason: issue.state_reason ?? null,
    bodyLength: (issue.body ?? "").length,
    bodyHash: hash(issue.body ?? ""),
    labels: (issue.labels || []).map(l => (typeof l === "string" ? l : l.name ?? "")).filter(Boolean).sort(),
    assignees: (issue.assignees || []).map(a => a.login).sort(),
    milestone: issue.milestone?.title ?? null
  };
}

export function describeChanges(before: IssueSnapshot | null, after: IssueSnapshot): string[] {
  if (!before) return [];
  const out: string[] = [];
  if (before.title !== after.title) out.push(`title: "${clean(before.title, 80)}" → "${clean(after.title, 80)}"`);
  if (before.state !== after.state) out.push(`state: ${before.state} → ${after.state}${after.stateReason ? ` (${after.stateReason})` : ""}`);
  if (before.bodyHash !== after.bodyHash) out.push("description edited");
  const diff = (label: string, a: string[] = [], b: string[] = []) => {
    const add = b.filter(x => !a.includes(x)), del = a.filter(x => !b.includes(x));
    if (add.length || del.length) out.push(`${label}: ${[...add.map(x => `+${x}`), ...del.map(x => `-${x}`)].join(", ")}`);
  };
  diff("labels", before.labels, after.labels);
  diff("assignees", before.assignees, after.assignees);
  if (before.milestone !== after.milestone) out.push(`milestone: ${before.milestone ?? "none"} → ${after.milestone ?? "none"}`);
  return out;
}

/** Poll one watch and record any new events. Returns the events recorded. */
export async function pollWatch(store: Store, watch: Watch, { githubGet = defaultGet as GithubGet }: { githubGet?: GithubGet } = {}): Promise<RoutedEvent[]> {
  const recorded: RoutedEvent[] = [];
  const record = (e: NewEvent) => { const r = store.recordEvent(e); if (r) recorded.push(r); };
  const key = watch.key;
  const base = `https://api.github.com/repos/${encodeURIComponent(watch.owner)}/${encodeURIComponent(watch.repo)}/issues/${watch.number}`;
  const checkedAt = new Date().toISOString();
  try {
    const issueResult = await githubGet(base, watch.issueEtag);
    if (!store.getWatch(key)) return recorded; // stopped while we were waiting on the network
    const update: WatchUpdate = { lastCheckedAt: checkedAt, lastError: null };
    if (!issueResult.notModified) {
      const fresh = issueResult.data as GithubIssue;
      const snap = snapshotIssue(fresh);
      const changes = describeChanges(watch.snapshot, snap);
      if (changes.length) {
        record({ issueKey: key, url: watch.url, type: "issue_updated",
          summary: `Issue changed — ${changes.join("; ")} (title: ${clean(fresh.title, 120)})`,
          externalId: `issue:${fresh.updated_at}:${snap.bodyHash}:${snap.state}`, source: "poll" });
      }
      Object.assign(update, { snapshot: snap, lastIssueUpdated: fresh.updated_at ?? null, issueEtag: issueResult.etag, title: fresh.title ?? null, state: fresh.state ?? null });
      // First read: comments created after this moment are "new".
      if (!watch.commentsSince) update.commentsSince = fresh.updated_at ?? checkedAt;
    }
    store.updateWatch(key, update);

    const since = update.commentsSince || watch.commentsSince;
    if (since) {
      const url = `${base}/comments?per_page=100&since=${encodeURIComponent(since)}`;
      const sameCursor = since === watch.commentsSince;
      const commentsResult = await githubGet(url, sameCursor ? watch.commentsEtag : undefined);
      if (!store.getWatch(key)) return recorded;
      if (!commentsResult.notModified) {
        const seen: Record<string, string> = { ...watch.seenComments };
        let cursor = since;
        // `since` is the first-read baseline: only comments after it are new. Comments
        // updated at exactly the baseline instant were already there.
        const baseline = !watch.commentsSince;
        for (const c of commentsResult.data as GithubComment[]) {
          const updatedAt = c.updated_at ?? "";
          const prev = seen[c.id];
          if (prev === updatedAt) continue;
          if (!(baseline && updatedAt <= since)) {
            const who = c.user?.login || "unknown";
            if (prev === undefined && (c.created_at ?? "") >= since) {
              record({ issueKey: key, url: c.html_url || watch.url, type: "new_comment",
                summary: `New comment by ${who}: ${clean(c.body, 500)}`, externalId: `comment:${c.id}`, source: "poll",
                actor: c.user?.login, association: c.author_association });
            } else {
              record({ issueKey: key, url: c.html_url || watch.url, type: "comment_edited",
                summary: `Comment by ${who} edited: ${clean(c.body, 500)}`, externalId: `comment:${c.id}:${updatedAt}`, source: "poll",
                actor: c.user?.login, association: c.author_association });
            }
          }
          seen[c.id] = updatedAt;
          if (updatedAt > cursor) cursor = updatedAt;
        }
        const trimmed = Object.fromEntries(Object.entries(seen).sort((a, b) => (a[1] < b[1] ? 1 : -1)).slice(0, MAX_SEEN_COMMENTS));
        store.updateWatch(key, {
          seenComments: trimmed, commentsSince: cursor,
          // The ETag belongs to the URL we just requested; it only helps if the cursor did not move.
          commentsEtag: cursor === since ? commentsResult.etag ?? null : null
        });
      }
    }
  } catch (e) {
    store.updateWatch(key, { lastError: clean(errorMessage(e), 300), lastCheckedAt: checkedAt });
  }
  return recorded;
}

export interface PollerOptions {
  githubGet?: GithubGet;
  onEvents?: (events: RoutedEvent[]) => void;
}

export type PollOnce = () => Promise<RoutedEvent[]>;

export function createPoller(store: Store, { githubGet, onEvents = () => {} }: PollerOptions = {}): PollOnce {
  let busy = false;
  return async function pollOnce() {
    if (busy) return [];
    busy = true;
    const all: RoutedEvent[] = [];
    try {
      for (const w of store.watchesToPoll()) {
        const watch = store.getWatch(w.key);
        if (watch) all.push(...await pollWatch(store, watch, { githubGet }));
      }
      if (all.length) onEvents(all);
    } catch (e) {
      console.error("[GitPulse] polling error:", errorMessage(e));
    } finally { busy = false; }
    return all;
  };
}

function hash(s: string): string {
  // Small, stable, non-cryptographic hash (FNV-1a) — only used to detect edits.
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16);
}
