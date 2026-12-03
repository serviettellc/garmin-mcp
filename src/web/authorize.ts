import { AuthorizationError, CimdFetchError, type ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { recordEvent } from "../db/tracking";
import { SCOPE_OFFLINE, SCOPE_READ, SCOPE_WRITE, serviceName, type AuthProps, type Env } from "../env";
import { clientName, type OAuthStack } from "../oauth";
import { html, messagePage, page, redirect } from "./html";
import { isSameOrigin, readSession, type Session } from "./session";

/**
 * The OAuth authorization endpoint: who is asking, on whose behalf, for what.
 *
 * GET shows the consent page (after sending an unknown browser off to link a
 * Garmin account first). POST records the decision. The authorization request
 * itself is held server-side by the OAuth library between the two; the form
 * carries only a one-time handle bound to this browser.
 */
export async function authorize(request: Request, env: Env, stack: OAuthStack): Promise<Response> {
  const service = serviceName(env);
  try {
    return request.method === "POST"
      ? await decide(request, env, stack, service)
      : await showConsent(request, env, stack, service);
  } catch (error) {
    // Only redirect when the library has validated the client and its redirect URI.
    if (error instanceof AuthorizationError && error.redirectTo) return redirect(error.redirectTo);
    if (error instanceof AuthorizationError) {
      return messagePage(service, "This sign-in request is not valid", error.description, 400);
    }
    if (error instanceof CimdFetchError) {
      return messagePage(service, "This app could not be verified", "The app's published details could not be loaded. Try again from the app.", 400);
    }
    throw error;
  }
}

async function showConsent(request: Request, env: Env, stack: OAuthStack, service: string): Promise<Response> {
  const oauth = stack.authorizationServer.getOAuthApi(env);
  const url = new URL(request.url);
  // Validate first: nothing below runs for a malformed or untrusted request.
  const authRequest = await oauth.parseAuthRequest(request);

  const session = await readSession(request, env);
  const linkUrl = `/link?return=${encodeURIComponent(url.pathname + url.search)}`;
  if (!session) return redirect(linkUrl);

  const account = await env.GARMIN_ACCOUNT.getByName(session.uid).status();
  if (account.state !== "ok") return redirect(linkUrl);

  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  return consentPage(service, details, consent.handle, consent.headers, session);
}

async function decide(request: Request, env: Env, stack: OAuthStack, service: string): Promise<Response> {
  const oauth = stack.authorizationServer.getOAuthApi(env);
  if (!isSameOrigin(request)) return messagePage(service, "Request refused", "Sent from another site.", 403);

  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");

  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }

  const session = await readSession(request, env);
  if (!session) {
    return messagePage(service, "Signed out", "Your session ended before you answered. Start the connection again from the app.", 400);
  }
  const account = await env.GARMIN_ACCOUNT.getByName(session.uid).status();
  if (account.state !== "ok" || !account.profile) {
    return messagePage(service, "Garmin account not linked", "Link your Garmin account, then start the connection again from the app.", 400, {
      href: "/link",
      label: "Link Garmin account",
    });
  }

  // Read access is the point of connecting; write access is the user's choice.
  // offline_access lets the app stay connected without asking again each hour.
  const scope = [SCOPE_READ, SCOPE_OFFLINE];
  if (form.get("allow_write") === "on") scope.push(SCOPE_WRITE);
  const approved = await oauth.approveConsent(request, handle, { scope });

  const props: AuthProps = {
    userId: session.uid,
    profileId: account.profile.profileId,
    displayName: account.profile.displayName,
    fullName: account.profile.fullName,
  };
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId: session.uid,
    metadata: { grantedAt: Date.now() },
    scope,
    props,
  });
  if (env.DB) {
    // For the operator's list: which app, and whether it may change data.
    const client = await clientName(stack, env, approved.request.clientId);
    await recordEvent(env, session.uid, "app_connected", { client, write: scope.includes(SCOPE_WRITE) });
  }
  approved.headers.set("Location", redirectTo);
  approved.headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 302, headers: approved.headers });
}

function consentPage(service: string, details: ConsentDescription, handle: string, headers: Headers, session: Session): Response {
  const who = session.fullName || session.displayName;
  const asksWrite = details.scope.includes(SCOPE_WRITE);
  return page({
    service,
    title: `Connect ${details.clientName}`,
    eyebrow: "/allow",
    headers,
    body: html`<h1>Allow ${details.clientName}?</h1>
      <p class="lead">For ${who}'s Garmin</p>
      ${details.redirectIsLoopback
        ? html`<p class="notice warn">This app runs on your computer. Only allow it if you just started it.</p>`
        : ""}
      <form method="post">
        <input type="hidden" name="handle" value="${handle}" />
        <label class="check">
          <input type="checkbox" checked disabled />
          <span>Read your data</span>
        </label>
        <label class="check">
          <input type="checkbox" name="allow_write" ${asksWrite ? "checked" : ""} />
          <span>Change your data <span class="small muted">(workouts, weight, activities, settings)</span></span>
        </label>
        <div class="stack">
          <button class="primary block" name="decision" value="approve">Allow</button>
          <button class="block" name="decision" value="deny">Deny</button>
        </div>
      </form>
      <p class="small muted">
        ${details.clientDomain ? html`From ${details.clientDomain}. ` : html`Unverified app. `}Sends access to
        ${details.redirectHost}.
      </p>`,
  });
}
