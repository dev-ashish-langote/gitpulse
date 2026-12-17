import { test } from "node:test";
import assert from "node:assert/strict";
import { notificationCommand, createNotifier, sendNotification, type NotificationCommand } from "../src/notify.ts";
import type { RoutedEvent } from "../src/types.ts";

/** Narrow a possibly-null command; fails the test if there is none. */
function must(c: NotificationCommand | null): NotificationCommand & { env: Record<string, string> } {
  assert.ok(c, "expected a notification command");
  return { ...c, env: c.env ?? {} };
}
/** A minimal routed event for notifier tests. */
const ev = (id: string, issueKey: string, summary: string, recipients: string[] = []): RoutedEvent => ({
  id, issueKey, summary, recipients, fingerprint: id, url: null, type: "new_comment", source: "poll",
  externalId: null, actor: null, association: null, createdAt: "2026-01-01T00:00:00Z", acknowledged: false, acknowledgedAt: null
});

const hostile = `"; rm -rf ~ #' $(whoami) \`id\``;

test("macOS uses osascript with text passed as argv, not inside the script", () => {
  const c = must(notificationCommand("GitPulse: a/b#1", hostile, "darwin"));
  assert.equal(c.cmd, "osascript");
  assert.ok(!c.args.slice(0, 6).some(a => a.includes("whoami")), "untrusted text is not part of the AppleScript source");
  assert.equal(c.args.at(-1), hostile);
});

test("Linux uses notify-send with an argv terminator", () => {
  const c = must(notificationCommand("t", "-flag-looking body", "linux", {}));
  assert.equal(c.cmd, "notify-send");
  assert.deepEqual(c.args.slice(-3), ["--", "t", "-flag-looking body"]);
});

test("Windows and WSL use a PowerShell toast with text in environment variables", () => {
  const w = must(notificationCommand("t", hostile, "win32", {}));
  assert.equal(w.cmd, "powershell.exe");
  assert.ok(!w.args.join(" ").includes("whoami"));
  assert.equal(w.env.GITPULSE_NOTIFY_BODY, hostile);
  const wsl = must(notificationCommand("t", "b", "linux", { WSL_DISTRO_NAME: "Ubuntu", WSLENV: "FOO" }));
  assert.equal(wsl.cmd, "powershell.exe");
  assert.equal(wsl.env.WSLENV, "FOO:GITPULSE_NOTIFY_TITLE:GITPULSE_NOTIFY_BODY");
});

test("unsupported platforms and missing notifiers fail silently", () => {
  assert.equal(notificationCommand("t", "b", "aix"), null);
  assert.equal(sendNotification("t", "b", { platform: "aix" }), false);
  assert.equal(sendNotification("t", "b", { platform: "linux", env: {}, spawnFn: () => { throw new Error("ENOENT"); } }), false);
});

test("notifier groups events per issue and can be disabled", () => {
  const sent: Array<[string, string]> = [], notified: string[] = [];
  const n = createNotifier({ enabled: true, delayMs: 10_000, send: (t, b) => sent.push([t, b]), onSent: ids => notified.push(...ids) });
  n.push([
    ev("1", "a/b#1", "first", ["S1"]),
    ev("2", "a/b#1", "second", ["S1", "S2"]),
    ev("3", "a/b#2", "other")
  ]);
  n.flush();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], ["GitPulse: a/b#1", "2 updates — latest: second (2 Claude sessions notified)"]);
  assert.deepEqual(sent[1], ["GitPulse: a/b#2", "other"]);
  assert.deepEqual(notified, ["1", "2", "3"]);

  const off = createNotifier({ enabled: false, send: () => assert.fail("should not send") });
  off.push([ev("x", "a/b#1", "s")]);
  off.flush();
});
