import connectScript from "../helper/connect.py";
import { ConfigError, requireMasterSecret, serviceName, type Env } from "./env";
import { BREAKER_KEY } from "./garmin/account";
import { verifyToken } from "./lib/crypto";
import { withinLimit } from "./lib/limit";
import { voidBefore } from "./lib/revocation";
import type { DownloadTokenPayload } from "./mcp/server";
import { oauthStack } from "./oauth";
import { billingEnabled, stripeWebhook } from "./billing";
import { billingAction, billingPage } from "./web/billing";
import { homePage } from "./web/home";
import { renewSession } from "./web/session";
import { accountPage, checkConnection, disconnect, revokeGrant, signInLink, signOut } from "./web/account";
import { adminPage } from "./web/admin";
import { authorize } from "./web/authorize";
import { consolePage, consoleRun, consoleTools } from "./web/console";
import { json, messagePage } from "./web/html";
import {
  cancelLink,
  claimPage,
  completeFromHelper,
  confirmLink,
  linkPage,
  linkStatus,
  submitInvite,
  submitCode,
  submitSignIn,
  submitTicket,
} from "./web/link";

export { GarminAccount } from "./garmin/account";

const CANARY_KEY = "gmcp:canary";
const PURGE_CURSOR_KEY = "gmcp:purge-cursor";

/** The one public origin this request should be served on, or a response sending it there. */
function resolveOrigin(request: Request, env: Env): string | Response {
  const url = new URL(request.url);
  const pinned = env.PUBLIC_URL?.trim().replace(/\/+$/, "");
  if (!pinned || pinned === url.origin) return url.origin;
  if (request.method === "GET" || request.method === "HEAD") {
    return Response.redirect(`${pinned}${url.pathname}${url.search}`, 308);
  }
  return new Response("This service is served from another address.", { status: 421 });
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method;

  if (pathname === "/healthz") return health(env);

  // Everything below needs the signing key; fail loudly rather than half-work.
  requireMasterSecret(env);

  const origin = resolveOrigin(request, env);
  if (origin instanceof Response) return origin;
  const stack = oauthStack(origin);

  // The MCP endpoint and its protected-resource metadata.
  if (pathname === "/mcp" || pathname.startsWith("/mcp/") || pathname.startsWith("/.well-known/oauth-protected-resource")) {
    return stack.resourceServer.fetch(request, env, ctx);
  }

  if (pathname === "/authorize" && (method === "GET" || method === "POST")) return authorize(request, env, stack);

  if (pathname === "/" && method === "GET") return homePage(serviceName(env), origin, { billing: billingEnabled(env) });
  if (pathname === "/connect.py" && method === "GET") return helperScript(origin);
  if (pathname.startsWith("/dl/") && method === "GET") return download(env, pathname.slice(4));

  if (pathname === "/link") {
    if (method === "GET") return linkPage(request, env);
    if (method === "POST") return submitInvite(request, env);
  }
  if (method === "POST") {
    switch (pathname) {
      case "/link/confirm":
        return confirmLink(request, env);
      case "/link/cancel":
        return cancelLink(request, env);
      case "/link/signin":
        return submitSignIn(request, env);
      case "/link/code":
        return submitCode(request, env);
      case "/link/ticket":
        return submitTicket(request, env);
      case "/api/link/complete":
        return completeFromHelper(request, env);
      case "/account/check":
        return checkConnection(request, env, stack);
      case "/account/sign-in-link":
        return signInLink(request, env);
      case "/account/revoke":
        return revokeGrant(request, env, stack);
      case "/account/disconnect":
        return disconnect(request, env, stack);
      case "/account/signout":
        return signOut(request, env);
      case "/console/run":
        return consoleRun(request, env, origin);
      case "/billing/checkout":
        return billingAction(request, env, "checkout");
      case "/billing/portal":
        return billingAction(request, env, "portal");
      case "/stripe/webhook":
        return stripeWebhook(request, env);
    }
  }
  if (method === "GET") {
    if (pathname === "/api/link/status") return linkStatus(request, env);
    if (pathname === "/link/claim") return claimPage(request, env);
    if (pathname === "/account") return accountPage(request, env, stack);
    if (pathname === "/billing") return billingPage(request, env);
    if (pathname === "/admin") {
      // Null for everyone but an admin; they get the same 404 as any unknown path, below.
      const admin = await adminPage(request, env);
      if (admin) return admin;
    }
    if (pathname === "/console") return consolePage(request, env);
    if (pathname === "/console/tools.json") return consoleTools(request, env);
  }

  // Anyone may register an OAuth client, and each registration is a stored record.
  if (pathname === "/oauth/register" && method === "POST" && !(await withinLimit(env, request, "register"))) {
    return json({ error: "temporarily_unavailable", error_description: "Too many registrations from this address." }, 429);
  }

  // Discovery, dynamic client registration, the token endpoint; 404 for anything else.
  return stack.authorizationServer.fetch(request, env, ctx);
}

