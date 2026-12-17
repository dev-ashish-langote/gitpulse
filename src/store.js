// SQLite persistence for GitPulse (v0.2).
// Uses Node's built-in node:sqlite module, so there is no native dependency to build.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { issueKey } from "./common.js";

const SCHEMA_VERSION = 1;
const DEFAULT_SESSION_TTL_HOURS = 12;
const ORPHAN_WINDOW_DAYS = 7;
const MAX_EVENTS = 5000;

const now = () => new Date().toISOString();

export class Store {
  /**
   * @param {string} file SQLite path or ":memory:"
   * @param {{ sessionTtlHours?: number, clock?: () => string }} [opts]
   */
  constructor(file, opts = {}) {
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

  close() { this.db.close(); }

  migrate() {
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
        notified_at TEXT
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
    this.db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
  }

  tx(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try { const r = fn(); this.db.exec("COMMIT"); return r; }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }

  // ---------- watches ----------

  addWatch({ owner, repo, number, url, manual = true }) {
    const key = issueKey(owner, repo, number);
    url ||= `https://github.com/${owner}/${repo}/issues/${number}`;
    this.db.prepare(`INSERT INTO watches(key, owner, repo, number, url, manual, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET manual = MAX(manual, excluded.manual)`)
      .run(key, owner, repo, number, url, manual ? 1 : 0, this.clock());
    return this.getWatch(key);
  }

  getWatch(key) {
    return rowToWatch(this.db.prepare("SELECT * FROM watches WHERE key = ?").get(String(key).toLowerCase()));
  }

  listWatches() {
    const subs = this.db.prepare(`SELECT s.issue_key, s.session_id FROM subscriptions s`).all();
    const bySubs = new Map();
    for (const s of subs) {
      if (!this.isSessionActive(s.session_id)) continue;
      if (!bySubs.has(s.issue_key)) bySubs.set(s.issue_key, []);
      bySubs.get(s.issue_key).push(s.session_id);
    }
    return this.db.prepare("SELECT * FROM watches ORDER BY created_at").all()
      .map(r => ({ ...rowToWatch(r), sessions: bySubs.get(r.key) || [] }));
  }

  /** Watches worth polling: manual ones, plus auto-detected ones that an active session still needs. */
  watchesToPoll() {
    return this.listWatches().filter(w => w.manual || w.sessions.length > 0);
  }

  updateWatch(key, fields) {
    const map = {
      title: "title", state: "state", lastCheckedAt: "last_checked_at", lastError: "last_error",
      issueEtag: "issue_etag", lastIssueUpdated: "last_issue_updated", snapshot: "snapshot",
      commentsEtag: "comments_etag", commentsSince: "comments_since", seenComments: "seen_comments"
    };
    const sets = [], vals = [];
    for (const [k, v] of Object.entries(fields)) {
      if (!map[k]) continue;
      sets.push(`${map[k]} = ?`);
      vals.push(v !== null && typeof v === "object" ? JSON.stringify(v) : (v ?? null));
    }
    if (!sets.length) return 0;
    return Number(this.db.prepare(`UPDATE watches SET ${sets.join(", ")} WHERE key = ?`).run(...vals, key).changes);
  }

  removeWatch(key) {
    key = String(key).toLowerCase();
    return this.tx(() => {
      const n = Number(this.db.prepare("DELETE FROM watches WHERE key = ?").run(key).changes);
      this.db.prepare("DELETE FROM subscriptions WHERE issue_key = ?").run(key);
      return n > 0;
    });
  }

  // ---------- sessions ----------

  isSessionActive(id) {
    const s = this.db.prepare("SELECT last_seen_at, ended_at FROM sessions WHERE id = ?").get(id);
    if (!s || s.ended_at) return false;
    return Date.parse(this.clock()) - Date.parse(s.last_seen_at) <= this.sessionTtlMs;
  }

  upsertSession({ id, cwd, repo, branch, transcriptPath }) {
    if (!id || typeof id !== "string" || id.length > 200) throw new Error("A valid session_id is required.");
    const t = this.clock();
    this.db.prepare(`INSERT INTO sessions(id, cwd, repo, branch, transcript_path, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        cwd = COALESCE(excluded.cwd, cwd), repo = COALESCE(excluded.repo, repo),
        branch = COALESCE(excluded.branch, branch), transcript_path = COALESCE(excluded.transcript_path, transcript_path),
        last_seen_at = excluded.last_seen_at, ended_at = NULL`)
      .run(id, cwd ?? null, repo ?? null, branch ?? null, transcriptPath ?? null, t, t);
    return this.getSession(id);
  }

  touchSession(id) {
    this.db.prepare("UPDATE sessions SET last_seen_at = ?, ended_at = NULL WHERE id = ?").run(this.clock(), id);
  }

  endSession(id) {
    return Number(this.db.prepare("UPDATE sessions SET ended_at = ? WHERE id = ?").run(this.clock(), id).changes) > 0;
  }

  getSession(id) {
    const s = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id);
    if (!s) return null;
    return {
      id: s.id, cwd: s.cwd, repo: s.repo, branch: s.branch, transcriptPath: s.transcript_path,
      createdAt: s.created_at, lastSeenAt: s.last_seen_at, endedAt: s.ended_at,
      active: this.isSessionActive(s.id),
      subscriptions: this.listSubscriptions(s.id),
      pending: this.db.prepare("SELECT COUNT(*) n FROM deliveries WHERE session_id = ? AND acked_at IS NULL").get(s.id).n
    };
  }

