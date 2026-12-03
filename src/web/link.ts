import { billingEnabled, ensureBilling } from "../billing";
import { recordLink } from "../db/tracking";
import { serviceName, type Env } from "../env";
import {
  accountKey,
  exchangeServiceTicket,
  fetchProfile,
  isGarminDomain,
  MOBILE_SSO_CLIENT_ID,
  MOBILE_SSO_SERVICE_URL,
  validateTokens,
  type GarminDomain,
  type GarminTokens,
} from "../garmin/http";
import { signIn, submitCode as submitGarminCode, type PendingCode, type SignInResult } from "../garmin/sso";
import { randomCode, randomId, seal, sha256Hex, unseal } from "../lib/crypto";
import { withinLimit } from "../lib/limit";
import { html, json, messagePage, page, redirect } from "./html";
import {
  clearLinkCookie,
  createLinkCookie,
  createSessionCookie,
  isSameOrigin,
  LINK_SECONDS,
  readLinkId,
  readSession,
  type Session,
} from "./session";

/**
 * Linking a Garmin account.
 *
 * The usual way: the user signs in to Garmin on our page, the Worker posts the
 * email and password to Garmin's sign-in (and the emailed code, if Garmin asks
 * for one), and the browser that typed them is signed in. The password is used
 * for that one request and never stored.
 *
 * The alternative, for people who would rather not type their password here:
 * a small helper on their own machine signs in to Garmin locally and uploads
 * the resulting tokens together with a one-time pairing code this page showed.
 *
 * Who gets signed in matters for the helper. A pairing code can be handed to someone else
 * ("run this for me"), so the browser that displayed the code is NOT signed in
 * by the upload. Instead the server gives the helper a one-time claim link,
 * which the helper opens on the machine where the Garmin sign-in just happened.
 * Whoever holds that link is the person who knew the Garmin password.
 */

interface LinkState {
  status: "pending" | "linked";
  code: string;
  returnTo: string;
  /** A valid invite code was presented (only relevant when invites are required). */
  invited: boolean;
  /** Uploads Garmin refused; the code is withdrawn after a few. */
  failures: number;
  userId?: string;
  displayName?: string;
  fullName?: string;
  /** Set when the claim came from an already signed-in browser rather than from the helper. */
  fromSession?: boolean;
}

const MAX_FAILED_UPLOADS = 3;
const MAX_UPLOAD_BYTES = 64_000;

const linkKey = (lid: string) => `gmcp:link:${lid}`;
const pairKey = async (code: string) => `gmcp:pair:${await sha256Hex(code)}`;
const claimKey = async (token: string) => `gmcp:claim:${await sha256Hex(token)}`;
/** Garmin's SSO cookies between the password and the emailed code, sealed to the link attempt. */
const ssoKey = (lid: string) => `gmcp:sso:${lid}`;
/** With SINGLE_USER, the account id of the one Garmin account this server serves. */
const OWNER_KEY = "gmcp:owner";
const SSO_SECONDS = 10 * 60;
const MAX_CODE_TRIES = 3;

interface PendingSso {
  sealed: string;
  tries: number;
}

/** The signed-in pages a link attempt may end on, matched exactly. */
const RETURN_PATHS = ["/account", "/billing", "/console", "/admin"];

/** Only ever send the browser back to one of our own pages: those above, or an authorize request. */
export function safeReturnTo(value: string | null | undefined): string {
  // Anchored on our own path, so it can never be a protocol-relative or absolute URL.
  if (value && value.length < 8000 && (RETURN_PATHS.includes(value) || /^\/authorize\?[^\s\\]*$/.test(value))) return value;
  return "/account";
}

function inviteCodes(env: Env): string[] {
  return (env.INVITE_CODES ?? "")
    .split(",")
    .map((code) => code.trim())
    .filter(Boolean);
}

async function isValidInvite(env: Env, candidate: string): Promise<boolean> {
  const given = await sha256Hex(candidate.trim());
  let match = false;
  for (const code of inviteCodes(env)) {
    // Compare digests so timing does not reveal how much of a code matched.
    if ((await sha256Hex(code)) === given) match = true;
  }
  return match;
}

