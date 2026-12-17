import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { compareVersions, daemonVersion, ensureDaemon, isHealthy, isLoopbackUrl, replaceOutdatedDaemon } from "../src/autostart.ts";
import http from "node:http";
import { VERSION } from "../src/common.ts";
import { createTokenProvider } from "../src/token.ts";
import { runHook } from "../src/hook.ts";
import { createApp } from "../src/app.ts";
import { Store } from "../src/store.ts";

async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>(r => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address() as net.AddressInfo;
  await new Promise(r => srv.close(r));
  return port;
}

/** Environment for a test daemon: no GitHub access, no desktop notifications. */
const daemonEnv = (): Record<string, string | undefined> => ({ ...process.env, GITHUB_TOKEN: "", GITPULSE_USE_GH: "0", GITPULSE_NOTIFY: "0", GITPULSE_AUTOSTART: undefined });

async function shutdown(baseUrl: string): Promise<void> {
  await fetch(`${baseUrl}/shutdown`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});
  for (let i = 0; i < 50 && await isHealthy(baseUrl, 200); i++) await new Promise(r => setTimeout(r, 100));
}

const countStarts = (dataDir: string) => (fs.readFileSync(path.join(dataDir, "daemon.log"), "utf8").match(/listening at/g) || []).length;

test("isLoopbackUrl only accepts this machine", () => {
  assert.equal(isLoopbackUrl("http://127.0.0.1:8787"), true);
  assert.equal(isLoopbackUrl("http://localhost:8787"), true);
  assert.equal(isLoopbackUrl("http://[::1]:8787"), true);
  assert.equal(isLoopbackUrl("http://gitpulse.example.com:8787"), false);
  assert.equal(isLoopbackUrl("not a url"), false);
});

test("auto-start respects GITPULSE_AUTOSTART=0 and never starts a remote daemon", async () => {
  const port = await freePort();
  assert.equal(await ensureDaemon({ baseUrl: `http://127.0.0.1:${port}`, env: { GITPULSE_AUTOSTART: "0" } }), "disabled");
  assert.equal(await ensureDaemon({ baseUrl: "http://192.0.2.1:9", env: {} }), "remote");
});

