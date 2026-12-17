#!/usr/bin/env node
// Claude Code hook for GitPulse. Handles SessionStart, UserPromptSubmit, PostToolUse, Stop and SessionEnd.
// Reads the hook input from stdin, registers the session and detected issues with the local daemon,
// and prints whatever context the daemon has for *this* session. It never blocks Claude: if the
// daemon is down or anything fails it exits 0 silently.
import { runHook } from "../src/hook.js";

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
try {
  const out = await runHook(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  if (out) process.stdout.write(JSON.stringify(out));
} catch { /* daemon unavailable or bad input: stay silent */ }
process.exit(0);
