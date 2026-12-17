// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
// `gitpulse config ...` and `gitpulse webhook ...`: manage settings and the webhook secret
// without editing environment variables.
import { spawnSync } from "node:child_process";
import { BASE_URL, DATA_DIR, PORT } from "./common.ts";
import { ensureDaemon, isHealthy } from "./autostart.ts";
import {
  SETTINGS, SECRETS, configFile, secretsFile, effectiveSettings, formatValue, generateSecret, isSettingKey,
  parseSetting, readSecret, setSetting, unsetSetting, userEnvironment, writeSecret
} from "./config.ts";

export interface CliDeps {
  dataDir?: string;
  /** The user's environment (environment variables override the settings file). */
  env?: Record<string, string | undefined>;
  out?: (line: string) => void;
  /** Restart the daemon so it picks up changes. Returns a sentence for the user. */
  restart?: () => Promise<string>;
  /** Runs `gh` with arguments and stdin (injectable for tests). */
  gh?: GhRunner;
}

export type GhRunner = (args: string[], input: string) => { status: number | null; stdout: string; stderr: string };

const defaultGh: GhRunner = (args, input) => {
  const r = spawnSync("gh", args, { input, encoding: "utf8", windowsHide: true, timeout: 30_000 });
  if (r.error) return { status: null, stdout: "", stderr: r.error.message };
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

/** Stop a running daemon and start it again with the current settings. */
export async function restartDaemon(baseUrl = BASE_URL): Promise<string> {
  if (!(await isHealthy(baseUrl))) return "The daemon isn't running; it will use the new settings when it starts.";
  try {
    await fetch(`${baseUrl}/shutdown`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  } catch { /* it may close the connection while stopping */ }
  for (let i = 0; i < 50 && await isHealthy(baseUrl, 200); i++) await new Promise(r => setTimeout(r, 100));
  const result = await ensureDaemon({ baseUrl });
  if (result === "started" || result === "waited" || result === "running") return "Restarted the daemon with the new settings.";
  if (result === "disabled") return "Stopped the daemon. Auto-start is off, so start it again with: gitpulse start (or npm run serve).";
  return `Stopped the daemon but couldn't start it again (${result}). Run: gitpulse start`;
}

class UsageError extends Error {}

function takeFlag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) throw new UsageError(`${name} needs a value`);
  args.splice(i, 2);
  return v;
}
function takeSwitch(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i === -1) return false;
  args.splice(i, 1);
  return true;
}

const CONFIG_USAGE = `Usage:
  gitpulse config list                 Show every setting, its value and where it comes from
  gitpulse config get <key>            Show one setting
  gitpulse config set <key> <value>    Save a setting (restarts the daemon)
  gitpulse config unset <key>          Go back to the default (restarts the daemon)
  gitpulse config path                 Where the settings file is`;

export async function configCommand(argv: string[], deps: CliDeps = {}): Promise<number> {
  const { dataDir = DATA_DIR, env = userEnvironment(), out = console.log, restart = () => restartDaemon() } = deps;
  const [sub, key, ...rest] = argv;
  const requireKey = () => {
    if (!key) throw new UsageError(CONFIG_USAGE);
    if (!isSettingKey(key)) throw new UsageError(`Unknown setting "${key}". Settings: ${Object.keys(SETTINGS).join(", ")}`);
    return key;
  };
  const shadowWarning = (k: keyof typeof SETTINGS) => {
    const name = SETTINGS[k].env;
    if (env[name] !== undefined && env[name] !== "") out(`Note: the environment variable ${name}=${env[name]} is set and takes precedence over the settings file.`);
  };

  switch (sub) {
    case "list":
    case undefined: {
      out(`Settings file: ${configFile(dataDir)}`);
      for (const s of effectiveSettings(env, dataDir)) {
        const from = s.source === "env" ? `env ${s.env}` : s.source;
        out(`  ${s.key.padEnd(18)} ${formatValue(s.value).padEnd(10)} (${from})  ${s.description}`);
        if (s.shadowedFileValue !== undefined) out(`  ${"".padEnd(18)} settings file has ${formatValue(s.shadowedFileValue)}, hidden by ${s.env}`);
      }
      const secret = env[SECRETS.webhook_secret.env] ? `set by ${SECRETS.webhook_secret.env}` : readSecret("webhook_secret", dataDir) ? "stored in secrets file" : "not set (optional; see: gitpulse webhook setup)";
      out(`  ${"webhook_secret".padEnd(18)} ${secret}`);
      return 0;
    }
    case "get": {
      const k = requireKey();
      const s = effectiveSettings(env, dataDir).find(x => x.key === k)!;
      out(`${formatValue(s.value)} (${s.source === "env" ? `env ${s.env}` : s.source})`);
      return 0;
    }
    case "set": {
      const k = requireKey();
      if (rest.length === 0) throw new UsageError(`Usage: gitpulse config set ${k} <value>`);
      const value = parseSetting(k, rest.join(" "));
      setSetting(k, value, dataDir);
      out(`${k} = ${formatValue(value)}`);
      shadowWarning(k);
      out(await restart());
      return 0;
    }
    case "unset": {
      const k = requireKey();
      const removed = unsetSetting(k, dataDir);
      out(removed ? `${k} reset to the default (${formatValue(SETTINGS[k].default as never)})` : `${k} was not set in the settings file`);
      if (removed) out(await restart());
      return 0;
    }
    case "path":
      out(configFile(dataDir));
      return 0;
    default:
      throw new UsageError(CONFIG_USAGE);
  }
}

