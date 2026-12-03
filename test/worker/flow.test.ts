import { env, reset, runInDurableObject, SELF } from "cloudflare:test";
import type { Env } from "../../src/env";
import { describe, expect, it } from "vitest";
import { fakeTokens, PROFILE } from "./helpers";
import {
  Browser,
  callTool,
  claimToken,
  connect,
  garmin,
  linkGarmin,
  mcp,
  ORIGIN,
  pairingCode,
  pkce,
  REDIRECT,
  registerClient,
  runHelper,
  testBindings,
  useFreshWorld,
} from "./harness";

useFreshWorld();

const testEnv = env as unknown as Record<string, string | undefined>;

describe("sign-in and consent", () => {
  it("walks an unknown browser through linking, consent and token issue", async () => {
    const browser = new Browser();
    const session = await connect(browser, { write: true });

    expect(session.scope?.split(" ").sort()).toEqual(["garmin:read", "garmin:write", "offline_access"]);
    expect(session.refresh_token).toBeTruthy();
    expect(browser.hasCookie("__Host-gmcp-session")).toBe(true);
    expect(browser.hasCookie("__Host-gmcp-link")).toBe(false);

    // The consent page names the app (escaped), where access goes, and whose Garmin it is.
    expect(session.consentHtml).toContain("Test &#60;b&#62;Client&#60;/b&#62;");
    expect(session.consentHtml).not.toContain("<b>Client</b>");
    expect(session.consentHtml).toContain("localhost");
    expect(session.consentHtml).toContain("runs on your computer");
    expect(session.consentHtml).toContain("Test Runner");
  });

  it("skips linking for a browser that is already signed in", async () => {
    const browser = new Browser();
    await linkGarmin(browser);
    const calls = garmin.calls.length;
    await connect(browser, { write: false });
    expect(garmin.calls.length).toBe(calls); // consent alone never contacts Garmin
  });

  it("rejects a bad authorization request without redirecting anywhere", async () => {
    const response = await new Browser().fetch("/authorize?response_type=code&client_id=nope&redirect_uri=https://evil.example/cb");
    expect(response.status).toBe(400);
    expect(response.headers.get("Location")).toBeNull();
  });

  it("returns the user to the app with access_denied when they decline", async () => {
    const browser = new Browser();
    await linkGarmin(browser);
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      scope: "garmin:read",
      state: "abc",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const consent = await browser.fetch(`/authorize?${query}`);
    const handle = /name="handle" value="([^"]+)"/.exec(await consent.text())![1]!;
    const denied = await browser.post("/authorize", { handle, decision: "deny" });
    expect(denied.status).toBe(302);
    const location = new URL(denied.headers.get("Location")!);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("abc");
  });

  it("refuses forged or replayed consent", async () => {
    const browser = new Browser();
    await linkGarmin(browser);
    expect((await browser.post("/authorize", { handle: "made-up", decision: "approve" })).status).toBe(400);
    const crossSite = await browser.fetch("/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://evil.example" },
      body: "handle=x&decision=approve",
    });
    expect(crossSite.status).toBe(403);
  });
});

