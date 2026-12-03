import type { Env } from "./env";

/**
 * Billing: a free trial per account, then a monthly Stripe subscription.
 *
 * Off unless STRIPE_SECRET_KEY and STRIPE_PRICE_ID are set. The record lives in
 * KV under the account id and, unlike everything else, survives "Disconnect":
 * otherwise disconnecting and linking again would start a new trial. It holds
 * only dates, Stripe ids and the subscription status.
 */

export interface BillingRecord {
  trialStartedAt: number;
  customerId?: string;
  subscriptionId?: string;
  /** Stripe subscription status: active, trialing, past_due, canceled, unpaid, incomplete… */
  status?: string;
  /** End of the paid period, ms. */
  periodEnd?: number;
  cancelAtPeriodEnd?: boolean;
  updatedAt: number;
}

export type Entitlement =
  | { ok: true; kind: "off" | "exempt" }
  | { ok: true; kind: "trial"; trialEndsAt: number }
  | { ok: true; kind: "paid"; status: string; periodEnd?: number; cancelAtPeriodEnd?: boolean }
  | { ok: false; trialEndsAt: number; status?: string };

export const PRICE_LABEL = "$6/month";
const DAY = 86_400_000;
/** Statuses that keep access. past_due: Stripe is still retrying the card. */
const PAID_STATUSES = new Set(["active", "trialing", "past_due"]);

const key = (userId: string) => `gmcp:billing:${userId}`;

export function billingEnabled(env: Env): boolean {
  return Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_PRICE_ID);
}

export function trialDays(env: Env): number {
  const days = Number(env.TRIAL_DAYS ?? "3");
  return Number.isFinite(days) && days >= 0 ? days : 3;
}

function isExempt(env: Env, userId: string): boolean {
  return (env.BILLING_EXEMPT_USER_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .includes(userId);
}

export async function getBilling(env: Env, userId: string): Promise<BillingRecord | null> {
  return env.OAUTH_KV.get<BillingRecord>(key(userId), "json");
}

async function putBilling(env: Env, userId: string, record: BillingRecord): Promise<void> {
  await env.OAUTH_KV.put(key(userId), JSON.stringify(record));
}

/** The account's billing record, starting its trial now if it has none. */
export async function ensureBilling(env: Env, userId: string): Promise<BillingRecord> {
  const existing = await getBilling(env, userId);
  if (existing) return existing;
  const now = Date.now();
  const record: BillingRecord = { trialStartedAt: now, updatedAt: now };
  await putBilling(env, userId, record);
  return record;
}

export async function entitlement(env: Env, userId: string, now = Date.now()): Promise<Entitlement> {
  if (!billingEnabled(env)) return { ok: true, kind: "off" };
  if (isExempt(env, userId)) return { ok: true, kind: "exempt" };
  const record = await ensureBilling(env, userId);
  if (record.status && PAID_STATUSES.has(record.status)) {
    return { ok: true, kind: "paid", status: record.status, periodEnd: record.periodEnd, cancelAtPeriodEnd: record.cancelAtPeriodEnd };
  }
  const trialEndsAt = record.trialStartedAt + trialDays(env) * DAY;
  if (now < trialEndsAt) return { ok: true, kind: "trial", trialEndsAt };
  return { ok: false, trialEndsAt, status: record.status };
}

/** What an AI app is told when the account has no access. */
export function paywallMessage(env: Env, origin: string): string {
  return (
    `This Garmin MCP account's ${trialDays(env)}-day free trial has ended, so no Garmin tool can run. ` +
    `It costs ${PRICE_LABEL}. Tell the user to subscribe at ${origin}/billing (it opens a Stripe checkout), ` +
    "then try again once they say they have. Do not retry before that."
  );
}

// ── Stripe ───────────────────────────────────────────────────────────────────

type StripeObject = Record<string, unknown>;

export class StripeError extends Error {}

function encodeForm(params: Record<string, unknown>, prefix = "", out = new URLSearchParams()): URLSearchParams {
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    const field = prefix ? `${prefix}[${name}]` : name;
    if (Array.isArray(value)) value.forEach((item, index) => encodeForm({ [index]: item }, field, out));
    else if (typeof value === "object") encodeForm(value as Record<string, unknown>, field, out);
    else out.append(field, String(value));
  }
  return out;
}

export async function stripe(env: Env, method: "GET" | "POST", path: string, params: Record<string, unknown> = {}): Promise<StripeObject> {
  if (!env.STRIPE_SECRET_KEY) throw new StripeError("Stripe is not configured");
  const form = encodeForm(params).toString();
  const url = `https://api.stripe.com/v1${path}${method === "GET" && form ? `?${form}` : ""}`;
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body: method === "POST" ? form : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await response.json().catch(() => ({}))) as StripeObject;
  if (!response.ok) {
    const message = (data.error as { message?: string } | undefined)?.message ?? `HTTP ${response.status}`;
    throw new StripeError(`Stripe ${method} ${path}: ${message}`);
  }
  return data;
}

async function customerFor(env: Env, userId: string, name: string): Promise<{ record: BillingRecord; customerId: string }> {
  const record = await ensureBilling(env, userId);
  if (record.customerId) return { record, customerId: record.customerId };
  const customer = await stripe(env, "POST", "/customers", { name: name || undefined, metadata: { user_id: userId } });
  const customerId = String(customer.id);
  const updated = { ...record, customerId, updatedAt: Date.now() };
  await putBilling(env, userId, updated);
  return { record: updated, customerId };
}