function tooMany(env: Env): Response {
  return messagePage(serviceName(env), "Slow down", "Too many attempts. Wait a minute.", 429);
}

async function loadState(env: Env, request: Request): Promise<{ lid: string; state: LinkState } | null> {
  const lid = await readLinkId(request, env);
  if (!lid) return null;
  const state = await env.OAUTH_KV.get<LinkState>(linkKey(lid), "json");
  return state ? { lid, state } : null;
}

async function saveState(env: Env, lid: string, state: LinkState): Promise<void> {
  await env.OAUTH_KV.put(linkKey(lid), JSON.stringify(state), { expirationTtl: LINK_SECONDS });
}

async function startLink(env: Env, returnTo: string, invited: boolean): Promise<{ lid: string; state: LinkState }> {
  const lid = randomId();
  const state: LinkState = { status: "pending", code: randomCode(24), returnTo, invited, failures: 0 };
  await saveState(env, lid, state);
  await env.OAUTH_KV.put(await pairKey(state.code), JSON.stringify({ lid }), { expirationTtl: LINK_SECONDS });
  return { lid, state };
}

async function loadClaim(env: Env, token: string): Promise<{ lid: string; state: LinkState } | null> {
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(token)) return null;
  const claim = await env.OAUTH_KV.get<{ lid: string }>(await claimKey(token), "json");
  if (!claim) return null;
  const state = await env.OAUTH_KV.get<LinkState>(linkKey(claim.lid), "json");
  return state && state.status === "linked" && state.userId ? { lid: claim.lid, state } : null;
}

/**
 * A one-time link that signs another browser in to the account `session` belongs to.
 * It goes through the same claim page as a fresh link, so the other browser is shown
 * whose account it is and still has to confirm.
 */
export async function createSignInLink(env: Env, session: Session, origin: string): Promise<string> {
  const lid = randomId();
  await saveState(env, lid, {
    status: "linked",
    code: "",
    returnTo: "/account",
    invited: true,
    failures: 0,
    userId: session.uid,
    displayName: session.displayName,
    fullName: session.fullName,
    fromSession: true,
  });
  const claim = randomId(24);
  await env.OAUTH_KV.put(await claimKey(claim), JSON.stringify({ lid }), { expirationTtl: LINK_SECONDS });
  return `${origin}/link/claim?t=${claim}`;
}

function groupCode(code: string): string {
  return code.match(/.{1,4}/g)?.join("-") ?? code;
}

function normalizeCode(value: unknown): string {
  return typeof value === "string" ? value.toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
}

/** Read a request body without buffering more than `max` bytes of it. */
async function readCapped(request: Request, max: number): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? "0") > max) return null;
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

// ── Pages ────────────────────────────────────────────────────────────────────

