import { waitUntil } from "cloudflare:workers";
import type { Env } from "../env";
import { database, type Database, type Statement } from "./client";

/**
 * The operator's record of who uses the service: one row per linked account, a
 * short event log, and daily tool-call counts. Never Garmin tokens or health data.
 *
 * Every write here follows three rules:
 *  - No database configured: do nothing. A failing database: log it and carry
 *    on. Tracking is never the reason a user's request fails.
 *  - Events and counts are only written for a user who has a `users` row, and
 *    only a linked Garmin account gets one. A write that arrives after
 *    "Disconnect and delete" (a tool call that was still running, say)
 *    therefore cannot bring the user back.
 *  - SQL is the subset SQLite and PostgreSQL share (see client.ts). Times are
 *    worked out here and passed as parameters; SQL only compares them.
 */

export type UserStatus = "active" | "needs_relink";
export type EventType = "linked" | "relinked" | "app_connected" | "app_revoked" | "needs_relink" | "disconnected";
/** Small facts about an event, stored as JSON. Never Garmin data, never tokens. */
export type EventDetail = Record<string, string | number | boolean>;

const USERS_PER_PAGE = 50;
const RECENT_EVENTS = 50;
const DAY_MS = 86_400_000;

const iso = (ms = Date.now()) => new Date(ms).toISOString();
const utcDay = (ms = Date.now()) => iso(ms).slice(0, 10);

const PATIENCE_MS = 5_000;
const LOG_EVERY_MS = 60_000;
let lastLogged = 0;

