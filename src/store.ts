// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
// SQLite persistence for GitPulse (v0.2).
// Uses Node's built-in node:sqlite module, so there is no native dependency to build.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { issueKey } from "./common.ts";
import type {
  GitPulseEvent, IssueRef, IssueSnapshot, NewEvent, RoutedEvent, Session, SessionEvent,
  Subscription, SubscriptionSource, Watch, WatchUpdate, WatchWithSessions
} from "./types.ts";

const SCHEMA_VERSION = 1;
const DEFAULT_SESSION_TTL_HOURS = 12;
const ORPHAN_WINDOW_DAYS = 7;
const MAX_EVENTS = 5000;

const now = () => new Date().toISOString();

// ---------- row shapes as stored in SQLite ----------

interface WatchRow {
  key: string; owner: string; repo: string; number: number; url: string;
  title: string | null; state: string | null; manual: number; created_at: string;
  last_checked_at: string | null; last_error: string | null;
  issue_etag: string | null; last_issue_updated: string | null; snapshot: string | null;
  comments_etag: string | null; comments_since: string | null; seen_comments: string;
}
interface EventRow {
  id: string; fingerprint: string; issue_key: string; url: string | null; type: string; summary: string;
  source: string; external_id: string | null; created_at: string; acknowledged_at: string | null; notified_at: string | null;
  actor: string | null; association: string | null;
}
interface SessionRow {
  id: string; cwd: string | null; repo: string | null; branch: string | null; transcript_path: string | null;
  created_at: string; last_seen_at: string; ended_at: string | null;
}

/** v0.1 state.json shape (only what the import reads). */
interface LegacyState {
  watches?: Record<string, { owner?: string; repo?: string; number?: number; url?: string; title?: string; state?: string;
    createdAt?: string; lastCheckedAt?: string; lastError?: string; lastIssueUpdated?: string } | null>;
  events?: Array<{ id?: string; fingerprint?: string; issueKey?: string; url?: string; type?: string; summary?: string;
    source?: string; externalId?: string; createdAt?: string; acknowledged?: boolean } | null>;
}

export interface StoreOptions {
  sessionTtlHours?: number;
  clock?: () => string;
}

export interface SubscribeResult {
  watch: Watch;
  created: boolean;
  backfilled: number;
}

/** SQL parameters; undefined is stored as NULL. */
type Param = SQLInputValue | undefined;

export class Store {
  readonly file: string;
  readonly db: DatabaseSync;
  private readonly clock: () => string;
  private readonly sessionTtlMs: number;

  /** @param file SQLite path or ":memory:" */
  constructor(file: string, opts: StoreOptions = {}) {
    if (file !== ":memory:") {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    }
    this.file = file;
    this.db = new DatabaseSync(file);
    this.clock = opts.clock || now;
    this.sessionTtlMs = (opts.sessionTtlHours ?? Number(process.env.GITPULSE_SESSION_TTL_HOURS || DEFAULT_SESSION_TTL_HOURS)) * 3600_000;
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    this.migrate();
    if (file !== ":memory:") {
      try { fs.chmodSync(file, 0o600); } catch { /* not supported on every platform */ }
    }
  }

  close(): void { this.db.close(); }

  // ---------- query helpers ----------