test("ensureDaemon starts a real background daemon once, even when sessions race", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gitpulse-auto-"));
  const baseUrl = `http://127.0.0.1:${await freePort()}`;
  try {
    const results = await Promise.all([1, 2, 3].map(() => ensureDaemon({ baseUrl, dataDir, env: daemonEnv(), waitMs: 8000 })));
    assert.ok(results.every(r => r === "started" || r === "waited" || r === "running"), results.join(","));
    assert.equal(results.filter(r => r === "started").length, 1, "exactly one caller starts it");
    assert.equal(await isHealthy(baseUrl), true);
    assert.equal(await ensureDaemon({ baseUrl, dataDir, env: daemonEnv() }), "running");
    assert.equal(countStarts(dataDir), 1, "only one daemon was launched");
    assert.ok(fs.existsSync(path.join(dataDir, "gitpulse.db")), "the daemon uses the given data directory");
    assert.ok(!fs.existsSync(path.join(dataDir, "autostart.lock")), "the lock is released");
  } finally {
    await shutdown(baseUrl);
    assert.equal(await isHealthy(baseUrl), false, "POST /shutdown stops it");
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("an auto-started daemon outlives the process that started it (like a hook)", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gitpulse-detach-"));
  const baseUrl = `http://127.0.0.1:${await freePort()}`;
  const autostart = pathToFileURL(path.resolve("src/autostart.ts")).href;
  try {
    const script = `const { ensureDaemon } = await import(${JSON.stringify(autostart)});
      const r = await ensureDaemon({ baseUrl: ${JSON.stringify(baseUrl)}, dataDir: ${JSON.stringify(dataDir)}, waitMs: 8000 });
      console.log(r); process.exit(0);`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: daemonEnv() as NodeJS.ProcessEnv, encoding: "utf8", timeout: 20_000 });
    assert.equal(child.stdout.trim(), "started", child.stderr);
    await new Promise(r => setTimeout(r, 500));
    assert.equal(await isHealthy(baseUrl), true, "daemon still answers after its parent exited");
  } finally {
    await shutdown(baseUrl);
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("the hook starts the daemon on SessionStart and retries, but not on PostToolUse", async () => {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const store = new Store(":memory:");
  const { server } = createApp({ store, autoDetect: false });
  let ensureCalls = 0;
  const ensure = async () => {
    ensureCalls++;
    await new Promise<void>(r => server.listen(port, "127.0.0.1", r)); // "start the daemon"
    return "started" as const;
  };
  const noDetect = () => ({ repo: null, branch: null, refs: [] });
  try {
    await assert.rejects(runHook({ hook_event_name: "PostToolUse", session_id: "x" }, { baseUrl, ensure, detect: noDetect }));
    assert.equal(ensureCalls, 0, "tool calls never wait for a cold start");
    const out = await runHook({ hook_event_name: "SessionStart", session_id: "x" }, { baseUrl, ensure, detect: noDetect });
    assert.equal(ensureCalls, 1);
    assert.ok(out && "hookSpecificOutput" in out && /session_id: x/.test(out.hookSpecificOutput.additionalContext));
  } finally {
    server.close(); store.close();
  }
});

test("token provider: GITHUB_TOKEN wins, else gh login, refreshed after re-login", () => {
  assert.equal(createTokenProvider({ env: { GITHUB_TOKEN: "env-token" }, readGh: () => assert.fail("gh not needed") }).get(), "env-token");

  let ghToken: string | null = "gh-1";
  const p = createTokenProvider({ env: {}, readGh: () => ghToken });
  assert.equal(p.get(), "gh-1");
  assert.equal(p.source(), "gh");
  assert.equal(p.refresh(), false, "same token: no retry");
  ghToken = "gh-2";
  assert.equal(p.refresh(), true, "user logged in again: retry with the new token");
  assert.equal(p.get(), "gh-2");

  const none = createTokenProvider({ env: {}, readGh: () => null });
  assert.equal(none.get(), null);
  assert.equal(none.source(), "none");
  assert.equal(createTokenProvider({ env: { GITPULSE_USE_GH: "0" }, readGh: () => "gh" }).get(), null, "gh fallback can be turned off");
  assert.equal(createTokenProvider({ env: { GITHUB_TOKEN: "t" }, readGh: () => "x" }).refresh(), false, "an explicit token is never swapped");
});

test("compareVersions orders dotted versions", () => {
  assert.ok(compareVersions("0.2.0", "0.3.0") < 0);
  assert.ok(compareVersions("0.10.0", "0.9.9") > 0);
  assert.equal(compareVersions("1.2", "1.2.0"), 0);
});

test("a daemon left running by an older GitPulse is replaced at session start; a newer one is kept", async () => {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gitpulse-upgrade-"));
  /** Stands in for a daemon from another GitPulse version. */
  const fakeDaemon = async (version: string) => {
    let shutdowns = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ ok: true, service: "gitpulse", version })); }
      if (req.url === "/shutdown") { shutdowns++; res.end("{}"); srv.close(); srv.closeAllConnections(); return; }
      res.writeHead(404); res.end();
    });
    await new Promise<void>(r => srv.listen(port, "127.0.0.1", r));
    return { srv, shutdowns: () => shutdowns };
  };
  try {
    const newer = await fakeDaemon("9.0.0");
    assert.equal(await replaceOutdatedDaemon({ baseUrl, dataDir, env: daemonEnv() }), "current");
    assert.equal(newer.shutdowns(), 0, "a newer daemon is left alone");
    newer.srv.close(); newer.srv.closeAllConnections();
    await new Promise(r => setTimeout(r, 100));

    const old = await fakeDaemon("0.2.0");
    assert.equal(await replaceOutdatedDaemon({ baseUrl, dataDir, env: daemonEnv(), waitMs: 8000 }), "replaced");
    assert.equal(old.shutdowns(), 1);
    assert.equal(await daemonVersion(baseUrl), VERSION, "the current version now runs");
    assert.equal(await replaceOutdatedDaemon({ baseUrl, dataDir, env: daemonEnv() }), "current", "no restart once it's current");
  } finally {
    await shutdown(baseUrl);
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