/** GET /link */
export async function linkPage(request: Request, env: Env, notice?: string, email = ""): Promise<Response> {
  const url = new URL(request.url);
  const service = serviceName(env);
  const requested = url.searchParams.get("return");
  const returnTo = safeReturnTo(requested);
  let current = await loadState(env, request);

  if (current?.state.status === "linked") return finishElsewherePage(service);
  // Part-way through Garmin's two-step sign-in: stay on the code step until it is finished or abandoned.
  if (current && (await env.OAUTH_KV.get(ssoKey(current.lid)))) return codePage(service, notice);

  const invitesRequired = inviteCodes(env).length > 0;
  if (!current && invitesRequired && url.searchParams.get("returning") !== "1") {
    return invitePage(service, returnTo, notice);
  }

  const headers = new Headers();
  if (!current) {
    if (!(await withinLimit(env, request, "link"))) return tooMany(env);
    current = await startLink(env, returnTo, false);
    headers.append("Set-Cookie", await createLinkCookie(env, current.lid));
  } else if (requested && returnTo !== current.state.returnTo) {
    // The newest request decides where this attempt ends up, not whichever page loaded first.
    current.state.returnTo = returnTo;
    await saveState(env, current.lid, current.state);
  }

  const origin = url.origin;
  const code = groupCode(current.state.code);
  const command = `uv run ${origin}/connect.py --code ${code}`;
  const ticketEnabled = env.ENABLE_TICKET_LINK === "true";
  const signInUrl = `https://sso.garmin.com/mobile/sso/en_US/sign-in?clientId=${MOBILE_SSO_CLIENT_ID}&service=${encodeURIComponent(MOBILE_SSO_SERVICE_URL)}`;

  return page({
    service,
    title: "Connect your Garmin account",
    eyebrow: "/connect",
    headers,
    body: html`<h1>Connect Garmin</h1>
      ${notice ? html`<p class="notice warn">${notice}</p>` : ""}
      <form method="post" action="/link/signin" class="panel">
        <label for="email">Garmin email</label>
        <input id="email" type="email" name="email" value="${email}" autocomplete="username" autocapitalize="none" spellcheck="false" required />
        <label for="password">Password</label>
        <input id="password" type="password" name="password" autocomplete="current-password" required />
        <button class="primary block" type="submit">Sign in with Garmin</button>
      </form>
      <p class="small muted">Sent to Garmin once. Never stored.</p>

      <details>
        <summary>Sign in from your computer instead</summary>
        <div>
          <pre><code id="command">${command}</code></pre>
          <p class="small muted">
            Needs <a href="https://docs.astral.sh/uv/getting-started/installation/" rel="noopener" target="_blank">uv</a>.
            Only run a command from this page, and never share the link it prints.
          </p>
          <p id="status" class="small muted">Waiting… Code valid for 20 minutes.</p>
        </div>
      </details>

      ${ticketEnabled
        ? html`<details>
            <summary>Paste a Garmin sign-in address (experimental)</summary>
            <div>
              <ol class="steps">
                <li>Open <a href="${signInUrl}" rel="noopener noreferrer" target="_blank">Garmin's sign-in page</a> and sign in.</li>
                <li>Copy the address of the page that fails to load.</li>
                <li>Paste it here within a minute.</li>
              </ol>
              <form method="post" action="/link/ticket">
                <label for="ticket">Address</label>
                <input id="ticket" type="text" name="ticket" autocomplete="off" spellcheck="false" required />
                <button type="submit">Link</button>
              </form>
            </div>
          </details>`
        : ""}`,
    script: `
(function () {
  var status = document.getElementById("status");
  async function poll() {
    try {
      var res = await fetch("/api/link/status", { credentials: "same-origin", cache: "no-store" });
      var data = await res.json();
      if (data.status === "linked") { status.textContent = "Received. Finish in the window the helper opened."; }
      else if (data.status === "signed_in") { status.textContent = "Signed in. You can close this tab."; return; }
      else if (data.status === "none") { status.textContent = "Expired. Reload for a new code."; return; }
    } catch (e) {}
    setTimeout(poll, 3000);
  }
  setTimeout(poll, 3000);
})();`,
  });
}

function codePage(service: string, notice?: string): Response {
  return page({
    service,
    title: "Enter your Garmin code",
    eyebrow: "/connect",
    body: html`<h1>Check your email</h1>
      <p class="lead">Enter the code Garmin sent you.</p>
      ${notice ? html`<p class="notice warn">${notice}</p>` : ""}
      <form method="post" action="/link/code" class="panel">
        <label for="code">Code</label>
        <input id="code" class="code" type="text" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="10" required autofocus />
        <button class="primary block" type="submit">Continue</button>
      </form>
      <form method="post" action="/link/cancel"><button class="link" type="submit">Start again</button></form>`,
  });
}

function invitePage(service: string, returnTo: string, notice?: string): Response {
  return page({
    service,
    title: "Invite required",
    eyebrow: "/invite",
    body: html`<h1>Invite only</h1>
      ${notice ? html`<p class="notice warn">${notice}</p>` : ""}
      <form method="post" action="/link" class="panel">
        <input type="hidden" name="return" value="${returnTo}" />
        <label for="invite">Invite code</label>
        <input id="invite" type="text" name="invite" autocomplete="off" spellcheck="false" required />
        <button class="primary block" type="submit">Continue</button>
      </form>
      <p class="small muted">
        Linked this Garmin account here before?
        <a href="/link?returning=1&amp;return=${encodeURIComponent(returnTo)}">Sign back in without a code</a>.
      </p>`,
  });
}

