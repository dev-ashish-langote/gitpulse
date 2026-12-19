import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, type AppDeps } from "../src/app.ts";
import { checkGithub, githubProblem, setTokenProvider, VERSION } from "../src/common.ts";
import { formatReport, MIN_NODE, runDoctor, type DoctorOptions } from "../src/doctor.ts";
import { runHook } from "../src/hook.ts";
import { Store } from "../src/store.ts";
import { createTokenProvider } from "../src/token.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (f: string) => JSON.parse(fs.readFileSync(path.join(root, f), "utf8"));

async function daemon(deps: Partial<AppDeps> = {}) {
  const store = new Store(":memory:");
  const app = createApp({ store, autoDetect: false, wake: "trusted", checkGithub: async () => ({ ok: true, source: "gh", problem: null }), ...deps });
  await new Promise<void>(r => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gitpulse-setup-"));
  const doctor = (o: DoctorOptions = {}) => runDoctor({ baseUrl, dataDir, ensure: async () => "running", replaceOutdated: async () => "current", ...o });
  const close = async () => {
    app.server.closeAllConnections();
    await new Promise(r => app.server.close(r));
    store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { store, app, baseUrl, dataDir, doctor, close };
}
const start = { hook_event_name: "SessionStart" as const, session_id: "S" };
const noDetect = () => ({ repo: null, branch: null, refs: [] });

test("a session is told at start when GitHub can't be read, and only then", async () => {
  let problem: "no-token" | "rejected" | null = "no-token";
  const d = await daemon({ githubProblem: () => problem });
  const secret = process.env.GITPULSE_WEBHOOK_SECRET;
  delete process.env.GITPULSE_WEBHOOK_SECRET;
  try {
    const out = d.app.hookResponse(start) as { systemMessage?: string; hookSpecificOutput: { additionalContext: string } };
    assert.match(out.systemMessage ?? "", /gh auth login/, "shown to the user");
    assert.match(out.hookSpecificOutput.additionalContext, /GITPULSE SETUP PROBLEM/, "and given to Claude");
    assert.match(out.hookSpecificOutput.additionalContext, /session_id: S/, "next to the normal introduction");
    assert.deepEqual(d.app.hookResponse({ hook_event_name: "UserPromptSubmit", session_id: "S" }), {}, "not repeated on every prompt");

    process.env.GITPULSE_WEBHOOK_SECRET = "x";
    assert.doesNotMatch(JSON.stringify(d.app.hookResponse(start)), /SETUP PROBLEM/, "webhooks work without a login");
    problem = "rejected";
    assert.match(JSON.stringify(d.app.hookResponse(start)), /expired or revoked/);
    problem = null;
    assert.doesNotMatch(JSON.stringify(d.app.hookResponse(start)), /SETUP PROBLEM|systemMessage/);
  } finally {
    if (secret === undefined) delete process.env.GITPULSE_WEBHOOK_SECRET; else process.env.GITPULSE_WEBHOOK_SECRET = secret;
    await d.close();
  }
});

test("a background service that can't start is reported at session start, but never when auto-start is off", async () => {
  const opts = { baseUrl: "http://127.0.0.1:1", detect: noDetect, replaceOutdated: async () => "none" as const };
  assert.match(JSON.stringify(await runHook(start, { ...opts, ensure: async () => "failed" })), /background service isn't running yet/);
  await assert.rejects(runHook(start, { ...opts, ensure: async () => "disabled" }), "the user's choice: stay silent");
  await assert.rejects(runHook({ ...start, hook_event_name: "UserPromptSubmit" }, { ...opts, ensure: async () => "failed" }), "not on every prompt");
});

test("logging in with gh after the daemon started is noticed without a restart", () => {
  let login: string | null = null, reads = 0, time = 0;
  const p = createTokenProvider({ env: {}, readGh: () => { reads++; return login; }, now: () => time });
  assert.equal(p.get(), null);
  login = "tok";
  assert.equal(p.get(), null);
  assert.equal(reads, 1, "gh is not run on every call");
  time = 30_000;
  assert.equal(p.get(), "tok");
  assert.equal(p.source(), "gh");
  assert.equal(reads, 2);
});

test("checkGithub tells a missing, rejected, unreachable and working login apart without leaking the token", async () => {
  const realFetch = globalThis.fetch;
  try {
    setTokenProvider(createTokenProvider({ env: {}, readGh: () => null }));
    assert.equal((await checkGithub()).problem, "no-token");
    setTokenProvider(createTokenProvider({ env: { GITHUB_TOKEN: "sekret" } }));
    globalThis.fetch = async () => new Response("Bad credentials", { status: 401 });
    const rejected = await checkGithub();
    assert.equal(rejected.problem, "rejected");
    assert.equal(githubProblem(), "rejected", "remembered for the next session start");
    assert.doesNotMatch(JSON.stringify(rejected), /sekret/);
    globalThis.fetch = async () => new Response("{}", { status: 200 });
    assert.deepEqual(await checkGithub(), { ok: true, source: "env", problem: null });
    assert.equal(githubProblem(), null);
    globalThis.fetch = async () => { throw new Error("offline"); };
    assert.equal((await checkGithub()).problem, "unreachable");
  } finally { globalThis.fetch = realFetch; setTokenProvider(createTokenProvider()); }
});

test("doctor: a healthy setup is ready, and a session without an issue gets the next step", async () => {
  let sent = 0;
  const d = await daemon({ testNotification: () => { sent++; return true; } });
  try {
    d.app.hookResponse(start);
    let r = await d.doctor({ sessionId: "S", testNotification: true });
    assert.equal(r.ready, true);
    assert.equal(sent, 1);
    const find = (name: string) => r.checks.find(c => c.name === name);
    assert.match(find("Background service")?.detail ?? "", new RegExp(VERSION.replaceAll(".", "\\.")));
    assert.match(find("This session")?.fix ?? "", /gitpulse:watch/);
    assert.equal(find("Waking when idle")?.status, "warn", "no waiter connected");

    d.store.subscribe("S", { owner: "acme", repo: "app", number: 1 }, "manual");
    d.store.updateWatch("acme/app#1", { lastError: "GitHub API 404: Not Found" });
    r = await d.doctor({ sessionId: "S" });
    assert.equal(sent, 1, "no notification unless asked");
    assert.match(find("This session")?.detail ?? "", /acme\/app#1/);
    assert.match(find("Issue acme/app#1")?.fix ?? "", /can see the repository/);
    r = await d.doctor({ sessionId: "unknown" });
    assert.match(find("This session")?.fix ?? "", /Start a new Claude Code session/);
    assert.match(formatReport(r), /GitPulse is ready\./);
  } finally { await d.close(); }
});

test("doctor: each broken part is named with its fix", async () => {
  const d = await daemon({ checkGithub: async () => ({ ok: false, source: "none", problem: "no-token" }) });
  try {
    fs.writeFileSync(path.join(d.dataDir, "config.json"), "{ broken");
    const r = await d.doctor({ nodeVersion: "20.11.0" });
    assert.equal(r.ready, false);
    const text = formatReport(r);
    assert.match(text, /\[FAIL\] Node\.js: version 20\.11\.0 is too old/);
    assert.match(text, /\[!\]\s+Settings: .*not valid JSON/);
    assert.match(text, /\[FAIL\] GitHub: not logged in\n\s+Run `gh auth login`/);
    const down = await d.doctor({ baseUrl: "http://127.0.0.1:1", ensure: async () => "disabled" });
    assert.match(formatReport(down), /Automatic starting is off/);
    assert.ok(!down.checks.some(c => c.name === "GitHub"), "nothing else is checked without the service");
  } finally { await d.close(); }
});

test("every file that states the version or minimum Node.js agrees", () => {
  const pkg = readJson("package.json");
  assert.equal(pkg.version, VERSION);
  assert.equal(readJson("package-lock.json").version, VERSION);
  assert.equal(readJson(".claude-plugin/plugin.json").version, VERSION);
  assert.equal(readJson(".claude-plugin/marketplace.json").plugins[0].version, VERSION);
  assert.ok(MIN_NODE.startsWith(pkg.engines.node.replace(">=", "")));
});
