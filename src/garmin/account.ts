import { DurableObject } from "cloudflare:workers";
import { requireMasterSecret, type Env } from "../env";
import { forgetUser, recordStatus } from "../db/tracking";
import { seal, unseal } from "../lib/crypto";
import {
  accountKey,
  fetchProfile,
  InvalidGarminPathError,
  looksBlocked,
  nativeHeaders,
  refreshDiToken,
  resolveGarminUrl,
  tokenExpiresAt,
  validateTokens,
  type GarminDomain,
  type GarminProfile,
  type GarminTokens,
  type Query,
} from "./http";

export interface GarminRequest {
  method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  /**
   * API path such as `/wellness-service/wellness/dailySleepData/{displayName}`, or a
   * full https URL on a Garmin sibling host. `{displayName}` and `{profileId}` are
   * replaced with the linked account's values.
   */
  path: string;
  query?: Query;
  json?: unknown;
  body?: { text: string; contentType: string };
  multipart?: {
    fields?: Record<string, string>;
    files: Array<{ field: string; filename: string; contentType?: string; data: ArrayBuffer }>;
  };
  headers?: Record<string, string>;
  accept?: string;
  /** Return the raw bytes instead of decoded text. */
  binary?: boolean;
  timeoutMs?: number;
  /** MCP tool that issued the call; recorded in the write audit log. */
  tool?: string;
  /** The call changes nothing even though it is not a GET (some Garmin reads are POSTs); keep it out of the audit log. */
  readOnly?: boolean;
  /** Force the call into (or out of) the audit log, for the rare GET that changes something. */
  audit?: boolean;
}

export type GarminFailureCode =
  | "not_linked"
  | "needs_relink"
  | "rate_limited"
  | "upstream_blocked"
  | "invalid_request"
  | "too_large"
  | "network";

export type GarminResult =
  | { ok: true; status: number; contentType: string; text: string; bytes?: ArrayBuffer }
  | { ok: false; code: GarminFailureCode; message: string; retryAfterSeconds?: number };

export interface AccountStatus {
  state: "unlinked" | "ok" | "needs_relink";
  profile?: GarminProfile;
  domain?: GarminDomain;
  linkedAt?: number;
  lastRefreshAt?: number;
  lastUsedAt?: number;
  accessExpiresAt?: number | null;
  refreshExpiresAt?: number;
  lastError?: string;
}

export interface ConnectionCheck {
  state: AccountStatus["state"];
  /** Renewed just now; renewed recently enough to skip; tried and failed; or not attempted. */
  renewed: "yes" | "recently" | "failed" | "no";
  /** Whether Garmin answered a profile read with the current sign-in. */
  works: boolean;
  detail?: string;
}

export interface AuditEntry {
  ts: number;
  tool: string | null;
  method: string;
  path: string;
  status: number;
}

interface Meta {
  v: 1;
  userId: string;
  domain: GarminDomain;
  profile: GarminProfile;
  state: "ok" | "needs_relink";
  linkedAt: number;
  lastRefreshAt: number;
  refreshExpiresAt: number;
  lastUsedAt: number;
  refreshFailures: number;
  lastError?: string;
  cooldownUntil?: number;
}

type RefreshOutcome = { ok: true } | { ok: false; permanent: boolean };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Refresh before use when the access token has less than this left. */
const EXPIRY_MARGIN = 15 * MINUTE;
/** Garmin refresh tokens last 30 days and rotate on every refresh. */
const REFRESH_TOKEN_LIFETIME = 30 * DAY;
/** Refresh idle accounts well inside that window so they stay linked. */
const KEEPALIVE_INTERVAL = 20 * DAY;
/** Stop holding an unused account's tokens after this long. */
/** A link nobody has used for this long is deleted. Any use resets it. */
const IDLE_FORGET_AFTER = 400 * DAY;
/** How often an account that cannot refresh is re-checked for the idle cut-off. */
const DEAD_LINK_RECHECK = 7 * DAY;
/** A 401 this soon after a successful refresh is about the request, not a stale token. */
const MIN_REFRESH_SPACING = 5 * MINUTE;
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const AUDIT_ROWS_KEPT = 500;

