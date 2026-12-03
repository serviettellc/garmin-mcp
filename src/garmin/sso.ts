/**
 * Signing in to Garmin from the Worker, the way the Garmin Connect iOS app's
 * sign-in page does it: load the page (for its cookies), post the email and
 * password, and, when the account uses two-step sign-in, post the emailed code
 * in the same SSO session. Garmin answers with a one-time service ticket, which
 * `exchangeServiceTicket` trades for app tokens.
 *
 * The password is used for one request and never stored or logged. Between the
 * password and the code, only Garmin's SSO cookies are kept (sealed, briefly).
 */

import { exchangeServiceTicket, type GarminTokens } from "./http";

const SSO = "https://sso.garmin.com";
export const IOS_SSO_CLIENT_ID = "GCM_IOS_DARK";
export const IOS_SERVICE_URL = "https://mobile.integration.garmin.com/gcm/ios";
const LOGIN_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

const SIGNIN_PAGE = `${SSO}/mobile/sso/en_US/sign-in?${new URLSearchParams({ clientId: IOS_SSO_CLIENT_ID, service: IOS_SERVICE_URL })}`;
const API_QUERY = new URLSearchParams({ clientId: IOS_SSO_CLIENT_ID, locale: "en-US", service: IOS_SERVICE_URL }).toString();

/** What the next step needs to continue the same Garmin SSO session. */
export interface PendingCode {
  cookies: Record<string, string>;
  method: string;
}

export type SignInResult =
  | { kind: "tokens"; tokens: GarminTokens }
  | { kind: "code"; pending: PendingCode }
  | { kind: "invalid" }
  | { kind: "wrong_code" }
  /** Garmin refused to process the attempt (rate limit, bot check, CAPTCHA, locked account). */
  | { kind: "refused"; detail: string }
  | { kind: "error"; detail: string };

/** Pause between loading the page and posting to it, as a person would; Garmin flags instant posts. */
let pauseMs = 2000;
export function setSignInPauseForTests(ms: number): void {
  pauseMs = ms;
}

function absorbCookies(jar: Record<string, string>, response: Response): void {
  for (const line of response.headers.getSetCookie()) {
    const pair = line.split(";", 1)[0] ?? "";
    const at = pair.indexOf("=");
    if (at > 0) jar[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
  }
}

const cookieHeader = (jar: Record<string, string>) =>
  Object.entries(jar)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");

function apiHeaders(jar: Record<string, string>): Headers {
  return new Headers({
    "User-Agent": LOGIN_UA,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "Content-Type": "application/json",
    Origin: SSO,
    Referer: SIGNIN_PAGE,
    Cookie: cookieHeader(jar),
  });
}

async function post(path: string, jar: Record<string, string>, body: unknown): Promise<{ status: number; data: Record<string, unknown> | null }> {
  const response = await fetch(`${SSO}${path}?${API_QUERY}`, {
    method: "POST",
    headers: apiHeaders(jar),
    body: JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  absorbCookies(jar, response);
  let data: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

const responseType = (data: Record<string, unknown> | null): string | null => {
  const status = data?.responseStatus;
  return status && typeof status === "object" && typeof (status as { type?: unknown }).type === "string"
    ? (status as { type: string }).type
    : null;
};

async function ticketToTokens(data: Record<string, unknown> | null): Promise<SignInResult> {
  const ticket = data?.serviceTicketId;
  if (typeof ticket !== "string" || !/^ST-[A-Za-z0-9._-]{8,200}$/.test(ticket)) return { kind: "error", detail: "no ticket" };
  const tokens = await exchangeServiceTicket("garmin.com", ticket, IOS_SERVICE_URL);
  return tokens ? { kind: "tokens", tokens } : { kind: "error", detail: "ticket exchange failed" };
}

function refusalFor(status: number, data: Record<string, unknown> | null): SignInResult | null {
  const type = responseType(data);
  const nested = (data?.error as { "status-code"?: unknown } | undefined)?.["status-code"];
  if (status === 429 || nested === "429" || nested === "427") return { kind: "refused", detail: "rate_limited" };
  if (status === 403 || status === 503) return { kind: "refused", detail: `http_${status}` };
  if (type === "CAPTCHA_REQUIRED") return { kind: "refused", detail: "captcha" };
  if (type === "ACCOUNT_LOCKED" || type === "LOCKED") return { kind: "refused", detail: "locked" };
  return null;
}

/** Email and password in; tokens, a request for the emailed code, or a reason it did not work out. */
export async function signIn(email: string, password: string): Promise<SignInResult> {
  const jar: Record<string, string> = {};
  try {
    const page = await fetch(SIGNIN_PAGE, {
      headers: {
        "User-Agent": LOGIN_UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    absorbCookies(jar, page);
    await page.body?.cancel();
    if (page.status !== 200) return refusalFor(page.status, null) ?? { kind: "error", detail: `page_${page.status}` };

    if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    const { status, data } = await post("/mobile/api/login", jar, { username: email, password, rememberMe: true, captchaToken: "" });
    const type = responseType(data);
    if (type === "SUCCESSFUL") return ticketToTokens(data);
    if (type === "MFA_REQUIRED") {
      const info = data?.customerMfaInfo as { mfaLastMethodUsed?: unknown } | undefined;
      const method = typeof info?.mfaLastMethodUsed === "string" && info.mfaLastMethodUsed ? info.mfaLastMethodUsed : "email";
      return { kind: "code", pending: { cookies: jar, method } };
    }
    if (type === "INVALID_USERNAME_PASSWORD") return { kind: "invalid" };
    return refusalFor(status, data) ?? { kind: "error", detail: `login_${status}_${type ?? "unknown"}` };
  } catch {
    return { kind: "error", detail: "network" };
  }
}

/** The emailed (or texted) code, posted in the SSO session `signIn` started. */
export async function submitCode(pending: PendingCode, code: string): Promise<SignInResult> {
  const jar = { ...pending.cookies };
  try {
    const { status, data } = await post("/mobile/api/mfa/verifyCode", jar, {
      mfaMethod: pending.method,
      mfaVerificationCode: code,
      rememberMyBrowser: true,
      reconsentList: [],
      mfaSetup: false,
    });
    const type = responseType(data);
    if (type === "SUCCESSFUL") return ticketToTokens(data);
    const refused = refusalFor(status, data);
    if (refused) return refused;
    if (status === 400 || status === 401 || (type && /INVALID|MFA/.test(type))) return { kind: "wrong_code" };
    return { kind: "error", detail: `code_${status}_${type ?? "unknown"}` };
  } catch {
    return { kind: "error", detail: "network" };
  }
}