  listSessions({ includeInactive = false } = {}) {
    return this.db.prepare("SELECT id FROM sessions ORDER BY last_seen_at DESC").all()
      .map(r => this.getSession(r.id))
      .filter(s => includeInactive || s.active);
  }

  /** Most recently seen active session whose cwd matches (case-insensitive on Windows paths). */
  resolveSession(cwd) {
    const norm = p => path.resolve(p).replace(/[\\/]+$/, "").toLowerCase();
    const target = cwd ? norm(cwd) : null;
    const candidates = this.listSessions().filter(s => !target || (s.cwd && norm(s.cwd) === target));
    return { session: candidates[0] || null, ambiguous: candidates.length > 1 };
  }

  // ---------- subscriptions ----------

  listSubscriptions(sessionId) {
    return this.db.prepare(`SELECT s.issue_key AS key, s.source, s.created_at AS createdAt, w.url, w.title, w.state
      FROM subscriptions s LEFT JOIN watches w ON w.key = s.issue_key
      WHERE s.session_id = ? ORDER BY s.created_at`).all(sessionId).map(r => ({ ...r }));
  }

  /**
   * Assign an issue to a session. Creates the watch if needed and hands the session any
   * "orphan" events for that issue: events nobody has acknowledged and no active session holds.
   * Returns the number of backfilled events.
   */
  subscribe(sessionId, { owner, repo, number, url }, source = "manual") {
    if (!this.getSession(sessionId)) throw new Error(`Unknown session ${sessionId}`);
    return this.tx(() => {
      const watch = this.addWatch({ owner, repo, number, url, manual: source === "manual" });
      const existing = this.db.prepare("SELECT source FROM subscriptions WHERE session_id = ? AND issue_key = ?").get(sessionId, watch.key);
      if (existing) {
        // Explicit assignment wins over automatic detection so a branch switch never drops it.
        if (source === "manual" && existing.source !== "manual") {
          this.db.prepare("UPDATE subscriptions SET source = 'manual' WHERE session_id = ? AND issue_key = ?").run(sessionId, watch.key);
        }
        return { watch, created: false, backfilled: 0 };
      }
      this.db.prepare("INSERT INTO subscriptions(session_id, issue_key, source, created_at) VALUES (?, ?, ?, ?)")
        .run(sessionId, watch.key, source, this.clock());
      const backfilled = this.adoptOrphans(sessionId, watch.key);
      return { watch, created: true, backfilled };
    });
  }

  unsubscribe(sessionId, key) {
    key = String(key).toLowerCase();
    return Number(this.db.prepare("DELETE FROM subscriptions WHERE session_id = ? AND issue_key = ?").run(sessionId, key).changes) > 0;
  }

  /** Drop automatically detected subscriptions of one source that are no longer detected (e.g. branch switch). */
  pruneAutoSubscriptions(sessionId, source, keepKeys) {
    const keep = new Set(keepKeys.map(k => k.toLowerCase()));
    const rows = this.db.prepare("SELECT issue_key FROM subscriptions WHERE session_id = ? AND source = ?").all(sessionId, source);
    let removed = 0;
    for (const r of rows) if (!keep.has(r.issue_key)) removed += this.unsubscribe(sessionId, r.issue_key) ? 1 : 0;
    return removed;
  }

