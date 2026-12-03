/**
 * Stateless Garmin Connect HTTP plumbing: URL validation, the app headers,
 * token refresh, ticket exchange and the profile lookup.
 *
 * Endpoints, client ids and headers follow python-garminconnect 0.3.21 (MIT,
 * (c) Ron Klinkien), which tracks what the Garmin Connect mobile app sends.
 * Signing in to Garmin itself is deliberately not implemented here: it runs on
 * the user's own machine (see helper/connect.py).
 */

export type GarminDomain = "garmin.com" | "garmin.cn";

export interface GarminTokens {
  di_token: string;
  di_refresh_token: string;
  di_client_id: string;
}

export interface GarminProfile {
  /** Garmin `profileId`: stable numeric id, used as this service's user id. */
  profileId: number;
  /** Opaque handle Garmin puts in many URLs. */
  displayName: string;
  fullName: string;
}

/**
 * This service's id for a Garmin account, and the name of its Durable Object.
 * Garmin's two regions are separate systems that may reuse profile numbers, so
 * the region is part of the key. (No colon: OAuth user ids must not contain one.)
 */
export function accountKey(domain: GarminDomain, profileId: number): string {
  return domain === "garmin.cn" ? `cn-${profileId}` : String(profileId);
}

export type QueryValue = string | number | boolean | null | undefined | ReadonlyArray<string | number | boolean>;
export type Query = Record<string, QueryValue>;

const NATIVE_API_USER_AGENT = "GCM-Android-5.23";
const NATIVE_X_GARMIN_USER_AGENT =
  "com.garmin.android.apps.connectmobile/5.23; ; Google/sdk_gphone64_arm64/google; Android/33; Dalvik/2.1.0";

export const DI_CLIENT_IDS = [
  "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2",
  "GARMIN_CONNECT_MOBILE_ANDROID_DI_2024Q4",
  "GARMIN_CONNECT_MOBILE_ANDROID_DI",
  "GARMIN_CONNECT_MOBILE_IOS_DI",
] as const;

const DI_GRANT_TYPE_TICKET = "https://connectapi.garmin.com/di-oauth2-service/oauth/grant/service_ticket";
export const MOBILE_SSO_CLIENT_ID = "GCM_ANDROID_DARK";
export const MOBILE_SSO_SERVICE_URL = "https://mobile.integration.garmin.com/gcm/android";

export function isGarminDomain(value: unknown): value is GarminDomain {
  return value === "garmin.com" || value === "garmin.cn";
}

export function nativeHeaders(extra?: Record<string, string>): Headers {
  const headers = new Headers({
    "User-Agent": NATIVE_API_USER_AGENT,
    "X-Garmin-User-Agent": NATIVE_X_GARMIN_USER_AGENT,
    "X-Garmin-Paired-App-Version": "10861",
    "X-Garmin-Client-Platform": "Android",
    "X-App-Ver": "10861",
    "X-Lang": "en",
    "X-GCExperience": "GC5",
    "Accept-Language": "en-US,en;q=0.9",
  });
  if (extra) for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return headers;
}

export class InvalidGarminPathError extends Error {}

/**
 * Turn an API path (or a full URL on a Garmin sibling host) into the URL to call.
 * The token must never leave Garmin's own domain, so anything else is refused.
 */
export function resolveGarminUrl(domain: GarminDomain, path: string, query?: Query): URL {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    throw new InvalidGarminPathError("Invalid API path encoding");
  }
  const traversal = decoded.split("/").some((segment) => segment.split(";", 1)[0] === "..");
  if (traversal || /[?#\\\s]/.test(decoded) || /[\u0000-\u001f]/.test(decoded)) {
    throw new InvalidGarminPathError("Invalid API path");
  }

  let url: URL;
  if (/^https:\/\//i.test(path)) {
    url = new URL(path);
    if (url.username || url.password || url.port || !url.hostname.endsWith(`.${domain}`)) {
      throw new InvalidGarminPathError("Invalid API host");
    }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(path)) {
    throw new InvalidGarminPathError("Invalid API path scheme");
  } else {
    url = new URL(`https://connectapi.${domain}/${path.replace(/^\/+/, "")}`);
  }
  if (url.protocol !== "https:" || !url.hostname.endsWith(`.${domain}`)) {
    throw new InvalidGarminPathError("Invalid API host");
  }

  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) for (const item of value) url.searchParams.append(key, String(item));
      else url.searchParams.append(key, String(value));
    }
  }
  return url;
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length < 2) return null;
    const decode = (part: string) => {
      const padded = part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (part.length % 4)) % 4);
      return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(padded), (c) => c.charCodeAt(0)))) as unknown;
    };
    const header = decode(parts[0]!);
    if (!header || typeof header !== "object" || (header as { alg?: unknown }).alg === "none") return null;
    const payload = decode(parts[1]!);
    return payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Access-token expiry in milliseconds, or null when the token carries no usable `exp`. */
export function tokenExpiresAt(token: string): number | null {
  const exp = decodeJwtPayload(token)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
}

export function validateTokens(value: unknown): GarminTokens | null {
  if (!value || typeof value !== "object") return null;
  const { di_token, di_refresh_token, di_client_id } = value as Record<string, unknown>;
  const ok = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
  if (!ok(di_token, 8192) || !ok(di_refresh_token, 8192) || !ok(di_client_id, 200)) return null;
  if (!decodeJwtPayload(di_token)) return null;
  if (!/^[A-Za-z0-9_.-]+$/.test(di_client_id)) return null;
  return { di_token, di_refresh_token, di_client_id };
}

