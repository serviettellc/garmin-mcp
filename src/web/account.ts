import { billingEnabled, entitlement, type Entitlement } from "../billing";
import type { GrantSummary } from "@cloudflare/workers-oauth-provider";
import { forgetUser, recordEvent } from "../db/tracking";
import { SCOPE_WRITE, serviceName, type Env } from "../env";
import { withinLimit } from "../lib/limit";
import { voidAll } from "../lib/revocation";
import { clientName, type OAuthStack } from "../oauth";
import { isAdmin } from "./admin";
import { COPY_SCRIPT, formatTime, html, messagePage, page, redirect } from "./html";
import { createSignInLink } from "./link";
import { clearSessionCookie, csrfToken, isSameOrigin, readSession, verifyCsrf, type Session } from "./session";

/**
 * The signed-in user's own page: which Garmin account is linked, which apps
 * hold access, what those apps changed, and the controls to revoke or delete.
 */

async function listGrants(stack: OAuthStack, env: Env, userId: string): Promise<GrantSummary[]> {
  const oauth = stack.authorizationServer.getOAuthApi(env);
  const grants: GrantSummary[] = [];
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
    const result = await oauth.listUserGrants(userId, { limit: 100, cursor });
    grants.push(...result.items);
    cursor = result.cursor;
    if (!cursor) break;
  }
  return grants;
}

/** GET /account */
export async function accountPage(request: Request, env: Env, stack: OAuthStack, notice?: string): Promise<Response> {
  const service = serviceName(env);
  const session = await readSession(request, env);
  if (!session) return redirect("/link?return=%2Faccount");

  const account = env.GARMIN_ACCOUNT.getByName(session.uid);
  const [status, grants, audit, csrf] = await Promise.all([
    account.status(),
    listGrants(stack, env, session.uid),
    account.auditLog(25),
    csrfToken(env, session),
  ]);
  const oauth = stack.authorizationServer.getOAuthApi(env);
  const names = new Map<string, string>();
  for (const clientId of new Set(grants.map((grant) => grant.clientId))) {
    try {
      names.set(clientId, (await oauth.lookupClient(clientId))?.clientName || clientId);
    } catch {
      names.set(clientId, clientId);
    }
  }

  const who = status.profile?.fullName || status.profile?.displayName || session.fullName || "Your account";
  const mcpUrl = `${new URL(request.url).origin}/mcp`;
  const plan = planLabel(await entitlement(env, session.uid));

  return page({
    service,
    title: "Your account",
    eyebrow: "/account",
    nav: true,
    script: COPY_SCRIPT,
    body: html`<h1>${who}</h1>
      ${notice ? html`<p class="notice">${notice}</p>` : ""}
      ${status.state === "ok"
        ? html`<dl>
            <dt>Status</dt>
            <dd>Linked</dd>
            <dt>Last used</dt>
            <dd>${formatTime(status.lastUsedAt)}</dd>
            ${billingEnabled(env) ? html`<dt>Plan</dt><dd>${plan} · <a href="/billing">Billing</a></dd>` : ""}
          </dl>
          <div class="stack">
            <form method="post" action="/account/check">
              <input type="hidden" name="csrf" value="${csrf}" />
              <button class="block" type="submit">Check connection</button>
            </form>
            <form method="post" action="/account/sign-in-link">
              <input type="hidden" name="csrf" value="${csrf}" />
              <button class="block" type="submit">Sign in on another device</button>
            </form>
          </div>`
        : html`<p class="notice warn">${status.state === "needs_relink" ? "Garmin signed you out. Sign in again." : "Not linked."}</p>
            <div class="stack"><a class="button primary block" href="/link?return=%2Faccount">Connect Garmin</a></div>`}

      <h2>Connect an app</h2>
      <pre><code id="mcp-url">${mcpUrl}</code></pre>
      <button id="copy" type="button">Copy</button>

      <h2>Apps</h2>
      ${grants.length === 0
        ? html`<p class="muted">None yet</p>`
        : html`<div class="table-scroll"><table>
            ${grants.map(
              (grant) =>
                html`<tr>
                  <td>${names.get(grant.clientId) ?? grant.clientId}</td>
                  <td class="muted">${grant.scope.includes(SCOPE_WRITE) ? "Read and change" : "Read only"}</td>
                  <td>
                    <form method="post" action="/account/revoke">
                      <input type="hidden" name="csrf" value="${csrf}" />
                      <input type="hidden" name="grant" value="${grant.id}" />
                      <button class="link" type="submit">Remove</button>
                    </form>
                  </td>
                </tr>`,
            )}
          </table></div>`}

      ${audit.length === 0
        ? ""
        : html`<details>
            <summary>Recent changes</summary>
            <div class="table-scroll"><table>
              ${audit.map(
                (entry) =>
                  html`<tr>
                    <td>${formatTime(entry.ts).replace(" UTC", "").replace(" ", "\u00a0")}</td>
                    <td>${entry.tool ?? ""}</td>
                    <td>${entry.status}</td>
                  </tr>`,
              )}
            </table></div>
          </details>`}

      <h2>Account</h2>
      <div class="stack">
        <form method="post" action="/account/signout">
          <input type="hidden" name="csrf" value="${csrf}" />
          <button class="block" type="submit">Sign out</button>
        </form>
        <form method="post" action="/account/signout">
          <input type="hidden" name="csrf" value="${csrf}" />
          <input type="hidden" name="everywhere" value="1" />
          <button class="block" type="submit">Sign out everywhere</button>
        </form>
        <form method="post" action="/account/disconnect">
          <input type="hidden" name="csrf" value="${csrf}" />
          <button class="danger block" type="submit">Disconnect and delete my data</button>
        </form>
      </div>
      ${isAdmin(env, session.uid) ? html`<p class="small"><a href="/admin">Admin</a></p>` : ""}`,
  });
}

