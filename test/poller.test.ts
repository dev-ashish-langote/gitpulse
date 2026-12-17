import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.ts";
import { pollWatch, createPoller } from "../src/poller.ts";
import type { GithubComment, GithubGet, GithubIssue, Watch } from "../src/types.ts";

/** A fake GitHub API: issue + comments, honouring ETags and the `since` parameter. */
interface FakeGitHub {
  issue: GithubIssue & { updated_at: string };
  comments: Array<GithubComment & { updated_at: string }>;
  calls: Array<{ url: string; etag: string | null | undefined }>;
  fail: string | null;
  get: GithubGet;
}

function fakeGitHub(): FakeGitHub {
  const gh: FakeGitHub = {
    issue: { number: 1, title: "Login broken", state: "open", state_reason: null, body: "Steps…", labels: [{ name: "bug" }], assignees: [], milestone: null, updated_at: "2026-01-01T00:00:00Z" },
    comments: [{ id: 1, user: { login: "old" }, body: "old comment", created_at: "2025-12-01T00:00:00Z", updated_at: "2025-12-01T00:00:00Z" }],
    calls: [],
    fail: null,
    get: async () => { throw new Error("replaced below"); }
  };
  gh.get = async (url, etag) => {
    gh.calls.push({ url, etag });
    if (gh.fail) throw new Error(gh.fail);
    const u = new URL(url);
    if (u.pathname.endsWith("/comments")) {
      const since = u.searchParams.get("since");
      const data = gh.comments.filter(c => !since || c.updated_at >= since);
      const tag = `"c${JSON.stringify(data).length}:${since}"`;
      return etag === tag ? { notModified: true, etag } : { data, etag: tag };
    }
    const tag = `"i${gh.issue.updated_at}"`;
    return etag === tag ? { notModified: true, etag } : { data: { ...gh.issue }, etag: tag };
  };
  return gh;
}

/** The watch for acme/app#1; fails the test if it is gone. */
function watchOf(store: Store): Watch {
  const w = store.getWatch("acme/app#1");
  assert.ok(w, "watch acme/app#1 should exist");
  return w;
}

function setup() {
  const store = new Store(":memory:");
  store.upsertSession({ id: "S" });
  store.subscribe("S", { owner: "acme", repo: "app", number: 1 });
  const gh = fakeGitHub();
  const poll = () => pollWatch(store, watchOf(store), { githubGet: gh.get });
  return { store, gh, poll };
}

test("first poll sets a baseline and reports nothing", async () => {
  const { store, poll } = setup();
  assert.deepEqual(await poll(), []);
  const w = watchOf(store);
  assert.equal(w.title, "Login broken");
  assert.ok(w.snapshot);
  assert.ok(w.lastCheckedAt);
});

test("new comments, comment edits and issue field changes become routed events", async () => {
  const { store, gh, poll } = setup();
  await poll();
  gh.comments.push({ id: 2, user: { login: "pm" }, body: "Also support SSO", created_at: "2026-01-02T00:00:00Z", updated_at: "2026-01-02T00:00:00Z" });
  gh.issue = { ...gh.issue, updated_at: "2026-01-02T00:00:00Z" }; // a comment bumps updated_at only
  let events = await poll();
  assert.deepEqual(events.map(e => e.type), ["new_comment"], "no spurious issue_updated for a comment");
  assert.match(events[0]!.summary, /pm: Also support SSO/);
  assert.deepEqual(events[0]!.recipients, ["S"]);

  gh.comments[1] = { ...gh.comments[1]!, body: "Also support SSO and SAML", updated_at: "2026-01-03T00:00:00Z" };
  gh.issue = { ...gh.issue, state: "closed", state_reason: "completed", labels: [{ name: "bug" }, { name: "p1" }], updated_at: "2026-01-03T00:00:00Z" };
  events = await poll();
  assert.deepEqual(events.map(e => e.type).sort(), ["comment_edited", "issue_updated"]);
  const upd = events.find(e => e.type === "issue_updated");
  assert.ok(upd);
  assert.match(upd.summary, /state: open → closed \(completed\)/);
  assert.match(upd.summary, /labels: \+p1/);

  assert.deepEqual(await poll(), [], "nothing new → nothing reported");
});

test("comments beyond the first 100 are seen (v0.1 only read the first page)", async () => {
  const { gh, poll } = setup();
  gh.comments = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, user: { login: "u" }, body: `c${i}`, created_at: "2025-06-01T00:00:00Z", updated_at: "2025-06-01T00:00:00Z" }));
  await poll();
  gh.comments.push({ id: 999, user: { login: "late" }, body: "newest", created_at: "2026-02-01T00:00:00Z", updated_at: "2026-02-01T00:00:00Z" });
  const events = await poll();
  assert.equal(events.length, 1);
  assert.match(events[0]!.summary, /newest/);
  assert.match(gh.calls.at(-1)!.url, /since=/);
});

test("304 responses still update lastCheckedAt and errors are recorded without leaking headers", async () => {
  const { store, gh, poll } = setup();
  await poll();
  store.updateWatch("acme/app#1", { lastCheckedAt: "2000-01-01T00:00:00Z" });
  await poll();
  assert.notEqual(watchOf(store).lastCheckedAt, "2000-01-01T00:00:00Z");
  gh.fail = "GitHub API 401: Bad credentials";
  await poll();
  assert.equal(watchOf(store).lastError, "GitHub API 401: Bad credentials");
});

test("a watch stopped while a request is in flight is not resurrected", async () => {
  const { store, gh } = setup();
  const slow: GithubGet = async (url, etag) => { store.removeWatch("acme/app#1"); return gh.get(url, etag); };
  await pollWatch(store, watchOf(store), { githubGet: slow });
  assert.equal(store.getWatch("acme/app#1"), null);
});

test("createPoller skips overlapping runs and reports events to onEvents", async () => {
  const { store, gh } = setup();
  const seen = [];
  const pollOnce = createPoller(store, { githubGet: gh.get, onEvents: e => seen.push(...e) });
  await Promise.all([pollOnce(), pollOnce()]);
  assert.equal(gh.calls.filter(c => !c.url.includes("comments")).length, 1);
  gh.comments.push({ id: 5, user: { login: "x" }, body: "hey", created_at: "2026-03-01T00:00:00Z", updated_at: "2026-03-01T00:00:00Z" });
  await pollOnce();
  assert.equal(seen.length, 1);
});

test("comments record who wrote them and their role in the repository", async () => {
  const { store, gh, poll } = setup();
  await poll();
  gh.comments.push({ id: 7, user: { login: "maintainer" }, author_association: "MEMBER", body: "please also fix logout",
    created_at: "2026-01-02T00:00:00Z", updated_at: "2026-01-02T00:00:00Z" });
  const [e] = await poll();
  assert.equal(e?.actor, "maintainer");
  assert.equal(e?.association, "MEMBER");
  assert.equal(store.sessionEvents("S")[0]?.association, "MEMBER", "stored, not just returned");
});
