#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
// Background Claude Code hook (`asyncRewake`) that wakes an idle session when issue activity arrives.
// Started at SessionStart and after every turn (Stop). Exit code 2 wakes the session and shows stderr
// to Claude; exit code 0 does nothing. A newer instance for the same session replaces this one.
import { waitForWake } from "../src/waiter.ts";
import { applySettings } from "../src/config.ts";
import type { ClaudeHookInput } from "../src/types.ts";

applySettings(); // settings only; secrets stay in the daemon

const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
let code = 0;
try {
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Partial<ClaudeHookInput>;
  const context = await waitForWake(input.session_id);
  if (context) { process.stderr.write(context); code = 2; }
} catch { /* bad input or unexpected failure: never disturb the session */ }
process.exit(code);
