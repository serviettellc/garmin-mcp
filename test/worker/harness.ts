/** Shared pieces for the Workers-runtime tests: a cookie-keeping browser, the linking helper, the OAuth dance, MCP calls. */
import { applyD1Migrations, env, reset, runInDurableObject, SELF, type D1Migration } from "cloudflare:test";
import type { Env } from "../../src/env";
import { afterEach, beforeEach, expect } from "vitest";
import { fakeTokens, mockGarmin, PROFILE } from "./helpers";

export const ORIGIN = "https://gm.example";
export const REDIRECT = "http://localhost:9999/cb";
export const testBindings = env as unknown as Env;
/** The Garmin mock for the running test; replaced before each one. */
export let garmin: ReturnType<typeof mockGarmin>;

/** The real D1 binding, kept here because a test may take `DB` out of the environment. */
export const db = testBindings.DB!;

/** Create the tracking tables. `reset()` drops them along with the data, so this runs before every test. */
export async function migrateDatabase(): Promise<void> {
  await applyD1Migrations(db, (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS);
}

/**
 * Tool-call counts are written after the response has gone out. D1 answers in
 * the order it was asked, so once it has answered this, those writes are in.
 */
export async function trackingSettled(): Promise<void> {
  await db.prepare("SELECT 1").run();
}

/** Call once at the top of a test file: a fresh Garmin mock and empty storage for every test. */
export function useFreshWorld(): void {
  beforeEach(async () => {
    garmin = mockGarmin();
    await migrateDatabase();
  });
  afterEach(async () => {
    garmin.restore();
    await trackingSettled(); // or reset() would cut a pending write off mid-flight
    await reset(); // each test starts with empty KV and no Durable Objects
  });
}

/** Minimal browser: keeps cookies, never follows redirects on its own. */
let addresses = 0;

export class Browser {
  private cookies = new Map<string, string>();
  /** Each browser is a different visitor as far as the per-address limiter can tell. */
  readonly address = `198.51.100.${(addresses++ % 250) + 1}`;

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set("Cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    if (init.method === "POST" && !headers.has("Origin")) headers.set("Origin", ORIGIN);
    if (!headers.has("CF-Connecting-IP")) headers.set("CF-Connecting-IP", this.address);
    const response = await SELF.fetch(path.startsWith("http") ? path : `${ORIGIN}${path}`, { ...init, headers, redirect: "manual" });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const index = pair!.indexOf("=");
      const name = pair!.slice(0, index);
      const value = pair!.slice(index + 1);
      if (/Max-Age=0/i.test(cookie) || value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }

  post(path: string, form: Record<string, string>): Promise<Response> {
    return this.fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    });
  }

  hasCookie(name: string): boolean {
    return this.cookies.has(name);
  }
}

export async function registerClient(): Promise<string> {
  const response = await SELF.fetch(`${ORIGIN}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test <b>Client</b>",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

export async function pkce() {
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return { verifier, challenge };
}

let helpers = 0;

/** What helper/connect.py does once it has signed in to Garmin: upload the tokens with the pairing code. */
export async function runHelper(code: string, tokens: unknown = fakeTokens(), domain = "garmin.com"): Promise<Response> {
  return SELF.fetch(`${ORIGIN}/api/link/complete`, {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": `203.0.113.${(helpers++ % 250) + 1}` },
    body: JSON.stringify({ code, tokens, domain }),
  });
}

export async function pairingCode(browser: Browser, path = "/link"): Promise<string> {
  const page = await browser.fetch(path);
  expect(page.status).toBe(200);
  const code = /--code ([A-Z0-9-]+)/.exec(await page.text())?.[1];
  expect(code).toBeTruthy();
  return code!;
}

export const claimToken = (claimUrl: string) => new URL(claimUrl).searchParams.get("t")!;

/**
 * Link a Garmin account and sign this browser in: the browser shows the code,
 * the helper uploads tokens, and the claim link it gets back is opened in the
 * same browser (as it would be on the user's own machine).
 */
export async function linkGarmin(browser: Browser, returnTo = "/account", profile = PROFILE) {
  garmin.profile(profile);
  const code = await pairingCode(browser, `/link?return=${encodeURIComponent(returnTo)}`);

  const complete = await runHelper(code);
  expect(complete.status).toBe(200);
  const result = (await complete.json()) as { ok: boolean; full_name: string; claim_url: string };
  expect(result).toMatchObject({ ok: true, full_name: profile.fullName });
  expect(result.claim_url).toMatch(new RegExp(`^${ORIGIN}/link/claim\\?t=`));

  expect(await (await browser.fetch("/api/link/status")).json()).toEqual({ status: "linked" });
  const confirmPage = await browser.fetch(result.claim_url);
  expect(await confirmPage.text()).toContain(profile.fullName);
  expect(browser.hasCookie("__Host-gmcp-session")).toBe(false); // opening the link alone signs nobody in
  const confirmed = await browser.post("/link/confirm", { t: claimToken(result.claim_url) });
  expect(confirmed.status).toBe(302);
  return { code, claimUrl: result.claim_url, location: confirmed.headers.get("Location")! };
}

/** Run the whole OAuth dance and return an access token. */
export async function connect(browser: Browser, options: { write: boolean; scope?: string }) {
  const clientId = await registerClient();
  const { verifier, challenge } = await pkce();
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: options.scope ?? "garmin:read garmin:write",
    state: "st4te",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
  });
  const authorizePath = `/authorize?${query}`;

  let consent = await browser.fetch(authorizePath);
  if (consent.status === 302) {
    // Unknown browser: sent to link first, then straight back to the same request.
    const toLink = consent.headers.get("Location")!;
    expect(toLink).toMatch(/^\/link\?return=/);
    const linked = await linkGarmin(browser, new URL(toLink, ORIGIN).searchParams.get("return")!);
    expect(linked.location).toBe(authorizePath);
    consent = await browser.fetch(authorizePath);
  }
  expect(consent.status).toBe(200);
  const html = await consent.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
  expect(handle).toBeTruthy();

  const form: Record<string, string> = { handle: handle!, decision: "approve" };
  if (options.write) form.allow_write = "on";
  const approved = await browser.post("/authorize", form);
  expect(approved.status).toBe(302);
  const callback = new URL(approved.headers.get("Location")!);
  expect(callback.origin + callback.pathname).toBe(REDIRECT);
  expect(callback.searchParams.get("state")).toBe("st4te");

  const token = await SELF.fetch(`${ORIGIN}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
      resource: `${ORIGIN}/mcp`,
    }).toString(),
  });
  expect(token.status).toBe(200);
  const tokens = (await token.json()) as { access_token: string; refresh_token?: string; scope?: string };
  return { ...tokens, consentHtml: html, clientId };
}

let rpcId = 0;
export async function mcp(token: string, method: string, params: unknown = {}, suffix = ""): Promise<any> {
  const response = await SELF.fetch(`${ORIGIN}/mcp${suffix}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const text = await response.text();
  const payload = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .at(-1)
    : text;
  try {
    return { status: response.status, ...(JSON.parse(payload ?? "{}") as object) };
  } catch {
    return { status: response.status, raw: text };
  }
}

export async function callTool(token: string, name: string, args: Record<string, unknown> = {}, suffix = "") {
  const response = await mcp(token, "tools/call", { name, arguments: args }, suffix);
  const result = response.result as { content?: Array<{ text: string }>; isError?: boolean } | undefined;
  return { response, isError: result?.isError === true, text: result?.content?.[0]?.text ?? "" };
}
