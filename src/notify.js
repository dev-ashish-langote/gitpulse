// Cross-platform desktop notifications. Issue/comment text is untrusted, so it is never
// interpolated into a shell command or script: it travels as argv entries or environment variables.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { clean } from "./common.js";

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

function isWsl(env) {
  if (env.WSL_DISTRO_NAME) return true;
  try { return /microsoft/i.test(fs.readFileSync("/proc/version", "utf8")); } catch { return false; }
}

/**
 * Build the command for this platform. Exported for tests.
 * @returns {{ cmd: string, args: string[], env?: object } | null}
 */
export function notificationCommand(title, body, platform = process.platform, env = process.env) {
  title = clean(title, 120);
  body = clean(body, 300);
  if (platform === "darwin") {
    return {
      cmd: "osascript",
      args: ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", title, body]
    };
  }
  if (platform === "win32" || (platform === "linux" && isWsl(env))) {
    const extra = { GITPULSE_NOTIFY_TITLE: title, GITPULSE_NOTIFY_BODY: body };
    // From WSL, WSLENV forwards the variables to the Windows process.
    if (platform === "linux") extra.WSLENV = [env.WSLENV, "GITPULSE_NOTIFY_TITLE", "GITPULSE_NOTIFY_BODY"].filter(Boolean).join(":");
    return { cmd: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_TOAST], env: extra };
  }
  if (platform === "linux" || platform === "freebsd" || platform === "openbsd") {
    return { cmd: "notify-send", args: ["--app-name=GitPulse", "--", title, body] };
  }
  return null;
}

export function sendNotification(title, body, { platform, env = process.env, spawnFn = spawn } = {}) {
  const c = notificationCommand(title, body, platform, env);
  if (!c) return false;
  try {
    const p = spawnFn(c.cmd, c.args, { env: { ...env, ...(c.env || {}) }, stdio: "ignore", windowsHide: true, detached: false });
    p.on?.("error", () => { /* notifier not installed: stay silent */ });
    p.unref?.();
    return true;
  } catch { return false; }
}

/**
 * Groups events per issue over a short window and shows one notification per issue.
 * Disabled with GITPULSE_NOTIFY=0.
 */
export function createNotifier({ enabled = process.env.GITPULSE_NOTIFY !== "0", delayMs = 1500, send = sendNotification, onSent = () => {} } = {}) {
  let pending = [];
  let timer = null;
  const flush = () => {
    timer = null;
    const batch = pending; pending = [];
    const byIssue = new Map();
    for (const e of batch) {
      if (!byIssue.has(e.issueKey)) byIssue.set(e.issueKey, []);
      byIssue.get(e.issueKey).push(e);
    }
    for (const [key, events] of byIssue) {
      const sessions = new Set(events.flatMap(e => e.recipients || []));
      const title = `GitPulse: ${key}`;
      const lead = events.length === 1 ? events[0].summary : `${events.length} updates — latest: ${events.at(-1).summary}`;
      const tail = sessions.size ? ` (${sessions.size} Claude session${sessions.size > 1 ? "s" : ""} notified)` : "";
      send(title, `${lead}${tail}`);
    }
    onSent(batch.map(e => e.id));
  };
  return {
    push(events) {
      if (!enabled || !events.length) return;
      pending.push(...events);
      if (!timer) { timer = setTimeout(flush, delayMs); timer.unref?.(); }
    },
    flush() { if (timer) { clearTimeout(timer); flush(); } }
  };
}
