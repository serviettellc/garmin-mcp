import { env as testEnv } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getBilling, type BillingRecord } from "../../src/billing";
import { PROFILE, type Recorded } from "./helpers";
import { Browser, callTool, connect, garmin, ORIGIN, testBindings, useFreshWorld } from "./harness";

useFreshWorld();

const USER = String(PROFILE.profileId);
const WEBHOOK_SECRET = "whsec_test_secret";
const settings: Record<string, string> = {
  STRIPE_SECRET_KEY: "sk_test_fake",
  STRIPE_PRICE_ID: "price_123",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  TRIAL_DAYS: "3",
};
const mutable = testEnv as unknown as Record<string, unknown>;

beforeEach(() => Object.assign(mutable, settings));
afterEach(() => {
  for (const name of [...Object.keys(settings), "BILLING_EXEMPT_USER_IDS"]) delete mutable[name];
});

const stripeCalls = () => garmin.calls.filter((call) => call.url.hostname === "api.stripe.com");

/** Stripe stand-in: customers, checkout sessions, the portal and subscriptions. */
function fakeStripe(subscription: Record<string, unknown> = { id: "sub_1", status: "active", customer: "cus_1", current_period_end: 1_900_000_000, metadata: { user_id: USER } }) {
  garmin.on((call: Recorded) => {
    if (call.url.hostname !== "api.stripe.com") return undefined;
    const path = call.url.pathname;
    if (call.method === "POST" && path === "/v1/customers") return Response.json({ id: "cus_1" });
    if (call.method === "POST" && path === "/v1/checkout/sessions") return Response.json({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" });
    if (call.method === "GET" && path === "/v1/checkout/sessions/cs_test_1") {
      return Response.json({ id: "cs_test_1", client_reference_id: USER, subscription });
    }
    if (call.method === "POST" && path === "/v1/billing_portal/sessions") return Response.json({ url: "https://billing.stripe.com/p/session/1" });
    if (call.method === "GET" && path === "/v1/subscriptions/sub_1") return Response.json(subscription);
    return undefined;
  });
}

async function setTrialStart(daysAgo: number): Promise<void> {
  const record: BillingRecord = { ...((await getBilling(testBindings, USER)) ?? { updatedAt: Date.now() }), trialStartedAt: Date.now() - daysAgo * 86_400_000 };
  await testBindings.OAUTH_KV.put(`gmcp:billing:${USER}`, JSON.stringify(record));
}

async function sign(body: string, timestamp = Math.floor(Date.now() / 1000), secret = WEBHOOK_SECRET): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`));
  return `t=${timestamp},v1=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const csrfFrom = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";

describe("billing", () => {
  it("lets a new account use tools during the trial, then tells the app where to pay", async () => {
    const browser = new Browser();
    const { access_token } = await connect(browser, { write: true });
    garmin.json("/device-service/deviceregistration/devices", [{ deviceId: 31 }]);

    expect((await getBilling(testBindings, USER))?.trialStartedAt).toBeGreaterThan(Date.now() - 60_000);
    expect((await callTool(access_token, "get_devices")).isError).toBe(false);
    expect(await (await browser.fetch("/billing")).text()).toContain("Free trial");

    await setTrialStart(4);
    const before = garmin.apiCalls().length;
    const blocked = await callTool(access_token, "get_devices");
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain(`${ORIGIN}/billing`);
    expect(blocked.text).toContain("$6/month");
    expect(garmin.apiCalls().length).toBe(before); // Garmin was not called
    expect(await (await browser.fetch("/billing")).text()).toContain("Trial ended");
  });

  it("does not start a new trial when an account disconnects and links again", async () => {
    const browser = new Browser();
    await connect(browser, { write: false });
    await setTrialStart(10);
    const csrf = csrfFrom(await (await browser.fetch("/account")).text());
    await browser.post("/account/disconnect", { csrf });
    const again = new Browser();
    const { access_token } = await connect(again, { write: false });
    expect((await callTool(access_token, "get_devices")).isError).toBe(true);
  });

  it("subscribes through Stripe Checkout and restores access on return", async () => {
    fakeStripe();
    const browser = new Browser();
    const { access_token } = await connect(browser, { write: false });
    await setTrialStart(5);

    const page = await (await browser.fetch("/billing")).text();
    const checkout = await browser.post("/billing/checkout", { csrf: csrfFrom(page) });
    expect(checkout.status).toBe(302);
    expect(checkout.headers.get("Location")).toBe("https://checkout.stripe.com/c/pay/cs_test_1");
    const sessionCall = stripeCalls().find((call) => call.url.pathname === "/v1/checkout/sessions")!;
    const form = new URLSearchParams(sessionCall.body);
    expect(form.get("mode")).toBe("subscription");
    expect(form.get("client_reference_id")).toBe(USER);
    expect(form.get("line_items[0][price]")).toBe("price_123");
    expect(form.get("subscription_data[metadata][user_id]")).toBe(USER);
    expect(form.get("success_url")).toBe(`${ORIGIN}/billing?session={CHECKOUT_SESSION_ID}`);
    expect(sessionCall.headers.get("Authorization")).toBe("Bearer sk_test_fake");

    const back = await (await browser.fetch("/billing?session=cs_test_1")).text();
    expect(back).toContain("subscribed");
    expect(back).toContain("Manage billing");
    garmin.json("/device-service/deviceregistration/devices", []);
    expect((await callTool(access_token, "get_devices")).isError).toBe(false);

    const portal = await browser.post("/billing/portal", { csrf: csrfFrom(back) });
    expect(portal.headers.get("Location")).toBe("https://billing.stripe.com/p/session/1");
  });

  it("accepts only signed webhooks, and a cancellation ends access", async () => {
    fakeStripe();
    const browser = new Browser();
    const { access_token } = await connect(browser, { write: false });
    await setTrialStart(5);
    const send = async (event: unknown, signature?: string) => {
      const body = JSON.stringify(event);
      return testFetch("/stripe/webhook", body, signature ?? (await sign(body)));
    };

    const active = { type: "customer.subscription.updated", data: { object: { id: "sub_1", status: "active", customer: "cus_1", metadata: { user_id: USER }, items: { data: [{ current_period_end: 1_900_000_000 }] } } } };
    expect((await send(active, "t=1,v1=00")).status).toBe(400);
    expect((await send(active, await sign(JSON.stringify(active), Math.floor(Date.now() / 1000) - 3600))).status).toBe(400); // too old
    expect((await send(active)).status).toBe(200);
    expect((await getBilling(testBindings, USER))?.periodEnd).toBe(1_900_000_000_000);
    garmin.json("/device-service/deviceregistration/devices", []);
    expect((await callTool(access_token, "get_devices")).isError).toBe(false);

    const deleted = { type: "customer.subscription.deleted", data: { object: { ...active.data.object, status: "canceled" } } };
    expect((await send(deleted)).status).toBe(200);
    expect((await callTool(access_token, "get_devices")).isError).toBe(true);

    const completed = { type: "checkout.session.completed", data: { object: { client_reference_id: USER, subscription: "sub_1" } } };
    expect((await send(completed)).status).toBe(200);
    expect((await getBilling(testBindings, USER))?.status).toBe("active");
  });

  it("never charges an exempt account, and is off without Stripe settings", async () => {
    const browser = new Browser();
    const { access_token } = await connect(browser, { write: false });
    await setTrialStart(30);
    garmin.json("/device-service/deviceregistration/devices", []);
    mutable.BILLING_EXEMPT_USER_IDS = `999, ${USER}`;
    expect((await callTool(access_token, "get_devices")).isError).toBe(false);
    delete mutable.BILLING_EXEMPT_USER_IDS;
    delete mutable.STRIPE_SECRET_KEY;
    expect((await callTool(access_token, "get_devices")).isError).toBe(false);
  });
});

async function testFetch(path: string, body: string, signature: string): Promise<Response> {
  const { SELF } = await import("cloudflare:test");
  return SELF.fetch(`${ORIGIN}${path}`, { method: "POST", headers: { "Stripe-Signature": signature, "Content-Type": "application/json" }, body });
}
