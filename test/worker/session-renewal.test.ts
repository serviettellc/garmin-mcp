import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { signToken } from "../../src/lib/crypto";
import { PROFILE } from "./helpers";
import { Browser, linkGarmin, ORIGIN, testBindings, useFreshWorld } from "./harness";

useFreshWorld();

const COOKIE = "__Host-gmcp-session";

async function sessionCookie(iat: number): Promise<string> {
  const token = await signToken(testBindings.MASTER_SECRET, "session", {
    exp: Math.floor(Date.now() / 1000) + 3600,
    iat,
    uid: String(PROFILE.profileId),
    displayName: PROFILE.displayName,
    fullName: PROFILE.fullName,
    sid: "sid-1",
  });
  return `${COOKIE}=${token}`;
}

const open = async (path: string, cookie: string) =>
  SELF.fetch(`${ORIGIN}${path}`, { headers: { Cookie: cookie }, redirect: "manual" });

describe("staying signed in", () => {
  it("renews a session that is a few days old, for 400 days, when a page is opened", async () => {
    await linkGarmin(new Browser());
    const response = await open("/account", await sessionCookie(Date.now() - 3 * 86_400_000));
    expect(response.status).toBe(200);
    const set = response.headers.getSetCookie().find((line) => line.startsWith(`${COOKIE}=`));
    expect(set).toContain(`Max-Age=${400 * 86_400}`);
  });

  it("leaves a fresh session alone, and never renews from an API or download request", async () => {
    await linkGarmin(new Browser());
    expect((await open("/account", await sessionCookie(Date.now()))).headers.getSetCookie()).toEqual([]);
    const old = await sessionCookie(Date.now() - 3 * 86_400_000);
    expect((await open("/healthz", old)).headers.getSetCookie()).toEqual([]);
  });

  it("does not renew a session that 'sign out everywhere' ended", async () => {
    const browser = new Browser();
    await linkGarmin(browser);
    const old = await sessionCookie(Date.now() - 3 * 86_400_000);
    const csrf = /name="csrf" value="([^"]+)"/.exec(await (await browser.fetch("/account")).text())![1]!;
    await browser.post("/account/signout", { csrf, everywhere: "1" });
    const response = await open("/account", old);
    expect(response.status).toBe(302);
    expect(response.headers.getSetCookie().some((line) => line.startsWith(`${COOKIE}=`) && !line.includes("Max-Age=0"))).toBe(false);
  });
});
