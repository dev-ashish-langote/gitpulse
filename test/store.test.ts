import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store.ts";
import type { NewEvent, RoutedEvent } from "../src/types.ts";

const issue = (n: number) => ({ owner: "acme", repo: "app", number: n });
const fakeClock = (start: string) => {
  let t = Date.parse(start);
  const clock = () => new Date(t).toISOString();
  clock.advance = (ms: number) => { t += ms; };
  return clock;
};
/** Record an event that must be new (not a duplicate). */
function record(s: Store, e: NewEvent): RoutedEvent {
  const r = s.recordEvent(e);
  assert.ok(r, "event should be recorded");
  return r;
}
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "gitpulse-test-"));

test("events are routed only to sessions assigned to the affected issue", () => {
  const s = new Store(":memory:");
  s.upsertSession({ id: "A" }); s.upsertSession({ id: "B" }); s.upsertSession({ id: "C" });
  s.subscribe("A", issue(1)); s.subscribe("B", issue(2)); s.subscribe("C", issue(1));
  const e = record(s, { issueKey: "acme/app#1", type: "new_comment", summary: "hi", externalId: "c1", source: "poll" });
  assert.deepEqual(e.recipients.sort(), ["A", "C"]);
  assert.equal(s.sessionEvents("A").length, 1);
  assert.equal(s.sessionEvents("B").length, 0);
  assert.equal(s.sessionEvents("C").length, 1);
});

test("acknowledging in one session does not consume another session's notification", () => {
  const s = new Store(":memory:");
  s.upsertSession({ id: "A" }); s.upsertSession({ id: "B" });
  s.subscribe("A", issue(1)); s.subscribe("B", issue(1));
  const e = record(s, { issueKey: "acme/app#1", type: "new_comment", summary: "x", externalId: "c1", source: "poll" });
  assert.equal(s.ackSession("A"), 1);
  assert.equal(s.sessionEvents("A").length, 0);
  assert.deepEqual(s.sessionEvents("B").map(x => x.id), [e.id]);
  // delivery (hook injection) is also independent
  s.markDelivered("B", [e.id]);
  assert.equal(s.sessionEvents("B", { onlyUndelivered: true }).length, 0);
  assert.equal(s.sessionEvents("B").length, 1, "delivered but not acknowledged stays pending");
  // legacy global ack doesn't touch per-session inboxes
  s.ackGlobal();
  assert.equal(s.sessionEvents("B").length, 1);
});

test("duplicate fingerprints are stored once", () => {
  const s = new Store(":memory:");
  assert.ok(s.recordEvent({ issueKey: "acme/app#1", type: "new_comment", summary: "x", externalId: "comment:5", source: "webhook" }));
  assert.equal(s.recordEvent({ issueKey: "acme/app#1", type: "new_comment", summary: "x", externalId: "comment:5", source: "poll" }), null);
  assert.equal(s.listEvents().length, 1);
});

test("events with no active recipient are handed to the next session that takes the issue", () => {
  const s = new Store(":memory:");
  const e = record(s, { issueKey: "acme/app#7", type: "issue_updated", summary: "closed", externalId: "i1", source: "poll" });
  assert.deepEqual(e.recipients, []);
  s.upsertSession({ id: "late" });
  const r = s.subscribe("late", issue(7), "branch");
  assert.equal(r.backfilled, 1);
  assert.deepEqual(s.sessionEvents("late").map(x => x.id), [e.id]);
});

test("pending events of an ended session are recovered by a new session; acked ones are not", () => {
  const s = new Store(":memory:");
  s.upsertSession({ id: "old" });
  s.subscribe("old", issue(3));
  const kept = record(s, { issueKey: "acme/app#3", type: "new_comment", summary: "unread", externalId: "c1", source: "poll" });
  const done = record(s, { issueKey: "acme/app#3", type: "new_comment", summary: "read", externalId: "c2", source: "poll" });
  s.ackSession("old", [done.id]);
  s.endSession("old");
  s.upsertSession({ id: "new" });
  s.subscribe("new", issue(3));
  assert.deepEqual(s.sessionEvents("new").map(x => x.id), [kept.id]);
});

test("an active session keeps its events to itself when another session joins", () => {
  const s = new Store(":memory:");
  s.upsertSession({ id: "A" }); s.subscribe("A", issue(4));
  s.recordEvent({ issueKey: "acme/app#4", type: "new_comment", summary: "x", externalId: "c1", source: "poll" });
  s.upsertSession({ id: "B" });
  assert.equal(s.subscribe("B", issue(4)).backfilled, 0);
});