function finishElsewherePage(service: string): Response {
  return page({
    service,
    title: "Finish linking",
    eyebrow: "/connect",
    body: html`<h1>Almost done</h1>
      <p class="lead">Finish in the window the helper opened.</p>
      <form method="post" action="/link/cancel" class="stack"><button class="block" type="submit">Lost it? Start again</button></form>`,
  });
}

/** GET /link/claim?t=… : opened on the machine that just signed in to Garmin. */
export async function claimPage(request: Request, env: Env): Promise<Response> {
  const service = serviceName(env);
  const token = new URL(request.url).searchParams.get("t") ?? "";
  const claim = await loadClaim(env, token);
  if (!claim) {
    return messagePage(service, "Link expired", "This link was used or has expired.", 400, {
      href: "/link",
      label: "Start again",
    });
  }
  const { state } = claim;
  const name = state.fullName || state.displayName;
  return page({
    service,
    title: "Confirm your Garmin account",
    eyebrow: "/confirm",
    body: html`<h1>Is this you?</h1>
      <div class="panel"><strong>${name}</strong></div>
      <p class="small muted">${state.fromSession ? "Signed in elsewhere as this account." : "The helper signed in as this account."} If someone sent you this link, stop.</p>
      <div class="stack">
        <form method="post" action="/link/confirm">
          <input type="hidden" name="t" value="${token}" />
          <button class="primary block" type="submit">Yes, continue</button>
        </form>
        <form method="post" action="/link/cancel">
          <input type="hidden" name="t" value="${token}" />
          <button class="block" type="submit">That's not me</button>
        </form>
      </div>`,
  });
}

// ── Form handlers ────────────────────────────────────────────────────────────

/** POST /link (invite code) */
export async function submitInvite(request: Request, env: Env): Promise<Response> {
  if (!isSameOrigin(request)) return messagePage(serviceName(env), "Request refused", "Sent from another site.", 403);
  if (!(await withinLimit(env, request, "invite"))) return tooMany(env);
  const form = await request.formData();
  const returnTo = safeReturnTo(String(form.get("return") ?? ""));
  if (!(await isValidInvite(env, String(form.get("invite") ?? "")))) {
    return invitePage(serviceName(env), returnTo, "That invite code is not valid.");
  }
  const { lid } = await startLink(env, returnTo, true);
  const headers = new Headers();
  headers.append("Set-Cookie", await createLinkCookie(env, lid));
  return redirect(`/link?return=${encodeURIComponent(returnTo)}`, headers);
}

/** POST /link/confirm : sign in the browser that holds the claim link. */
export async function confirmLink(request: Request, env: Env): Promise<Response> {
  const service = serviceName(env);
  if (!isSameOrigin(request)) return messagePage(service, "Request refused", "Sent from another site.", 403);
  const form = await request.formData();
  const token = String(form.get("t") ?? "");
  const claim = await loadClaim(env, token);
  if (!claim || !claim.state.userId) {
    return messagePage(service, "Link expired", "This link was used or has expired.", 400, {
      href: "/link",
      label: "Start again",
    });
  }
  // Read this browser's own attempt before the claim's state is deleted below (they can be the same record).
  const ownLid = await readLinkId(request, env);
  const own = ownLid && ownLid !== claim.lid ? await loadState(env, request) : null;
  await env.OAUTH_KV.delete(await claimKey(token));
  await env.OAUTH_KV.delete(linkKey(claim.lid));

  // Where next is decided by what THIS browser was doing, never by the claim: a
  // claim can be opened anywhere, so a return target carried inside it could have
  // been planted by someone else. If this browser started the attempt, that is the
  // claim's own target. If it was part-way through connecting an app when it was
  // signed in some other way (a sign-in link made on another device), it goes back
  // to that. Otherwise the neutral account page.
  let next = "/account";
  if (ownLid === claim.lid) {
    next = safeReturnTo(claim.state.returnTo);
  } else if (own && own.state.status === "pending") {
    next = safeReturnTo(own.state.returnTo);
    await env.OAUTH_KV.delete(linkKey(own.lid));
    if (own.state.code) await env.OAUTH_KV.delete(await pairKey(own.state.code));
  }

  return signedIn(env, claim.state, next);
}