/** A Stripe Checkout page for the monthly subscription. */
export async function checkoutUrl(env: Env, userId: string, name: string, origin: string): Promise<string> {
  const { customerId } = await customerFor(env, userId, name);
  const session = await stripe(env, "POST", "/checkout/sessions", {
    mode: "subscription",
    customer: customerId,
    client_reference_id: userId,
    line_items: [{ price: env.STRIPE_PRICE_ID, quantity: 1 }],
    allow_promotion_codes: true,
    subscription_data: { metadata: { user_id: userId } },
    success_url: `${origin}/billing?session={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/billing`,
  });
  return String(session.url);
}

/** Stripe's customer portal: change card, see invoices, cancel. */
export async function portalUrl(env: Env, userId: string, origin: string): Promise<string | null> {
  const record = await getBilling(env, userId);
  if (!record?.customerId) return null;
  const session = await stripe(env, "POST", "/billing_portal/sessions", {
    customer: record.customerId,
    return_url: `${origin}/billing`,
    configuration: env.STRIPE_PORTAL_CONFIG || undefined,
  });
  return String(session.url);
}

/** Copy a Stripe subscription onto the account it belongs to. */
async function applySubscription(env: Env, userId: string, subscription: StripeObject): Promise<void> {
  const record = await ensureBilling(env, userId);
  const items = (subscription.items as { data?: Array<{ current_period_end?: number }> } | undefined)?.data ?? [];
  const periodEndSeconds = (subscription.current_period_end as number | undefined) ?? items[0]?.current_period_end;
  await putBilling(env, userId, {
    ...record,
    customerId: typeof subscription.customer === "string" ? subscription.customer : record.customerId,
    subscriptionId: String(subscription.id),
    status: String(subscription.status),
    periodEnd: typeof periodEndSeconds === "number" ? periodEndSeconds * 1000 : record.periodEnd,
    cancelAtPeriodEnd: subscription.cancel_at_period_end === true,
    updatedAt: Date.now(),
  });
}

/**
 * Back from Checkout: read the session and its subscription straight from Stripe,
 * so the page is right even before the webhook arrives. Only for the signed-in account.
 */
export async function syncCheckoutSession(env: Env, userId: string, sessionId: string): Promise<boolean> {
  if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return false;
  const session = await stripe(env, "GET", `/checkout/sessions/${sessionId}`, { expand: ["subscription"] });
  if (session.client_reference_id !== userId) return false;
  const subscription = session.subscription;
  if (!subscription || typeof subscription !== "object") return false;
  await applySubscription(env, userId, subscription as StripeObject);
  return true;
}

// ── Webhook ──────────────────────────────────────────────────────────────────

const encoder = new TextEncoder();

async function hmacHex(secret: string, payload: string): Promise<string> {
  const keyData = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", keyData, encoder.encode(payload));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index++) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

/** Stripe-Signature: `t=<seconds>,v1=<hex>[,v1=…]`, HMAC-SHA256 over `${t}.${body}`. */
export async function verifyStripeSignature(secret: string, header: string | null, body: string, now = Date.now()): Promise<boolean> {
  if (!header) return false;
  const parts = header.split(",").map((part) => part.trim().split("=", 2) as [string, string]);
  const timestamp = Number(parts.find(([name]) => name === "t")?.[1]);
  const signatures = parts.filter(([name]) => name === "v1").map(([, value]) => value);
  if (!Number.isFinite(timestamp) || signatures.length === 0) return false;
  if (Math.abs(now / 1000 - timestamp) > 300) return false;
  const expected = await hmacHex(secret, `${timestamp}.${body}`);
  return signatures.some((signature) => safeEqual(signature, expected));
}

/** POST /stripe/webhook */
export async function stripeWebhook(request: Request, env: Env): Promise<Response> {
  if (!env.STRIPE_WEBHOOK_SECRET || !billingEnabled(env)) return new Response("not configured", { status: 404 });
  const body = await request.text();
  if (!(await verifyStripeSignature(env.STRIPE_WEBHOOK_SECRET, request.headers.get("Stripe-Signature"), body))) {
    return new Response("bad signature", { status: 400 });
  }
  const event = JSON.parse(body) as { type?: string; data?: { object?: StripeObject } };
  const object = event.data?.object ?? {};
  try {
    if (event.type === "checkout.session.completed") {
      const userId = typeof object.client_reference_id === "string" ? object.client_reference_id : null;
      if (userId && typeof object.subscription === "string") {
        await applySubscription(env, userId, await stripe(env, "GET", `/subscriptions/${object.subscription}`));
      }
    } else if (event.type?.startsWith("customer.subscription.")) {
      const userId = (object.metadata as Record<string, string> | undefined)?.user_id;
      if (userId) await applySubscription(env, userId, object);
    }
  } catch (error) {
    // A 500 makes Stripe retry later.
    console.error("stripe webhook", event.type, error instanceof Error ? error.message : String(error));
    return new Response("retry", { status: 500 });
  }
  return new Response("ok");
}
