import { HOST, PORT, dbFile, stateFile, VERSION } from "./common.ts";
import { Store } from "./store.ts";
import { createApp } from "./app.ts";
import { createPoller } from "./poller.ts";
import { createNotifier } from "./notify.ts";

const store = new Store(process.env.GITPULSE_DB || dbFile);
const migrated = store.importJsonState(stateFile);
if (migrated.imported) console.log(`[GitPulse] migrated v0.1 state.json: ${migrated.watches} watches, ${migrated.events} events`);

const notifier = createNotifier({ onSent: ids => store.markNotified(ids) });
const pollOnce = createPoller(store, { onEvents: events => notifier.push(events) });
const { server } = createApp({ store, notifier, pollOnce });

server.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EADDRINUSE") console.error(`[GitPulse] port ${PORT} is already in use — is another GitPulse daemon running?`);
  else console.error("[GitPulse] server error:", e.message);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  console.log(`[GitPulse ${VERSION}] local daemon listening at http://${HOST}:${PORT}`);
  if (!process.env.GITHUB_TOKEN) console.log("[GitPulse] GITHUB_TOKEN is not set: polling cannot reach GitHub (errors are shown in `gitpulse status`); webhooks still work.");
  if (!process.env.GITPULSE_WEBHOOK_SECRET) console.log("[GitPulse] GITPULSE_WEBHOOK_SECRET is not set: webhook deliveries will be rejected.");
});

const interval = Math.max(30, Number(process.env.GITPULSE_POLL_SECONDS || 60)) * 1000;
pollOnce();
setInterval(pollOnce, interval).unref();

const shutdown = () => server.close(() => { store.close(); process.exit(0); });
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
