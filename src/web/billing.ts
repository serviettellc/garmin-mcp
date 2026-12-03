import { billingEnabled, checkoutUrl, entitlement, PRICE_LABEL, portalUrl, StripeError, syncCheckoutSession, trialDays } from "../billing";
import { serviceName, type Env } from "../env";
import { html, messagePage, page, redirect } from "./html";
import { csrfToken, isSameOrigin, readSession, verifyCsrf } from "./session";

const day = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** GET /billing */
export async function billingPage(request: Request, env: Env, notice?: string): Promise<Response> {
  const service = serviceName(env);
  const session = await readSession(request, env);
  if (!session) return redirect("/link?return=%2Fbilling");
  if (!billingEnabled(env)) return messagePage(service, "Billing", "This service is free.");

  const sessionId = new URL(request.url).searchParams.get("session");
  if (sessionId) {
    try {
      if (await syncCheckoutSession(env, session.uid, sessionId)) notice = "Thanks, you're subscribed";
    } catch (error) {
      console.error("checkout sync", error instanceof Error ? error.message : String(error));
    }
  }

  const [access, csrf] = await Promise.all([entitlement(env, session.uid), csrfToken(env, session)]);
  let status: string;
  let action: "subscribe" | "manage" | "none" = "subscribe";
  if (access.ok && access.kind === "paid") {
    status =
      access.status === "past_due"
        ? "Payment failed. Update your card"
        : access.cancelAtPeriodEnd && access.periodEnd
          ? `Subscribed until ${day(access.periodEnd)}`
          : access.periodEnd
            ? `Subscribed · renews ${day(access.periodEnd)}`
            : "Subscribed";
    action = "manage";
  } else if (access.ok && access.kind === "trial") {
    status = `Free trial · ends ${day(access.trialEndsAt)}`;
  } else if (access.ok) {
    status = "Free";
    action = "none";
  } else {
    status = "Trial ended";
  }

  return page({
    service,
    title: "Billing",
    eyebrow: "/billing",
    nav: true,
    body: html`<h1>Billing</h1>
      ${notice ? html`<p class="notice">${notice}</p>` : ""}
      <dl>
        <dt>Plan</dt>
        <dd>${status}</dd>
        <dt>Price</dt>
        <dd>${trialDays(env)} days free, then ${PRICE_LABEL}</dd>
      </dl>
      ${action === "subscribe"
        ? html`<form method="post" action="/billing/checkout" class="stack">
            <input type="hidden" name="csrf" value="${csrf}" />
            <button class="primary block" type="submit">Subscribe · ${PRICE_LABEL}</button>
          </form>`
        : action === "manage"
          ? html`<form method="post" action="/billing/portal" class="stack">
              <input type="hidden" name="csrf" value="${csrf}" />
              <button class="block" type="submit">Manage billing</button>
            </form>`
          : ""}
      <p class="small muted">Payments by Stripe. Cancel any time.</p>`,
  });
}

/** POST /billing/checkout and /billing/portal */
export async function billingAction(request: Request, env: Env, kind: "checkout" | "portal"): Promise<Response> {
  const service = serviceName(env);
  if (!isSameOrigin(request)) return messagePage(service, "Request refused", "Sent from another site.", 403);
  const session = await readSession(request, env);
  if (!session) return redirect("/link?return=%2Fbilling");
  const form = await request.formData();
  if (!(await verifyCsrf(env, session, form.get("csrf")))) return messagePage(service, "Request refused", "This page is out of date. Reload it.", 403);
  if (!billingEnabled(env)) return redirect("/billing");
  const origin = new URL(request.url).origin;
  try {
    const url =
      kind === "checkout" ? await checkoutUrl(env, session.uid, session.fullName || session.displayName, origin) : await portalUrl(env, session.uid, origin);
    if (!url) return billingPage(request, env, "No subscription yet");
    return redirect(url);
  } catch (error) {
    if (!(error instanceof StripeError)) throw error;
    console.error("billing", kind, error.message);
    return billingPage(request, env, "Stripe didn't answer. Try again.");
  }
}
