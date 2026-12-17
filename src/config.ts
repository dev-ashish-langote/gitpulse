// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
// User settings (~/.gitpulse/config.json) and secrets (~/.gitpulse/secrets.json).
//
// Precedence: environment variable > settings file > built-in default. Entry points call
// applySettings() once at startup; it copies file values into process.env only where the
// variable is not already set, so the rest of GitPulse keeps reading process.env.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./common.ts";

type Kind = "boolean" | "integer" | "number" | "list" | "choice";

interface SettingSpec {
  env: string;
  kind: Kind;
  default: boolean | number | string | string[];
  min?: number;
  choices?: readonly string[];
  description: string;
}

/** Settings a user can change with `gitpulse config set`. */
export const SETTINGS = {
  poll_seconds: { env: "GITPULSE_POLL_SECONDS", kind: "integer", default: 60, min: 30, description: "How often to poll GitHub, in seconds (minimum 30)" },
  notify: { env: "GITPULSE_NOTIFY", kind: "boolean", default: true, description: "Show desktop notifications" },
  auto_detect: { env: "GITPULSE_AUTO_DETECT", kind: "boolean", default: true, description: "Detect issues from branch names, commits and prompts" },
  wake: { env: "GITPULSE_WAKE", kind: "choice", choices: ["trusted", "all", "off"], default: "trusted", description: "Start Claude on new activity while a session is idle: trusted (people with write access), all, or off" },
  stop_hook: { env: "GITPULSE_STOP_HOOK", kind: "boolean", default: true, description: "Keep Claude working once when news arrives as it stops" },
  autostart: { env: "GITPULSE_AUTOSTART", kind: "boolean", default: true, description: "Start the daemon automatically from Claude Code" },
  use_gh: { env: "GITPULSE_USE_GH", kind: "boolean", default: true, description: "Use the GitHub CLI login when GITHUB_TOKEN is not set" },
  session_ttl_hours: { env: "GITPULSE_SESSION_TTL_HOURS", kind: "number", default: 12, min: 0.1, description: "Hours without activity before a session counts as gone" },
  allowed_hosts: { env: "GITPULSE_ALLOWED_HOSTS", kind: "list", default: [], description: "Extra Host names the local API accepts (comma-separated)" }
} as const satisfies Record<string, SettingSpec>;

export type SettingKey = keyof typeof SETTINGS;
export type SettingValue = boolean | number | string | string[];

/** Secrets are kept apart from settings: never listed, only applied inside the daemon. */
export const SECRETS = {
  webhook_secret: { env: "GITPULSE_WEBHOOK_SECRET", description: "HMAC secret for GitHub webhook deliveries" }
} as const;
export type SecretKey = keyof typeof SECRETS;

export const isSettingKey = (k: string): k is SettingKey => Object.hasOwn(SETTINGS, k);

export const configFile = (dataDir = DATA_DIR) => path.join(dataDir, "config.json");
export const secretsFile = (dataDir = DATA_DIR) => path.join(dataDir, "secrets.json");

// ---------- parsing and validation ----------

const TRUE = new Set(["true", "1", "yes", "on"]);
const FALSE = new Set(["false", "0", "no", "off"]);

/** Turn user input (CLI argument) into a typed value, or throw with a helpful message. */
export function parseSetting(key: SettingKey, raw: string): SettingValue {
  const spec: SettingSpec = SETTINGS[key];
  const s = raw.trim();
  switch (spec.kind) {
    case "boolean":
      if (TRUE.has(s.toLowerCase())) return true;
      if (FALSE.has(s.toLowerCase())) return false;
      throw new Error(`${key} must be true or false`);
    case "integer":
    case "number": {
      const n = Number(s);
      if (!s || !Number.isFinite(n) || (spec.kind === "integer" && !Number.isInteger(n))) throw new Error(`${key} must be a${spec.kind === "integer" ? " whole" : ""} number`);
      if (spec.min !== undefined && n < spec.min) throw new Error(`${key} must be at least ${spec.min}`);
      return n;
    }
    case "list":
      return s.split(",").map(x => x.trim()).filter(Boolean);
    case "choice": {
      const v = s.toLowerCase();
      if (!spec.choices?.includes(v)) throw new Error(`${key} must be one of: ${spec.choices?.join(", ")}`);
      return v;
    }
  }
}

/** Is a value read from the file valid for this setting? (The file may have been edited by hand.) */
function validStored(key: SettingKey, v: unknown): v is SettingValue {
  const spec: SettingSpec = SETTINGS[key];
  if (spec.kind === "boolean") return typeof v === "boolean";
  if (spec.kind === "list") return Array.isArray(v) && v.every(x => typeof x === "string");
  if (spec.kind === "choice") return typeof v === "string" && !!spec.choices?.includes(v);
  if (typeof v !== "number" || !Number.isFinite(v)) return false;
  if (spec.kind === "integer" && !Number.isInteger(v)) return false;
  return spec.min === undefined || v >= spec.min;
}

/** The environment-variable form GitPulse's code reads. Booleans use "1"/"0". */
export function toEnv(key: SettingKey, v: SettingValue): string {
  if (typeof v === "boolean") return v ? "1" : "0";
  if (Array.isArray(v)) return v.join(",");
  return String(v);
}

export function formatValue(v: SettingValue): string {
  return Array.isArray(v) ? (v.length ? v.join(",") : "(none)") : String(v);
}

// ---------- files ----------

export class SettingsFileError extends Error {}