const WEBHOOK_USAGE = `Usage:
  gitpulse webhook setup [--rotate]                         Create (or replace) the webhook secret
  gitpulse webhook setup --repo owner/repo --url <https-url>  ...and create the webhook on GitHub with gh
  gitpulse webhook status                                   Is a secret configured, and where from
  gitpulse webhook secret                                   Print the secret (to paste into GitHub)
  gitpulse webhook remove                                   Delete the stored secret`;

/** Create a repository webhook through the GitHub CLI. The secret travels on stdin, never in argv. */
export function createRepoWebhook({ repo, url, secret, gh = defaultGh }: { repo: string; url: string; secret: string; gh?: GhRunner }): { ok: true; id?: number } | { ok: false; error: string } {
  const body = {
    name: "web",
    active: true,
    events: ["issues", "issue_comment"],
    config: { url, content_type: "json", secret, insecure_ssl: "0" }
  };
  const r = gh(["api", "--method", "POST", `repos/${repo}/hooks`, "--input", "-"], JSON.stringify(body));
  if (r.status !== 0) {
    const msg = (r.stderr || r.stdout || "").trim().replaceAll(secret, "***");
    return { ok: false, error: msg || "gh failed (is it installed and logged in?)" };
  }
  try { return { ok: true, id: (JSON.parse(r.stdout) as { id?: number }).id }; } catch { return { ok: true }; }
}

export async function webhookCommand(argv: string[], deps: CliDeps = {}): Promise<number> {
  const { dataDir = DATA_DIR, env = userEnvironment(), out = console.log, restart = () => restartDaemon(), gh = defaultGh } = deps;
  const args = [...argv];
  const sub = args.shift();
  const envName = SECRETS.webhook_secret.env;
  const fromEnv = env[envName];

  switch (sub) {
    case "setup": {
      const rotate = takeSwitch(args, "--rotate");
      const repo = takeFlag(args, "--repo");
      const url = takeFlag(args, "--url");
      if (args.length) throw new UsageError(WEBHOOK_USAGE);
      if ((repo && !url) || (!repo && url)) throw new UsageError("Pass both --repo owner/repo and --url <https-url>, or neither.");
      if (repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new UsageError("--repo must look like owner/repo");
      if (url && !/^https:\/\//i.test(url)) throw new UsageError("--url must be the public https:// address that forwards to this machine (for example a smee.io channel)");
      if (fromEnv) {
        out(`${envName} is set in your environment, and it takes precedence over a stored secret.`);
        out(`Unset it to let GitPulse manage the secret, or keep using it as it is.`);
        return 1;
      }

      let secret = readSecret("webhook_secret", dataDir);
      let changed = false;
      if (!secret || rotate) {
        if (secret && rotate) out("Replacing the webhook secret. Existing GitHub webhooks must be updated with the new one.");
        secret = generateSecret();
        writeSecret("webhook_secret", secret, dataDir);
        changed = true;
        out(`Created a new webhook secret, stored in ${secretsFile(dataDir)}${process.platform === "win32" ? "" : " (readable only by your user)"}.`);
      } else {
        out(`Using the webhook secret already stored in ${secretsFile(dataDir)}. (--rotate replaces it.)`);
      }
      if (changed) out(await restart());

      if (repo && url) {
        const r = createRepoWebhook({ repo, url, secret, gh });
        if (r.ok) {
          out(`Created the webhook on ${repo}${r.id ? ` (id ${r.id})` : ""}: ${url} → issues, issue comments.`);
          out(`Forward ${url} to http://127.0.0.1:${PORT}/webhook (for example: npx smee-client --url ${url} --target http://127.0.0.1:${PORT}/webhook).`);
          return 0;
        }
        out(`Could not create the webhook with gh: ${r.error}`);
        out("Create it by hand instead:");
      } else {
        out("Next, add the webhook on GitHub (repository Settings → Webhooks → Add webhook):");
      }
      out(`  Payload URL:  your public https URL that forwards to http://127.0.0.1:${PORT}/webhook`);
      out("  Content type: application/json");
      out(`  Secret:       ${secret}`);
      out("  Events:       Issues, Issue comments");
      out("Or let GitPulse create it: gitpulse webhook setup --repo owner/repo --url <https-url>");
      return 0;
    }
    case "status":
      if (fromEnv) out(`Webhook secret: set by the ${envName} environment variable.`);
      else if (readSecret("webhook_secret", dataDir)) out(`Webhook secret: stored in ${secretsFile(dataDir)}.`);
      else out("Webhook secret: not set. Webhooks are optional (polling works without them); run gitpulse webhook setup to use them.");
      return 0;
    case "secret": {
      const secret = fromEnv || readSecret("webhook_secret", dataDir);
      if (!secret) { out("No webhook secret yet. Run: gitpulse webhook setup"); return 1; }
      out(secret);
      return 0;
    }
    case "remove": {
      if (!readSecret("webhook_secret", dataDir)) { out("No stored webhook secret."); return 0; }
      writeSecret("webhook_secret", null, dataDir);
      out("Deleted the stored webhook secret. Webhook deliveries will be rejected until you run gitpulse webhook setup again.");
      if (fromEnv) out(`(${envName} is still set in your environment and stays in use.)`);
      out(await restart());
      return 0;
    }
    default:
      throw new UsageError(WEBHOOK_USAGE);
  }
}

export { UsageError };
