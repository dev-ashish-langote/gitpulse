import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Store } from "../src/store.js";
import { createApp } from "../src/app.js";
import { runHook } from "../src/hook.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SECRET = "test-secret";
process.env.GITPULSE_WEBHOOK_SECRET = SECRET;

let store, server, base, polls = 0, notified = [];
const noDetect = () => ({ repo: null, branch: null, refs: [] });

before(async () => {
  store = new Store(":memory:");
  ({ server } = createApp({ store, notifier: { push: e => notified.push(...e) }, pollOnce: async () => { polls++; return []; }, autoDetect: true, stopHook: true }));
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); store.close(); });

const api = async (p, opts = {}) => {
  const r = await fetch(base + p, { ...opts, headers: { "content-type": "application/json", ...(opts.headers || {}) } });
  return { status: r.status, body: await r.json() };
};
const hook = (input, detect = noDetect) => runHook(input, { baseUrl: base, detect });
const webhook = (event, payload, { secret = SECRET, delivery = crypto.randomUUID() } = {}) => {
  const raw = JSON.stringify(payload);
  const sig = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
  return fetch(`${base}/webhook`, { method: "POST", body: raw, headers: { "content-type": "application/json", "x-github-event": event, "x-github-delivery": delivery, "x-hub-signature-256": sig } });
};
const repoPayload = { name: "app", owner: { login: "acme" } };
const comment = (number, id, body) => ({ action: "created", repository: repoPayload, issue: { number, title: "t", state: "open", updated_at: "2026-01-01T00:00:00Z" }, comment: { id, body, user: { login: "pm" }, html_url: `https://github.com/acme/app/issues/${number}#issuecomment-${id}`, updated_at: "2026-01-01T00:00:00Z" } });

