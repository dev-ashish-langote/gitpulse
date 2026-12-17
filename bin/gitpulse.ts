#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BASE_URL, errorMessage } from "../src/common.ts";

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
  const p = spawn(process.execPath, [path.join(root, file), ...extra], { stdio: "inherit", env: process.env });
  p.on("exit", code => process.exit(code ?? 1));
}
const usage = () => {
  console.log(`GitPulse local-first GitHub issue monitor

Commands:
  gitpulse serve                                  Start the local daemon
  gitpulse watch <issue URL | owner/repo#123>     Watch an issue (assign it with --session <id>)
  gitpulse status                                 List watched issues and the sessions they are assigned to
  gitpulse sessions [--all]                       List Claude Code sessions known to GitPulse
  gitpulse check                                  Pending events (one session's with --session <id>)
  gitpulse ack [event ids...]                     Acknowledge events (one session's with --session <id>)
  gitpulse stop <owner/repo#number>               Stop watching (only unassign with --session <id>)

Set GITHUB_TOKEN before starting. Run "gitpulse serve" in a persistent terminal.`);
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
