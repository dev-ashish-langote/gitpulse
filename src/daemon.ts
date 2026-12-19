// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
import { wakePolicy } from "./wake.ts";
import { HOST, PORT, dbFile, stateFile, VERSION, setTokenProvider, checkGithub, githubProblem } from "./common.ts";
import { Store } from "./store.ts";
import { createApp } from "./app.ts";
import { createPoller } from "./poller.ts";
import { createNotifier, sendNotification } from "./notify.ts";
import { createTokenProvider } from "./token.ts";
import { applySettings, configFile } from "./config.ts";

const log = (msg: string) => console.log(`${new Date().toISOString()} [GitPulse] ${msg}`);
const logError = (msg: string) => console.error(`${new Date().toISOString()} [GitPulse] ${msg}`);

// Settings file + secrets, below any environment variables the user set.
const settings = applySettings({ includeSecrets: true });
for (const p of settings.problems) logError(`settings: ${p} (ignored)`);
const autostarted = process.env.GITPULSE_AUTOSTARTED === "1";

const store = new Store(process.env.GITPULSE_DB || dbFile);
const migrated = store.importJsonState(stateFile);
if (migrated.imported) log(`migrated v0.1 state.json: ${migrated.watches} watches, ${migrated.events} events`);

const tokens = createTokenProvider();
setTokenProvider(tokens);

const notifier = createNotifier({ onSent: ids => store.markNotified(ids) });
const pollOnce = createPoller(store, { onEvents: events => notifier.push(events) });

let stopping = false;
function shutdown(reason: string): void {
  if (stopping) return;
  stopping = true;
  log(`stopping (${reason})`);
  server.close(() => { store.close(); process.exit(0); });
  server.closeAllConnections();
  setTimeout(() => process.exit(0), 2000).unref();
}

const { server } = createApp({
  store, notifier, pollOnce, githubProblem, checkGithub,
  testNotification: () => sendNotification("GitPulse", "Test notification: you will see issue updates like this."),
  onShutdown: () => shutdown("shutdown requested")
});

server.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EADDRINUSE") {
    // With auto-start, losing this race to another session's daemon is normal.
    if (autostarted) { log(`port ${PORT} already in use: another GitPulse daemon is running, exiting`); process.exit(0); }
    logError(`port ${PORT} is already in use: is another GitPulse daemon running?`);
  } else logError(`server error: ${e.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  log(`${VERSION} listening at http://${HOST}:${PORT} (pid ${process.pid}${autostarted ? ", started automatically" : ""})`);
  // Read the token after we are reachable: `gh auth token` can take a moment.
  setImmediate(() => {
    const source = tokens.source();
    if (source === "env") log("GitHub token: GITHUB_TOKEN");
    else if (source === "gh") log("GitHub token: GitHub CLI login (gh auth token)");
    else log("no GitHub token (set GITHUB_TOKEN or run `gh auth login`): polling is off, webhooks still work");
    if (settings.applied.length) log(`settings from ${configFile()}: ${settings.applied.filter(n => n !== "GITPULSE_WEBHOOK_SECRET").join(", ") || "none"}`);
    if (!process.env.GITPULSE_WEBHOOK_SECRET) log("no webhook secret (optional; run `gitpulse webhook setup` to use webhooks): webhook deliveries will be rejected");
    else log(`webhook secret: ${settings.applied.includes("GITPULSE_WEBHOOK_SECRET") ? "from secrets file" : "from GITPULSE_WEBHOOK_SECRET"}`);
    log(`wake idle sessions: ${wakePolicy()} (change with: gitpulse config set wake trusted|all|off)`);
    pollOnce();
  });
});

const interval = Math.max(30, Number(process.env.GITPULSE_POLL_SECONDS || 60)) * 1000;
setInterval(pollOnce, interval).unref();

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
