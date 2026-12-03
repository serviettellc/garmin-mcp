import { describe, expect, it } from "vitest";
import { PROFILE } from "./helpers";
import { Browser, garmin, linkGarmin, useFreshWorld } from "./harness";

useFreshWorld();

const csrfFrom = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";

describe("account page extras", () => {
  it("signs a second browser in through a one-time link made by the first", async () => {
    const first = new Browser();
    await linkGarmin(first);
    const csrf = csrfFrom(await (await first.fetch("/account")).text());

    const made = await first.post("/account/sign-in-link", { csrf });
    expect(made.status).toBe(200);
    const link = /https:\/\/gm\.example\/link\/claim\?t=[A-Za-z0-9_-]+/.exec(await made.text())?.[0];
    expect(link).toBeTruthy();
    const token = new URL(link!).searchParams.get("t")!;

    // The other browser is shown whose account it is and still has to confirm.
    const second = new Browser();
    const claim = await second.fetch(link!);
    const claimText = await claim.text();
    expect(claimText).toContain(PROFILE.fullName);
    expect(claimText).toContain("Signed in elsewhere");
    expect(second.hasCookie("__Host-gmcp-session")).toBe(false);

    const confirmed = await second.post("/link/confirm", { t: token });
    expect(confirmed.status).toBe(302);
    expect(confirmed.headers.get("Location")).toBe("/account");
    expect((await second.fetch("/account")).status).toBe(200);

    // Once only.
    const third = new Browser();
    expect((await third.post("/link/confirm", { t: token })).status).toBe(400);
    expect(third.hasCookie("__Host-gmcp-session")).toBe(false);
  });

  it("returns a browser that was connecting an app to that app once a sign-in link signs it in", async () => {
    const computer = new Browser();
    await linkGarmin(computer);
    const csrf = csrfFrom(await (await computer.fetch("/account")).text());

    // A phone starts connecting an app and lands on the link page, which it cannot complete by itself.
    const phone = new Browser();
    const wanted = "/authorize?client_id=phone-app&state=1";
    expect((await phone.fetch(`/link?return=${encodeURIComponent(wanted)}`)).status).toBe(200);

    const made = await (await computer.post("/account/sign-in-link", { csrf })).text();
    const token = new URL(/https:\/\/gm\.example\/link\/claim\?t=[A-Za-z0-9_-]+/.exec(made)![0]).searchParams.get("t")!;
    const confirmed = await phone.post("/link/confirm", { t: token });
    expect(confirmed.status).toBe(302);
    expect(confirmed.headers.get("Location")).toBe(wanted); // its own destination, not one carried by the link

    // A browser that was not doing anything goes to the account page.
    const idle = new Browser();
    const again = await (await computer.post("/account/sign-in-link", { csrf })).text();
    const second = new URL(/https:\/\/gm\.example\/link\/claim\?t=[A-Za-z0-9_-]+/.exec(again)![0]).searchParams.get("t")!;
    expect((await idle.post("/link/confirm", { t: second })).headers.get("Location")).toBe("/account");
  });

  it("only makes a sign-in link for a signed-in browser presenting its own form token", async () => {
    const stranger = new Browser();
    const refused = await stranger.post("/account/sign-in-link", { csrf: "anything" });
    expect(refused.status).toBe(302);
    expect(refused.headers.get("Location")).toMatch(/^\/link\?return=/);

    const browser = new Browser();
    await linkGarmin(browser);
    expect((await browser.post("/account/sign-in-link", { csrf: "wrong" })).status).toBe(403);
    const crossSite = await browser.fetch("/account/sign-in-link", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://evil.example" },
      body: "csrf=x",
    });
    expect(crossSite.status).toBe(403);
  });

  it("checks the connection on request and says what happened", async () => {
    const browser = new Browser();
    await linkGarmin(browser);
    const csrf = csrfFrom(await (await browser.fetch("/account")).text());

    garmin.profile();
    const checked = await browser.post("/account/check", { csrf });
    expect(checked.status).toBe(200);
    expect(await checked.text()).toContain("Working");

    garmin.json("/userprofile-service/socialProfile", { message: "down" }, 503);
    const failing = await browser.post("/account/check", { csrf });
    expect(await failing.text()).toContain("answer. Try again soon");

    expect((await browser.post("/account/check", { csrf: "wrong" })).status).toBe(403);
  });
});
