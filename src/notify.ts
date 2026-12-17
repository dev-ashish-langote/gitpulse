// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
// Cross-platform desktop notifications. Issue/comment text is untrusted, so it is never
// interpolated into a shell command or script: it travels as argv entries or environment variables.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { clean } from "./common.ts";
import type { Notifier, RoutedEvent } from "./types.ts";

type Env = Record<string, string | undefined>;

export interface NotificationCommand {
  cmd: string;
  args: string[];
  env?: Record<string, string>;
}

const WINDOWS_TOAST = [
  "$ErrorActionPreference='Stop'",
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
  "$x=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
  "$t=$x.GetElementsByTagName('text')",
  "$t.Item(0).AppendChild($x.CreateTextNode($env:GITPULSE_NOTIFY_TITLE)) > $null",
  "$t.Item(1).AppendChild($x.CreateTextNode($env:GITPULSE_NOTIFY_BODY)) > $null",
  "$app='{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($x))"
].join("; ");

function isWsl(env: Env): boolean {
  if (env.WSL_DISTRO_NAME) return true;
  try { return /microsoft/i.test(fs.readFileSync("/proc/version", "utf8")); } catch { return false; }
}

/** Build the command for this platform. Exported for tests. */
export function notificationCommand(title: string, body: string, platform: string = process.platform, env: Env = process.env): NotificationCommand | null {
  title = clean(title, 120);
  body = clean(body, 300);
  if (platform === "darwin") {
    return {
      cmd: "osascript",
      args: ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", title, body]
    };
  }
  if (platform === "win32" || (platform === "linux" && isWsl(env))) {
    const extra: Record<string, string> = { GITPULSE_NOTIFY_TITLE: title, GITPULSE_NOTIFY_BODY: body };
    // From WSL, WSLENV forwards the variables to the Windows process.
    if (platform === "linux") extra.WSLENV = [env.WSLENV, "GITPULSE_NOTIFY_TITLE", "GITPULSE_NOTIFY_BODY"].filter(Boolean).join(":");
    return { cmd: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_TOAST], env: extra };
  }
  if (platform === "linux" || platform === "freebsd" || platform === "openbsd") {
    return { cmd: "notify-send", args: ["--app-name=GitPulse", "--", title, body] };
  }
  return null;
}

/** Minimal shape of child_process.spawn that sendNotification needs (injectable for tests). */
export type SpawnFn = (cmd: string, args: string[], opts: { env: Env; stdio: "ignore"; windowsHide: boolean; detached: boolean }) =>
  { on?: (event: "error", cb: (err: Error) => void) => unknown; unref?: () => void };

export interface SendOptions {
  platform?: string;
  env?: Env;
  spawnFn?: SpawnFn;
}

export function sendNotification(title: string, body: string, { platform, env = process.env, spawnFn = spawn as unknown as SpawnFn }: SendOptions = {}): boolean {
  const c = notificationCommand(title, body, platform, env);
  if (!c) return false;
  try {
    const p = spawnFn(c.cmd, c.args, { env: { ...env, ...c.env }, stdio: "ignore", windowsHide: true, detached: false });
    p.on?.("error", () => { /* notifier not installed: stay silent */ });
    p.unref?.();
    return true;
  } catch { return false; }
}

export interface NotifierOptions {
  enabled?: boolean;
  delayMs?: number;
  send?: (title: string, body: string) => unknown;
  onSent?: (ids: string[]) => void;
}

/**
 * Groups events per issue over a short window and shows one notification per issue.
 * Disabled with GITPULSE_NOTIFY=0.
 */
export function createNotifier({ enabled = process.env.GITPULSE_NOTIFY !== "0", delayMs = 1500, send = sendNotification, onSent = () => {} }: NotifierOptions = {}): Required<Notifier> {
  let pending: RoutedEvent[] = [];
  let timer: NodeJS.Timeout | null = null;
  const flush = () => {
    timer = null;
    const batch = pending; pending = [];
    const byIssue = new Map<string, RoutedEvent[]>();
    for (const e of batch) {
      const list = byIssue.get(e.issueKey) ?? [];
      list.push(e);
      byIssue.set(e.issueKey, list);
    }
    for (const [key, events] of byIssue) {
      const sessions = new Set(events.flatMap(e => e.recipients));
      const latest = events[events.length - 1]!;
      const lead = events.length === 1 ? latest.summary : `${events.length} updates — latest: ${latest.summary}`;
      const tail = sessions.size ? ` (${sessions.size} Claude session${sessions.size > 1 ? "s" : ""} notified)` : "";
      send(`GitPulse: ${key}`, `${lead}${tail}`);
    }
    onSent(batch.map(e => e.id));
  };
  return {
    push(events) {
      if (!enabled || !events.length) return;
      pending.push(...events);
      if (!timer) { timer = setTimeout(flush, delayMs); timer.unref(); }
    },
    flush() { if (timer) { clearTimeout(timer); flush(); } }
  };
}
