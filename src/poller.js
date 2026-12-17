// GitHub REST polling fallback (conditional requests with ETags).
import { githubGet as defaultGet, clean } from "./common.js";

const MAX_SEEN_COMMENTS = 500;

/** The issue fields whose changes are worth telling a session about. */
export function snapshotIssue(issue) {
  return {
    title: issue.title ?? "",
    state: issue.state ?? "",
    stateReason: issue.state_reason ?? null,
    bodyLength: (issue.body ?? "").length,
    bodyHash: hash(issue.body ?? ""),
    labels: (issue.labels || []).map(l => (typeof l === "string" ? l : l.name)).sort(),
    assignees: (issue.assignees || []).map(a => a.login).sort(),
    milestone: issue.milestone?.title ?? null
  };
}

export function describeChanges(before, after) {
  if (!before) return [];
  const out = [];
  if (before.title !== after.title) out.push(`title: "${clean(before.title, 80)}" → "${clean(after.title, 80)}"`);
  if (before.state !== after.state) out.push(`state: ${before.state} → ${after.state}${after.stateReason ? ` (${after.stateReason})` : ""}`);
  if (before.bodyHash !== after.bodyHash) out.push("description edited");
  const diff = (label, a = [], b = []) => {
    const add = b.filter(x => !a.includes(x)), del = a.filter(x => !b.includes(x));
    if (add.length || del.length) out.push(`${label}: ${[...add.map(x => `+${x}`), ...del.map(x => `-${x}`)].join(", ")}`);
  };
  diff("labels", before.labels, after.labels);
  diff("assignees", before.assignees, after.assignees);
  if (before.milestone !== after.milestone) out.push(`milestone: ${before.milestone ?? "none"} → ${after.milestone ?? "none"}`);
  return out;
}

/**
 * Poll one watch and record any new events. Returns the events recorded.
 * @param {import("./store.js").Store} store
 */
export async function pollWatch(store, watch, { githubGet = defaultGet } = {}) {
  const recorded = [];
  const record = e => { const r = store.recordEvent(e); if (r) recorded.push(r); };
  const key = watch.key;
  const base = `https://api.github.com/repos/${encodeURIComponent(watch.owner)}/${encodeURIComponent(watch.repo)}/issues/${watch.number}`;
  const checkedAt = new Date().toISOString();
  try {
    const issueResult = await githubGet(base, watch.issueEtag);
    if (!store.getWatch(key)) return recorded; // stopped while we were waiting on the network
    const update = { lastCheckedAt: checkedAt, lastError: null };
    if (!issueResult.notModified) {
      const fresh = issueResult.data;
      const snap = snapshotIssue(fresh);
      const changes = describeChanges(watch.snapshot, snap);
      if (changes.length) {
        record({ issueKey: key, url: watch.url, type: "issue_updated",
          summary: `Issue changed — ${changes.join("; ")} (title: ${clean(fresh.title, 120)})`,
          externalId: `issue:${fresh.updated_at}:${snap.bodyHash}:${snap.state}`, source: "poll" });
      }
      Object.assign(update, { snapshot: snap, lastIssueUpdated: fresh.updated_at, issueEtag: issueResult.etag, title: fresh.title, state: fresh.state });
      // First read: comments created after this moment are "new".
      if (!watch.commentsSince) update.commentsSince = fresh.updated_at;
    }
    store.updateWatch(key, update);

    const since = update.commentsSince || watch.commentsSince;
    if (since) {
      const url = `${base}/comments?per_page=100&since=${encodeURIComponent(since)}`;
      const sameCursor = since === watch.commentsSince;
      const commentsResult = await githubGet(url, sameCursor ? watch.commentsEtag : undefined);
      if (!store.getWatch(key)) return recorded;
      if (!commentsResult.notModified) {
        const seen = { ...(watch.seenComments || {}) };
        let cursor = since;
        // `since` is the first-read baseline: only comments after it are new. Comments
        // updated at exactly the baseline instant were already there.
        const baseline = !watch.commentsSince;
        for (const c of commentsResult.data) {
          const prev = seen[c.id];
          if (prev === c.updated_at) continue;
          if (!(baseline && c.updated_at <= since)) {
            const who = c.user?.login || "unknown";
            if (prev === undefined && c.created_at >= since) {
              record({ issueKey: key, url: c.html_url || watch.url, type: "new_comment",
                summary: `New comment by ${who}: ${clean(c.body, 500)}`, externalId: `comment:${c.id}`, source: "poll" });
            } else {
              record({ issueKey: key, url: c.html_url || watch.url, type: "comment_edited",
                summary: `Comment by ${who} edited: ${clean(c.body, 500)}`, externalId: `comment:${c.id}:${c.updated_at}`, source: "poll" });
            }
          }
          seen[c.id] = c.updated_at;
          if (c.updated_at > cursor) cursor = c.updated_at;
        }
        const trimmed = Object.fromEntries(Object.entries(seen).sort((a, b) => (a[1] < b[1] ? 1 : -1)).slice(0, MAX_SEEN_COMMENTS));
        store.updateWatch(key, {
          seenComments: trimmed, commentsSince: cursor,
          // The ETag belongs to the URL we just requested; it only helps if the cursor did not move.
          commentsEtag: cursor === since ? commentsResult.etag : null
        });
      }
    }
  } catch (e) {
    store.updateWatch(key, { lastError: clean(e.message, 300), lastCheckedAt: checkedAt });
  }
  return recorded;
}

export function createPoller(store, { githubGet, onEvents = () => {} } = {}) {
  let busy = false;
  return async function pollOnce() {
    if (busy) return [];
    busy = true;
    const all = [];
    try {
      for (const w of store.watchesToPoll()) {
        const events = await pollWatch(store, store.getWatch(w.key), { githubGet });
        all.push(...events);
      }
      if (all.length) onEvents(all);
    } catch (e) {
      console.error("[GitPulse] polling error:", e.message);
    } finally { busy = false; }
    return all;
  };
}

function hash(s) {
  // Small, stable, non-cryptographic hash (FNV-1a) — only used to detect edits.
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16);
}