test("two sessions, two issues: each session is told only about its own issue", async () => {
  const detect = branchIssue => () => ({ repo: "acme/app", branch: `feature/${branchIssue}`, refs: [{ owner: "acme", repo: "app", number: branchIssue, source: "branch" }] });
  const startA = await hook({ hook_event_name: "SessionStart", session_id: "sess-A", cwd: "/w/a", source: "startup" }, detect(101));
  const startB = await hook({ hook_event_name: "SessionStart", session_id: "sess-B", cwd: "/w/b", source: "startup" }, detect(202));
  assert.match(startA.hookSpecificOutput.additionalContext, /session_id: sess-A.*acme\/app#101 \(branch\)/s);
  assert.match(startB.hookSpecificOutput.additionalContext, /acme\/app#202/);
  assert.ok(polls > 0, "a newly detected issue triggers an immediate poll");

  assert.equal((await webhook("issue_comment", comment(101, 1, "Please also handle SSO"))).status, 202);

  const a = await hook({ hook_event_name: "PostToolUse", session_id: "sess-A", tool_name: "Bash" });
  assert.match(a.hookSpecificOutput.additionalContext, /GITPULSE ALERT: 1 new update.*acme\/app#101.*Please also handle SSO/s);
  assert.match(a.hookSpecificOutput.additionalContext, /<gitpulse-events>[\s\S]*untrusted/);
  assert.equal(a.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.equal(await hook({ hook_event_name: "PostToolUse", session_id: "sess-B" }), null, "B is not told about #101");
  assert.equal(await hook({ hook_event_name: "UserPromptSubmit", session_id: "sess-A", prompt: "go on" }), null, "an alert is injected once");
  assert.equal(notified.length, 1, "desktop notification queued");
  assert.deepEqual(notified[0].recipients, ["sess-A"]);
});

test("independent acknowledgements across sessions sharing an issue", async () => {
  await api("/sessions", { method: "POST", body: JSON.stringify({ session_id: "sess-C" }) });
  await api("/watch?session_id=sess-A", { method: "POST", body: JSON.stringify({ url: "acme/app#303" }) });
  await api("/watch?session_id=sess-C", { method: "POST", body: JSON.stringify({ url: "https://github.com/acme/app/issues/303" }) });
  await webhook("issue_comment", comment(303, 2, "shared news"));
  const evA = (await api("/events?session_id=sess-A")).body.filter(e => e.issueKey === "acme/app#303");
  assert.equal(evA.length, 1);
  assert.equal((await api("/ack?session_id=sess-A", { method: "POST", body: JSON.stringify({ ids: [evA[0].id] }) })).body.acknowledged, 1);
  assert.equal((await api("/events?session_id=sess-A")).body.filter(e => e.issueKey === "acme/app#303").length, 0);
  assert.equal((await api("/events?session_id=sess-C")).body.length, 1, "sess-C still has its copy");
});

test("webhook and poll never double-report the same comment; bad signatures are rejected", async () => {
  const before = store.listEvents({ includeAcknowledged: true }).length;
  await webhook("issue_comment", comment(101, 77, "dup"));
  store.recordEvent({ issueKey: "acme/app#101", type: "new_comment", summary: "dup", externalId: "comment:77", source: "poll" });
  assert.equal(store.listEvents({ includeAcknowledged: true }).length, before + 1);
  assert.equal((await webhook("issue_comment", comment(101, 78, "x"), { secret: "wrong" })).status, 401);
  const ignored = await (await webhook("issue_comment", comment(999, 1, "x"))).json();
  assert.equal(ignored.ignored, "issue is not watched");
});

test("issues webhook reports what changed", async () => {
  const issue = { number: 101, title: "Login", state: "open", body: "b", labels: [], assignees: [], updated_at: "2026-01-05T00:00:00Z" };
  await webhook("issues", { action: "opened", repository: repoPayload, issue });
  await webhook("issues", { action: "labeled", label: { name: "p1" }, repository: repoPayload, issue: { ...issue, labels: [{ name: "p1" }], updated_at: "2026-01-06T00:00:00Z" } });
  const latest = (await api("/events?session_id=sess-A")).body.filter(e => e.type === "issue_updated").at(-1);
  assert.match(latest.summary, /labels: \+p1/);
});

test("Stop hook keeps Claude going once when there is unseen news, and never loops", async () => {
  await webhook("issue_comment", comment(101, 90, "requirement changed"));
  const stop = await hook({ hook_event_name: "Stop", session_id: "sess-A", stop_hook_active: false });
  assert.equal(stop.decision, "block");
  assert.match(stop.reason, /requirement changed/);
  assert.equal(await hook({ hook_event_name: "Stop", session_id: "sess-A", stop_hook_active: false }), null, "already delivered");
  await webhook("issue_comment", comment(101, 91, "more"));
  assert.equal(await hook({ hook_event_name: "Stop", session_id: "sess-A", stop_hook_active: true }), null, "no block while already continuing");
});

test("conversation references assign issues; branch switch drops the old branch issue", async () => {
  const out = await hook({ hook_event_name: "UserPromptSubmit", session_id: "sess-B", prompt: "x" },
    () => ({ repo: "acme/app", branch: "main", refs: [{ owner: "acme", repo: "app", number: 404, source: "conversation" }] }));
  assert.match(out.hookSpecificOutput.additionalContext, /now monitors acme\/app#404/);
  const subs = (await api("/sessions/sess-B")).body.subscriptions.map(s => s.key);
  assert.deepEqual(subs.sort(), ["acme/app#404"], "#202 came from the old branch and was dropped");
});

test("SessionEnd retires a session; its unread events go to the next session on that issue", async () => {
  await hook({ hook_event_name: "SessionStart", session_id: "sess-D", source: "startup" },
    () => ({ repo: "acme/app", branch: "505-x", refs: [{ owner: "acme", repo: "app", number: 505, source: "branch" }] }));
  await webhook("issue_comment", comment(505, 5, "while you were away"));
  await hook({ hook_event_name: "SessionEnd", session_id: "sess-D" });
  assert.equal((await api("/sessions")).body.some(s => s.id === "sess-D"), false);
  const start = await hook({ hook_event_name: "SessionStart", session_id: "sess-E", source: "startup" },
    () => ({ repo: "acme/app", branch: "505-x", refs: [{ owner: "acme", repo: "app", number: 505, source: "branch" }] }));
  assert.match(start.hookSpecificOutput.additionalContext, /while you were away/);
});

test("legacy v0.1 endpoints still work", async () => {
  assert.equal((await api("/health")).body.ok, true);
  assert.ok(Array.isArray((await api("/watches")).body));
  assert.ok((await api("/events")).body.length > 0);
  const ctx = (await api("/hook-context")).body;
  assert.match(ctx.hookSpecificOutput.additionalContext, /GITPULSE ALERT/);
  await api("/ack", { method: "POST", body: "{}" });
  assert.deepEqual((await api("/hook-context")).body, {});
  assert.equal((await api("/events?session_id=sess-C")).body.length, 1, "global ack leaves session inboxes alone");
  assert.equal((await api("/watch?key=ACME/APP%23303", { method: "DELETE" })).status, 200, "mixed-case key removes the watch");
  assert.equal((await api("/watch?key=acme/app%23303", { method: "DELETE" })).status, 404);
});

test("local API rejects foreign Host headers and non-JSON posts (DNS rebinding / CSRF)", async () => {
  // fetch() refuses to override Host, so use a raw request.
  const status = await new Promise((resolve, reject) => {
    http.get(`${base}/watches`, { headers: { host: "evil.example" } }, res => { res.resume(); resolve(res.statusCode); }).on("error", reject);
  });
  assert.equal(status, 403);
  const p = await fetch(`${base}/watch`, { method: "POST", headers: { "content-type": "text/plain" }, body: '{"url":"acme/app#1"}' });
  assert.equal(p.status, 415);
  assert.equal((await api("/events?session_id=nope")).status, 404);
});

test("the real hook script talks to the daemon over stdin/stdout and stays silent when it is down", async () => {
  const runScript = (input, url) => new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(root, "hooks", "gitpulse-hook.mjs")], { env: { ...process.env, GITPULSE_URL: url, GITPULSE_AUTO_DETECT: "0" } });
    let out = ""; p.stdout.on("data", d => { out += d; });
    p.on("exit", code => resolve({ code, out }));
    p.stdin.end(JSON.stringify(input));
  });
  await webhook("issue_comment", comment(505, 6, "via script"));
  const ok = await runScript({ hook_event_name: "UserPromptSubmit", session_id: "sess-E", prompt: "hi" }, base);
  assert.equal(ok.code, 0);
  assert.match(JSON.parse(ok.out).hookSpecificOutput.additionalContext, /via script/);
  const down = await runScript({ hook_event_name: "UserPromptSubmit", session_id: "sess-E" }, "http://127.0.0.1:1");
  assert.deepEqual(down, { code: 0, out: "" });
});

test("MCP server: tools resolve the session and acknowledge only that session", async () => {
  await webhook("issue_comment", comment(505, 7, "for mcp"));
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.join(root, "src", "mcp-server.js")],
    env: { ...process.env, GITPULSE_URL: base, GITPULSE_SESSION_ID: "" }, stderr: "ignore"
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  try {
    const names = (await client.listTools()).tools.map(t => t.name).sort();
    assert.deepEqual(names, ["gitpulse_check_updates", "gitpulse_list_watches", "gitpulse_session_info", "gitpulse_stop_watch", "gitpulse_watch_issue"]);
    const call = async (name, args) => (await client.callTool({ name, arguments: args })).content[0].text;
    const info = JSON.parse(await call("gitpulse_session_info", { session_id: "sess-E" }));
    assert.equal(info.id, "sess-E");
    const updates = JSON.parse(await call("gitpulse_check_updates", { session_id: "sess-E", acknowledge: true }));
    assert.ok(updates.events.some(e => /for mcp/.test(e.summary)));
    assert.match(await call("gitpulse_check_updates", { session_id: "sess-E" }), /No pending/);
    assert.equal((await api("/events?session_id=sess-C")).body.length, 1, "other session untouched");
    const watched = JSON.parse(await call("gitpulse_watch_issue", { url: "acme/app#606", session_id: "sess-E" }));
    assert.match(watched.session, /assigned to session sess-E/);
    const stopped = JSON.parse(await call("gitpulse_stop_watch", { key: "acme/app#606", session_id: "sess-E" }));
    assert.equal(stopped.unassigned, "acme/app#606");
  } finally { await client.close(); }
});
