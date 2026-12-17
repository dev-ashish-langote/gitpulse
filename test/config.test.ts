import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  applySettings, configFile, effectiveSettings, generateSecret, parseSetting, readSecret, readSettings,
  secretsFile, setSetting, writeSecret
} from "../src/config.ts";
import { configCommand, createRepoWebhook, webhookCommand, type GhRunner } from "../src/cli-settings.ts";
import { ensureDaemon, isHealthy } from "../src/autostart.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "gitpulse-config-"));
const rm = (d: string) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
/** Runs a CLI command against a temp data dir and captures its output. */
async function cli(fn: typeof configCommand, args: string[], dataDir: string, extra: { env?: Record<string, string | undefined>; gh?: GhRunner } = {}) {
  const lines: string[] = [];
  let restarts = 0;
  const code = await fn(args, { dataDir, env: extra.env ?? {}, out: l => lines.push(l), restart: async () => { restarts++; return "(restarted)"; }, gh: extra.gh });
  return { code, out: lines.join("\n"), restarts };
}

test("setting values are parsed and validated", () => {
  assert.equal(parseSetting("notify", "off"), false);
  assert.equal(parseSetting("notify", "TRUE"), true);
  assert.equal(parseSetting("poll_seconds", "45"), 45);
  assert.deepEqual(parseSetting("allowed_hosts", "host.docker.internal, devbox "), ["host.docker.internal", "devbox"]);
  assert.throws(() => parseSetting("poll_seconds", "10"), /at least 30/);
  assert.throws(() => parseSetting("poll_seconds", "45.5"), /whole number/);
  assert.throws(() => parseSetting("notify", "maybe"), /true or false/);
});

test("environment variables beat the settings file, which beats defaults", () => {
  const dir = tmp();
  try {
    setSetting("poll_seconds", 120, dir);
    setSetting("notify", false, dir);
    const eff = Object.fromEntries(effectiveSettings({ GITPULSE_NOTIFY: "1" }, dir).map(s => [s.key, s]));
    assert.equal(eff.poll_seconds?.value, 120);
    assert.equal(eff.poll_seconds?.source, "file");
    assert.equal(eff.notify?.value, true);
    assert.equal(eff.notify?.source, "env");
    assert.equal(eff.notify?.shadowedFileValue, false);
    assert.equal(eff.stop_hook?.source, "default");
  } finally { rm(dir); }
});

test("applySettings fills only unset variables, and secrets only when asked", () => {
  const dir = tmp();
  try {
    setSetting("poll_seconds", 90, dir);
    setSetting("notify", false, dir);
    writeSecret("webhook_secret", "s3cret", dir);
    const env: Record<string, string | undefined> = { GITPULSE_POLL_SECONDS: "30" };
    const r = applySettings({ dataDir: dir, env });
    assert.equal(env.GITPULSE_POLL_SECONDS, "30", "the user's environment wins");
    assert.equal(env.GITPULSE_NOTIFY, "0", "booleans become the 1/0 form the code reads");
    assert.equal(env.GITPULSE_WEBHOOK_SECRET, undefined, "hooks and the MCP server never load secrets");
    assert.deepEqual(r.applied, ["GITPULSE_NOTIFY"]);
    applySettings({ dataDir: dir, env, includeSecrets: true });
    assert.equal(env.GITPULSE_WEBHOOK_SECRET, "s3cret", "the daemon does");
  } finally { rm(dir); }
});

test("a broken or hand-edited settings file never crashes anything", () => {
  const dir = tmp();
  try {
    fs.writeFileSync(configFile(dir), "{ not json");
    const env: Record<string, string | undefined> = {};
    const r = applySettings({ dataDir: dir, env });
    assert.deepEqual(env, {});
    assert.match(r.problems[0] ?? "", /not valid JSON/);

    fs.writeFileSync(configFile(dir), JSON.stringify({ poll_seconds: 5, notify: "nope", bogus: 1, stop_hook: false }));
    const { values, problems } = readSettings(dir);
    assert.deepEqual(values, { stop_hook: false }, "only valid entries are used");
    assert.equal(problems.length, 3);
  } finally { rm(dir); }
});

