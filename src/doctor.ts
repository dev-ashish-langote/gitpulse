// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
// Setup checks behind `gitpulse doctor` and the gitpulse_setup MCP tool (/gitpulse:setup).
import path from "node:path";
import { BASE_URL, DATA_DIR, clean, errorMessage, type GithubCheck } from "./common.ts";
import { compareVersions, daemonVersion, ensureDaemon, replaceOutdatedDaemon, type EnsureResult, type ReplaceResult } from "./autostart.ts";
import { configFile, readSettings } from "./config.ts";
import type { Session, WatchWithSessions } from "./types.ts";

export type CheckStatus = "ok" | "warn" | "fail";
export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
  /** What the user should do about it. */
  fix?: string;
}
export interface DoctorReport { ready: boolean; checks: Check[] }

export interface DoctorOptions {
  baseUrl?: string;
  dataDir?: string;
  /** Session to check; leave out when running outside Claude Code. */
  sessionId?: string | null;
  testNotification?: boolean;
  nodeVersion?: string;
  ensure?: () => Promise<EnsureResult>;
  replaceOutdated?: () => Promise<ReplaceResult>;
}

/** Keep in step with "engines" in package.json. */
export const MIN_NODE = "22.18.0";

export async function runDoctor({
  baseUrl = BASE_URL, dataDir = DATA_DIR, sessionId, testNotification = false, nodeVersion = process.versions.node,
  ensure = () => ensureDaemon({ baseUrl }), replaceOutdated = () => replaceOutdatedDaemon({ baseUrl })
}: DoctorOptions = {}): Promise<DoctorReport> {
  const checks: Check[] = [];
  const add = (name: string, status: CheckStatus, detail: string, fix?: string) => checks.push({ name, status, detail, ...(fix ? { fix } : {}) });
  const report = (): DoctorReport => ({ ready: !checks.some(c => c.status === "fail"), checks });
  const call = async <T>(route: string, method = "GET"): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${baseUrl}${route}`, {
      method, headers: { "content-type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}), signal: AbortSignal.timeout(30_000)
    });
    return { status: res.status, body: (await res.json()) as T };
  };

  if (compareVersions(nodeVersion, MIN_NODE) >= 0) add("Node.js", "ok", `version ${nodeVersion}`);
  else add("Node.js", "fail", `version ${nodeVersion} is too old`, `Install Node.js ${MIN_NODE} or newer from https://nodejs.org, then restart Claude Code.`);

  try {
    const { problems } = readSettings(dataDir);
    if (problems.length) add("Settings", "warn", problems.join("; "), `Correct or remove these entries in ${configFile(dataDir)}; they are ignored until then.`);
  } catch (e) {
    add("Settings", "warn", errorMessage(e), "Until then, GitPulse uses the default settings.");
  }

  await replaceOutdated().catch(() => "failed");
  const started = await ensure().catch((): EnsureResult => "failed");
  const version = await daemonVersion(baseUrl, 2000);
  if (!version) {
    const log = path.join(dataDir, "daemon.log");
    const fix: Partial<Record<EnsureResult, string>> = {
      disabled: "Automatic starting is off. Run `gitpulse config set autostart true`, or start it yourself with `gitpulse start`.",
      remote: `GITPULSE_URL points to another computer (${baseUrl}). Start GitPulse there, or unset GITPULSE_URL.`
    };
    add("Background service", "fail", `not running (${started})`, fix[started] ?? `Read the last lines of ${log}. If another program uses the port, set GITPULSE_PORT to a free one.`);
    return report(); // everything below asks the daemon
  }
  add("Background service", "ok", `running, version ${version}`);

  try {
    const { status, body } = await call<{ github?: GithubCheck }>("/diagnostics");
    const g = body.github;
    if (status !== 200 || !g) add("GitHub", "warn", "this background service can't run the check", "Run `gitpulse shutdown`, then start a new session.");
    else if (g.ok) add("GitHub", "ok", `connected with ${g.source === "gh" ? "your GitHub CLI login" : "GITHUB_TOKEN"}`);
    else if (g.problem === "no-token") add("GitHub", "fail", "not logged in", process.env.GITPULSE_USE_GH === "0"
      ? "Using the GitHub CLI login is turned off. Run `gitpulse config set use_gh true`, or set GITHUB_TOKEN."
      : "Run `gh auth login` in a terminal (install the GitHub CLI from https://cli.github.com first if needed), then run this check again.");
    else if (g.problem === "rejected") add("GitHub", "fail", "GitHub rejected the login (expired or revoked)", g.source === "env"
      ? "Replace GITHUB_TOKEN with a valid token, then run `gitpulse shutdown` and start a new session."
      : "Run `gh auth login` again, then run this check again.");
    else add("GitHub", "fail", `can't reach GitHub: ${g.error ?? "unknown error"}`, "Check your internet connection, VPN or proxy, then run this check again.");
  } catch (e) {
    add("GitHub", "fail", `the check didn't finish: ${errorMessage(e)}`, "Run this check again.");
  }

  try {
    const { body: watches } = await call<WatchWithSessions[]>("/watches");
    for (const w of watches.filter(w => w.lastError)) {
      add(`Issue ${w.key}`, "warn", `last check failed: ${clean(w.lastError, 150)}`, /\b404\b/.test(w.lastError ?? "")
        ? "Check that the issue exists and that your GitHub login can see the repository."
        : undefined);
    }

    if (sessionId) {
      const { status, body: s } = await call<Session & { wake?: string; waiting?: boolean }>(`/sessions/${encodeURIComponent(sessionId)}`);
      if (status === 404) add("This session", "warn", "not registered with GitPulse", "Start a new Claude Code session: GitPulse registers each session when it starts.");
      else {
        const keys = s.subscriptions.map(x => x.key);
        if (keys.length) add("This session", "ok", `following ${keys.join(", ")}`);
        else add("This session", "warn", "registered, but not following an issue yet", "Run /gitpulse:watch <issue URL>, or work on a branch named like 123-fix-login.");
        if (s.wake === "off") add("Waking when idle", "warn", "turned off", "Turn it on with `gitpulse config set wake trusted`.");
        else if (s.waiting) add("Waking when idle", "ok", `ready (${s.wake === "all" ? "anyone's comment wakes it" : "comments from people with write access wake it"})`);
        else add("Waking when idle", "warn", "not connected right now", "It connects when a session starts and after each reply. If this stays, update Claude Code.");
      }
    }

    if (testNotification) {
      const { body } = await call<{ sent?: boolean }>("/test-notification", "POST");
      if (body.sent) add("Desktop notification", "ok", "test sent; check that it appeared", "If it didn't: turn off Do Not Disturb / Focus Assist, or install notify-send (libnotify) on Linux.");
      else add("Desktop notification", "warn", "couldn't be sent on this computer");
    }
  } catch (e) {
    add("Background service", "fail", `stopped answering: ${errorMessage(e)}`, "Run this check again.");
  }
  return report();
}

const ICON: Record<CheckStatus, string> = { ok: "[ok]  ", warn: "[!]   ", fail: "[FAIL]" };

export function formatReport({ ready, checks }: DoctorReport): string {
  const lines = checks.flatMap(c => [`${ICON[c.status]} ${c.name}: ${c.detail}`, ...(c.fix ? [`       ${c.fix}`] : [])]);
  return [...lines, "", ready ? "GitPulse is ready." : "GitPulse isn't ready yet: fix the [FAIL] items above."].join("\n");
}
