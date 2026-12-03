import { describe, expect, it } from "vitest";
import { setSignInPauseForTests } from "../../src/garmin/sso";
import { fakeJwt, PROFILE, type Recorded } from "./helpers";
import { Browser, garmin, testBindings, useFreshWorld } from "./harness";

useFreshWorld();
setSignInPauseForTests(0);

const EMAIL = "runner@example.com";
const PASSWORD = "correct horse battery staple";
const SESSION_COOKIE = "__Host-gmcp-session";

/** Garmin's SSO and token endpoints, as the iOS app's sign-in page sees them. */
function fakeSso(options: { mfa?: boolean; loginStatus?: number } = {}) {
  garmin.profile(PROFILE);
  garmin.on((call: Recorded) => {
    const { hostname, pathname } = call.url;
    if (hostname === "sso.garmin.com" && call.method === "GET" && pathname === "/mobile/sso/en_US/sign-in") {
      return new Response("<html><title>Garmin SSO Portal</title></html>", {
        headers: { "Content-Type": "text/html", "Set-Cookie": "SESSION=sso-session-1; Path=/; Secure; HttpOnly" },
      });
    }
    if (hostname === "sso.garmin.com" && pathname === "/mobile/api/login") {
      if (options.loginStatus) return Response.json({ error: { "status-code": String(options.loginStatus) } }, { status: options.loginStatus });
      const body = JSON.parse(call.body) as { username: string; password: string };
      if (body.username !== EMAIL || body.password !== PASSWORD) {
        return Response.json({ responseStatus: { type: "INVALID_USERNAME_PASSWORD" } }, { status: 401 });
      }
      if (options.mfa) {
        return Response.json({ responseStatus: { type: "MFA_REQUIRED" }, customerMfaInfo: { mfaLastMethodUsed: "email" } });
      }
      return Response.json({ responseStatus: { type: "SUCCESSFUL" }, serviceTicketId: "ST-0001-password-ticket-sso" });
    }
    if (hostname === "sso.garmin.com" && pathname === "/mobile/api/mfa/verifyCode") {
      const body = JSON.parse(call.body) as { mfaVerificationCode: string };
      const sameSession = (call.headers.get("Cookie") ?? "").includes("SESSION=sso-session-1");
      if (!sameSession || body.mfaVerificationCode !== "123456") {
        return Response.json({ responseStatus: { type: "INVALID_MFA_CODE" } }, { status: 400 });
      }
      return Response.json({ responseStatus: { type: "SUCCESSFUL" }, serviceTicketId: "ST-0002-code-ticket-sso" });
    }
    if (hostname === "diauth.garmin.com" && call.body.includes("service_ticket=ST-")) {
      const form = new URLSearchParams(call.body);
      if (form.get("service_url") !== "https://mobile.integration.garmin.com/gcm/ios") return Response.json({}, { status: 400 });
      return Response.json({ access_token: fakeJwt(24 * 3600), refresh_token: "refresh-from-ticket" });
    }
    return undefined;
  });
}

async function storedValues(): Promise<string> {
  const keys = await testBindings.OAUTH_KV.list();
  const values = await Promise.all(keys.keys.map((key) => testBindings.OAUTH_KV.get(key.name)));
  return values.join("\n");
}