async function signedIn(env: Env, state: LinkState, next: string): Promise<Response> {
  const headers = new Headers();
  headers.append(
    "Set-Cookie",
    await createSessionCookie(env, { uid: state.userId ?? "", displayName: state.displayName ?? "", fullName: state.fullName ?? "" }),
  );
  headers.append("Set-Cookie", clearLinkCookie());
  return redirect(next, headers);
}

/** POST /link/cancel */
export async function cancelLink(request: Request, env: Env): Promise<Response> {
  if (!isSameOrigin(request)) return messagePage(serviceName(env), "Request refused", "Sent from another site.", 403);
  const form = await request.formData().catch(() => null);
  const token = String(form?.get("t") ?? "");
  const claim = token ? await loadClaim(env, token) : null;
  if (claim) {
    await env.OAUTH_KV.delete(await claimKey(token));
    await env.OAUTH_KV.delete(linkKey(claim.lid));
  }
  const current = await loadState(env, request);
  if (current) {
    await env.OAUTH_KV.delete(linkKey(current.lid));
    await env.OAUTH_KV.delete(ssoKey(current.lid));
  }
  const headers = new Headers();
  headers.append("Set-Cookie", clearLinkCookie());
  return redirect("/link", headers);
}

/** GET /api/link/status (polled by the link page) */
export async function linkStatus(request: Request, env: Env): Promise<Response> {
  const current = await loadState(env, request);
  if (current) return json({ status: current.state.status });
  return json({ status: (await readSession(request, env)) ? "signed_in" : "none" });
}

/** POST /link/signin : email and password, posted on to Garmin's own sign-in. */
export async function submitSignIn(request: Request, env: Env): Promise<Response> {
  const service = serviceName(env);
  if (!isSameOrigin(request)) return messagePage(service, "Request refused", "Sent from another site.", 403);
  if (!(await withinLimit(env, request, "signin"))) return tooMany(env);
  const current = await loadState(env, request);
  if (!current || current.state.status !== "pending") {
    return messagePage(service, "Link expired", "This page expired.", 400, { href: "/link", label: "Start again" });
  }
  const form = await request.formData();
  const email = String(form.get("email") ?? "").trim().slice(0, 254);
  const password = String(form.get("password") ?? "");
  if (!email || !password || password.length > 512) return linkPage(request, env, "Enter your email and password", email);
  // Per account as well as per address, so the form cannot be used to guess someone's password.
  if (!(await withinEmailLimit(env, email))) return linkPage(request, env, "Too many attempts. Wait a few minutes.", email);

  const result = await signIn(email, password);
  if (result.kind === "code") {
    const sealed = await seal(env.MASTER_SECRET, "sso", JSON.stringify(result.pending), current.lid);
    const pending: PendingSso = { sealed, tries: 0 };
    await env.OAUTH_KV.put(ssoKey(current.lid), JSON.stringify(pending), { expirationTtl: SSO_SECONDS });
    return codePage(service);
  }
  return afterGarmin(request, env, current, result, email);
}

/** POST /link/code : the code Garmin emailed, in the same Garmin sign-in session. */
export async function submitCode(request: Request, env: Env): Promise<Response> {
  const service = serviceName(env);
  if (!isSameOrigin(request)) return messagePage(service, "Request refused", "Sent from another site.", 403);
  if (!(await withinLimit(env, request, "signin"))) return tooMany(env);
  const current = await loadState(env, request);
  const stored = current ? await env.OAUTH_KV.get<PendingSso>(ssoKey(current.lid), "json") : null;
  const opened = current && stored ? await unseal(env.MASTER_SECRET, "sso", stored.sealed, current.lid) : null;
  if (!current || !stored || !opened || current.state.status !== "pending") {
    if (current) await env.OAUTH_KV.delete(ssoKey(current.lid));
    return messagePage(service, "Sign-in expired", "Took too long.", 400, { href: "/link", label: "Start again" });
  }
  const form = await request.formData();
  const code = String(form.get("code") ?? "").replace(/\s+/g, "");
  if (!/^[0-9A-Za-z]{4,10}$/.test(code)) return codePage(service, "Enter the code from Garmin's email");

  const result = await submitGarminCode(JSON.parse(opened) as PendingCode, code);
  if (result.kind === "wrong_code" && stored.tries + 1 < MAX_CODE_TRIES) {
    await env.OAUTH_KV.put(ssoKey(current.lid), JSON.stringify({ ...stored, tries: stored.tries + 1 }), { expirationTtl: SSO_SECONDS });
    return codePage(service, "Wrong code. Try the newest email.");
  }
  await env.OAUTH_KV.delete(ssoKey(current.lid));
  if (result.kind === "wrong_code") return linkPage(request, env, "Wrong code. Sign in again for a new one.");
  return afterGarmin(request, env, current, result);
}

