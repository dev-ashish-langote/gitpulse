#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BASE_URL, DATA_DIR, errorMessage } from "../src/common.ts";
import { ensureDaemon } from "../src/autostart.ts";
import { applySettings, userEnvironment } from "../src/config.ts";
import { configCommand, webhookCommand } from "../src/cli-settings.ts";
import { formatReport, runDoctor } from "../src/doctor.ts";

applySettings(); // settings only; secrets stay in the daemon

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  if (i === -1) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const session = flag("--session");
const [cmd, ...args] = argv;

function run(file: string, extra: string[] = []): void {
  const p = spawn(process.execPath, [path.join(root, file), ...extra], { stdio: "inherit", env: userEnvironment() as NodeJS.ProcessEnv });
  p.on("exit", code => process.exit(code ?? 1));
}
const usage = () => {
  console.log(`GitPulse local-first GitHub issue monitor

Commands:
  gitpulse doctor [--notify]                      Check the setup and say how to fix problems (--notify sends a test notification)
  gitpulse serve                                  Run the daemon in this terminal (it also starts automatically)
  gitpulse start                                  Start the daemon in the background if it is not running
  gitpulse shutdown                               Stop the background daemon
  gitpulse watch <issue URL | owner/repo#123>     Watch an issue (assign it with --session <id>)
  gitpulse status                                 List watched issues and the sessions they are assigned to
  gitpulse sessions [--all]                       List Claude Code sessions known to GitPulse
  gitpulse check                                  Pending events (one session's with --session <id>)
  gitpulse ack [event ids...]                     Acknowledge events (one session's with --session <id>)
  gitpulse stop <owner/repo#number>               Stop watching (only unassign with --session <id>)
  gitpulse config [list|get|set|unset|path]       View or change settings (no environment variables needed)
  gitpulse webhook [setup|status|secret|remove]   Manage the GitHub webhook secret

The plugin starts the daemon automatically. It uses GITHUB_TOKEN, or your GitHub CLI login (gh auth login).`);
};
async function req(url: string, options: RequestInit = {}): Promise<unknown> {
  const r = await fetch(`${BASE_URL}${url}`, { ...options, headers: { "content-type": "application/json" } });
  const j = (await r.json()) as { error?: string };
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
const qs = (extra: Record<string, string> = {}): string => {
  const p = new URLSearchParams(extra);
  if (session) p.set("session_id", session);
  const s = p.toString();
  return s ? `?${s}` : "";
};
const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));
try {
  if (cmd === "serve") run("src/daemon.ts");
  else if (cmd === "doctor") {
    const report = await runDoctor({ sessionId: session, testNotification: args.includes("--notify") });
    console.log(formatReport(report));
    process.exitCode = report.ready ? 0 : 1;
  }
  else if (cmd === "config") process.exitCode = await configCommand(args);
  else if (cmd === "webhook") process.exitCode = await webhookCommand(args);
  else if (cmd === "start") {
    const result = await ensureDaemon();
    console.log(result === "running" ? "GitPulse daemon is already running." : result === "started" || result === "waited" ? "GitPulse daemon started." : `Could not start the daemon (${result}). See ${DATA_DIR}/daemon.log`);
    if (result === "failed") process.exit(1);
  } else if (cmd === "shutdown") {
    try { print(await req("/shutdown", { method: "POST", body: "{}" })); }
    catch { console.log("GitPulse daemon is not running."); }
  }
  else if (cmd === "watch") {
    if (!args[0]) throw new Error("Usage: gitpulse watch https://github.com/owner/repo/issues/123");
    print(await req(`/watch${qs()}`, { method: "POST", body: JSON.stringify({ url: args[0] }) }));
  } else if (cmd === "status") print(await req("/watches"));
  else if (cmd === "sessions") print(await req(`/sessions${args.includes("--all") ? "?all=1" : ""}`));
  else if (cmd === "check") print(await req(`/events${qs()}`));
  else if (cmd === "ack") print(await req(`/ack${qs()}`, { method: "POST", body: JSON.stringify({ ids: args }) }));
  else if (cmd === "stop") {
    if (!args[0]) throw new Error("Usage: gitpulse stop owner/repo#123");
    print(await req(`/watch${qs({ key: args[0] })}`, { method: "DELETE" }));
  } else usage();
} catch (e) { console.error(errorMessage(e)); process.exit(1); }