function readJsonObject(file: string): Record<string, unknown> {
  let raw: string;
  try { raw = fs.readFileSync(file, "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new SettingsFileError(`${file} is not valid JSON. Fix it or delete it.`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SettingsFileError(`${file} must contain a JSON object. Fix it or delete it.`);
  return parsed as Record<string, unknown>;
}

/** Write atomically with owner-only permissions. */
function writeJsonPrivate(file: string, value: object): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* not supported on every platform */ }
}

/** Valid settings stored in the file. Unknown keys and invalid values are reported, not applied. */
export function readSettings(dataDir = DATA_DIR): { values: Partial<Record<SettingKey, SettingValue>>; problems: string[] } {
  const obj = readJsonObject(configFile(dataDir));
  const values: Partial<Record<SettingKey, SettingValue>> = {};
  const problems: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (!isSettingKey(k)) { problems.push(`unknown setting "${k}"`); continue; }
    if (!validStored(k, v)) { problems.push(`invalid value for ${k}: ${JSON.stringify(v)}`); continue; }
    values[k] = v;
  }
  return { values, problems };
}

export function setSetting(key: SettingKey, value: SettingValue, dataDir = DATA_DIR): void {
  const obj = readJsonObject(configFile(dataDir));
  obj[key] = value;
  writeJsonPrivate(configFile(dataDir), obj);
}

export function unsetSetting(key: SettingKey, dataDir = DATA_DIR): boolean {
  const obj = readJsonObject(configFile(dataDir));
  if (!Object.hasOwn(obj, key)) return false;
  delete obj[key];
  writeJsonPrivate(configFile(dataDir), obj);
  return true;
}

export function readSecret(key: SecretKey, dataDir = DATA_DIR): string | null {
  const v = readJsonObject(secretsFile(dataDir))[key];
  return typeof v === "string" && v ? v : null;
}

export function writeSecret(key: SecretKey, value: string | null, dataDir = DATA_DIR): void {
  const obj = readJsonObject(secretsFile(dataDir));
  if (value === null) delete obj[key];
  else obj[key] = value;
  writeJsonPrivate(secretsFile(dataDir), obj);
}

/** A new webhook secret: 256 random bits, hex encoded. */
export const generateSecret = () => crypto.randomBytes(32).toString("hex");

// ---------- effective values ----------

export type Source = "env" | "file" | "default";

export interface EffectiveSetting {
  key: SettingKey;
  value: SettingValue;
  source: Source;
  env: string;
  description: string;
  /** Set when an environment variable hides a different value in the file. */
  shadowedFileValue?: SettingValue;
}

function fromEnv(key: SettingKey, raw: string): SettingValue {
  try { return parseSetting(key, raw); } catch { return SETTINGS[key].default as SettingValue; }
}

/** What each setting is right now, and where that value comes from. */
export function effectiveSettings(env: Record<string, string | undefined> = userEnvironment(), dataDir = DATA_DIR): EffectiveSetting[] {
  const { values } = readSettings(dataDir);
  return (Object.keys(SETTINGS) as SettingKey[]).map(key => {
    const spec: SettingSpec = SETTINGS[key];
    const base = { key, env: spec.env, description: spec.description };
    const fileValue = values[key];
    const raw = env[spec.env];
    if (raw !== undefined && raw !== "") {
      const value = fromEnv(key, raw);
      return { ...base, value, source: "env" as const, ...(fileValue !== undefined ? { shadowedFileValue: fileValue } : {}) };
    }
    if (fileValue !== undefined) return { ...base, value: fileValue, source: "file" as const };
    return { ...base, value: spec.default as SettingValue, source: "default" as const };
  });
}

// ---------- applying to the process ----------

/** The environment as the user gave it, before settings were applied (see userEnvironment). */
let originalEnv: Record<string, string | undefined> | null = null;

export interface ApplyResult {
  applied: string[];
  problems: string[];
}

/**
 * Copy settings (and, with includeSecrets, secrets) from the files into process.env where
 * the variable is not already set. Never throws: a broken file is reported in `problems`.
 * Secrets are only applied in the daemon; hooks and the MCP server never load them.
 */
export function applySettings({ includeSecrets = false, dataDir = DATA_DIR, env = process.env }: { includeSecrets?: boolean; dataDir?: string; env?: Record<string, string | undefined> } = {}): ApplyResult {
  if (env === process.env && !originalEnv) originalEnv = { ...process.env };
  const applied: string[] = [];
  const problems: string[] = [];
  try {
    const { values, problems: p } = readSettings(dataDir);
    problems.push(...p.map(x => `${configFile(dataDir)}: ${x}`));
    for (const [k, v] of Object.entries(values) as Array<[SettingKey, SettingValue]>) {
      const name = SETTINGS[k].env;
      if (env[name] === undefined || env[name] === "") { env[name] = toEnv(k, v); applied.push(name); }
    }
  } catch (e) { problems.push(e instanceof Error ? e.message : String(e)); }
  if (includeSecrets) {
    try {
      for (const k of Object.keys(SECRETS) as SecretKey[]) {
        const name = SECRETS[k].env;
        const v = readSecret(k, dataDir);
        if (v && !env[name]) { env[name] = v; applied.push(name); }
      }
    } catch (e) { problems.push(e instanceof Error ? e.message : String(e)); }
  }
  return { applied, problems };
}

/**
 * The environment without values that applySettings copied in. A daemon started from a hook
 * gets this, so it reads the settings file itself and file values never pose as env overrides.
 */
export function userEnvironment(): Record<string, string | undefined> {
  return originalEnv ?? process.env;
}
