// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
// Start the GitPulse daemon on demand, so installing the plugin is the only setup step.
// The hook and the MCP server call ensureDaemon() when the daemon does not answer.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BASE_URL, DATA_DIR } from "./common.ts";
import { userEnvironment } from "./config.ts";

const DAEMON_SCRIPT = fileURLToPath(new URL("./daemon.ts", import.meta.url));
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const STALE_LOCK_MS = 15_000;

export type EnsureResult =
  | "running"   // already answering
  | "started"   // we started it and it answers now
  | "waited"    // another process was starting it; it answers now
  | "disabled"  // GITPULSE_AUTOSTART=0
  | "remote"    // GITPULSE_URL points elsewhere: not ours to start
  | "failed";   // could not start it in time (see daemon.log)

export interface EnsureOptions {
  baseUrl?: string;
  dataDir?: string;
  /**
   * Environment for the daemon process. Defaults to the user's environment *before* the
   * settings file was applied, so the daemon reads the file itself (and its secrets).
   */
  env?: Record<string, string | undefined>;
  /** How long to wait for the daemon to answer after starting it. */
  waitMs?: number;
}

export async function isHealthy(baseUrl = BASE_URL, timeoutMs = 400): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return false;
    const body = (await res.json()) as { service?: string };
    return body.service === "gitpulse";
  } catch {
    return false;
  }
}

/** Only a daemon on this machine can be started from here. */
export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function waitHealthy(baseUrl: string, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (await isHealthy(baseUrl, 300)) return true;
    await sleep(100);
  }
  return false;
}

/** Exclusive lock file so concurrent sessions don't all start a daemon. Stale locks are taken over. */
function acquireLock(file: string): boolean {
  try {
    fs.writeFileSync(file, String(process.pid), { flag: "wx" });
    return true;
  } catch {
    try {
      if (Date.now() - fs.statSync(file).mtimeMs > STALE_LOCK_MS) {
        fs.rmSync(file, { force: true });
        fs.writeFileSync(file, String(process.pid), { flag: "wx" });
        return true;
      }
    } catch { /* someone else won the race */ }
    return false;
  }
}

function openLog(dataDir: string): number {
  const file = path.join(dataDir, "daemon.log");
  try {
    if (fs.statSync(file).size > MAX_LOG_BYTES) fs.renameSync(file, `${file}.old`);
  } catch { /* no log yet */ }
  return fs.openSync(file, "a", 0o600);
}

/** Start the daemon as a background process that outlives the caller. */
export function spawnDaemon({ baseUrl = BASE_URL, dataDir = DATA_DIR, env = userEnvironment() }: EnsureOptions = {}): void {
  const url = new URL(baseUrl);
  const log = openLog(dataDir);
  try {
    const child = spawn(process.execPath, [DAEMON_SCRIPT], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log, log],
      // Not dataDir or the plugin folder: on Windows a process's working directory cannot be deleted.
      cwd: os.homedir(),
      env: {
        ...env,
        // The daemon must listen where its clients will look for it.
        GITPULSE_HOST: url.hostname.replace(/^\[|\]$/g, ""),
        GITPULSE_PORT: url.port || "80",
        GITPULSE_DATA_DIR: dataDir,
        GITPULSE_AUTOSTARTED: "1"
      }
    });
    child.unref();
  } finally {
    fs.closeSync(log);
  }
}

/** Make sure a daemon answers at baseUrl, starting one if this machine should run it. */
export async function ensureDaemon(opts: EnsureOptions = {}): Promise<EnsureResult> {
  const { baseUrl = BASE_URL, dataDir = DATA_DIR, env = userEnvironment(), waitMs = 3000 } = opts;
  if (await isHealthy(baseUrl)) return "running";
  // The effective setting (environment or settings file), not just the raw environment.
  if ((opts.env ?? process.env).GITPULSE_AUTOSTART === "0") return "disabled";
  if (!isLoopbackUrl(baseUrl)) return "remote";

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lock = path.join(dataDir, "autostart.lock");
  if (!acquireLock(lock)) {
    // Another session is starting it right now.
    return (await waitHealthy(baseUrl, waitMs)) ? "waited" : "failed";
  }
  try {
    if (await isHealthy(baseUrl)) return "running"; // started between our check and the lock
    spawnDaemon({ baseUrl, dataDir, env });
    return (await waitHealthy(baseUrl, waitMs)) ? "started" : "failed";
  } finally {
    fs.rmSync(lock, { force: true });
  }
}