function helperScript(origin: string): Response {
  return new Response(connectScript.replace('"__SERVER__"', JSON.stringify(origin)), {
    headers: {
      "Content-Type": "text/x-python; charset=utf-8",
      "Content-Disposition": 'inline; filename="connect.py"',
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** A signed, expiring link created by a tool: stream one file from Garmin to whoever holds the link. */
async function download(env: Env, token: string): Promise<Response> {
  const payload = await verifyToken<DownloadTokenPayload>(requireMasterSecret(env), "download", token);
  if (!payload) return new Response("This download link is invalid or has expired.", { status: 404 });
  // Revoking an app or disconnecting voids the links handed out before it.
  if (!(payload.iat >= (await voidBefore(env, payload.uid, "downloads")))) {
    return new Response("This download link is invalid or has expired.", { status: 404 });
  }

  const result = await env.GARMIN_ACCOUNT.getByName(payload.uid).request({
    method: "GET",
    path: payload.path,
    query: payload.query,
    accept: payload.accept ?? "*/*",
    binary: true,
    timeoutMs: 60_000,
    tool: "download",
  });
  if (!result.ok) return new Response(result.message, { status: result.code === "rate_limited" ? 429 : 502 });
  if (result.status >= 400 || !result.bytes) {
    return new Response(`Garmin could not provide this file (HTTP ${result.status}).`, { status: result.status === 404 ? 404 : 502 });
  }
  const filename = payload.filename.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "download";
  return new Response(result.bytes, {
    headers: {
      "Content-Type": result.contentType || "application/octet-stream",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function health(env: Env): Promise<Response> {
  const configured = typeof env.MASTER_SECRET === "string" && env.MASTER_SECRET.length >= 32;
  let breakerUntil = 0;
  let canary: unknown = null;
  try {
    breakerUntil = Number(await env.OAUTH_KV.get(BREAKER_KEY)) || 0;
    canary = await env.OAUTH_KV.get(CANARY_KEY, "json");
  } catch {
    // KV trouble shows up as configured-but-unknown; do not fail the probe itself.
  }
  const blocked = breakerUntil > Date.now();
  return json({ ok: configured && !blocked, configured, garmin_blocking: blocked, canary }, configured ? 200 : 503);
}

/** Daily: clear out expired OAuth records and, if configured, check one account still works end to end. */
async function nightly(env: Env): Promise<void> {
  try {
    const origin = env.PUBLIC_URL?.trim().replace(/\/+$/, "") || "https://garmin-mcp.invalid";
    // Each run sweeps one batch and remembers where it stopped; without the cursor
    // every run would re-check the same first records and never reach the rest.
    const cursor = (await env.OAUTH_KV.get(PURGE_CURSOR_KEY)) ?? undefined;
    const result = await oauthStack(origin).authorizationServer.purgeExpiredData(env, { batchSize: 100, cursor });
    if (result.cursor) await env.OAUTH_KV.put(PURGE_CURSOR_KEY, result.cursor);
    else await env.OAUTH_KV.delete(PURGE_CURSOR_KEY);
  } catch (error) {
    console.error("purge failed", error instanceof Error ? error.message : String(error));
  }

  const canaryUser = env.CANARY_USER_ID?.trim();
  if (!canaryUser) return;
  const result = await env.GARMIN_ACCOUNT.getByName(canaryUser).request({
    method: "GET",
    path: "/userprofile-service/socialProfile",
    tool: "canary",
  });
  const ok = result.ok && result.status === 200;
  const detail = result.ok ? `HTTP ${result.status}` : result.code;
  if (!ok) console.error("canary failed", detail);
  await env.OAUTH_KV.put(CANARY_KEY, JSON.stringify({ at: new Date().toISOString(), ok, detail }));
}

/** Pages a signed-in person opens; visiting one keeps the browser signed in. */
const RENEWING_PAGES = new Set(["/", "/account", "/billing", "/console", "/admin", "/authorize"]);

async function withRenewedSession(request: Request, env: Env, response: Response): Promise<Response> {
  if (request.method !== "GET" || !RENEWING_PAGES.has(new URL(request.url).pathname)) return response;
  if (response.headers.getSetCookie().some((line) => line.startsWith("__Host-gmcp-session="))) return response;
  const cookie = await renewSession(request, env);
  if (!cookie) return response;
  const renewed = new Response(response.body, response);
  renewed.headers.append("Set-Cookie", cookie);
  return renewed;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const response = await route(request, env, ctx);
      return await withRenewedSession(request, env, response);
    } catch (error) {
      if (error instanceof ConfigError) {
        console.error(error.message);
        return messagePage(serviceName(env), "Service not configured", "The operator has not finished setting this service up.", 503);
      }
      console.error("unhandled", error instanceof Error ? (error.stack ?? error.message) : String(error));
      return messagePage(serviceName(env), "Something went wrong", "An unexpected error occurred. Try again.", 500);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(nightly(env));
  },
} satisfies ExportedHandler<Env>;