  private params(values: Param[]): SQLInputValue[] {
    return values.map(v => (v === undefined ? null : v));
  }
  private one<T>(sql: string, ...values: Param[]): T | undefined {
    return this.db.prepare(sql).get(...this.params(values)) as T | undefined;
  }
  private many<T>(sql: string, ...values: Param[]): T[] {
    return this.db.prepare(sql).all(...this.params(values)) as T[];
  }
  /** Runs a statement and returns the number of changed rows. */
  private run(sql: string, ...values: Param[]): number {
    return Number(this.db.prepare(sql).run(...this.params(values)).changes);
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS watches (
        key TEXT PRIMARY KEY,
        owner TEXT NOT NULL, repo TEXT NOT NULL, number INTEGER NOT NULL, url TEXT NOT NULL,
        title TEXT, state TEXT,
        manual INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        last_checked_at TEXT, last_error TEXT,
        issue_etag TEXT, last_issue_updated TEXT, snapshot TEXT,
        comments_etag TEXT, comments_since TEXT, seen_comments TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL UNIQUE,
        issue_key TEXT NOT NULL,
        url TEXT, type TEXT NOT NULL, summary TEXT NOT NULL, source TEXT NOT NULL,
        external_id TEXT,
        created_at TEXT NOT NULL,
        acknowledged_at TEXT,
        notified_at TEXT,
        actor TEXT,
        association TEXT
      );
      CREATE INDEX IF NOT EXISTS events_issue ON events(issue_key, created_at);
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        cwd TEXT, repo TEXT, branch TEXT, transcript_path TEXT,
        created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, ended_at TEXT
      );
      CREATE TABLE IF NOT EXISTS subscriptions (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        issue_key TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, issue_key)
      );
      CREATE INDEX IF NOT EXISTS subscriptions_issue ON subscriptions(issue_key);
      CREATE TABLE IF NOT EXISTS deliveries (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        acked_at TEXT,
        PRIMARY KEY (session_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS deliveries_event ON deliveries(event_id);
    `);
    // v0.2 databases predate the actor columns.
    const cols = new Set(this.many<{ name: string }>("PRAGMA table_info(events)").map(c => c.name));
    if (!cols.has("actor")) this.db.exec("ALTER TABLE events ADD COLUMN actor TEXT");
    if (!cols.has("association")) this.db.exec("ALTER TABLE events ADD COLUMN association TEXT");
    this.run("INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', ?)", String(SCHEMA_VERSION));
  }

  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const r = fn(); this.db.exec("COMMIT"); return r; }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }

  // ---------- watches ----------

  addWatch({ owner, repo, number, url, manual = true }: IssueRef & { manual?: boolean }): Watch {
    const key = issueKey(owner, repo, number);
    url ||= `https://github.com/${owner}/${repo}/issues/${number}`;
    this.run(`INSERT INTO watches(key, owner, repo, number, url, manual, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET manual = MAX(manual, excluded.manual)`,
      key, owner, repo, number, url, manual ? 1 : 0, this.clock());
    return this.getWatch(key)!;
  }

  getWatch(key: string): Watch | null {
    return rowToWatch(this.one<WatchRow>("SELECT * FROM watches WHERE key = ?", String(key).toLowerCase()));
  }

  listWatches(): WatchWithSessions[] {
    const bySubs = new Map<string, string[]>();
    for (const s of this.many<{ issue_key: string; session_id: string }>("SELECT issue_key, session_id FROM subscriptions")) {
      if (!this.isSessionActive(s.session_id)) continue;
      bySubs.set(s.issue_key, [...(bySubs.get(s.issue_key) ?? []), s.session_id]);
    }
    return this.many<WatchRow>("SELECT * FROM watches ORDER BY created_at")
      .map(r => ({ ...rowToWatch(r)!, sessions: bySubs.get(r.key) ?? [] }));
  }

  /** Watches worth polling: manual ones, plus auto-detected ones that an active session still needs. */
  watchesToPoll(): WatchWithSessions[] {
    return this.listWatches().filter(w => w.manual || w.sessions.length > 0);
  }

  updateWatch(key: string, fields: WatchUpdate): number {
    const columns: Record<keyof WatchUpdate, string> = {
      title: "title", state: "state", lastCheckedAt: "last_checked_at", lastError: "last_error",
      issueEtag: "issue_etag", lastIssueUpdated: "last_issue_updated", snapshot: "snapshot",
      commentsEtag: "comments_etag", commentsSince: "comments_since", seenComments: "seen_comments"
    };
    const sets: string[] = [], vals: Param[] = [];
    for (const [k, v] of Object.entries(fields) as Array<[keyof WatchUpdate, WatchUpdate[keyof WatchUpdate]]>) {
      const column = columns[k];
      if (!column) continue;
      sets.push(`${column} = ?`);
      vals.push(v !== null && typeof v === "object" ? JSON.stringify(v) : (v ?? null));
    }
    if (!sets.length) return 0;
    return this.run(`UPDATE watches SET ${sets.join(", ")} WHERE key = ?`, ...vals, key);
  }

  removeWatch(key: string): boolean {
    key = String(key).toLowerCase();
    return this.tx(() => {
      const n = this.run("DELETE FROM watches WHERE key = ?", key);
      this.run("DELETE FROM subscriptions WHERE issue_key = ?", key);
      return n > 0;
    });
  }

  // ---------- sessions ----------

  isSessionActive(id: string): boolean {
    const s = this.one<Pick<SessionRow, "last_seen_at" | "ended_at">>("SELECT last_seen_at, ended_at FROM sessions WHERE id = ?", id);
    if (!s || s.ended_at) return false;
    return Date.parse(this.clock()) - Date.parse(s.last_seen_at) <= this.sessionTtlMs;
  }

  upsertSession({ id, cwd, repo, branch, transcriptPath }: { id: string; cwd?: string | null; repo?: string | null; branch?: string | null; transcriptPath?: string | null }): Session {
    if (!id || typeof id !== "string" || id.length > 200) throw new Error("A valid session_id is required.");
    const t = this.clock();
    this.run(`INSERT INTO sessions(id, cwd, repo, branch, transcript_path, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        cwd = COALESCE(excluded.cwd, cwd), repo = COALESCE(excluded.repo, repo),
        branch = COALESCE(excluded.branch, branch), transcript_path = COALESCE(excluded.transcript_path, transcript_path),
        last_seen_at = excluded.last_seen_at, ended_at = NULL`,
      id, cwd, repo, branch, transcriptPath, t, t);
    return this.getSession(id)!;
  }

  touchSession(id: string): void {
    this.run("UPDATE sessions SET last_seen_at = ?, ended_at = NULL WHERE id = ?", this.clock(), id);
  }

  endSession(id: string): boolean {
    return this.run("UPDATE sessions SET ended_at = ? WHERE id = ?", this.clock(), id) > 0;
  }

  getSession(id: string): Session | null {
    const s = this.one<SessionRow>("SELECT * FROM sessions WHERE id = ?", id);
    if (!s) return null;
    return {
      id: s.id, cwd: s.cwd, repo: s.repo, branch: s.branch, transcriptPath: s.transcript_path,
      createdAt: s.created_at, lastSeenAt: s.last_seen_at, endedAt: s.ended_at,
      active: this.isSessionActive(s.id),
      subscriptions: this.listSubscriptions(s.id),
      pending: this.one<{ n: number }>("SELECT COUNT(*) n FROM deliveries WHERE session_id = ? AND acked_at IS NULL", s.id)?.n ?? 0
    };
  }

  listSessions({ includeInactive = false }: { includeInactive?: boolean } = {}): Session[] {
    return this.many<{ id: string }>("SELECT id FROM sessions ORDER BY last_seen_at DESC")
      .map(r => this.getSession(r.id)!)
      .filter(s => includeInactive || s.active);
  }

  /** Most recently seen active session whose cwd matches (case-insensitive, for Windows paths). */
  resolveSession(cwd: string | null | undefined): { session: Session | null; ambiguous: boolean } {
    const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, "").toLowerCase();
    const target = cwd ? norm(cwd) : null;
    const candidates = this.listSessions().filter(s => !target || (s.cwd && norm(s.cwd) === target));
    return { session: candidates[0] ?? null, ambiguous: candidates.length > 1 };
  }

  // ---------- subscriptions ----------

  listSubscriptions(sessionId: string): Subscription[] {
    return this.many<Subscription>(`SELECT s.issue_key AS key, s.source, s.created_at AS createdAt, w.url, w.title, w.state
      FROM subscriptions s LEFT JOIN watches w ON w.key = s.issue_key
      WHERE s.session_id = ? ORDER BY s.created_at`, sessionId).map(r => ({ ...r }));
  }

  /**
   * Assign an issue to a session. Creates the watch if needed and hands the session any
   * "orphan" events for that issue: events nobody has acknowledged and no active session holds.
   */
  subscribe(sessionId: string, { owner, repo, number, url }: IssueRef, source: SubscriptionSource = "manual"): SubscribeResult {
    if (!this.getSession(sessionId)) throw new Error(`Unknown session ${sessionId}`);
    return this.tx(() => {
      const watch = this.addWatch({ owner, repo, number, url, manual: source === "manual" });
      const existing = this.one<{ source: SubscriptionSource }>("SELECT source FROM subscriptions WHERE session_id = ? AND issue_key = ?", sessionId, watch.key);
      if (existing) {
        // Explicit assignment wins over automatic detection so a branch switch never drops it.
        if (source === "manual" && existing.source !== "manual") {
          this.run("UPDATE subscriptions SET source = 'manual' WHERE session_id = ? AND issue_key = ?", sessionId, watch.key);
        }
        return { watch, created: false, backfilled: 0 };
      }
      this.run("INSERT INTO subscriptions(session_id, issue_key, source, created_at) VALUES (?, ?, ?, ?)", sessionId, watch.key, source, this.clock());
      return { watch, created: true, backfilled: this.adoptOrphans(sessionId, watch.key) };
    });
  }

  unsubscribe(sessionId: string, key: string): boolean {
    return this.run("DELETE FROM subscriptions WHERE session_id = ? AND issue_key = ?", sessionId, String(key).toLowerCase()) > 0;
  }

  /** Drop automatically detected subscriptions of one source that are no longer detected (e.g. branch switch). */
  pruneAutoSubscriptions(sessionId: string, source: SubscriptionSource, keepKeys: string[]): number {
    const keep = new Set(keepKeys.map(k => k.toLowerCase()));
    let removed = 0;
    for (const r of this.many<{ issue_key: string }>("SELECT issue_key FROM subscriptions WHERE session_id = ? AND source = ?", sessionId, source)) {
      if (!keep.has(r.issue_key) && this.unsubscribe(sessionId, r.issue_key)) removed++;
    }
    return removed;
  }

  private adoptOrphans(sessionId: string, key: string): number {
    const since = new Date(Date.parse(this.clock()) - ORPHAN_WINDOW_DAYS * 86400_000).toISOString();
    const candidates = this.many<{ id: string }>(`SELECT e.id FROM events e
      WHERE e.issue_key = ? AND e.created_at >= ? AND e.acknowledged_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.event_id = e.id AND d.session_id = ?)`,
      key, since, sessionId);
    let n = 0;
    for (const { id } of candidates) {
      const holders = this.many<{ session_id: string; acked_at: string | null }>("SELECT session_id, acked_at FROM deliveries WHERE event_id = ?", id);
      if (holders.some(h => h.acked_at)) continue;                         // someone already handled it
      if (holders.some(h => this.isSessionActive(h.session_id))) continue; // an active session still owns it
      this.run("INSERT OR IGNORE INTO deliveries(session_id, event_id, created_at) VALUES (?, ?, ?)", sessionId, id, this.clock());
      n++;
    }
    return n;
  }

  // ---------- events & routing ----------

  /**
   * Store an event and route it to every active session subscribed to its issue.
   * Returns null when the event is a duplicate (same fingerprint).
   */
  recordEvent(event: NewEvent): RoutedEvent | null {
    const key = String(event.issueKey).toLowerCase();
    const createdAt = this.clock();
    const fingerprint = event.fingerprint || `${key}:${event.type}:${event.externalId || createdAt}`;
    return this.tx(() => {
      const id = crypto.randomUUID();
      const inserted = this.run(`INSERT OR IGNORE INTO events(id, fingerprint, issue_key, url, type, summary, source, external_id, created_at, actor, association)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, fingerprint, key, event.url, event.type, String(event.summary ?? event.type), event.source || "unknown", event.externalId, createdAt,
        event.actor || null, event.association ? event.association.toUpperCase() : null);
      if (!inserted) return null;
      const recipients = this.many<{ session_id: string }>("SELECT session_id FROM subscriptions WHERE issue_key = ?", key)
        .map(s => s.session_id).filter(s => this.isSessionActive(s));
      for (const s of recipients) {
        this.run("INSERT OR IGNORE INTO deliveries(session_id, event_id, created_at) VALUES (?, ?, ?)", s, id, createdAt);
      }
      this.pruneEvents();
      return { ...this.getEvent(id)!, recipients };
    });
  }

  private pruneEvents(): void {
    this.run(`DELETE FROM events WHERE id IN (
      SELECT id FROM events ORDER BY created_at DESC LIMIT -1 OFFSET ?)`, MAX_EVENTS);
  }

  getEvent(id: string): GitPulseEvent | null {
    return rowToEvent(this.one<EventRow>("SELECT * FROM events WHERE id = ?", id));
  }

  /** Legacy, session-less view: events not acknowledged globally. */
  listEvents({ includeAcknowledged = false, limit = 200 }: { includeAcknowledged?: boolean; limit?: number } = {}): GitPulseEvent[] {
    return this.many<EventRow>(`SELECT * FROM events ${includeAcknowledged ? "" : "WHERE acknowledged_at IS NULL"}
      ORDER BY created_at DESC, rowid DESC LIMIT ?`, limit).map(r => rowToEvent(r)!);
  }

  /** Legacy global acknowledgement (CLI). Does not touch per-session inboxes. */
  ackGlobal(ids?: string[]): number {
    const t = this.clock();
    if (!ids?.length) return this.run("UPDATE events SET acknowledged_at = ? WHERE acknowledged_at IS NULL", t);
    return ids.reduce((n, id) => n + this.run("UPDATE events SET acknowledged_at = ? WHERE id = ? AND acknowledged_at IS NULL", t, id), 0);
  }

  /** A session's unacknowledged events. With onlyUndelivered, those it has not been shown yet. */
  sessionEvents(sessionId: string, { onlyUndelivered = false, limit = 100 }: { onlyUndelivered?: boolean; limit?: number } = {}): SessionEvent[] {
    return this.many<EventRow & { d_delivered: string | null }>(`SELECT e.*, d.delivered_at AS d_delivered FROM deliveries d
      JOIN events e ON e.id = d.event_id
      WHERE d.session_id = ? AND d.acked_at IS NULL ${onlyUndelivered ? "AND d.delivered_at IS NULL" : ""}
      ORDER BY e.created_at ASC, e.rowid ASC LIMIT ?`, sessionId, limit)
      .map(r => ({ ...rowToEvent(r)!, deliveredAt: r.d_delivered }));
  }

  markDelivered(sessionId: string, ids: string[]): void {
    const t = this.clock();
    for (const id of ids) this.run("UPDATE deliveries SET delivered_at = ? WHERE session_id = ? AND event_id = ? AND delivered_at IS NULL", t, sessionId, id);
  }

  /** Acknowledge events for one session only. Other sessions' inboxes are untouched. */
  ackSession(sessionId: string, ids?: string[]): number {
    const t = this.clock();
    if (!ids?.length) {
      return this.run("UPDATE deliveries SET acked_at = ?, delivered_at = COALESCE(delivered_at, ?) WHERE session_id = ? AND acked_at IS NULL", t, t, sessionId);
    }
    return ids.reduce((n, id) => n + this.run(
      "UPDATE deliveries SET acked_at = ?, delivered_at = COALESCE(delivered_at, ?) WHERE session_id = ? AND event_id = ? AND acked_at IS NULL",
      t, t, sessionId, id), 0);
  }

  markNotified(ids: string[]): void {
    const t = this.clock();
    for (const id of ids) this.run("UPDATE events SET notified_at = ? WHERE id = ?", t, id);
  }

  // ---------- migration from v0.1 JSON ----------

  /** Import ~/.gitpulse/state.json once. Unacknowledged events become orphans for the next subscriber. */
  importJsonState(jsonFile: string): { imported: false } | { imported: true; watches: number; events: number } {
    if (this.one("SELECT value FROM meta WHERE key = 'json_imported'")) return { imported: false };
    if (!fs.existsSync(jsonFile)) return { imported: false };
    const state = JSON.parse(fs.readFileSync(jsonFile, "utf8")) as LegacyState;
    let watches = 0, events = 0;
    this.tx(() => {
      for (const w of Object.values(state.watches || {})) {
        if (!w?.owner || !w.repo || !w.number) continue;
        const key = issueKey(w.owner, w.repo, w.number);
        this.run(`INSERT OR IGNORE INTO watches(key, owner, repo, number, url, title, state, manual, created_at,
            last_checked_at, last_error, issue_etag, last_issue_updated)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
          key, w.owner, w.repo, Number(w.number), w.url || `https://github.com/${w.owner}/${w.repo}/issues/${w.number}`,
          w.title, w.state, w.createdAt || this.clock(), w.lastCheckedAt, w.lastError,
          // Drop the ETag so the first v0.2 poll captures a full snapshot to diff against.
          null, w.lastIssueUpdated);
        watches++;
      }
      for (const e of state.events || []) {
        if (!e?.issueKey || !e.type) continue;
        events += this.run(`INSERT OR IGNORE INTO events(id, fingerprint, issue_key, url, type, summary, source, external_id, created_at, acknowledged_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          e.id || crypto.randomUUID(), e.fingerprint || `${e.issueKey}:${e.type}:${e.externalId || e.createdAt}`,
          String(e.issueKey).toLowerCase(), e.url, e.type, String(e.summary ?? e.type), e.source || "import",
          e.externalId, e.createdAt || this.clock(), e.acknowledged ? this.clock() : null);
      }
      this.run("INSERT INTO meta(key, value) VALUES ('json_imported', ?)", this.clock());
    });
    fs.renameSync(jsonFile, `${jsonFile}.migrated`);
    return { imported: true, watches, events };
  }
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try { return JSON.parse(text) as T; } catch { return fallback; }
}

function rowToWatch(r: WatchRow | undefined): Watch | null {
  if (!r) return null;
  return {
    key: r.key, owner: r.owner, repo: r.repo, number: r.number, url: r.url,
    title: r.title, state: r.state, manual: !!r.manual, createdAt: r.created_at,
    lastCheckedAt: r.last_checked_at, lastError: r.last_error,
    issueEtag: r.issue_etag, lastIssueUpdated: r.last_issue_updated,
    snapshot: parseJson<IssueSnapshot | null>(r.snapshot, null),
    commentsEtag: r.comments_etag, commentsSince: r.comments_since,
    seenComments: parseJson<Record<string, string>>(r.seen_comments, {})
  };
}

function rowToEvent(r: EventRow | undefined): GitPulseEvent | null {
  if (!r) return null;
  return {
    id: r.id, fingerprint: r.fingerprint, issueKey: r.issue_key, url: r.url, type: r.type,
    summary: r.summary, source: r.source, externalId: r.external_id, actor: r.actor ?? null, association: r.association ?? null, createdAt: r.created_at,
    acknowledged: !!r.acknowledged_at, acknowledgedAt: r.acknowledged_at
  };
}
