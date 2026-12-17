#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
// Claude Code hook for GitPulse. Handles SessionStart, UserPromptSubmit, PostToolUse, Stop and SessionEnd.
// Reads the hook input from stdin, registers the session and detected issues with the local daemon,
// and prints whatever context the daemon has for *this* session. It never blocks Claude: if the
// daemon is down or anything fails it exits 0 silently.
import { runHook } from "../src/hook.ts";
import { applySettings } from "../src/config.ts";
import type { ClaudeHookInput } from "../src/types.ts";

applySettings(); // settings only; secrets stay in the daemon

const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
try {
  const out = await runHook(JSON.parse(Buffer.concat(chunks).toString("utf8")) as ClaudeHookInput);
  if (out) process.stdout.write(JSON.stringify(out));
} catch { /* daemon unavailable or bad input: stay silent */ }
process.exit(0);