/** Per-user request budget against Garmin: a burst, then a steady rate. */
const BUCKET_CAPACITY = 40;
const BUCKET_REFILL_PER_SECOND = 2;
/** A request that would only have to wait this long is held here instead of being refused. */
const BUCKET_MAX_WAIT_SECONDS = 5;
/** "Check connection" on the account page renews the Garmin sign-in at most this often. */
const MANUAL_REFRESH_SPACING = 15 * MINUTE;

export const BREAKER_KEY = "gmcp:breaker";
const BREAKER_SECONDS = 180;

const FORBIDDEN_REQUEST_HEADERS = new Set(["authorization", "cookie", "host", "content-length"]);
const RELINK_MESSAGE = "Garmin rejected the stored sign-in. The Garmin account must be linked again.";

/**
 * One instance per linked Garmin user, addressed by `accountKey`.
 *
 * Garmin refresh tokens rotate, so two refreshes racing each other would strand
 * one copy and lock the user out. Keeping the tokens, and every refresh, inside
 * a single object per user is what prevents that. Tokens never leave this
 * object: callers hand it a request and get the response back.
 */
export class GarminAccount extends DurableObject<Env> {
  private meta: Meta | null | undefined;
  private tokens: GarminTokens | undefined;
  /**
   * Bumped whenever the stored tokens change (link, refresh, unlink). Work that
   * was in flight across such a change must not write its stale view back.
   */
  private generation = 0;
  private refreshing: Promise<RefreshOutcome> | undefined;
  /** Earliest time another refresh may be attempted after a transient failure. */
  private refreshBlockedUntil = 0;
  private bucket = { tokens: BUCKET_CAPACITY, at: Date.now() };
  private breaker: { checkedAt: number; until: number } | undefined;
  private lastUsedPersistedAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS audit (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         ts INTEGER NOT NULL,
         tool TEXT,
         method TEXT NOT NULL,
         path TEXT NOT NULL,
         status INTEGER NOT NULL
       )`,
    );
  }

  // ── RPC surface ────────────────────────────────────────────────────────────

  /**
   * Store freshly issued tokens for the Garmin account they were verified to belong to.
   * Refuses (rather than throws) when the tokens are malformed or belong to a different account.
   */
  async link(input: {
    userId: string;
    tokens: GarminTokens;
    profile: GarminProfile;
    domain: GarminDomain;
  }): Promise<{ ok: true } | { ok: false; reason: "invalid_tokens" | "account_mismatch" }> {
    const tokens = validateTokens(input.tokens);
    if (!tokens) return { ok: false, reason: "invalid_tokens" };
    if (input.userId !== accountKey(input.domain, input.profile.profileId)) return { ok: false, reason: "account_mismatch" };
    const existing = await this.loadMeta();
    if (existing && (existing.userId !== input.userId || existing.domain !== input.domain)) {
      return { ok: false, reason: "account_mismatch" };
    }

    const now = Date.now();
    const meta: Meta = {
      v: 1,
      userId: input.userId,
      domain: input.domain,
      profile: input.profile,
      state: "ok",
      linkedAt: existing?.linkedAt ?? now,
      lastRefreshAt: now,
      refreshExpiresAt: now + REFRESH_TOKEN_LIFETIME,
      lastUsedAt: now,
      refreshFailures: 0,
    };
    // Tokens first: meta saying "ok" without tokens would be the worse half-state.
    await this.saveTokens(meta.userId, tokens);
    await this.saveMeta(meta);
    this.refreshBlockedUntil = 0;
    await this.scheduleAlarm(meta);
    return { ok: true };
  }

  async status(): Promise<AccountStatus> {
    let meta = await this.loadMeta();
    if (!meta) return { state: "unlinked" };
    let accessExpiresAt: number | null | undefined;
    if (meta.state === "ok") {
      const tokens = await this.loadTokens(meta);
      if (!tokens) meta = (await this.markNeedsRelink("Stored Garmin sign-in could not be read")) ?? meta;
      else accessExpiresAt = tokenExpiresAt(tokens.di_token);
    }
    return {
      state: meta.state,
      profile: meta.profile,
      domain: meta.domain,
      linkedAt: meta.linkedAt,
      lastRefreshAt: meta.lastRefreshAt,
      lastUsedAt: meta.lastUsedAt,
      accessExpiresAt,
      refreshExpiresAt: meta.refreshExpiresAt,
      lastError: meta.lastError,
    };
  }

  /**
   * "Check connection" on the account page: renew the Garmin sign-in if it has not
   * been renewed recently, then read the profile with whatever sign-in is current.
   */
  async check(): Promise<ConnectionCheck> {
    const meta = await this.loadMeta();
    if (!meta) return { state: "unlinked", renewed: "no", works: false };
    if (meta.state !== "ok") return { state: meta.state, renewed: "no", works: false, detail: meta.lastError };

    const now = Date.now();
    if ((await this.breakerUntil(now)) > now) {
      return { state: "ok", renewed: "no", works: false, detail: "Garmin is temporarily refusing requests from this service." };
    }

    let renewed: ConnectionCheck["renewed"] = "recently";
    if (now >= this.refreshBlockedUntil && now - meta.lastRefreshAt >= MANUAL_REFRESH_SPACING) {
      const outcome = await this.refresh(this.generation, true);
      if (!outcome.ok && outcome.permanent) {
        return { state: "needs_relink", renewed: "failed", works: false, detail: (await this.loadMeta())?.lastError };
      }
      renewed = outcome.ok ? "yes" : "failed";
    }

    const current = await this.loadMeta();
    const tokens = current ? await this.loadTokens(current) : undefined;
    if (!current || !tokens) return { state: current?.state ?? "unlinked", renewed, works: false };
    const profile = await fetchProfile(current.domain, tokens.di_token);
    return {
      state: current.state,
      renewed,
      works: profile.ok,
      detail: profile.ok ? undefined : `Garmin answered HTTP ${profile.status || "network error"}`,
    };
  }

  /** Delete the tokens and everything else this object holds. */
  async unlink(): Promise<void> {
    // Bump first: anything in flight (a refresh waiting on Garmin) must not write back afterwards.
    this.generation++;
    this.meta = null;
    this.tokens = undefined;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    // deleteAll drops the audit table too; this instance may keep serving.
    this.ensureSchema();
  }

  async auditLog(limit = 50): Promise<AuditEntry[]> {
    const rows = this.ctx.storage.sql
      .exec<{ ts: number; tool: string | null; method: string; path: string; status: number }>(
        "SELECT ts, tool, method, path, status FROM audit ORDER BY id DESC LIMIT ?",
        Math.max(1, Math.min(limit, AUDIT_ROWS_KEPT)),
      )
      .toArray();
    return rows.map((row) => ({ ts: row.ts, tool: row.tool, method: row.method, path: row.path, status: row.status }));
  }

  /** Perform one authenticated call to Garmin on this user's behalf. */
  async request(req: GarminRequest): Promise<GarminResult> {
    const meta = await this.loadMeta();
    if (!meta) return fail("not_linked", "No Garmin account is linked.");
    if (meta.state === "needs_relink") return fail("needs_relink", RELINK_MESSAGE);

    const now = Date.now();
    const blockedUntil = await this.breakerUntil(now);
    if (blockedUntil > now) {
      return fail("upstream_blocked", "Garmin is temporarily refusing requests from this service.", secondsUntil(blockedUntil, now));
    }
    if (meta.cooldownUntil && meta.cooldownUntil > now) {
      return fail("rate_limited", "Garmin is limiting this account. Wait before retrying.", secondsUntil(meta.cooldownUntil, now));
    }
    const slot = this.reserveSlot(now);
    if (!slot.ok) return fail("rate_limited", "Too many requests in a short time. Slow down.", slot.retryAfter);
    if (slot.waitMs > 0) await scheduler.wait(slot.waitMs);

    let url: URL;
    try {
      let path = req.path
        .replaceAll("{displayName}", encodeURIComponent(meta.profile.displayName))
        .replaceAll("{profileId}", String(meta.profile.profileId));
      // Tools name sibling hosts on garmin.com; China-region accounts use the same hosts on garmin.cn.
      if (meta.domain === "garmin.cn") path = path.replace(/^(https:\/\/[a-z0-9.-]+)\.garmin\.com(?=\/|$)/i, "$1.garmin.cn");
      url = resolveGarminUrl(meta.domain, path, req.query);
    } catch (error) {
      // A malformed full URL throws TypeError from the URL parser; treat it the same way.
      if (error instanceof InvalidGarminPathError || error instanceof TypeError) return fail("invalid_request", "Invalid API path");
      throw error;
    }

    let tokens = await this.loadTokens(meta);
    if (!tokens) {
      await this.markNeedsRelink("Stored Garmin sign-in could not be read");
      return fail("needs_relink", RELINK_MESSAGE);
    }

    const expiresAt = tokenExpiresAt(tokens.di_token);
    if (expiresAt !== null && expiresAt - now < EXPIRY_MARGIN && now >= this.refreshBlockedUntil) {
      const refreshed = await this.refresh(this.generation);
      if (!refreshed.ok && refreshed.permanent) return fail("needs_relink", RELINK_MESSAGE);
      // A transient refresh failure is not fatal: the current token may still work.
      tokens = (await this.currentTokens()) ?? tokens;
    }

    const sentGeneration = this.generation;
    let outcome = await this.send(url, req, tokens.di_token);
    if (outcome.kind === "response" && outcome.status === 401) {
      // Retry once, but only with a token newer than the one Garmin just refused.
      let newer = false;
      if (this.refreshing) {
        const refreshed = await this.refreshing;
        if (!refreshed.ok && refreshed.permanent) return fail("needs_relink", RELINK_MESSAGE);
        newer = refreshed.ok;
      } else if (this.generation !== sentGeneration) {
        newer = true; // another request refreshed while this one was in flight
      } else if (await this.shouldRefreshAfter401()) {
        const refreshed = await this.refresh(sentGeneration);
        if (!refreshed.ok && refreshed.permanent) return fail("needs_relink", RELINK_MESSAGE);
        newer = refreshed.ok;
      }
      if (newer) {
        const fresh = await this.currentTokens();
        if (fresh && fresh.di_token !== tokens.di_token) outcome = await this.send(url, req, fresh.di_token);
      }
    }

    if (outcome.kind === "failure") return outcome.result;

    if (outcome.blocked) {
      // The caller shaped this request, so a block page says nothing certain about the
      // service as a whole. Hold back this account only; the shared breaker is tripped
      // by requests the service shapes itself (token refresh).
      await this.updateMeta((m) => {
        m.cooldownUntil = Date.now() + BREAKER_SECONDS * 1000;
      });
      return fail("upstream_blocked", "Garmin refused this request at its network edge. Wait before retrying.", BREAKER_SECONDS);
    }
    if (outcome.status === 429) {
      const retryAfter = clamp(Number(outcome.retryAfter) || 60, 10, 900);
      await this.updateMeta((m) => {
        m.cooldownUntil = Date.now() + retryAfter * 1000;
      });
      return fail("rate_limited", "Garmin is limiting this account. Wait before retrying.", retryAfter);
    }

    if (req.audit ?? (req.method !== "GET" && !req.readOnly)) this.recordAudit(req, url, outcome.status);
    await this.touch();

    return {
      ok: true,
      status: outcome.status,
      contentType: outcome.contentType,
      text: outcome.text,
      bytes: outcome.bytes,
    };
  }

  // ── Scheduled keep-alive ───────────────────────────────────────────────────

  override async alarm(): Promise<void> {
    const meta = await this.loadMeta();
    if (!meta) return;

    const now = Date.now();
    if (now - meta.lastUsedAt > IDLE_FORGET_AFTER) {
      // Nobody has used this link in months: stop holding their Garmin sign-in,
      // and drop them from the operator's user list as a disconnect would.
      await this.unlink();
      await forgetUser(this.env, meta.userId);
      return;
    }
    if (meta.state !== "ok") {
      // Cannot refresh, but still owed the idle cut-off above.
      await this.ctx.storage.setAlarm(now + DEAD_LINK_RECHECK);
      return;
    }

    const refreshed = await this.refresh(this.generation, true);
    if (refreshed.ok) {
      await this.refreshProfile();
      return; // refresh() scheduled the next alarm
    }
    const current = await this.loadMeta();
    if (!current) return;
    if (refreshed.permanent) {
      await this.ctx.storage.setAlarm(Date.now() + DEAD_LINK_RECHECK);
      return;
    }
    const backoff = Math.min(2 ** Math.max(0, current.refreshFailures - 1) * HOUR, DAY);
    await this.ctx.storage.setAlarm(Date.now() + backoff);
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private async send(
    url: URL,
    req: GarminRequest,
    accessToken: string,
  ): Promise<
    | { kind: "failure"; result: GarminResult }
    | { kind: "response"; status: number; contentType: string; text: string; bytes?: ArrayBuffer; blocked: boolean; retryAfter: string | null }
  > {
    const headers = nativeHeaders({
      Authorization: `Bearer ${accessToken}`,
      Accept: req.accept ?? (req.binary ? "*/*" : "application/json"),
    });
    for (const [name, value] of Object.entries(req.headers ?? {})) {
      if (!FORBIDDEN_REQUEST_HEADERS.has(name.toLowerCase())) headers.set(name, value);
    }

    let body: BodyInit | undefined;
    if (req.json !== undefined) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(req.json);
    } else if (req.body) {
      headers.set("Content-Type", req.body.contentType);
      body = req.body.text;
    } else if (req.multipart) {
      const form = new FormData();
      for (const [name, value] of Object.entries(req.multipart.fields ?? {})) form.append(name, value);
      for (const file of req.multipart.files) {
        form.append(file.field, new File([file.data], file.filename, { type: file.contentType ?? "application/octet-stream" }));
      }
      body = form; // fetch sets the multipart boundary header
    }

    let response: Response;
    let buffer: ArrayBuffer;
    try {
      response = await fetch(url, {
        method: req.method,
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(clamp(req.timeoutMs ?? 30_000, 1_000, 120_000)),
      });
      const declared = Number(response.headers.get("content-length"));
      if (declared > MAX_RESPONSE_BYTES) {
        await response.body?.cancel();
        return { kind: "failure", result: fail("too_large", "Garmin's response is too large to return.") };
      }
      buffer = await response.arrayBuffer();
    } catch {
      return { kind: "failure", result: fail("network", "Could not reach Garmin. Try again shortly.") };
    }
    if (buffer.byteLength > MAX_RESPONSE_BYTES) {
      return { kind: "failure", result: fail("too_large", "Garmin's response is too large to return.") };
    }

    const contentType = response.headers.get("content-type") ?? "";
    const wantsBytes = req.binary === true && response.ok;
    const text = wantsBytes ? "" : new TextDecoder().decode(buffer);
    return {
      kind: "response",
      status: response.status,
      contentType,
      text,
      bytes: wantsBytes ? buffer : undefined,
      blocked: looksBlocked(response.status, response.headers, text.slice(0, 2000)),
      retryAfter: response.headers.get("retry-after"),
    };
  }

  /** A 401 right after a successful refresh will not be cured by another one. */
  private async shouldRefreshAfter401(): Promise<boolean> {
    const meta = await this.loadMeta();
    const now = Date.now();
    return !!meta && meta.state === "ok" && now >= this.refreshBlockedUntil && now - meta.lastRefreshAt >= MIN_REFRESH_SPACING;
  }

  /**
   * Refresh the tokens, at most once at a time. `seenGeneration` is the token
   * generation the caller was using: if the tokens have changed since, the
   * caller only needs the newer ones, not another refresh.
   */
  private refresh(seenGeneration: number, force = false): Promise<RefreshOutcome> {
    if (this.refreshing) return this.refreshing;
    if (!force && seenGeneration !== this.generation) return Promise.resolve({ ok: true });

    this.refreshing = (async (): Promise<RefreshOutcome> => {
      const meta = await this.loadMeta();
      if (!meta || meta.state !== "ok") return { ok: false, permanent: true };
      const tokens = await this.loadTokens(meta);
      if (!tokens) {
        await this.markNeedsRelink("Stored Garmin sign-in could not be read");
        return { ok: false, permanent: true };
      }

      const started = this.generation;
      const result = await refreshDiToken(meta.domain, tokens);

      // The account was re-linked or unlinked while Garmin was answering. Whatever
      // came back belongs to the old sign-in: writing it would resurrect deleted
      // tokens or overwrite a fresh link, so it is dropped.
      if (this.generation !== started) return { ok: true };

      if (result.ok) {
        // Persist before anything else: the old refresh token is now dead.
        await this.saveTokens(meta.userId, result.tokens);
        const now = Date.now();
        this.refreshBlockedUntil = 0;
        const next = await this.updateMeta((m) => {
          m.lastRefreshAt = now;
          m.refreshExpiresAt = now + (result.refreshExpiresInSeconds ? result.refreshExpiresInSeconds * 1000 : REFRESH_TOKEN_LIFETIME);
          m.refreshFailures = 0;
          m.lastError = undefined;
        });
        if (next) await this.scheduleAlarm(next);
        return { ok: true };
      }

      if (result.blocked) await this.tripBreaker();
      const error = `Token refresh failed (HTTP ${result.status || "network error"})`;
      if (result.permanent) {
        await this.markNeedsRelink(error);
        return { ok: false, permanent: true };
      }
      const updated = await this.updateMeta((m) => {
        m.refreshFailures += 1;
        m.lastError = error;
      });
      // Do not hammer the token endpoint: 30 s, 1 min, 2 min ... up to 30 min.
      this.refreshBlockedUntil = Date.now() + Math.min(2 ** ((updated?.refreshFailures ?? 1) - 1) * 30_000, 30 * MINUTE);
      return { ok: false, permanent: false };
    })().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async currentTokens(): Promise<GarminTokens | undefined> {
    const meta = await this.loadMeta();
    return meta ? this.loadTokens(meta) : undefined;
  }

  private async markNeedsRelink(reason: string): Promise<Meta | null> {
    const meta = await this.updateMeta((m) => {
      m.state = "needs_relink";
      m.lastError = reason;
    });
    // Keep one alarm alive so the idle cut-off still deletes this account eventually.
    if (meta && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + DEAD_LINK_RECHECK);
    // The operator's user list shows who has to link again. It never fails or throws.
    if (meta) await recordStatus(this.env, meta.userId, "needs_relink");
    return meta;
  }

  /** Display names can change; pick up the current one while we are refreshing anyway. */
  private async refreshProfile(): Promise<void> {
    const meta = await this.loadMeta();
    if (!meta) return;
    const tokens = await this.loadTokens(meta);
    if (!tokens) return;
    const started = this.generation;
    const result = await fetchProfile(meta.domain, tokens.di_token);
    if (this.generation !== started) return;
    if (result.ok && accountKey(meta.domain, result.profile.profileId) === meta.userId) {
      await this.updateMeta((m) => {
        m.profile = result.profile;
      });
    }
  }

  private async scheduleAlarm(meta: Meta): Promise<void> {
    const now = Date.now();
    const due = Math.min(meta.lastRefreshAt + KEEPALIVE_INTERVAL, meta.refreshExpiresAt - 3 * DAY);
    await this.ctx.storage.setAlarm(Math.max(due, now + HOUR));
  }

  /**
   * Take one request out of the budget. A small shortfall is paid by waiting, which
   * smooths out a client's burst; only a long queue is refused.
   */
  private reserveSlot(now: number): { ok: true; waitMs: number } | { ok: false; retryAfter: number } {
    const elapsed = Math.max(0, now - this.bucket.at) / 1000;
    this.bucket.tokens = Math.min(BUCKET_CAPACITY, this.bucket.tokens + elapsed * BUCKET_REFILL_PER_SECOND);
    this.bucket.at = now;
    const shortfall = Math.max(0, 1 - this.bucket.tokens) / BUCKET_REFILL_PER_SECOND; // seconds until a request is free
    if (shortfall > BUCKET_MAX_WAIT_SECONDS) return { ok: false, retryAfter: Math.ceil(shortfall - BUCKET_MAX_WAIT_SECONDS) };
    this.bucket.tokens -= 1; // below zero is the queue of requests already waiting
    return { ok: true, waitMs: Math.ceil(shortfall * 1000) };
  }

  /** Shared across all users: an edge block on our own token traffic is about this service, not one account. */
  private async breakerUntil(now: number): Promise<number> {
    if (this.breaker && now - this.breaker.checkedAt < 30_000) return this.breaker.until;
    let until = 0;
    try {
      const raw = await this.env.OAUTH_KV.get(BREAKER_KEY);
      until = raw ? Number(raw) || 0 : 0;
    } catch {
      until = 0;
    }
    this.breaker = { checkedAt: now, until };
    return until;
  }

  private async tripBreaker(): Promise<void> {
    const until = Date.now() + BREAKER_SECONDS * 1000;
    this.breaker = { checkedAt: Date.now(), until };
    try {
      await this.env.OAUTH_KV.put(BREAKER_KEY, String(until), { expirationTtl: BREAKER_SECONDS });
    } catch {
      // Best effort: the local copy still protects this user.
    }
  }

  private recordAudit(req: GarminRequest, url: URL, status: number): void {
    const sql = this.ctx.storage.sql;
    sql.exec(
      "INSERT INTO audit (ts, tool, method, path, status) VALUES (?, ?, ?, ?, ?)",
      Date.now(),
      req.tool ?? null,
      req.method,
      url.pathname.slice(0, 300),
      status,
    );
    sql.exec("DELETE FROM audit WHERE id <= (SELECT MAX(id) FROM audit) - ?", AUDIT_ROWS_KEPT);
  }

  private async touch(): Promise<void> {
    const now = Date.now();
    if (now - this.lastUsedPersistedAt < HOUR) return;
    this.lastUsedPersistedAt = now;
    await this.updateMeta((m) => {
      m.lastUsedAt = now;
      if (m.cooldownUntil && m.cooldownUntil < now) m.cooldownUntil = undefined;
    });
  }

  private async loadMeta(): Promise<Meta | null> {
    if (this.meta === undefined) this.meta = (await this.ctx.storage.get<Meta>("meta")) ?? null;
    return this.meta;
  }

  private async saveMeta(meta: Meta): Promise<void> {
    this.meta = meta;
    await this.ctx.storage.put("meta", meta);
  }

  private async updateMeta(mutate: (meta: Meta) => void): Promise<Meta | null> {
    const meta = await this.loadMeta();
    if (!meta) return null;
    mutate(meta);
    await this.saveMeta(meta);
    return meta;
  }

  private async loadTokens(meta: Meta): Promise<GarminTokens | undefined> {
    if (this.tokens) return this.tokens;
    const sealed = await this.ctx.storage.get<string>("tokens");
    if (!sealed) return undefined;
    const plaintext = await unseal(requireMasterSecret(this.env), "garmin-tokens", sealed, meta.userId);
    if (!plaintext) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext);
    } catch {
      return undefined;
    }
    this.tokens = validateTokens(parsed) ?? undefined;
    return this.tokens;
  }

  private async saveTokens(userId: string, tokens: GarminTokens): Promise<void> {
    const sealed = await seal(requireMasterSecret(this.env), "garmin-tokens", JSON.stringify(tokens), userId);
    await this.ctx.storage.put("tokens", sealed);
    this.tokens = tokens;
    this.generation++;
  }
}

function fail(code: GarminFailureCode, message: string, retryAfterSeconds?: number): GarminResult {
  return { ok: false, code, message, retryAfterSeconds };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function secondsUntil(until: number, now: number): number {
  return Math.max(1, Math.ceil((until - now) / 1000));
}