test("sessions expire after the TTL and stop receiving events", () => {
  const clock = fakeClock("2026-01-01T00:00:00Z");
  const s = new Store(":memory:", { clock, sessionTtlHours: 1 });
  s.upsertSession({ id: "A" }); s.subscribe("A", issue(1));
  clock.advance(2 * 3600_000);
  assert.equal(s.isSessionActive("A"), false);
  const e = record(s, { issueKey: "acme/app#1", type: "x", summary: "x", externalId: "1", source: "poll" });
  assert.deepEqual(e.recipients, []);
  s.touchSession("A");
  assert.equal(s.isSessionActive("A"), true);
});

test("auto-detected watches are only polled while an active session needs them", () => {
  const s = new Store(":memory:");
  s.addWatch({ ...issue(1), manual: true });
  s.upsertSession({ id: "A" });
  s.subscribe("A", issue(2), "branch");
  assert.deepEqual(s.watchesToPoll().map(w => w.key).sort(), ["acme/app#1", "acme/app#2"]);
  s.endSession("A");
  assert.deepEqual(s.watchesToPoll().map(w => w.key), ["acme/app#1"]);
});

test("branch subscriptions are pruned on branch switch, manual ones survive", () => {
  const s = new Store(":memory:");
  s.upsertSession({ id: "A" });
  s.subscribe("A", issue(1), "branch");
  s.subscribe("A", issue(2), "manual");
  s.subscribe("A", issue(2), "branch"); // re-detection never downgrades a manual assignment
  s.pruneAutoSubscriptions("A", "branch", ["acme/app#9"]);
  assert.deepEqual(s.listSubscriptions("A").map(x => x.key), ["acme/app#2"]);
});

test("removing a watch is case-insensitive (v0.1 bug) and clears subscriptions", () => {
  const s = new Store(":memory:");
  s.upsertSession({ id: "A" });
  s.subscribe("A", { owner: "Acme", repo: "App", number: 1 });
  assert.equal(s.removeWatch("Acme/App#1"), true);
  assert.equal(s.listWatches().length, 0);
  assert.equal(s.listSubscriptions("A").length, 0);
});

test("resolveSession matches by working directory", () => {
  const s = new Store(":memory:");
  s.upsertSession({ id: "A", cwd: path.resolve("/work/one") });
  s.upsertSession({ id: "B", cwd: path.resolve("/work/two") });
  assert.equal(s.resolveSession(path.resolve("/work/two")).session?.id, "B");
  assert.equal(s.resolveSession(path.resolve("/elsewhere")).session, null);
});

test("data survives closing and reopening the database (daemon restart)", () => {
  const dir = tmpDir();
  const file = path.join(dir, "gitpulse.db");
  let s = new Store(file);
  s.upsertSession({ id: "A" }); s.subscribe("A", issue(1));
  const e = record(s, { issueKey: "acme/app#1", type: "new_comment", summary: "x", externalId: "c1", source: "poll" });
  s.close();
  s = new Store(file);
  assert.deepEqual(s.sessionEvents("A").map(x => x.id), [e.id]);
  assert.equal(s.listWatches()[0]?.key, "acme/app#1");
  s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("v0.1 state.json is imported once and renamed", () => {
  const dir = tmpDir();
  const json = path.join(dir, "state.json");
  fs.writeFileSync(json, JSON.stringify({
    watches: { "acme/app#5": { owner: "acme", repo: "app", number: 5, url: "https://github.com/acme/app/issues/5", key: "acme/app#5", createdAt: "2026-01-01T00:00:00Z", commentIds: [1, 2] } },
    events: [
      { id: "e1", fingerprint: "acme/app#5:new_comment:comment:9", issueKey: "acme/app#5", type: "new_comment", summary: "pending", source: "poll", createdAt: new Date().toISOString(), acknowledged: false },
      { id: "e2", fingerprint: "acme/app#5:new_comment:comment:8", issueKey: "acme/app#5", type: "new_comment", summary: "done", source: "poll", createdAt: new Date().toISOString(), acknowledged: true }
    ]
  }));
  const s = new Store(path.join(dir, "gitpulse.db"));
  assert.deepEqual(s.importJsonState(json), { imported: true, watches: 1, events: 2 });
  assert.ok(fs.existsSync(`${json}.migrated`));
  assert.deepEqual(s.importJsonState(json), { imported: false });
  assert.equal(s.listEvents().length, 1, "only the unacknowledged event is pending");
  s.upsertSession({ id: "A" });
  assert.equal(s.subscribe("A", { owner: "acme", repo: "app", number: 5 }).backfilled, 1);
  s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
