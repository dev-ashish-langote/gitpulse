import { test } from "node:test";
import assert from "node:assert/strict";
import { notificationCommand, createNotifier, sendNotification } from "../src/notify.js";

const hostile = `"; rm -rf ~ #' $(whoami) \`id\``;

test("macOS uses osascript with text passed as argv, not inside the script", () => {
  const c = notificationCommand("GitPulse: a/b#1", hostile, "darwin");
  assert.equal(c.cmd, "osascript");
  assert.ok(!c.args.slice(0, 6).some(a => a.includes("whoami")), "untrusted text is not part of the AppleScript source");
  assert.equal(c.args.at(-1), hostile);
});

test("Linux uses notify-send with an argv terminator", () => {
  const c = notificationCommand("t", "-flag-looking body", "linux", {});
  assert.equal(c.cmd, "notify-send");
  assert.deepEqual(c.args.slice(-3), ["--", "t", "-flag-looking body"]);
});

test("Windows and WSL use a PowerShell toast with text in environment variables", () => {
  const w = notificationCommand("t", hostile, "win32", {});
  assert.equal(w.cmd, "powershell.exe");
  assert.ok(!w.args.join(" ").includes("whoami"));
  assert.equal(w.env.GITPULSE_NOTIFY_BODY, hostile);
  const wsl = notificationCommand("t", "b", "linux", { WSL_DISTRO_NAME: "Ubuntu", WSLENV: "FOO" });
  assert.equal(wsl.cmd, "powershell.exe");
  assert.equal(wsl.env.WSLENV, "FOO:GITPULSE_NOTIFY_TITLE:GITPULSE_NOTIFY_BODY");
});

test("unsupported platforms and missing notifiers fail silently", () => {
  assert.equal(notificationCommand("t", "b", "aix"), null);
  assert.equal(sendNotification("t", "b", { platform: "aix" }), false);
  assert.equal(sendNotification("t", "b", { platform: "linux", env: {}, spawnFn: () => { throw new Error("ENOENT"); } }), false);
});

test("notifier groups events per issue and can be disabled", () => {
  const sent = [], notified = [];
  const n = createNotifier({ enabled: true, delayMs: 10_000, send: (t, b) => sent.push([t, b]), onSent: ids => notified.push(...ids) });
  n.push([
    { id: "1", issueKey: "a/b#1", summary: "first", recipients: ["S1"] },
    { id: "2", issueKey: "a/b#1", summary: "second", recipients: ["S1", "S2"] },
    { id: "3", issueKey: "a/b#2", summary: "other", recipients: [] }
  ]);
  n.flush();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], ["GitPulse: a/b#1", "2 updates — latest: second (2 Claude sessions notified)"]);
  assert.deepEqual(sent[1], ["GitPulse: a/b#2", "other"]);
  assert.deepEqual(notified, ["1", "2", "3"]);

  const off = createNotifier({ enabled: false, send: () => assert.fail("should not send") });
  off.push([{ id: "x", issueKey: "a/b#1", summary: "s" }]);
  off.flush();
});