describe("signing in to Garmin on the link page", () => {
  it("links the account and signs this browser in, without keeping the password", async () => {
    fakeSso();
    const browser = new Browser();
    expect(await (await browser.fetch("/link?return=%2Fconsole")).text()).toContain('action="/link/signin"');

    const response = await browser.post("/link/signin", { email: EMAIL, password: PASSWORD });
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/console");
    expect(browser.hasCookie(SESSION_COOKIE)).toBe(true);
    expect(await (await browser.fetch("/account")).text()).toContain(PROFILE.fullName);

    expect(await storedValues()).not.toContain(PASSWORD);
    // Garmin got the password once, at its own sign-in.
    const withPassword = garmin.calls.filter((call) => call.body.includes(PASSWORD));
    expect(withPassword.map((call) => call.url.hostname + call.url.pathname)).toEqual(["sso.garmin.com/mobile/api/login"]);
  });

  it("asks for the emailed code and finishes in the same Garmin session", async () => {
    fakeSso({ mfa: true });
    const browser = new Browser();
    await browser.fetch("/link");

    const asked = await browser.post("/link/signin", { email: EMAIL, password: PASSWORD });
    expect(asked.status).toBe(200);
    expect(await asked.text()).toContain('action="/link/code"');
    // Reloading the link page stays on the code step.
    expect(await (await browser.fetch("/link")).text()).toContain('action="/link/code"');
    expect(await storedValues()).not.toContain(PASSWORD);

    const wrong = await browser.post("/link/code", { code: "000000" });
    expect(await wrong.text()).toContain("Wrong code. Try");
    expect(browser.hasCookie(SESSION_COOKIE)).toBe(false);

    const right = await browser.post("/link/code", { code: "123 456" });
    expect(right.status).toBe(302);
    expect(right.headers.get("Location")).toBe("/account");
    expect(browser.hasCookie(SESSION_COOKIE)).toBe(true);
    // The code step is gone once used.
    expect((await browser.post("/link/code", { code: "123456" })).status).toBe(400);
  });

  it("gives up on the code after three wrong tries", async () => {
    fakeSso({ mfa: true });
    const browser = new Browser();
    await browser.fetch("/link");
    await browser.post("/link/signin", { email: EMAIL, password: PASSWORD });
    await browser.post("/link/code", { code: "111111" });
    await browser.post("/link/code", { code: "222222" });
    const third = await browser.post("/link/code", { code: "333333" });
    expect(await third.text()).toContain("Sign in again for a new one");
    expect(await (await browser.fetch("/link")).text()).toContain('action="/link/signin"');
  });

  it("says so when Garmin does not recognise the password, and keeps the email", async () => {
    fakeSso();
    const browser = new Browser();
    await browser.fetch("/link");
    const response = await browser.post("/link/signin", { email: EMAIL, password: "wrong" });
    const text = await response.text();
    expect(text).toContain("Wrong email or password");
    expect(text).toContain(`value="${EMAIL}"`);
    expect(text).not.toContain('value="wrong"');
    expect(browser.hasCookie(SESSION_COOKIE)).toBe(false);
  });

  it("points to the helper when Garmin refuses sign-ins from the service", async () => {
    fakeSso({ loginStatus: 429 });
    const browser = new Browser();
    await browser.fetch("/link");
    const text = await (await browser.post("/link/signin", { email: EMAIL, password: PASSWORD })).text();
    expect(text).toContain("blocking sign-ins here");
  });

  it("accepts the form from a real browser that sends Origin: null with Fetch Metadata", async () => {
    fakeSso();
    const browser = new Browser();
    await browser.fetch("/link");
    const post = (site: string) =>
      browser.fetch("/link/signin", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null", "Sec-Fetch-Site": site },
        body: new URLSearchParams({ email: EMAIL, password: PASSWORD }).toString(),
      });
    expect((await post("cross-site")).status).toBe(403);
    const response = await post("same-origin");
    expect(response.status).toBe(302);
    expect(browser.hasCookie(SESSION_COOKIE)).toBe(true);
  });

  it("refuses a sign-in posted from another site", async () => {
    fakeSso();
    const browser = new Browser();
    await browser.fetch("/link");
    const response = await browser.fetch("/link/signin", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://evil.example" },
      body: new URLSearchParams({ email: EMAIL, password: PASSWORD }).toString(),
    });
    expect(response.status).toBe(403);
    expect(garmin.calls.some((call) => call.url.hostname === "sso.garmin.com")).toBe(false);
  });
});