describe("linking a Garmin account", () => {
  it("accepts a pairing code once, and only with tokens Garmin vouches for", async () => {
    const browser = new Browser();
    const code = await pairingCode(browser);

    expect((await runHelper("AAAA-BBBB-CCCC-DDDD-EEEE-FFFF")).status).toBe(404);
    expect((await runHelper(code, { di_token: "x" })).status).toBe(400);

    // Garmin says these tokens are no good: nothing is linked.
    garmin.json("/userprofile-service/socialProfile", { message: "nope" }, 401);
    expect((await runHelper(code)).status).toBe(400);
    expect(await (await browser.fetch("/api/link/status")).json()).toEqual({ status: "pending" });

    garmin.profile();
    expect((await runHelper(code)).status).toBe(200);
    expect((await runHelper(code)).status).toBe(404); // single use
  });

  it("withdraws a pairing code after a few uploads Garmin refuses", async () => {
    const browser = new Browser();
    const code = await pairingCode(browser);
    garmin.json("/userprofile-service/socialProfile", { message: "nope" }, 401);

    for (let attempt = 0; attempt < 3; attempt++) expect((await runHelper(code)).status).toBe(400);
    const profileCalls = garmin.apiCalls().length;
    for (let attempt = 0; attempt < 5; attempt++) expect((await runHelper(code)).status).toBe(404);
    expect(garmin.apiCalls().length).toBe(profileCalls); // no more traffic to Garmin on this code
    expect(await (await browser.fetch("/api/link/status")).json()).toEqual({ status: "none" });
  });

  it("signs in whoever holds the claim link, never the browser that merely showed the code", async () => {
    // Someone opens the link page and talks a Garmin user into running the command for them.
    const instigator = new Browser();
    const code = await pairingCode(instigator, `/link?return=${encodeURIComponent("/authorize?client_id=theirs")}`);
    garmin.profile();
    const upload = (await (await runHelper(code)).json()) as { claim_url: string };

    // The instigator's browser learns the upload happened and nothing more.
    expect(await (await instigator.fetch("/api/link/status")).json()).toEqual({ status: "linked" });
    expect(await (await instigator.fetch("/link")).text()).toContain("window the helper opened");
    expect((await instigator.post("/link/confirm", {})).status).toBe(400);
    expect((await instigator.post("/link/confirm", { t: "guessing-does-not-work-here" })).status).toBe(400);
    expect(instigator.hasCookie("__Host-gmcp-session")).toBe(false);
    expect((await instigator.fetch("/account")).status).toBe(302);

    // The claim link opens on the machine that ran the helper. That browser is signed in,
    // and lands on its own account page, not wherever the instigator pointed the attempt.
    const owner = new Browser();
    expect(await (await owner.fetch(upload.claim_url)).text()).toContain("Test Runner");
    const crossSite = await owner.fetch("/link/confirm", {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded" },
      body: `t=${claimToken(upload.claim_url)}`,
    });
    expect(crossSite.status).toBe(403);
    const confirmed = await owner.post("/link/confirm", { t: claimToken(upload.claim_url) });
    expect(confirmed.status).toBe(302);
    expect(confirmed.headers.get("Location")).toBe("/account");
    expect(owner.hasCookie("__Host-gmcp-session")).toBe(true);

    // The link worked once.
    expect((await new Browser().post("/link/confirm", { t: claimToken(upload.claim_url) })).status).toBe(400);
    expect((await new Browser().fetch(upload.claim_url)).status).toBe(400);
  });

  it("lets the user back out when the account shown is not theirs", async () => {
    const browser = new Browser();
    const code = await pairingCode(browser);
    garmin.profile();
    const upload = (await (await runHelper(code)).json()) as { claim_url: string };

    expect((await browser.post("/link/cancel", { t: claimToken(upload.claim_url) })).status).toBe(302);
    expect(browser.hasCookie("__Host-gmcp-session")).toBe(false);
    expect((await browser.post("/link/confirm", { t: claimToken(upload.claim_url) })).status).toBe(400);
    expect(await (await browser.fetch("/api/link/status")).json()).toEqual({ status: "none" });
  });

  it("only returns to its own pages after linking, and follows the newest request", async () => {
    for (const target of ["https://evil.example/", "//evil.example", "/authorize/../evil", "/\\evil.example", "/other"]) {
      const { location } = await linkGarmin(new Browser(), target);
      expect(location, target).toBe("/account");
    }

    // An attempt left pending by an earlier page load does not decide where a later one ends up.
    const browser = new Browser();
    await browser.fetch(`/link?return=${encodeURIComponent("/authorize?client_id=planted")}`);
    const { location } = await linkGarmin(browser, "/authorize?client_id=mine");
    expect(location).toBe("/authorize?client_id=mine");
  });

  it("keeps Garmin's two regions apart even when their profile numbers collide", async () => {
    const international = new Browser();
    await linkGarmin(international);

    // A China-region account that happens to have the same profile number.
    const china = new Browser();
    const code = await pairingCode(china);
    garmin.on((call) =>
      call.url.href === "https://connectapi.garmin.cn/userprofile-service/socialProfile"
        ? Response.json({ ...PROFILE, displayName: "cn-guid", fullName: "Someone Else" })
        : undefined,
    );
    const upload = (await (await runHelper(code, fakeTokens(), "garmin.cn")).json()) as { claim_url: string };
    await china.post("/link/confirm", { t: claimToken(upload.claim_url) });

    const chinaPage = await (await china.fetch("/account")).text();
    expect(chinaPage).toContain("Someone Else");
    const internationalPage = await (await international.fetch("/account")).text();
    expect(internationalPage).toContain("Test Runner");
    expect(internationalPage).not.toContain("Someone Else");
  });

  it("asks for an invite when the operator requires one, but lets known accounts back in", async () => {
    testEnv.INVITE_CODES = "sesame, other-code";
    try {
      expect(await (await new Browser().fetch("/link")).text()).toContain("Invite only");
      expect(await (await new Browser().post("/link", { invite: "guess", return: "/account" })).text()).toContain("not valid");

      // Without an invite, a Garmin account new to the service is refused at upload.
      const newcomer = { ...PROFILE, profileId: 9001 };
      garmin.profile(newcomer);
      const refused = await runHelper(await pairingCode(new Browser(), "/link?returning=1"));
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: "invite_required" });

      // With one, it links.
      const invited = new Browser();
      expect((await invited.post("/link", { invite: "sesame", return: "/account" })).status).toBe(302);
      expect((await linkGarmin(invited, "/account", newcomer)).location).toBe("/account");

      // And that account can sign back in later without a code.
      expect((await runHelper(await pairingCode(new Browser(), "/link?returning=1"))).status).toBe(200);
    } finally {
      testEnv.INVITE_CODES = "";
    }
  });

  it("links from a pasted Garmin sign-in ticket only when that path is switched on", async () => {
    const browser = new Browser();
    await browser.fetch("/link");
    expect((await browser.post("/link/ticket", { ticket: "ST-0123456789-abcdefgh-sso" })).status).toBe(404);

    testEnv.ENABLE_TICKET_LINK = "true";
    try {
      garmin.profile().on((call) =>
        call.url.hostname === "diauth.garmin.com" && call.body.includes("service_ticket=ST-0123456789-abcdefgh-sso")
          ? Response.json({ access_token: fakeTokens().di_token, refresh_token: "from-ticket" })
          : undefined,
      );
      expect(await (await browser.fetch("/link")).text()).toContain("sso.garmin.com/mobile/sso");
      const posted = await browser.post("/link/ticket", {
        ticket: "https://mobile.integration.garmin.com/gcm/android?ticket=ST-0123456789-abcdefgh-sso",
      });
      expect(posted.status).toBe(302);
      // The browser that signed in at Garmin goes straight to the confirmation step.
      const claimUrl = posted.headers.get("Location")!;
      expect(claimUrl).toMatch(/^\/link\/claim\?t=/);
      expect(await (await browser.fetch(claimUrl)).text()).toContain("Test Runner");
      expect((await browser.post("/link/confirm", { t: new URL(claimUrl, ORIGIN).searchParams.get("t")! })).status).toBe(302);
      expect(browser.hasCookie("__Host-gmcp-session")).toBe(true);
    } finally {
      testEnv.ENABLE_TICKET_LINK = "false";
    }
  });

  it("limits how fast one address can start link attempts", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) {
      const response = await SELF.fetch(`${ORIGIN}/link`, { headers: { "CF-Connecting-IP": "192.0.2.77" } });
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 20).every((status) => status === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    // Someone else is not affected.
    expect((await SELF.fetch(`${ORIGIN}/link`, { headers: { "CF-Connecting-IP": "192.0.2.78" } })).status).toBe(200);
  });

  it("refuses oversized uploads without reading them", async () => {
    const response = await SELF.fetch(`${ORIGIN}/api/link/complete`, {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "192.0.2.90" },
      body: JSON.stringify({ code: "x", padding: "a".repeat(100_000) }),
    });
    expect(response.status).toBe(413);
  });
});