  adoptOrphans(sessionId, key) {
    const since = new Date(Date.parse(this.clock()) - ORPHAN_WINDOW_DAYS * 86400_000).toISOString();
    const candidates = this.db.prepare(`SELECT e.id FROM events e
      WHERE e.issue_key = ? AND e.created_at >= ? AND e.acknowledged_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.event_id = e.id AND d.session_id = ?)`)
      .all(key, since, sessionId);
    let n = 0;
    for (const { id } of candidates) {
      const holders = this.db.prepare("SELECT session_id, acked_at FROM deliveries WHERE event_id = ?").all(id);
      if (holders.some(h => h.acked_at)) continue;               // someone already handled it
      if (holders.some(h => this.isSessionActive(h.session_id))) continue; // an active session still owns it
      this.db.prepare("INSERT OR IGNORE INTO deliveries(session_id, event_id, created_at) VALUES (?, ?, ?)").run(sessionId, id, this.clock());
      n++;
    }
    return n;
  }

  // ---------- events & routing ----------

  /**
   * Store an event and route it to every active session subscribed to its issue.
   * Returns null when the event is a duplicate (same fingerprint).
   */
  recordEvent(event) {
    const key = String(event.issueKey).toLowerCase();
    const createdAt = this.clock();
    const fingerprint = event.fingerprint || `${key}:${event.type}:${event.externalId || createdAt}`;
    return this.tx(() => {
      const id = crypto.randomUUID();
      const r = this.db.prepare(`INSERT OR IGNORE INTO events(id, fingerprint, issue_key, url, type, summary, source, external_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, fingerprint, key, event.url ?? null, event.type, String(event.summary ?? event.type), event.source || "unknown", event.externalId ?? null, createdAt);
      if (Number(r.changes) === 0) return null;
      const recipients = this.db.prepare("SELECT session_id FROM subscriptions WHERE issue_key = ?").all(key)
        .map(s => s.session_id).filter(s => this.isSessionActive(s));
      const ins = this.db.prepare("INSERT OR IGNORE INTO deliveries(session_id, event_id, created_at) VALUES (?, ?, ?)");
      for (const s of recipients) ins.run(s, id, createdAt);
      this.pruneEvents();
      return { ...this.getEvent(id), recipients };
    });
  }

  pruneEvents() {
    this.db.prepare(`DELETE FROM events WHERE id IN (
      SELECT id FROM events ORDER BY created_at DESC LIMIT -1 OFFSET ?)`).run(MAX_EVENTS);
  }

  getEvent(id) { return rowToEvent(this.db.prepare("SELECT * FROM events WHERE id = ?").get(id)); }

  /** Legacy, session-less view: events not acknowledged globally. */
  listEvents({ includeAcknowledged = false, limit = 200 } = {}) {
    return this.db.prepare(`SELECT * FROM events ${includeAcknowledged ? "" : "WHERE acknowledged_at IS NULL"}
      ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(limit).map(rowToEvent);
  }

  /** Legacy global acknowledgement (CLI). Does not touch per-session inboxes. */
  ackGlobal(ids) {
    const t = this.clock();
    if (!ids?.length) return Number(this.db.prepare("UPDATE events SET acknowledged_at = ? WHERE acknowledged_at IS NULL").run(t).changes);
    let n = 0;
    for (const id of ids) n += Number(this.db.prepare("UPDATE events SET acknowledged_at = ? WHERE id = ? AND acknowledged_at IS NULL").run(t, id).changes);
    return n;
  }

  /** A session's unacknowledged events. With onlyUndelivered, those it has not been shown yet. */
  sessionEvents(sessionId, { onlyUndelivered = false, limit = 100 } = {}) {
    return this.db.prepare(`SELECT e.*, d.delivered_at AS d_delivered, d.acked_at AS d_acked FROM deliveries d
      JOIN events e ON e.id = d.event_id
      WHERE d.session_id = ? AND d.acked_at IS NULL ${onlyUndelivered ? "AND d.delivered_at IS NULL" : ""}
      ORDER BY e.created_at ASC, e.rowid ASC LIMIT ?`).all(sessionId, limit)
      .map(r => ({ ...rowToEvent(r), deliveredAt: r.d_delivered }));
  }

  markDelivered(sessionId, ids) {
    const t = this.clock();
    const st = this.db.prepare("UPDATE deliveries SET delivered_at = ? WHERE session_id = ? AND event_id = ? AND delivered_at IS NULL");
    for (const id of ids) st.run(t, sessionId, id);
  }

  /** Acknowledge events for one session only. Other sessions' inboxes are untouched. */
  ackSession(sessionId, ids) {
    const t = this.clock();
    if (!ids?.length) {
      return Number(this.db.prepare("UPDATE deliveries SET acked_at = ?, delivered_at = COALESCE(delivered_at, ?) WHERE session_id = ? AND acked_at IS NULL").run(t, t, sessionId).changes);
    }
    const st = this.db.prepare("UPDATE deliveries SET acked_at = ?, delivered_at = COALESCE(delivered_at, ?) WHERE session_id = ? AND event_id = ? AND acked_at IS NULL");
    let n = 0;
    for (const id of ids) n += Number(st.run(t, t, sessionId, id).changes);
    return n;
  }

  markNotified(ids) {
    const st = this.db.prepare("UPDATE events SET notified_at = ? WHERE id = ?");
    const t = this.clock();
    for (const id of ids) st.run(t, id);
  }

  // ---------- migration from v0.1 JSON ----------

  /** Import ~/.gitpulse/state.json once. Unacknowledged events become orphans for the next subscriber. */
  importJsonState(jsonFile) {
    if (this.db.prepare("SELECT value FROM meta WHERE key = 'json_imported'").get()) return { imported: false };
    if (!fs.existsSync(jsonFile)) return { imported: false };
    const state = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
    let watches = 0, events = 0;
    this.tx(() => {
      for (const w of Object.values(state.watches || {})) {
        if (!w?.owner || !w?.repo || !w?.number) continue;
        const key = issueKey(w.owner, w.repo, w.number);
        this.db.prepare(`INSERT OR IGNORE INTO watches(key, owner, repo, number, url, title, state, manual, created_at,
            last_checked_at, last_error, issue_etag, last_issue_updated)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`)
          .run(key, w.owner, w.repo, Number(w.number), w.url || `https://github.com/${w.owner}/${w.repo}/issues/${w.number}`,
            w.title ?? null, w.state ?? null, w.createdAt || this.clock(), w.lastCheckedAt ?? null, w.lastError ?? null,
            // Drop the ETag so the first v0.2 poll captures a full snapshot to diff against.
            null, w.lastIssueUpdated ?? null);
        watches++;
      }
      for (const e of state.events || []) {
        if (!e?.issueKey || !e?.type) continue;
        const r = this.db.prepare(`INSERT OR IGNORE INTO events(id, fingerprint, issue_key, url, type, summary, source, external_id, created_at, acknowledged_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(e.id || crypto.randomUUID(), e.fingerprint || `${e.issueKey}:${e.type}:${e.externalId || e.createdAt}`,
            String(e.issueKey).toLowerCase(), e.url ?? null, e.type, String(e.summary ?? e.type), e.source || "import",
            e.externalId ?? null, e.createdAt || this.clock(), e.acknowledged ? this.clock() : null);
        events += Number(r.changes);
      }
      this.db.prepare("INSERT INTO meta(key, value) VALUES ('json_imported', ?)").run(this.clock());
    });
    fs.renameSync(jsonFile, `${jsonFile}.migrated`);
    return { imported: true, watches, events };
  }
}

function rowToWatch(r) {
  if (!r) return null;
  let seen = {};
  try { seen = JSON.parse(r.seen_comments || "{}"); } catch { /* ignore */ }
  let snapshot = null;
  try { snapshot = r.snapshot ? JSON.parse(r.snapshot) : null; } catch { /* ignore */ }
  return {
    key: r.key, owner: r.owner, repo: r.repo, number: r.number, url: r.url,
    title: r.title, state: r.state, manual: !!r.manual, createdAt: r.created_at,
    lastCheckedAt: r.last_checked_at, lastError: r.last_error,
    issueEtag: r.issue_etag, lastIssueUpdated: r.last_issue_updated, snapshot,
    commentsEtag: r.comments_etag, commentsSince: r.comments_since, seenComments: seen
  };
}

function rowToEvent(r) {
  if (!r) return null;
  return {
    id: r.id, fingerprint: r.fingerprint, issueKey: r.issue_key, url: r.url, type: r.type,
    summary: r.summary, source: r.source, externalId: r.external_id, createdAt: r.created_at,
    acknowledged: !!r.acknowledged_at, acknowledgedAt: r.acknowledged_at
  };
}