async function afterGarmin(
  request: Request,
  env: Env,
  current: { lid: string; state: LinkState },
  result: SignInResult,
  email = "",
): Promise<Response> {
  switch (result.kind) {
    case "tokens": {
      const linked = await completeLink(env, current.lid, current.state, result.tokens, "garmin.com");
      if (!linked.ok) return linkPage(request, env, linked.message, email);
      // This browser typed the Garmin password, so it is the account's owner: sign it in directly.
      const claim = await loadClaim(env, linked.claim);
      await env.OAUTH_KV.delete(await claimKey(linked.claim));
      await env.OAUTH_KV.delete(linkKey(current.lid));
      if (!claim) return linkPage(request, env, "Something went wrong. Try again.", email);
      return signedIn(env, claim.state, safeReturnTo(current.state.returnTo));
    }
    case "invalid":
      return linkPage(request, env, "Wrong email or password", email);
    case "refused":
      return linkPage(
        request,
        env,
        "Garmin is blocking sign-ins here right now. Try later, or sign in from your computer.",
        email,
      );
    default:
      return linkPage(request, env, "Garmin's sign-in failed. Try again in a minute.", email);
  }
}

async function withinEmailLimit(env: Env, email: string): Promise<boolean> {
  if (!env.LINK_LIMITER) return true;
  try {
    return (await env.LINK_LIMITER.limit({ key: `signin-email:${await sha256Hex(email.toLowerCase())}` })).success;
  } catch {
    return true;
  }
}

/** POST /link/ticket (experimental browser-only path) */
export async function submitTicket(request: Request, env: Env): Promise<Response> {
  const service = serviceName(env);
  if (env.ENABLE_TICKET_LINK !== "true") return messagePage(service, "Not available", "Turned off.", 404);
  if (!isSameOrigin(request)) return messagePage(service, "Request refused", "Sent from another site.", 403);
  if (!(await withinLimit(env, request, "ticket"))) return tooMany(env);
  const current = await loadState(env, request);
  if (!current || current.state.status !== "pending") {
    return messagePage(service, "Link expired", "This page expired.", 400, { href: "/link", label: "Start again" });
  }
  const form = await request.formData();
  const ticket = /ST-[A-Za-z0-9._-]{8,200}/.exec(String(form.get("ticket") ?? ""))?.[0];
  if (!ticket) return linkPage(request, env, "No Garmin ticket in that address.");

  const tokens = await exchangeServiceTicket("garmin.com", ticket);
  if (!tokens) {
    return linkPage(request, env, "Garmin refused that ticket. Sign in again and paste faster.");
  }
  const result = await completeLink(env, current.lid, current.state, tokens, "garmin.com");
  if (!result.ok) return linkPage(request, env, result.message);
  // This browser is the one that signed in at Garmin, so it claims directly.
  return redirect(`/link/claim?t=${result.claim}`);
}