describe("MCP endpoint", () => {
  it("rejects missing, invalid and foreign tokens", async () => {
    const none = await SELF.fetch(`${ORIGIN}/mcp`, { method: "POST", body: "{}" });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    expect((await mcp("not-a-token", "tools/list")).status).toBe(401);

    // A token issued on one hostname is not accepted on another.
    const { access_token } = await connect(new Browser(), { write: true });
    const elsewhere = await SELF.fetch("https://other.example/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(elsewhere.status).toBe(401);
  });

  it("lists the core tools and reaches the rest through find_tools and call_tool", async () => {
    const { access_token } = await connect(new Browser(), { write: true });
    const init = await mcp(access_token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.result.serverInfo.name).toBe("garmin");
    expect(init.result.instructions).toContain("Test Runner");

    const listed = (await mcp(access_token, "tools/list")).result.tools as Array<{ name: string; annotations: Record<string, boolean> }>;
    const names = listed.map((tool) => tool.name);
    expect(names).toContain("get_body_composition");
    expect(names).toContain("add_weigh_in");
    expect(names).toContain("find_tools");
    expect(names).not.toContain("get_first_weight"); // not core
    expect(listed.length).toBeLessThan(120);
    expect(listed.find((tool) => tool.name === "get_body_composition")!.annotations.readOnlyHint).toBe(true);

    const found = JSON.parse((await callTool(access_token, "find_tools", { query: "first weight" })).text);
    expect(found.tools[0].name).toBe("get_first_weight");
    expect(found.tools[0].arguments.type).toBe("object");

    garmin.json("/weight-service/weight/first", { weight: 81000, date: 1 });
    const viaCall = await callTool(access_token, "call_tool", { name: "get_first_weight", arguments: {} });
    expect(JSON.parse(viaCall.text)).toEqual({ weight: 81000, date: 1 });

    const badArgs = await callTool(access_token, "call_tool", { name: "get_weigh_ins", arguments: { start_date: "yesterday" } });
    expect(badArgs.isError).toBe(true);
    expect(badArgs.text).toContain("start_date");

    // Asking for everything lists everything, and drops the two lookup tools.
    const all = (await mcp(access_token, "tools/list", {}, "?toolsets=all")).result.tools as Array<{ name: string }>;
    expect(all.length).toBeGreaterThan(200);
    expect(all.map((tool) => tool.name)).not.toContain("find_tools");
    const bodyOnly = (await mcp(access_token, "tools/list", {}, "?toolsets=body")).result.tools as Array<{ name: string }>;
    expect(bodyOnly.map((tool) => tool.name)).toContain("get_first_weight");
  });

  it("runs a read against Garmin as the signed-in user and trims the result", async () => {
    const { access_token } = await connect(new Browser(), { write: false });
    garmin.json("/weight-service/weight/dateRange", { totalAverage: { weight: 70500, bmi: null }, dateWeightList: [] });

    const result = await callTool(access_token, "get_body_composition", { start_date: "2026-11-01", end_date: "2026-11-30" });
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toEqual({ totalAverage: { weight: 70500 }, dateWeightList: [] });
    expect(garmin.apiCalls().at(-1)).toBe("GET /weight-service/weight/dateRange?startDate=2026-11-01&endDate=2026-11-30");

    const reversed = await callTool(access_token, "get_body_composition", { start_date: "2026-11-30", end_date: "2026-11-01" });
    expect(reversed.isError).toBe(true);
    expect(reversed.text).toContain("must not be after");

    // Garmin errors come back as tool errors the model can read, not protocol failures.
    garmin.json("/weight-service/weight/range/2026-11-01/2026-11-02", { message: "Weight service unavailable" }, 503);
    const failed = await callTool(access_token, "get_weigh_ins", { start_date: "2026-11-01", end_date: "2026-11-02" });
    expect(failed.isError).toBe(true);
    expect(failed.text).toBe("Garmin API error 503: Weight service unavailable");

    // A tool that is not listed on this connection is not callable by name; call_tool is the way in.
    const unlisted = await mcp(access_token, "tools/call", { name: "get_daily_weigh_ins", arguments: {} });
    expect(unlisted.error.message).toContain("not found");
  });

  it("keeps a read-only connection from changing anything", async () => {
    const { access_token, scope } = await connect(new Browser(), { write: false });
    expect(scope).not.toContain("garmin:write");

    const names = ((await mcp(access_token, "tools/list", {}, "?toolsets=all")).result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toContain("get_weigh_ins");
    for (const hidden of ["add_weigh_in", "delete_weigh_in", "set_blood_pressure", "garmin_api_write", "garmin_api_delete"]) {
      expect(names, hidden).not.toContain(hidden);
    }

    const before = garmin.calls.length;
    const direct = await mcp(access_token, "tools/call", { name: "add_weigh_in", arguments: { weight: 70 } });
    expect(direct.error ?? direct.result?.isError).toBeTruthy();
    const viaCall = await callTool(access_token, "call_tool", { name: "add_weigh_in", arguments: { weight: 70 } });
    expect(viaCall.isError).toBe(true);
    expect(viaCall.text).toContain("read-only");
    expect(garmin.calls.length).toBe(before);

    // A write-enabled grant can still be narrowed by the client's own URL.
    const writer = await connect(new Browser(), { write: true });
    const narrowed = ((await mcp(writer.access_token, "tools/list", {}, "?toolsets=all&readonly=1")).result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(narrowed).not.toContain("add_weigh_in");
  });

  it("writes in the user's own time zone", async () => {
    const { access_token } = await connect(new Browser(), { write: true });
    garmin
      .json(`/userprofile-service/userprofile/personal-information/${PROFILE.displayName}`, { timeZone: "America/Los_Angeles" })
      .json("/weight-service/user-weight", {}, 204);

    const result = await callTool(access_token, "add_weigh_in", { weight: 70.2, timestamp: "2026-12-01T07:30:00" });
    expect(result.isError).toBe(false);
    const sent = JSON.parse(garmin.calls.find((call) => call.url.pathname === "/weight-service/user-weight")!.body);
    expect(sent).toEqual({
      date: "2026-12-01",
      dateTimestamp: "2026-12-01T07:30:00.000",
      gmtTimestamp: "2026-12-01T15:30:00.000", // PST is UTC-8
      unitKey: "kg",
      sourceType: "MANUAL",
      value: 70.2,
    });
  });

  it("will not delete without explicit confirmation", async () => {
    const { access_token } = await connect(new Browser(), { write: true });
    garmin.on((call) => (call.method === "DELETE" ? new Response(null, { status: 204 }) : undefined));

    const before = garmin.calls.length;
    const refused = await callTool(access_token, "call_tool", { name: "delete_weigh_in", arguments: { weight_pk: 55, date: "2026-11-30" } });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("confirm: true");
    expect(garmin.calls.length).toBe(before);

    const done = await callTool(access_token, "call_tool", {
      name: "delete_weigh_in",
      arguments: { weight_pk: 55, date: "2026-11-30", confirm: true },
    });
    expect(done.isError).toBe(false);
    expect(garmin.apiCalls().at(-1)).toBe("DELETE /weight-service/weight/2026-11-30/byversion/55");
  });

  it("tells the model how to recover when the Garmin link has gone stale", async () => {
    const browser = new Browser();
    const { access_token } = await connect(browser, { write: false });
    await runInDurableObject(testBindings.GARMIN_ACCOUNT.getByName(String(PROFILE.profileId)), async (instance, state) => {
      const meta = (await state.storage.get<Record<string, unknown>>("meta"))!;
      await state.storage.put("meta", { ...meta, state: "needs_relink" });
      (instance as unknown as { meta: unknown }).meta = undefined; // drop the cached copy
    });

    const result = await callTool(access_token, "get_body_composition", { start_date: "2026-11-01" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(`${ORIGIN}/account`);

    // And the browser is sent to re-link before it can approve another app.
    const account = await browser.fetch("/account");
    expect(await account.text()).toContain("Garmin signed you out");
  });

  it("never lets the raw API tools near sign-in or token endpoints", async () => {
    const { access_token } = await connect(new Browser(), { write: true });
    const before = garmin.calls.length;
    for (const path of ["/di-oauth2-service/oauth/token", "/oauth-service/oauth/exchange/user/2.0", "/sso/signin"]) {
      const result = await callTool(access_token, "call_tool", { name: "garmin_api_get", arguments: { path } });
      expect(result.isError, path).toBe(true);
    }
    expect(garmin.calls.length).toBe(before);
    garmin.json("/usersummary-service/usersummary/daily/abc-123-guid", { totalSteps: 9000 });
    const ok = await callTool(access_token, "call_tool", {
      name: "garmin_api_get",
      arguments: { path: "/usersummary-service/usersummary/daily/{displayName}", query: { calendarDate: "2026-12-01" } },
    });
    expect(JSON.parse(ok.text)).toEqual({ totalSteps: 9000 });
  });
});

describe("account page", () => {
  it("shows connected apps and changes, and revokes one app's access", async () => {
    const browser = new Browser();
    const { access_token } = await connect(browser, { write: true });
    garmin
      .json(`/userprofile-service/userprofile/personal-information/${PROFILE.displayName}`, { timeZone: "UTC" })
      .json("/weight-service/user-weight", {}, 204);
    await callTool(access_token, "add_weigh_in", { weight: 71 });

    const page = await (await browser.fetch("/account")).text();
    expect(page).toContain("Test Runner");
    expect(page).toContain("Test &#60;b&#62;Client&#60;/b&#62;");
    expect(page).toContain("Read and change");
    expect(page).toContain("add_weigh_in");
    expect(page).toContain("add_weigh_in");

    const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
    const grant = /name="grant" value="([^"]+)"/.exec(page)![1]!;
    expect((await browser.post("/account/revoke", { grant, csrf: "wrong" })).status).toBe(403);
    expect((await browser.post("/account/revoke", { grant, csrf })).status).toBe(302);
    expect((await mcp(access_token, "tools/list")).status).toBe(401);
    expect(await (await browser.fetch("/account")).text()).toContain("None yet");
  });

  it("disconnects: revokes every app and deletes the stored Garmin tokens", async () => {
    const browser = new Browser();
    const first = await connect(browser, { write: true });
    const second = await connect(browser, { write: false });
    const page = await (await browser.fetch("/account")).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;

    const gone = await browser.post("/account/disconnect", { csrf });
    expect(gone.status).toBe(200);
    expect(await gone.text()).toContain("Disconnected");
    expect(browser.hasCookie("__Host-gmcp-session")).toBe(false);
    expect((await mcp(first.access_token, "tools/list")).status).toBe(401);
    expect((await mcp(second.access_token, "tools/list")).status).toBe(401);

    const account = testBindings.GARMIN_ACCOUNT.getByName(String(PROFILE.profileId));
    expect((await account.status()).state).toBe("unlinked");
    await runInDurableObject(account, async (_instance, state) => {
      expect((await state.storage.list()).size).toBe(0);
    });
  });

  it("requires a session", async () => {
    const response = await new Browser().fetch("/account");
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/link?return=%2Faccount");
    expect((await new Browser().post("/account/disconnect", { csrf: "x" })).status).toBe(302);
  });
});

describe("operations", () => {
  it("reports health, and refuses to run without its master secret", async () => {
    expect(await (await SELF.fetch(`${ORIGIN}/healthz`)).json()).toMatchObject({ ok: true, configured: true });
    const secret = testEnv.MASTER_SECRET;
    testEnv.MASTER_SECRET = "short";
    try {
      expect((await SELF.fetch(`${ORIGIN}/healthz`)).status).toBe(503);
      expect((await SELF.fetch(`${ORIGIN}/`)).status).toBe(503);
    } finally {
      testEnv.MASTER_SECRET = secret;
    }
  });

  it("serves one canonical origin when pinned", async () => {
    testEnv.PUBLIC_URL = "https://garmin.example.org/";
    try {
      const moved = await SELF.fetch("https://old.example/account?x=1", { redirect: "manual" });
      expect(moved.status).toBe(308);
      expect(moved.headers.get("Location")).toBe("https://garmin.example.org/account?x=1");
      expect((await SELF.fetch("https://old.example/mcp", { method: "POST", body: "{}" })).status).toBe(421);
      expect((await SELF.fetch("https://garmin.example.org/")).status).toBe(200);
    } finally {
      testEnv.PUBLIC_URL = "";
    }
  });

  it("serves the helper script pointed at this server", async () => {
    const script = await (await SELF.fetch(`${ORIGIN}/connect.py`)).text();
    expect(script).toContain(`DEFAULT_SERVER = "${ORIGIN}"`);
    expect(script).toContain("# /// script");
  });
});

describe("tools end to end", () => {
  it("hands out a download link that streams the file from Garmin, and nothing else", async () => {
    const { access_token } = await connect(new Browser(), { write: false });
    const fit = new Uint8Array([0x50, 0x4b, 3, 4, 9, 9, 9]);
    garmin.on((call) =>
      call.url.pathname === "/download-service/files/activity/123456"
        ? new Response(fit, { headers: { "content-type": "application/zip" } })
        : undefined,
    );

    const link = JSON.parse((await callTool(access_token, "download_activity", { activity_id: 123456, format: "original" })).text);
    expect(link.download_url).toMatch(new RegExp(`^${ORIGIN}/dl/`));
    expect(link.filename).toBe("activity_123456.zip");

    // No session and no bearer token: the link itself is the permission.
    const file = await SELF.fetch(link.download_url);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition")).toBe('attachment; filename="activity_123456.zip"');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(fit);

    // Tampering with the link, or pointing it at another file, fails.
    const [body, signature] = link.download_url.slice(`${ORIGIN}/dl/`.length).split(".");
    const payload = JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/")));
    const forged = btoa(JSON.stringify({ ...payload, path: "/download-service/files/activity/999" })).replace(/=+$/, "");
    expect((await SELF.fetch(`${ORIGIN}/dl/${forged}.${signature}`)).status).toBe(404);
    expect((await SELF.fetch(`${ORIGIN}/dl/garbage`)).status).toBe(404);
  });

  it("builds and saves a structured workout, then schedules it", async () => {
    const { access_token } = await connect(new Browser(), { write: true });
    garmin
      .json("/workout-service/workout", { workoutId: 777, workoutName: "5 x 1 km" })
      .json("/workout-service/schedule/777", { workoutScheduleId: 9, calendarDate: "2026-12-05" });

    const created = await callTool(access_token, "create_workout", {
      name: "5 x 1 km",
      sport: "running",
      steps: [
        { kind: "warmup", end: { type: "time", value: 600 } },
        {
          kind: "repeat",
          iterations: 5,
          steps: [
            { kind: "interval", end: { type: "distance", value: 1000 }, target: { type: "pace", min: 240, max: 250 } },
            { kind: "recovery", end: { type: "time", value: 90 } },
          ],
        },
        { kind: "cooldown", end: { type: "lap_button" } },
      ],
    });
    expect(created.isError, created.text).toBe(false);
    expect(JSON.parse(created.text).workoutId).toBe(777);

    const sent = JSON.parse(garmin.calls.find((call) => call.method === "POST" && call.url.pathname === "/workout-service/workout")!.body);
    expect(sent.workoutName).toBe("5 x 1 km");
    expect(sent.sportType.sportTypeKey).toBe("running");
    const steps = sent.workoutSegments[0].workoutSteps;
    expect(steps.map((step: { type: string }) => step.type)).toEqual(["ExecutableStepDTO", "RepeatGroupDTO", "ExecutableStepDTO"]);
    expect(steps[1].numberOfIterations).toBe(5);
    expect(steps[1].workoutSteps[0].targetValueOne).toBeCloseTo(4, 5); // 4:10/km .. 4:00/km in m/s
    expect(steps[1].workoutSteps[0].targetValueTwo).toBeCloseTo(1000 / 240, 5);

    const scheduled = await callTool(access_token, "schedule_workout", { workout_id: 777, date: "2026-12-05" });
    expect(JSON.parse(scheduled.text).workoutScheduleId).toBe(9);
    expect(JSON.parse(garmin.calls.at(-1)!.body)).toEqual({ date: "2026-12-05" });

    const invalid = await callTool(access_token, "create_workout", { name: "x", sport: "running", steps: [] });
    expect(invalid.response.error ?? invalid.isError).toBeTruthy();
  });

  it("lists recent activities and reads the user's day in their own time zone", async () => {
    const { access_token } = await connect(new Browser(), { write: false });
    const now = new Date();
    garmin
      .json(`/userprofile-service/userprofile/personal-information/${PROFILE.displayName}`, { timeZone: "Pacific/Kiritimati" }) // UTC+14
      .json("/activitylist-service/activities/search/activities", [{ activityId: 1, activityName: "Morning Run", distance: 10000 }])
      .json(`/usersummary-service/usersummary/daily/${PROFILE.displayName}`, { totalSteps: 12345, privacyProtected: false });

    const activities = JSON.parse((await callTool(access_token, "get_activities", { limit: 5 })).text);
    expect(activities[0].activityName).toBe("Morning Run");

    const summary = await callTool(access_token, "get_user_summary", {});
    expect(JSON.parse(summary.text).totalSteps).toBe(12345);
    const expected = new Date(now.getTime() + 14 * 3600_000).toISOString().slice(0, 10);
    const asked = garmin.calls.find((call) => call.url.pathname.startsWith("/usersummary-service/usersummary/daily/"))!;
    expect([expected, new Date(Date.now() + 14 * 3600_000).toISOString().slice(0, 10)]).toContain(asked.url.searchParams.get("calendarDate"));
  });

  it("keeps a read-only connection off GET requests that change data", async () => {
    const { access_token } = await connect(new Browser(), { write: false });
    const before = garmin.calls.length;
    const result = await callTool(access_token, "call_tool", {
      name: "garmin_api_get",
      arguments: { path: "/trainingplan-service/trainingplan/schedule/55", query: { startDate: "2026-12-01" } },
    });
    expect(result.isError).toBe(true);
    expect(garmin.calls.length).toBe(before);
  });
});

describe("limits on what a connection can do", () => {
  it("gives the raw API tools only to connections that may change data, and only for plainly written paths", async () => {
    const reader = await connect(new Browser(), { write: false });
    const readerTools = ((await mcp(reader.access_token, "tools/list", {}, "?toolsets=all")).result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(readerTools).not.toContain("garmin_api_get");
    expect(readerTools).toContain("query_garmin_graphql");

    const writer = await connect(new Browser(), { write: true });
    const before = garmin.calls.length;
    for (const path of [
      "//trainingplan-service/trainingplan/schedule/55",
      "/./trainingplan-service/trainingplan/schedule/55",
      "/x/../trainingplan-service/trainingplan/schedule/55",
      "/di-%6fauth2-service/%6fauth/t%6fken",
      "/%6fauth-service/%6fauth/exchange/user/2.0",
      "/s%73o/embed",
      "/di-oauth2-service/oauth/token",
    ]) {
      const result = await callTool(writer.access_token, "call_tool", { name: "garmin_api_get", arguments: { path } });
      expect(result.isError, path).toBe(true);
    }
    expect(garmin.calls.length).toBe(before);

    // A plain path works, and is logged because nobody has vetted what it does.
    garmin.json("/usersummary-service/usersummary/daily/abc-123-guid", { totalSteps: 1 });
    const ok = await callTool(writer.access_token, "call_tool", {
      name: "garmin_api_get",
      arguments: { path: "/usersummary-service/usersummary/daily/{displayName}" },
    });
    expect(ok.isError).toBe(false);
  });

  it("refuses every way of smuggling a GraphQL mutation through the read tool", async () => {
    const { access_token } = await connect(new Browser(), { write: false });
    const before = garmin.calls.length;
    for (const query of [
      "mutation { deleteThing(id: 1) }",
      ",mutation,{ deleteThing(id: 1) }",
      "mutation @skip(if: false) { deleteThing(id: 1) }",
      'fragment F on Q { a(x: "#") } mutation { deleteThing(id: 1) }',
      "query A { a }\nMUTATION B { b }",
      "subscription { events }",
    ]) {
      const result = await callTool(access_token, "call_tool", { name: "query_garmin_graphql", arguments: { query } });
      expect(result.isError, query).toBe(true);
    }
    expect(garmin.calls.length).toBe(before);

    garmin.json("/graphql-gateway/graphql", { data: { ok: true } });
    const ok = await callTool(access_token, "call_tool", { name: "query_garmin_graphql", arguments: { query: "query { userDailySummary { steps } }" } });
    expect(JSON.parse(ok.text)).toEqual({ data: { ok: true } });
  });
});

describe("ending access", () => {
  it("signs out every browser, including ones the user did not start", async () => {
    const mine = new Browser();
    await linkGarmin(mine);
    const other = new Browser(); // a second session for the same Garmin account
    await linkGarmin(other);
    expect((await other.fetch("/account")).status).toBe(200);

    const page = await (await mine.fetch("/account")).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
    expect((await mine.post("/account/signout", { csrf, everywhere: "1" })).status).toBe(302);

    expect((await other.fetch("/account")).status).toBe(302); // sent to link again
    expect((await mine.fetch("/account")).status).toBe(302);
  });

  it("makes a session that survived a disconnect useless, even after the account is linked again", async () => {
    const owner = new Browser();
    await linkGarmin(owner);
    const lingering = new Browser();
    await linkGarmin(lingering);

    const page = await (await owner.fetch("/account")).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
    expect((await owner.post("/account/disconnect", { csrf })).status).toBe(200);
    await linkGarmin(owner); // the owner comes back

    // The other browser's old cookie must not be able to approve an app.
    expect((await lingering.fetch("/account")).status).toBe(302);
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      scope: "garmin:read garmin:write",
      state: "s",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const consent = await lingering.fetch(`/authorize?${query}`);
    expect(consent.status).toBe(302);
    expect(consent.headers.get("Location")).toMatch(/^\/link\?return=/);
  });

  it("voids download links when the app that got them is removed", async () => {
    const browser = new Browser();
    const { access_token } = await connect(browser, { write: false });
    garmin.on((call) =>
      call.url.pathname === "/download-service/files/activity/5" ? new Response(new Uint8Array([1, 2, 3])) : undefined,
    );
    const link = JSON.parse((await callTool(access_token, "download_activity", { activity_id: 5, format: "original" })).text);
    expect((await SELF.fetch(link.download_url)).status).toBe(200);

    const page = await (await browser.fetch("/account")).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
    const grant = /name="grant" value="([^"]+)"/.exec(page)![1]!;
    await browser.post("/account/revoke", { grant, csrf });

    expect((await SELF.fetch(link.download_url)).status).toBe(404);
  });
});