function planLabel(access: Entitlement): string {
  const day = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  if (!access.ok) return "Trial ended";
  if (access.kind === "trial") return `Free trial until ${day(access.trialEndsAt)}`;
  if (access.kind === "paid") return access.status === "past_due" ? "Payment failed" : "Subscribed";
  return "Free";
}

async function guard(request: Request, env: Env): Promise<{ session: Session; form: FormData } | Response> {
  const service = serviceName(env);
  if (!isSameOrigin(request)) return messagePage(service, "Request refused", "Sent from another site.", 403);
  const session = await readSession(request, env);
  if (!session) return redirect("/link?return=%2Faccount");
  const form = await request.formData();
  if (!(await verifyCsrf(env, session, form.get("csrf")))) {
    return messagePage(service, "Request refused", "This page is out of date. Go back, reload and try again.", 403);
  }
  return { session, form };
}

/** POST /account/check : ask Garmin whether the stored sign-in still works, renewing it if it is due. */
export async function checkConnection(request: Request, env: Env, stack: OAuthStack): Promise<Response> {
  const checked = await guard(request, env);
  if (checked instanceof Response) return checked;
  const result = await env.GARMIN_ACCOUNT.getByName(checked.session.uid).check();

  let notice: string | undefined;
  if (result.state === "ok" && result.works) {
    notice =
      result.renewed === "yes"
        ? "Working. Renewed just now."
        : result.renewed === "failed"
          ? "Working, but renewal failed. It retries automatically."
          : "Working";
  } else if (result.state === "ok") {
    notice = "Garmin didn't answer. Try again soon.";
  }
  // Any other state is already explained by the page itself.
  return accountPage(request, env, stack, notice);
}

/** POST /account/sign-in-link : a one-time link that signs another browser in to this account. */
export async function signInLink(request: Request, env: Env): Promise<Response> {
  const checked = await guard(request, env);
  if (checked instanceof Response) return checked;
  if (!(await withinLimit(env, request, "sign-in-link"))) {
    return messagePage(serviceName(env), "Slow down", "Too many attempts. Wait a minute.", 429);
  }
  const link = await createSignInLink(env, checked.session, new URL(request.url).origin);
  return page({
    service: serviceName(env),
    title: "Sign in on another device",
    eyebrow: "/account",
    nav: true,
    script: COPY_SCRIPT,
    body: html`<h1>Sign in on another device</h1>
      <p class="lead">Open within 20 minutes. Works once.</p>
      <pre><code id="mcp-url">${link}</code></pre>
      <button id="copy" type="button">Copy</button>
      <p class="notice warn" style="margin-top:20px">Don't share it. It opens your Garmin data.</p>
      <div class="stack"><a class="button block" href="/account">Back</a></div>`,
  });
}

/** POST /account/revoke */
export async function revokeGrant(request: Request, env: Env, stack: OAuthStack): Promise<Response> {
  const checked = await guard(request, env);
  if (checked instanceof Response) return checked;
  const grantId = String(checked.form.get("grant") ?? "");
  // For the operator's list, find which app this is while the grant still exists.
  const grant =
    grantId && env.DB
      ? (await listGrants(stack, env, checked.session.uid).catch(() => [])).find((item) => item.id === grantId)
      : undefined;
  // revokeGrant is scoped to the user id, so one user cannot revoke another's grant.
  if (grantId) await stack.authorizationServer.getOAuthApi(env).revokeGrant(grantId, checked.session.uid);
  if (grant) await recordEvent(env, checked.session.uid, "app_revoked", { client: await clientName(stack, env, grant.clientId) });
  // Download links the app was handed stop working with it.
  await voidAll(env, checked.session.uid, "downloads");
  return redirect("/account");
}

/** POST /account/disconnect */
export async function disconnect(request: Request, env: Env, stack: OAuthStack): Promise<Response> {
  const checked = await guard(request, env);
  if (checked instanceof Response) return checked;
  const { session } = checked;

  const oauth = stack.authorizationServer.getOAuthApi(env);
  for (const grant of await listGrants(stack, env, session.uid)) await oauth.revokeGrant(grant.id, session.uid);
  await env.GARMIN_ACCOUNT.getByName(session.uid).unlink();
  await env.OAUTH_KV.delete(`gmcp:tz:${session.uid}`);
  // Every browser session and download link for this account ends here, not just this one.
  await voidAll(env, session.uid, "sessions");
  await voidAll(env, session.uid, "downloads");
  // Last, so nothing above can write about this user again: their entry in the operator's list.
  const forgotten = await forgetUser(env, session.uid);

  const headers = new Headers();
  headers.append("Set-Cookie", clearSessionCookie());
  return page({
    service: serviceName(env),
    title: "Disconnected",
    eyebrow: "/account",
    headers,
    body: html`<h1>Disconnected</h1>
      <p class="lead">Your apps and Garmin tokens are removed.</p>
      ${forgotten ? "" : html`<p class="notice warn">Your user-list entry could not be deleted. Ask the operator to remove ${session.uid}.</p>`}
      <div class="stack"><a class="button block" href="/">Home</a></div>`,
  });
}

/** POST /account/signout : this browser only, or every browser with `everywhere`. */
export async function signOut(request: Request, env: Env): Promise<Response> {
  const checked = await guard(request, env);
  if (checked instanceof Response) return checked;
  if (checked.form.get("everywhere") === "1") await voidAll(env, checked.session.uid, "sessions");
  const headers = new Headers();
  headers.append("Set-Cookie", clearSessionCookie());
  return redirect("/", headers);
}