test("settings and secrets files are private and kept apart", { skip: process.platform === "win32" && "POSIX permissions" }, () => {
  const dir = tmp();
  try {
    setSetting("notify", false, dir);
    writeSecret("webhook_secret", generateSecret(), dir);
    assert.equal(fs.statSync(configFile(dir)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(secretsFile(dir)).mode & 0o777, 0o600);
  } finally { rm(dir); }
});

test("gitpulse config: set, get, list, unset", async () => {
  const dir = tmp();
  try {
    let r = await cli(configCommand, ["set", "poll_seconds", "45"], dir);
    assert.equal(r.code, 0);
    assert.match(r.out, /poll_seconds = 45/);
    assert.equal(r.restarts, 1, "changes restart the daemon");
    assert.match((await cli(configCommand, ["get", "poll_seconds"], dir)).out, /^45 \(file\)$/);

    r = await cli(configCommand, ["set", "notify", "off"], dir, { env: { GITPULSE_NOTIFY: "1" } });
    assert.match(r.out, /GITPULSE_NOTIFY=1 is set and takes precedence/);

    writeSecret("webhook_secret", "do-not-print-me", dir);
    r = await cli(configCommand, ["list"], dir);
    assert.match(r.out, /poll_seconds\s+45\s+\(file\)/);
    assert.match(r.out, /notify\s+false\s+\(file\)/);
    assert.match(r.out, /stop_hook\s+true\s+\(default\)/);
    assert.match(r.out, /webhook_secret\s+stored in secrets file/);
    assert.ok(!r.out.includes("do-not-print-me"), "secrets are never listed");

    r = await cli(configCommand, ["unset", "poll_seconds"], dir);
    assert.match(r.out, /reset to the default \(60\)/);
    assert.match((await cli(configCommand, ["get", "poll_seconds"], dir)).out, /^60 \(default\)$/);

    await assert.rejects(cli(configCommand, ["set", "poll_seconds", "5"], dir), /at least 30/);
    await assert.rejects(cli(configCommand, ["set", "nonsense", "1"], dir), /Unknown setting/);
    assert.equal(readSettings(dir).values.poll_seconds, undefined, "invalid input is not saved");
  } finally { rm(dir); }
});

test("gitpulse webhook setup: generates, keeps, rotates and refuses to fight an env secret", async () => {
  const dir = tmp();
  try {
    let r = await cli(webhookCommand, ["setup"], dir);
    const first = readSecret("webhook_secret", dir);
    assert.match(first ?? "", /^[0-9a-f]{64}$/, "256-bit random secret");
    assert.match(r.out, new RegExp(`Secret:\\s+${first}`), "printed once so it can be pasted into GitHub");
    assert.equal(r.restarts, 1);

    r = await cli(webhookCommand, ["setup"], dir);
    assert.equal(readSecret("webhook_secret", dir), first, "running setup again keeps the secret");
    assert.equal(r.restarts, 0);

    await cli(webhookCommand, ["setup", "--rotate"], dir);
    assert.notEqual(readSecret("webhook_secret", dir), first);

    r = await cli(webhookCommand, ["setup"], dir, { env: { GITPULSE_WEBHOOK_SECRET: "x" } });
    assert.equal(r.code, 1);
    assert.match(r.out, /takes precedence/);

    assert.match((await cli(webhookCommand, ["status"], dir)).out, /stored in/);
    r = await cli(webhookCommand, ["remove"], dir);
    assert.equal(readSecret("webhook_secret", dir), null);
    assert.match((await cli(webhookCommand, ["status"], dir)).out, /not set/);
    await assert.rejects(cli(webhookCommand, ["setup", "--repo", "acme/app"], dir), /both --repo/);
    await assert.rejects(cli(webhookCommand, ["setup", "--repo", "acme/app", "--url", "http://insecure"], dir), /https/);
  } finally { rm(dir); }
});

test("webhook creation through gh sends the secret on stdin, never in arguments or errors", async () => {
  const calls: Array<{ args: string[]; input: string }> = [];
  const okGh: GhRunner = (args, input) => { calls.push({ args, input }); return { status: 0, stdout: '{"id": 42}', stderr: "" }; };
  const r = createRepoWebhook({ repo: "acme/app", url: "https://smee.io/abc", secret: "topsecret", gh: okGh });
  assert.deepEqual(r, { ok: true, id: 42 });
  const call = calls[0]!;
  assert.deepEqual(call.args, ["api", "--method", "POST", "repos/acme/app/hooks", "--input", "-"]);
  assert.ok(!call.args.join(" ").includes("topsecret"), "not visible in the process list");
  const body = JSON.parse(call.input);
  assert.deepEqual(body.events, ["issues", "issue_comment"]);
  assert.equal(body.config.secret, "topsecret");
  assert.equal(body.config.content_type, "json");

  const failGh: GhRunner = () => ({ status: 1, stdout: "", stderr: "HTTP 404: Not Found (echo topsecret)" });
  const bad = createRepoWebhook({ repo: "acme/app", url: "https://smee.io/abc", secret: "topsecret", gh: failGh });
  assert.equal(bad.ok, false);
  assert.ok(!JSON.stringify(bad).includes("topsecret"), "the secret is masked in errors");

  const dir = tmp();
  try {
    const out = await cli(webhookCommand, ["setup", "--repo", "acme/app", "--url", "https://smee.io/abc"], dir, { gh: okGh });
    assert.match(out.out, /Created the webhook on acme\/app \(id 42\)/);
    assert.equal(JSON.parse(calls.at(-1)!.input).config.secret, readSecret("webhook_secret", dir));
  } finally { rm(dir); }
});

test("an auto-started daemon uses the settings file and the stored webhook secret", async () => {
  const dir = tmp();
  const srv = net.createServer();
  await new Promise<void>(r => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise(r => srv.close(r));
  const baseUrl = `http://127.0.0.1:${port}`;
  const secret = generateSecret();
  writeSecret("webhook_secret", secret, dir);
  setSetting("notify", false, dir);
  const env = { ...process.env, GITHUB_TOKEN: "", GITPULSE_USE_GH: "0", GITPULSE_WEBHOOK_SECRET: undefined, GITPULSE_NOTIFY: undefined, GITPULSE_AUTOSTART: undefined };
  try {
    assert.equal(await ensureDaemon({ baseUrl, dataDir: dir, env, waitMs: 8000 }), "started");
    const raw = JSON.stringify({ action: "created", repository: { name: "app", owner: { login: "acme" } }, issue: { number: 1 } });
    const post = (sig: string) => fetch(`${baseUrl}/webhook`, { method: "POST", body: raw, headers: { "content-type": "application/json", "x-github-event": "issue_comment", "x-hub-signature-256": sig } });
    const good = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
    assert.equal((await post(good)).status, 202, "signed with the stored secret: accepted");
    assert.equal((await post("sha256=" + "0".repeat(64))).status, 401, "wrong signature: rejected");
    const log = fs.readFileSync(path.join(dir, "daemon.log"), "utf8");
    assert.match(log, /settings from .*config\.json: GITPULSE_NOTIFY/);
    assert.match(log, /webhook secret: from secrets file/);
    assert.ok(!log.includes(secret), "the secret is never logged");
  } finally {
    await fetch(`${baseUrl}/shutdown`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});
    for (let i = 0; i < 50 && await isHealthy(baseUrl, 200); i++) await new Promise(r => setTimeout(r, 100));
    rm(dir);
  }
});
