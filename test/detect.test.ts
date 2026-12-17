import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseRemote, issueNumbersFromBranch, refsFromText, detectIssues } from "../src/detect.ts";
import { parseIssueRef } from "../src/common.ts";

test("parseRemote handles https, ssh and scp-style GitHub remotes", () => {
  assert.deepEqual(parseRemote("https://github.com/acme/app.git"), { owner: "acme", repo: "app" });
  assert.deepEqual(parseRemote("git@github.com:acme/my.app.git"), { owner: "acme", repo: "my.app" });
  assert.deepEqual(parseRemote("ssh://git@github.com/acme/app"), { owner: "acme", repo: "app" });
  assert.equal(parseRemote("https://gitlab.com/acme/app.git"), null);
});

test("issue numbers are detected from common branch naming conventions", () => {
  const cases = {
    "123-fix-login": [123], "issue-45": [45], "issue/46": [46], "feature/77-oauth": [77],
    "fix/gh-12": [12], "bugfix/#9": [9], "alice/issue88-cache": [88], "GH-301": [301],
    "main": [], "release/1.2.3": [], "feature/oauth2": [], "2024-05-01-notes": [], "feat/add-2fa": [], "v2": []
  };
  for (const [branch, expected] of Object.entries(cases)) {
    assert.deepEqual(issueNumbersFromBranch(branch), expected, branch);
  }
});

test("issue references are detected in conversation text", () => {
  const repo = { owner: "acme", repo: "app" };
  const refs = refsFromText("Please fix https://github.com/other/lib/issues/5 and look at acme/tools#8. This closes #12; see GH-13. Version 2 #notanissue costs $#5", repo);
  assert.deepEqual(refs.map(r => `${r.owner}/${r.repo}#${r.number}`), ["other/lib#5", "acme/tools#8", "acme/app#12", "acme/app#13"]);
  assert.deepEqual(refsFromText("issue #4", null), [], "bare #N needs repository context");
  assert.deepEqual(refsFromText("we have 3 items #1 priority", repo), [], "bare #N without intent words is ignored");
});

test("parseIssueRef accepts URLs and owner/repo#N", () => {
  assert.equal(parseIssueRef("Acme/App#3").url, "https://github.com/Acme/App/issues/3");
  assert.equal(parseIssueRef("https://github.com/a/b/issues/4/").number, 4);
  assert.throws(() => parseIssueRef("https://example.com/a/b/issues/4"));
  assert.throws(() => parseIssueRef("https://github.com/a/b/pull/4"));
});

test("detectIssues reads branch, remote and branch-only commits from a real git repo", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gitpulse-git-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe", encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com"); git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  git("remote", "add", "origin", "git@github.com:acme/app.git");
  git("commit", "-q", "--allow-empty", "-m", "initial, fixes #1 long ago");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("checkout", "-q", "-b", "feature/42-login");
  git("commit", "-q", "--allow-empty", "-m", "Work in progress\n\nCloses #43");
  const d = detectIssues({ cwd: dir, prompt: "also working on acme/other#7" });
  assert.equal(d.repo, "acme/app");
  assert.equal(d.branch, "feature/42-login");
  assert.deepEqual(d.refs.map(r => `${r.owner}/${r.repo}#${r.number}:${r.source}`),
    ["acme/app#42:branch", "acme/app#43:commit", "acme/other#7:conversation"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("detectIssues is harmless outside a git repository", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gitpulse-nogit-"));
  const d = detectIssues({ cwd: dir, prompt: "fix #5 and https://github.com/a/b/issues/6" });
  assert.equal(d.repo, null);
  assert.deepEqual(d.refs.map(r => r.number), [6]);
  fs.rmSync(dir, { recursive: true, force: true });
});