/** Rejects when `work` takes too long, so a database that has stopped answering cannot hold a request up. */
function withinPatience(work: Promise<unknown>): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${PATIENCE_MS / 1000} seconds`)), PATIENCE_MS);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/**
 * Resolves to false when the write failed. Never rejects.
 *
 * A database that is down, or has no tables yet, fails every write, and a line
 * per tool call would bury the rest of the log: failures are logged at most
 * once a minute, unless `always` is set.
 */
async function attempt(env: Env, what: string, work: (db: Database) => Promise<unknown>, always = false): Promise<boolean> {
  const db = database(env);
  if (!db) return true;
  try {
    await withinPatience(work(db));
    return true;
  } catch (error) {
    const now = Date.now();
    if (always || now - lastLogged >= LOG_EVERY_MS) {
      lastLogged = now;
      const message = error instanceof Error ? error.message : String(error);
      const hint = /no such table|does not exist/i.test(message) ? " (have the migrations been applied?)" : "";
      console.error(`tracking: ${what} failed${hint}`, message);
    }
    return false;
  }
}

/** Let a tracking write finish after the response has gone out, so nobody waits for it. */
export function later(write: Promise<unknown>): void {
  try {
    waitUntil(write);
  } catch {
    // Outside a request there is nothing to extend; the write is already under way.
  }
}

// ── Writes ───────────────────────────────────────────────────────────────────

const UPSERT_USER = `
  INSERT INTO users (user_id, garmin_profile_id, garmin_domain, display_name, full_name, status, created_at, linked_at, link_count)
  VALUES ($1, $2, $3, $4, $5, 'active', $6, $6, 1)
  ON CONFLICT (user_id) DO UPDATE SET
    garmin_profile_id = excluded.garmin_profile_id,
    garmin_domain = excluded.garmin_domain,
    display_name = excluded.display_name,
    full_name = excluded.full_name,
    status = 'active',
    linked_at = excluded.linked_at,
    link_count = users.link_count + 1`;

// Runs after the upsert in the same transaction, so the count says which it was.
const LINK_EVENT = `
  INSERT INTO user_events (id, user_id, type, detail, created_at)
  SELECT $1, user_id, CASE WHEN link_count > 1 THEN 'relinked' ELSE 'linked' END, NULL, $3
  FROM users WHERE user_id = $2`;

const USER_EVENT = `
  INSERT INTO user_events (id, user_id, type, detail, created_at)
  SELECT $1, user_id, $3, $4, $5
  FROM users WHERE user_id = $2`;

// For a status the user is not already in; runs before the update that puts them in it.
const STATUS_EVENT = `
  INSERT INTO user_events (id, user_id, type, detail, created_at)
  SELECT $1, user_id, $3, NULL, $4
  FROM users WHERE user_id = $2 AND status <> $3`;

const ANONYMOUS_EVENT = `INSERT INTO user_events (id, type, created_at) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`;

const COUNT_CALL = `
  INSERT INTO usage_daily (user_id, day, calls, writes, errors)
  SELECT user_id, $2, 1, $3, $4
  FROM users WHERE user_id = $1
  ON CONFLICT (user_id, day) DO UPDATE SET
    calls = usage_daily.calls + 1,
    writes = usage_daily.writes + excluded.writes,
    errors = usage_daily.errors + excluded.errors`;

const ADOPT_USER = `
  INSERT INTO users (user_id, garmin_profile_id, garmin_domain, display_name, full_name, status, created_at, linked_at, link_count)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 1)
  ON CONFLICT (user_id) DO NOTHING`;

/** Removes everything that names a user. */
function deleteUser(userId: string): Statement[] {
  return [
    { sql: "DELETE FROM usage_daily WHERE user_id = $1", params: [userId] },
    { sql: "DELETE FROM user_events WHERE user_id = $1", params: [userId] },
    { sql: "DELETE FROM users WHERE user_id = $1", params: [userId] },
  ];
}

/**
 * Run a write that only applies to a user with a row. When it changes nothing,
 * the user has no row: give them one if their Garmin account is linked, and
 * run the write again.
 */
async function writeFor(env: Env, db: Database, userId: string, write: () => Promise<number>): Promise<void> {
  if ((await write()) === 0 && (await adopt(env, db, userId))) await write();
}

/**
 * Two kinds of user have no row: one who linked before this database existed,
 * and one who has just chosen "Disconnect and delete". Their account object
 * knows which, and only the first gets a row. It is asked again after the
 * insert, so a disconnect overlapping this cannot leave the row behind:
 * either the disconnect deletes it, or this does.
 *
 * Resolves to true only when this call created the row.
 */
async function adopt(env: Env, db: Database, userId: string): Promise<boolean> {
  const account = env.GARMIN_ACCOUNT.getByName(userId);
  const known = await account.status();
  if (known.state === "unlinked" || !known.profile) return false;
  const created = await db.execute(ADOPT_USER, [
    userId,
    known.profile.profileId,
    known.domain ?? null,
    known.profile.displayName,
    known.profile.fullName,
    known.state === "ok" ? "active" : "needs_relink",
    iso(known.linkedAt),
  ]);
  if (created === 0) return false;
  if ((await account.status()).state !== "unlinked") return true;
  await db.batch(deleteUser(userId));
  return false;
}

/** A Garmin account was linked, for the first time or again. */
export function recordLink(
  env: Env,
  user: { userId: string; profileId: number; domain: string; displayName: string; fullName: string },
): Promise<boolean> {
  return attempt(env, "link", (db) => {
    const at = iso();
    return db.batch([
      { sql: UPSERT_USER, params: [user.userId, user.profileId, user.domain, user.displayName, user.fullName, at] },
      { sql: LINK_EVENT, params: [crypto.randomUUID(), user.userId, at] },
    ]);
  });
}

/** Something happened to a user the operator should be able to see later. */
export function recordEvent(env: Env, userId: string, type: EventType, detail?: EventDetail): Promise<boolean> {
  return attempt(env, type, (db) => {
    const event = [crypto.randomUUID(), userId, type, encodeDetail(detail), iso()];
    return writeFor(env, db, userId, () => db.execute(USER_EVENT, event));
  });
}

/** Details stay small whatever the caller passes: an app chooses its own name, and its length. */
function encodeDetail(detail: EventDetail | undefined): string | null {
  if (!detail) return null;
  const entries = Object.entries(detail).map(([key, value]) => [key, typeof value === "string" ? value.slice(0, 120) : value]);
  return JSON.stringify(Object.fromEntries(entries));
}

/** One tool run: `write` when the tool can change Garmin data, `ok` when it did not fail. */
export function recordToolCall(env: Env, userId: string, call: { write: boolean; ok: boolean }): Promise<boolean> {
  return attempt(env, "tool call", (db) => {
    const now = Date.now();
    const statements: Statement[] = [
      { sql: COUNT_CALL, params: [userId, utcDay(now), call.write ? 1 : 0, call.ok ? 0 : 1] },
      { sql: "UPDATE users SET last_seen_at = $2 WHERE user_id = $1", params: [userId, iso(now)] },
    ];
    return writeFor(env, db, userId, async () => (await db.batch(statements))[1] ?? 0);
  });
}

/**
 * Garmin stopped accepting a user's stored sign-in, or accepts it again.
 *
 * Meant to be called by the user's account object, so unlike the writes above
 * it never asks that object anything: a user without a row is left without one.
 */
export function recordStatus(env: Env, userId: string, status: UserStatus): Promise<boolean> {
  return attempt(env, "status", (db) => {
    const statements: Statement[] = [{ sql: "UPDATE users SET status = $1 WHERE user_id = $2 AND status <> $1", params: [status, userId] }];
    // Having to link again is worth an event; working again is not, since the link that fixed it already is one.
    if (status === "needs_relink") statements.unshift({ sql: STATUS_EVENT, params: [crypto.randomUUID(), userId, status, iso()] });
    return db.batch(statements);
  });
}

/**
 * "Disconnect and delete": remove everything that names this user, and keep one
 * anonymous event so the operator still sees that somebody left.
 *
 * Resolves to false when the rows could not be removed, after a second try. The
 * user was promised deletion, so the caller must not let that pass silently;
 * the log line names the account so the operator can remove it by hand.
 */
export async function forgetUser(env: Env, userId: string): Promise<boolean> {
  // One id for both tries: if the first one worked and only its answer was lost, the second adds nothing.
  const left: Statement = { sql: ANONYMOUS_EVENT, params: [crypto.randomUUID(), "disconnected", iso()] };
  const forget = () => attempt(env, `forget user ${userId}`, (db) => db.batch([...deleteUser(userId), left]), true);
  return (await forget()) || (await forget());
}

// ── Reads, for the admin page ────────────────────────────────────────────────

export interface AdminTotals {
  users: number;
  /** Users who ran a tool in the last 7 days. */
  activeUsers: number;
  needsRelink: number;
  /** Today, UTC. */
  callsToday: number;
  /** The last 7 UTC days, today included. */
  callsWeek: number;
  writesWeek: number;
}

export interface AdminUser {
  userId: string;
  displayName: string;
  fullName: string;
  status: string;
  linkedAt: number | null;
  lastSeenAt: number | null;
  callsWeek: number;
  callsTotal: number;
}

export interface AdminEvent {
  /** Null once the user has disconnected. */
  userId: string | null;
  /** The user's name, while they still have a row. */
  name: string;
  type: string;
  detail: string;
  createdAt: number | null;
}

export interface AdminData {
  totals: AdminTotals;
  users: AdminUser[];
  events: AdminEvent[];
  page: number;
  pages: number;
}

// Drivers hand the same value back differently: a count is a number from D1 but
// a string from PostgreSQL (BIGINT), a timestamp the stored string or a Date.
const count = (value: unknown) => Number(value ?? 0);
const text = (value: unknown) => (typeof value === "string" ? value : "");

function millis(value: unknown): number | null {
  const ms = value instanceof Date ? value.getTime() : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(ms) ? null : ms;
}

const USER_TOTALS = `
  SELECT COUNT(*) AS users,
    COALESCE(SUM(CASE WHEN last_seen_at >= $1 THEN 1 ELSE 0 END), 0) AS active_users,
    COALESCE(SUM(CASE WHEN status = 'needs_relink' THEN 1 ELSE 0 END), 0) AS needs_relink
  FROM users`;

const USAGE_TOTALS = `
  SELECT COALESCE(SUM(calls), 0) AS calls_week,
    COALESCE(SUM(writes), 0) AS writes_week,
    COALESCE(SUM(CASE WHEN day = $2 THEN calls ELSE 0 END), 0) AS calls_today
  FROM usage_daily WHERE day >= $1`;

// Newest activity first: the later of the last tool call and the last link.
const USER_LIST = `
  SELECT u.user_id, u.display_name, u.full_name, u.status, u.linked_at, u.last_seen_at,
    COALESCE(SUM(d.calls), 0) AS calls_total,
    COALESCE(SUM(CASE WHEN d.day >= $1 THEN d.calls ELSE 0 END), 0) AS calls_week
  FROM users u LEFT JOIN usage_daily d ON d.user_id = u.user_id
  GROUP BY u.user_id, u.display_name, u.full_name, u.status, u.linked_at, u.last_seen_at
  ORDER BY CASE WHEN u.last_seen_at IS NULL OR u.linked_at > u.last_seen_at THEN u.linked_at ELSE u.last_seen_at END DESC, u.user_id
  LIMIT $2 OFFSET $3`;

const EVENT_LIST = `
  SELECT e.user_id, e.type, e.detail, e.created_at, u.display_name, u.full_name
  FROM user_events e LEFT JOIN users u ON u.user_id = e.user_id
  ORDER BY e.created_at DESC, e.id
  LIMIT $1`;

/**
 * Everything the admin page shows, or null when no database is configured.
 * Unlike the writes, this throws when the database cannot be read.
 */
export async function adminData(env: Env, requestedPage: number): Promise<AdminData | null> {
  const db = database(env);
  if (!db) return null;

  const now = Date.now();
  const weekStart = utcDay(now - 6 * DAY_MS);
  const page = Number.isInteger(requestedPage) && requestedPage > 0 ? Math.min(requestedPage, 100_000) : 1;

  const [userTotals, usageTotals, users, events] = await Promise.all([
    db.query(USER_TOTALS, [iso(now - 7 * DAY_MS)]),
    db.query(USAGE_TOTALS, [weekStart, utcDay(now)]),
    db.query(USER_LIST, [weekStart, USERS_PER_PAGE, (page - 1) * USERS_PER_PAGE]),
    db.query(EVENT_LIST, [RECENT_EVENTS]),
  ]);

  const totals: AdminTotals = {
    users: count(userTotals[0]?.users),
    activeUsers: count(userTotals[0]?.active_users),
    needsRelink: count(userTotals[0]?.needs_relink),
    callsToday: count(usageTotals[0]?.calls_today),
    callsWeek: count(usageTotals[0]?.calls_week),
    writesWeek: count(usageTotals[0]?.writes_week),
  };
  return {
    totals,
    page,
    pages: Math.max(1, Math.ceil(totals.users / USERS_PER_PAGE)),
    users: users.map((row) => ({
      userId: text(row.user_id),
      displayName: text(row.display_name),
      fullName: text(row.full_name),
      status: text(row.status),
      linkedAt: millis(row.linked_at),
      lastSeenAt: millis(row.last_seen_at),
      callsWeek: count(row.calls_week),
      callsTotal: count(row.calls_total),
    })),
    events: events.map((row) => ({
      userId: typeof row.user_id === "string" ? row.user_id : null,
      name: text(row.full_name) || text(row.display_name),
      type: text(row.type),
      detail: text(row.detail),
      createdAt: millis(row.created_at),
    })),
  };
}
