import { requireMasterSecret, type Env } from "../env";
import { hmac, hmacVerify, randomId, signToken, verifyToken } from "../lib/crypto";
import { voidBefore } from "../lib/revocation";

/**
 * Browser session for the web pages (consent, account). A signed cookie naming
 * the Garmin account whose owner proved themselves by linking from this
 * machine. MCP clients never use it; they hold OAuth tokens.
 *
 * The cookie is stateless, so ending sessions works by time: a session issued
 * before the user's "void before" mark is refused (see lib/revocation).
 */
export interface Session {
  exp: number;
  /** Issue time, milliseconds. */
  iat: number;
  /** Account id (`accountKey`). */
  uid: string;
  displayName: string;
  fullName: string;
  /** Random per-session id that CSRF tokens are derived from. */
  sid: string;
}

const SESSION_COOKIE = "__Host-gmcp-session";
const LINK_COOKIE = "__Host-gmcp-link";
/** 400 days is the longest a browser keeps a cookie. Sessions are renewed as they are used (`renewSession`). */
const SESSION_SECONDS = 400 * 24 * 60 * 60;
const RENEW_AFTER_MS = 24 * 60 * 60 * 1000;
export const LINK_SECONDS = 20 * 60;

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

function cookie(name: string, value: string, maxAge: number): string {
  // __Host- requires Secure, Path=/ and no Domain: the cookie is bound to this exact host.
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export async function readSession(request: Request, env: Env): Promise<Session | null> {
  const session = await verifyToken<Session>(requireMasterSecret(env), "session", readCookie(request, SESSION_COOKIE));
  if (!session || typeof session.uid !== "string" || typeof session.sid !== "string" || typeof session.iat !== "number") return null;
  if (session.iat < (await voidBefore(env, session.uid, "sessions"))) return null;
  return session;
}

export async function createSessionCookie(
  env: Env,
  user: { uid: string; displayName: string; fullName: string },
): Promise<string> {
  const now = Date.now();
  const session: Session = {
    exp: Math.floor(now / 1000) + SESSION_SECONDS,
    iat: now,
    uid: user.uid,
    displayName: user.displayName,
    fullName: user.fullName,
    sid: randomId(),
  };
  return cookie(SESSION_COOKIE, await signToken(requireMasterSecret(env), "session", session), SESSION_SECONDS);
}

/**
 * A fresh cookie for a session last issued more than a day ago, so a browser that keeps
 * using the service stays signed in. Same session id, so CSRF tokens on open pages still work.
 */
export async function renewSession(request: Request, env: Env): Promise<string | null> {
  const session = await readSession(request, env);
  if (!session || Date.now() - session.iat < RENEW_AFTER_MS) return null;
  const now = Date.now();
  const renewed: Session = { ...session, iat: now, exp: Math.floor(now / 1000) + SESSION_SECONDS };
  return cookie(SESSION_COOKIE, await signToken(requireMasterSecret(env), "session", renewed), SESSION_SECONDS);
}

export function clearSessionCookie(): string {
  return cookie(SESSION_COOKIE, "", 0);
}

/** The pending "link your Garmin" attempt this browser started. */
export async function readLinkId(request: Request, env: Env): Promise<string | null> {
  const payload = await verifyToken<{ exp: number; lid: string }>(
    requireMasterSecret(env),
    "link",
    readCookie(request, LINK_COOKIE),
  );
  return payload && typeof payload.lid === "string" ? payload.lid : null;
}

export async function createLinkCookie(env: Env, lid: string): Promise<string> {
  const token = await signToken(requireMasterSecret(env), "link", { exp: Math.floor(Date.now() / 1000) + LINK_SECONDS, lid });
  return cookie(LINK_COOKIE, token, LINK_SECONDS);
}

export function clearLinkCookie(): string {
  return cookie(LINK_COOKIE, "", 0);
}

export function csrfToken(env: Env, session: Session): Promise<string> {
  return hmac(requireMasterSecret(env), "csrf", session.sid);
}

export async function verifyCsrf(env: Env, session: Session, token: unknown): Promise<boolean> {
  return typeof token === "string" && token.length > 0 && hmacVerify(requireMasterSecret(env), "csrf", session.sid, token);
}

/** State-changing browser requests must come from our own pages. */
export function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get("Origin");
  const site = request.headers.get("Sec-Fetch-Site");
  // Under a no-referrer policy, browsers send `Origin: null` even for a form on our own page; then the
  // Fetch Metadata header decides. A null origin without it (a sandboxed frame, say) is refused.
  if (origin === "null") return site === "same-origin";
  if (origin) return origin === new URL(request.url).origin;
  return site === null || site === "same-origin" || site === "none";
}