/** POST /api/link/complete (called by the helper on the user's machine) */
export async function completeFromHelper(request: Request, env: Env): Promise<Response> {
  if (!(await withinLimit(env, request, "complete"))) {
    return json({ error: "rate_limited", message: "Too many attempts. Wait a minute." }, 429);
  }
  const text = await readCapped(request, MAX_UPLOAD_BYTES);
  if (text === null) return json({ error: "too_large", message: "Request too large." }, 413);
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ error: "invalid_request", message: "Body must be a JSON object." }, 400);
  }

  const code = normalizeCode(body.code);
  if (code.length < 16) return json({ error: "invalid_code", message: "Pairing code is missing or malformed." }, 400);
  const pair = await env.OAUTH_KV.get<{ lid: string }>(await pairKey(code), "json");
  const state = pair ? await env.OAUTH_KV.get<LinkState>(linkKey(pair.lid), "json") : null;
  if (!pair || !state || state.status !== "pending" || state.code !== code) {
    return json({ error: "invalid_code", message: "Pairing code is not valid or has expired. Reload the page for a new one." }, 404);
  }

  const tokens = validateTokens(body.tokens);
  if (!tokens) return json({ error: "invalid_tokens", message: "Tokens are missing or malformed." }, 400);
  const domain: GarminDomain = isGarminDomain(body.domain) ? body.domain : "garmin.com";

  const result = await completeLink(env, pair.lid, state, tokens, domain);
  if (!result.ok) return json({ error: result.error, message: result.message }, result.status);
  return json({
    ok: true,
    display_name: result.displayName,
    full_name: result.fullName,
    claim_url: `${new URL(request.url).origin}/link/claim?t=${result.claim}`,
  });
}

type CompleteResult =
  | { ok: true; displayName: string; fullName: string; claim: string }
  | { ok: false; error: string; message: string; status: number };

/**
 * Verify whose tokens these are by asking Garmin, store them in that user's
 * account object, and issue the one-time claim that signs a browser in.
 */
async function completeLink(env: Env, lid: string, state: LinkState, tokens: GarminTokens, domain: GarminDomain): Promise<CompleteResult> {
  const lookup = await fetchProfile(domain, tokens.di_token);
  if (!lookup.ok) {
    // Each refused upload costs a call to Garmin in this service's name, so a code only survives a few.
    state.failures = (state.failures ?? 0) + 1;
    if (state.failures >= MAX_FAILED_UPLOADS) {
      await env.OAUTH_KV.delete(linkKey(lid));
      await env.OAUTH_KV.delete(await pairKey(state.code));
    } else {
      await saveState(env, lid, state);
    }
    return {
      ok: false,
      error: "garmin_rejected",
      status: 400,
      message: `Garmin did not accept these tokens (HTTP ${lookup.status || "network error"}). Sign in again.`,
    };
  }
  const { profile } = lookup;
  const userId = accountKey(domain, profile.profileId);
  const account = env.GARMIN_ACCOUNT.getByName(userId);

  if (inviteCodes(env).length > 0 && !state.invited) {
    const existing = await account.status();
    if (existing.state === "unlinked") {
      return {
        ok: false,
        error: "invite_required",
        status: 403,
        message: "This service is invite-only and this Garmin account has not been linked here before. Start again with an invite code.",
      };
    }
  }

  // Self-hosted for one person: the first Garmin account to link owns the server.
  if (env.SINGLE_USER === "true") {
    const owner = await env.OAUTH_KV.get(OWNER_KEY);
    if (owner && owner !== userId) {
      return { ok: false, error: "private_server", status: 403, message: "This is a private server for one Garmin account." };
    }
    if (!owner) await env.OAUTH_KV.put(OWNER_KEY, userId);
  }

  const stored = await account.link({ userId, tokens, profile, domain });
  if (!stored.ok) {
    return { ok: false, error: stored.reason, status: 400, message: "These tokens could not be stored for that Garmin account. Sign in again." };
  }
  // The operator's user list. Awaited because later events only attach to a user it knows; it never throws.
  await recordLink(env, { userId, profileId: profile.profileId, domain, displayName: profile.displayName, fullName: profile.fullName });
  // Starts the free trial on first link; a returning account keeps the one it had.
  if (billingEnabled(env)) await ensureBilling(env, userId);

  const claim = randomId(24);
  const linked: LinkState = {
    ...state,
    status: "linked",
    userId,
    displayName: profile.displayName,
    fullName: profile.fullName,
  };
  await saveState(env, lid, linked);
  await env.OAUTH_KV.put(await claimKey(claim), JSON.stringify({ lid }), { expirationTtl: LINK_SECONDS });
  await env.OAUTH_KV.delete(await pairKey(state.code));
  return { ok: true, displayName: profile.displayName, fullName: profile.fullName, claim };
}