function diTokenUrl(domain: GarminDomain): string {
  return `https://diauth.${domain}/di-oauth2-service/oauth/token`;
}

async function diTokenPost(domain: GarminDomain, clientId: string, form: Record<string, string>): Promise<Response> {
  return fetch(diTokenUrl(domain), {
    method: "POST",
    headers: nativeHeaders({
      Authorization: `Basic ${btoa(`${clientId}:`)}`,
      Accept: "application/json",
      // Set explicitly: a URLSearchParams body would append `;charset=UTF-8`.
      "Content-Type": "application/x-www-form-urlencoded",
      "Cache-Control": "no-cache",
    }),
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(30_000),
  });
}

export type RefreshResult =
  | { ok: true; tokens: GarminTokens; refreshExpiresInSeconds?: number }
  /** `permanent`: Garmin rejected the refresh token; only a new sign-in recovers. */
  | { ok: false; permanent: boolean; status: number; blocked?: boolean };

export async function refreshDiToken(domain: GarminDomain, tokens: GarminTokens): Promise<RefreshResult> {
  let response: Response;
  try {
    response = await diTokenPost(domain, tokens.di_client_id, {
      grant_type: "refresh_token",
      client_id: tokens.di_client_id,
      refresh_token: tokens.di_refresh_token,
    });
  } catch {
    return { ok: false, permanent: false, status: 0 };
  }
  if (!response.ok) {
    const blocked = looksBlocked(response.status, response.headers, await safeText(response));
    // 400/401 is the token endpoint refusing the grant. Everything else (429, 5xx,
    // an edge block) says nothing about the token, so it stays usable.
    const permanent = !blocked && (response.status === 400 || response.status === 401);
    return { ok: false, permanent, status: response.status, blocked };
  }
  let data: Record<string, unknown>;
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    return { ok: false, permanent: false, status: response.status };
  }
  const access = data.access_token;
  if (typeof access !== "string" || !access) return { ok: false, permanent: false, status: response.status };
  const refresh = typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : tokens.di_refresh_token;
  const jwtClient = decodeJwtPayload(access)?.client_id;
  const expiresIn = data.refresh_token_expires_in;
  return {
    ok: true,
    tokens: {
      di_token: access,
      di_refresh_token: refresh,
      di_client_id: typeof jwtClient === "string" && jwtClient ? jwtClient : tokens.di_client_id,
    },
    refreshExpiresInSeconds: typeof expiresIn === "number" && expiresIn > 0 ? expiresIn : undefined,
  };
}

/**
 * Trade a service ticket from Garmin's sign-in for app tokens. Tickets are
 * single-use and expire within seconds.
 */
export async function exchangeServiceTicket(
  domain: GarminDomain,
  ticket: string,
  serviceUrl: string = MOBILE_SSO_SERVICE_URL,
): Promise<GarminTokens | null> {
  for (const clientId of DI_CLIENT_IDS) {
    let response: Response;
    try {
      response = await diTokenPost(domain, clientId, {
        client_id: clientId,
        service_ticket: ticket,
        grant_type: DI_GRANT_TYPE_TICKET,
        // Must be the service the ticket was issued for.
        service_url: serviceUrl,
      });
    } catch {
      return null;
    }
    if (response.status === 429) return null;
    if (!response.ok) continue;
    try {
      const data = (await response.json()) as Record<string, unknown>;
      if (typeof data.access_token !== "string" || typeof data.refresh_token !== "string") continue;
      const jwtClient = decodeJwtPayload(data.access_token)?.client_id;
      return {
        di_token: data.access_token,
        di_refresh_token: data.refresh_token,
        di_client_id: typeof jwtClient === "string" && jwtClient ? jwtClient : clientId,
      };
    } catch {
      continue;
    }
  }
  return null;
}

export type ProfileResult = { ok: true; profile: GarminProfile } | { ok: false; status: number };

/** Who these tokens belong to, according to Garmin. This, not the uploader's word, is the identity. */
export async function fetchProfile(domain: GarminDomain, accessToken: string): Promise<ProfileResult> {
  let response: Response;
  try {
    response = await fetch(`https://connectapi.${domain}/userprofile-service/socialProfile`, {
      headers: nativeHeaders({ Authorization: `Bearer ${accessToken}`, Accept: "application/json" }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return { ok: false, status: 0 };
  }
  if (!response.ok) return { ok: false, status: response.status };
  try {
    const data = (await response.json()) as Record<string, unknown>;
    const profileId = data.profileId;
    const displayName = data.displayName;
    if (typeof profileId !== "number" || !Number.isSafeInteger(profileId) || profileId <= 0) return { ok: false, status: 502 };
    if (typeof displayName !== "string" || !displayName.trim()) return { ok: false, status: 502 };
    return {
      ok: true,
      profile: {
        profileId,
        displayName,
        fullName: typeof data.fullName === "string" ? data.fullName : "",
      },
    };
  } catch {
    return { ok: false, status: 502 };
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 2000);
  } catch {
    return "";
  }
}

/** A bot-protection page rather than an API answer: says nothing about the token or the request. */
export function looksBlocked(status: number, headers: Headers, bodyStart: string): boolean {
  if (headers.get("cf-mitigated")) return true;
  if (status !== 403 && status !== 503) return false;
  const type = headers.get("content-type") ?? "";
  if (!type.includes("text/html")) return false;
  return /Just a moment|Attention Required|cf-browser-verification|challenge-platform/i.test(bodyStart);
}
