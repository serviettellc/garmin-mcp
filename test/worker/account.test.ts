import { env, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import type { GarminAccount } from "../../src/garmin/account";
import { fakeTokens, mockGarmin, PROFILE } from "./helpers";

const testEnv = env as unknown as Env;
let garmin: ReturnType<typeof mockGarmin>;

/** A linked account, addressed the way the service addresses it. */
async function linked(tokens = fakeTokens(), profile = PROFILE) {
  const userId = String(profile.profileId);
  const stub = testEnv.GARMIN_ACCOUNT.getByName(userId);
  await stub.link({ userId, tokens, profile, domain: "garmin.com" });
  return stub;
}

/** Pretend the last refresh was a while ago, so a 401 is worth a refresh. */
async function ageLastRefresh(stub: DurableObjectStub<GarminAccount>, minutes = 10) {
  await runInDurableObject(stub, async (instance: GarminAccount, state) => {
    const meta = (await state.storage.get<Record<string, unknown>>("meta"))!;
    meta.lastRefreshAt = Date.now() - minutes * 60_000;
    await state.storage.put("meta", meta);
    (instance as unknown as { meta: unknown }).meta = undefined;
  });
}

async function until(condition: () => boolean, what: string) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

beforeEach(() => {
  garmin = mockGarmin();
});

afterEach(async () => {
  garmin.restore();
  await reset();
});

describe("GarminAccount", () => {
  it("reports unlinked until tokens are stored, then never stores them in the clear", async () => {
    const stub = testEnv.GARMIN_ACCOUNT.getByName("never-linked");
    expect((await stub.status()).state).toBe("unlinked");
    expect(await stub.request({ method: "GET", path: "/x-service/y" })).toMatchObject({ ok: false, code: "not_linked" });

    const tokens = fakeTokens();
    const account = await linked(tokens);
    const status = await account.status();
    expect(status.state).toBe("ok");
    expect(status.profile).toEqual(PROFILE);

    await runInDurableObject(account, async (_instance: GarminAccount, state) => {
      const stored = await state.storage.get<string>("tokens");
      expect(stored).toMatch(/^v1\./);
      expect(stored).not.toContain(tokens.di_token);
      expect(stored).not.toContain(tokens.di_refresh_token);
      expect(JSON.stringify(await state.storage.get("meta"))).not.toContain(tokens.di_refresh_token);
    });
  });

  it("calls Garmin as the app would, filling in the user's identifiers", async () => {
    const tokens = fakeTokens();
    const account = await linked(tokens);
    garmin.json(`/wellness-service/wellness/dailySleepData/${PROFILE.displayName}`, { dailySleepDTO: { id: 1 } });

    const result = await account.request({
      method: "GET",
      path: "/wellness-service/wellness/dailySleepData/{displayName}",
      query: { date: "2026-12-01", nonSleepBufferMinutes: 60, skip: undefined },
    });

    expect(result).toMatchObject({ ok: true, status: 200 });
    expect(result.ok && JSON.parse(result.text)).toEqual({ dailySleepDTO: { id: 1 } });
    const call = garmin.calls[0]!;
    expect(call.url.href).toBe(
      `https://connectapi.garmin.com/wellness-service/wellness/dailySleepData/${PROFILE.displayName}?date=2026-12-01&nonSleepBufferMinutes=60`,
    );
    expect(call.headers.get("authorization")).toBe(`Bearer ${tokens.di_token}`);
    expect(call.headers.get("user-agent")).toBe("GCM-Android-5.23");
    expect(call.headers.get("x-garmin-client-platform")).toBe("Android");
  });

  it("refuses to send the token anywhere but Garmin", async () => {
    const account = await linked();
    for (const path of [
      "https://evil.example/steal",
      "https://connectapi.garmin.com.evil.example/x",
      "https://user@connectapi.garmin.com/x",
      "http://connectapi.garmin.com/x",
      "//evil.example/x",
      "/a/../../b",
      "/a/%2e%2e/b",
      "/a?b=c",
      "javascript:alert(1)",
    ]) {
      const result = await account.request({ method: "GET", path });
      // Either rejected outright, or (for //host) folded into a path on Garmin's own API host.
      if (result.ok) expect(garmin.calls.at(-1)!.url.hostname, path).toBe("connectapi.garmin.com");
      else expect(result.code, path).toBe("invalid_request");
    }
    for (const call of garmin.calls) expect(call.url.hostname).toBe("connectapi.garmin.com");
    // Sibling Garmin hosts are allowed.
    garmin.on((call) => (call.url.hostname === "ghs.garmin.com" ? Response.json({ ok: 1 }) : undefined));
    expect(await account.request({ method: "GET", path: "https://ghs.garmin.com/ghs/ecg/v1/ecg" })).toMatchObject({ ok: true, status: 200 });
  });

  it("refreshes an expiring token before use and keeps the rotated refresh token", async () => {
    const account = await linked(fakeTokens(60)); // one minute left
    garmin.refresh().json("/x-service/data", { ok: true });

    const result = await account.request({ method: "GET", path: "/x-service/data" });
    expect(result).toMatchObject({ ok: true, status: 200 });

    const refresh = garmin.refreshCalls();
    expect(refresh).toHaveLength(1);
    expect(refresh[0]!.url.href).toBe("https://diauth.garmin.com/di-oauth2-service/oauth/token");
    expect(refresh[0]!.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(new URLSearchParams(refresh[0]!.body).get("refresh_token")).toBe("refresh-1");
    expect(new URLSearchParams(refresh[0]!.body).get("grant_type")).toBe("refresh_token");

    // A second expiry uses the refresh token the first refresh handed back.
    await runInDurableObject(account, async (instance: GarminAccount) => {
      (instance as unknown as { tokens: { di_token: string } }).tokens.di_token = fakeTokens(30).di_token;
    });
    await account.request({ method: "GET", path: "/x-service/data" });
    expect(new URLSearchParams(garmin.refreshCalls()[1]!.body).get("refresh_token")).toBe("refresh-2");
  });

  it("refreshes once when several requests arrive with an expiring token", async () => {
    const account = await linked(fakeTokens(60));
    garmin.refresh().json("/x-service/data", { ok: true });
    const results = await Promise.all(
      Array.from({ length: 6 }, () => account.request({ method: "GET", path: "/x-service/data" })),
    );
    expect(results.every((result) => result.ok)).toBe(true);
    expect(garmin.refreshCalls()).toHaveLength(1);
  });

  it("recovers from a 401 by refreshing and retrying once", async () => {
    const tokens = fakeTokens();
    const account = await linked(tokens);
    await ageLastRefresh(account);
    garmin.refresh().on((call) => {
      if (call.url.pathname !== "/x-service/data") return undefined;
      return call.headers.get("authorization") === `Bearer ${tokens.di_token}`
        ? Response.json({ message: "expired" }, { status: 401 })
        : Response.json({ fresh: true });
    });

    const result = await account.request({ method: "GET", path: "/x-service/data" });
    expect(result.ok && result.status).toBe(200);
    expect(garmin.refreshCalls()).toHaveLength(1);
    expect(garmin.apiCalls()).toEqual(["GET /x-service/data", "GET /x-service/data"]);
  });

  it("stops and asks for a re-link when Garmin rejects the refresh token", async () => {
    const account = await linked(fakeTokens(60));
    garmin.refresh(400).json("/x-service/data", { ok: true });

    expect(await account.request({ method: "GET", path: "/x-service/data" })).toMatchObject({ ok: false, code: "needs_relink" });
    expect((await account.status()).state).toBe("needs_relink");

    const before = garmin.calls.length;
    expect(await account.request({ method: "GET", path: "/x-service/data" })).toMatchObject({ ok: false, code: "needs_relink" });
    expect(garmin.calls.length).toBe(before); // no further traffic to Garmin
  });

  it("keeps working on the current token when a refresh fails transiently", async () => {
    const account = await linked(fakeTokens(60));
    garmin.refresh(503).json("/x-service/data", { ok: true });
    expect(await account.request({ method: "GET", path: "/x-service/data" })).toMatchObject({ ok: true, status: 200 });
    expect((await account.status()).state).toBe("ok");
  });

  it("backs off after Garmin rate-limits the account", async () => {
    const account = await linked();
    garmin.on((call) =>
      call.url.pathname === "/x-service/data"
        ? new Response("{}", { status: 429, headers: { "retry-after": "120" } })
        : undefined,
    );
    const first = await account.request({ method: "GET", path: "/x-service/data" });
    expect(first).toMatchObject({ ok: false, code: "rate_limited", retryAfterSeconds: 120 });

    const before = garmin.calls.length;
    const second = await account.request({ method: "GET", path: "/x-service/data" });
    expect(second).toMatchObject({ ok: false, code: "rate_limited" });
    expect(garmin.calls.length).toBe(before);
  });

  it("smooths a burst by making the overflow wait, and refuses only a long queue", async () => {
    const account = await linked();
    garmin.json("/x-service/data", { ok: true });

    // 40 go straight through; the rest queue at two a second, and a queue longer than about five seconds is refused.
    const started = Date.now();
    const results = await Promise.all(Array.from({ length: 70 }, () => account.request({ method: "GET", path: "/x-service/data" })));
    const passed = results.filter((result) => result.ok).length;
    const refused = results.filter((result) => !result.ok);

    expect(passed).toBeGreaterThanOrEqual(49);
    expect(passed).toBeLessThanOrEqual(53);
    expect(refused.length).toBe(70 - passed);
    for (const result of refused) expect(result).toMatchObject({ ok: false, code: "rate_limited" });
    expect(Date.now() - started).toBeGreaterThan(3_000); // the overflow really waited
    expect(garmin.apiCalls()).toHaveLength(passed); // refused requests never reached Garmin
  }, 20_000);

  it("check renews a sign-in that is due and reports whether Garmin answers", async () => {
    const account = await linked();
    garmin.refresh().profile();

    // Linked a moment ago: nothing to renew yet, but Garmin is still asked.
    expect(await account.check()).toEqual({ state: "ok", renewed: "recently", works: true, detail: undefined });
    expect(garmin.refreshCalls()).toHaveLength(0);

    await ageLastRefresh(account, 20);
    expect(await account.check()).toMatchObject({ state: "ok", renewed: "yes", works: true });
    expect(garmin.refreshCalls()).toHaveLength(1);

    // Pressing the button again does not rotate the token again.
    expect(await account.check()).toMatchObject({ renewed: "recently", works: true });
    expect(garmin.refreshCalls()).toHaveLength(1);
  });

  it("check reports a sign-in Garmin no longer accepts", async () => {
    const account = await linked();
    await ageLastRefresh(account, 20);
    garmin.refresh(400).profile();
    expect(await account.check()).toMatchObject({ state: "needs_relink", renewed: "failed", works: false });
    expect((await account.status()).state).toBe("needs_relink");

    expect(await testEnv.GARMIN_ACCOUNT.getByName("nobody").check()).toEqual({ state: "unlinked", renewed: "no", works: false });
  });

  it("does not keep refreshing for an endpoint that answers 401 whatever the token", async () => {
    const account = await linked();
    await ageLastRefresh(account);
    garmin.refresh().json("/x-service/forbidden", { message: "no" }, 401);

    for (let i = 0; i < 10; i++) {
      const result = await account.request({ method: "GET", path: "/x-service/forbidden" });
      expect(result).toMatchObject({ ok: true, status: 401 });
    }
    expect(garmin.refreshCalls()).toHaveLength(1); // not one rotation per request
  });

  it("holds back one account when Garmin's edge blocks a request that account shaped", async () => {
    const account = await linked();
    const other = await linked(fakeTokens(), { ...PROFILE, profileId: 777 });
    garmin.on((call) =>
      call.url.pathname === "/x-service/odd"
        ? new Response("<html><title>Attention Required!</title></html>", { status: 403, headers: { "content-type": "text/html" } })
        : call.url.pathname === "/x-service/data"
          ? Response.json({ ok: true })
          : undefined,
    );
    expect(await account.request({ method: "GET", path: "/x-service/odd" })).toMatchObject({ ok: false, code: "upstream_blocked" });

    // That account waits; nobody else is affected.
    const before = garmin.calls.length;
    expect(await account.request({ method: "GET", path: "/x-service/data" })).toMatchObject({ ok: false, code: "rate_limited" });
    expect(garmin.calls.length).toBe(before);
    expect(await other.request({ method: "GET", path: "/x-service/data" })).toMatchObject({ ok: true, status: 200 });
    expect(await testEnv.OAUTH_KV.get("gmcp:breaker")).toBeNull();
  });

  it("pauses the whole service when Garmin's edge blocks the service's own token traffic", async () => {
    const account = await linked(fakeTokens(60));
    const other = await linked(fakeTokens(), { ...PROFILE, profileId: 777 });
    garmin
      .on((call) =>
        call.url.hostname === "diauth.garmin.com"
          ? new Response("<html><title>Just a moment...</title></html>", { status: 403, headers: { "content-type": "text/html" } })
          : undefined,
      )
      .json("/x-service/data", { ok: true });

    await account.request({ method: "GET", path: "/x-service/data" });
    expect((await account.status()).state).toBe("ok"); // a block is not a rejected token

    const before = garmin.calls.length;
    expect(await other.request({ method: "GET", path: "/x-service/data" })).toMatchObject({ ok: false, code: "upstream_blocked" });
    expect(garmin.calls.length).toBe(before);
  });

  it("drops a refresh that was overtaken by an unlink, leaving nothing behind", async () => {
    const account = await linked(fakeTokens(60));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    garmin
      .on(async (call) => {
        if (call.url.hostname !== "diauth.garmin.com") return undefined;
        await held;
        return Response.json({ access_token: fakeTokens().di_token, refresh_token: "rotated-after-delete" });
      })
      .json("/x-service/data", { ok: true });

    const inFlight = account.request({ method: "GET", path: "/x-service/data" });
    await until(() => garmin.refreshCalls().length === 1, "the refresh to start");
    await account.unlink(); // the user disconnects while Garmin is still answering
    release();
    await inFlight;

    expect((await account.status()).state).toBe("unlinked");
    await runInDurableObject(account, async (_instance: GarminAccount, state) => {
      expect(await state.storage.get("tokens")).toBeUndefined();
      expect(await state.storage.get("meta")).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("does not let a failing refresh of the old sign-in spoil a fresh link", async () => {
    const account = await linked(fakeTokens(60));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    garmin
      .on(async (call) => {
        if (call.url.hostname !== "diauth.garmin.com") return undefined;
        await held;
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      })
      .json("/x-service/data", { ok: true });

    const inFlight = account.request({ method: "GET", path: "/x-service/data" });
    await until(() => garmin.refreshCalls().length === 1, "the refresh to start");
    const fresh = fakeTokens(24 * 3600, "brand-new");
    await account.link({ userId: String(PROFILE.profileId), tokens: fresh, profile: PROFILE, domain: "garmin.com" });
    release();
    await inFlight;

    expect((await account.status()).state).toBe("ok");
    const result = await account.request({ method: "GET", path: "/x-service/data" });
    expect(result).toMatchObject({ ok: true, status: 200 });
    expect(garmin.calls.at(-1)!.headers.get("authorization")).toBe(`Bearer ${fresh.di_token}`);
  });

  it("refuses to attach another region's account or a mismatched id", async () => {
    const account = await linked();
    const tokens = fakeTokens();
    const mismatch = { ok: false, reason: "account_mismatch" };
    expect(await account.link({ userId: String(PROFILE.profileId), tokens, profile: PROFILE, domain: "garmin.cn" })).toEqual(mismatch);
    expect(await account.link({ userId: "999", tokens, profile: PROFILE, domain: "garmin.com" })).toEqual(mismatch);
    expect(await account.link({ userId: String(PROFILE.profileId), tokens: { ...tokens, di_token: "x" }, profile: PROFILE, domain: "garmin.com" })).toEqual({
      ok: false,
      reason: "invalid_tokens",
    });
    const cn = testEnv.GARMIN_ACCOUNT.getByName(`cn-${PROFILE.profileId}`);
    await cn.link({ userId: `cn-${PROFILE.profileId}`, tokens, profile: PROFILE, domain: "garmin.cn" });
    garmin.on((call) => (call.url.hostname === "connectapi.garmin.cn" ? Response.json({ region: "cn" }) : undefined));
    expect(await cn.request({ method: "GET", path: "/x-service/data" })).toMatchObject({ ok: true, status: 200 });
    expect(garmin.calls.at(-1)!.url.hostname).toBe("connectapi.garmin.cn");
  });

  it("asks for a re-link when the stored tokens can no longer be read", async () => {
    const account = await linked();
    await runInDurableObject(account, async (instance: GarminAccount, state) => {
      await state.storage.put("tokens", "v1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"); // as after a secret change
      (instance as unknown as { tokens: unknown }).tokens = undefined;
    });
    expect(await account.request({ method: "GET", path: "/x-service/data" })).toMatchObject({ ok: false, code: "needs_relink" });
    expect((await account.status()).state).toBe("needs_relink");
    expect(garmin.calls).toHaveLength(0);
  });

  it("records changes, not reads, in the audit log", async () => {
    const account = await linked();
    garmin.on((call) => (call.url.hostname === "connectapi.garmin.com" ? Response.json({ ok: true }) : undefined));

    await account.request({ method: "GET", path: "/x-service/data" });
    await account.request({ method: "POST", path: "/weight-service/user-weight", json: { value: 70 }, tool: "add_weigh_in" });
    await account.request({ method: "POST", path: "/x-service/search", json: {}, tool: "search", readOnly: true });
    await account.request({ method: "GET", path: "/trainingplan-service/trainingplan/schedule/9", tool: "schedule_training_plan", audit: true });

    const log = await account.auditLog();
    expect(log.map((entry) => `${entry.tool} ${entry.method} ${entry.path} ${entry.status}`)).toEqual([
      "schedule_training_plan GET /trainingplan-service/trainingplan/schedule/9 200",
      "add_weigh_in POST /weight-service/user-weight 200",
    ]);
  });

  it("sends JSON, raw text and multipart bodies", async () => {
    const account = await linked();
    garmin.on((call) => (call.url.hostname === "connectapi.garmin.com" ? Response.json({ ok: true }) : undefined));

    await account.request({ method: "POST", path: "/a-service/json", json: { a: 1 } });
    await account.request({ method: "POST", path: "/a-service/text", body: { text: "hello", contentType: "text/plain" } });
    await account.request({
      method: "POST",
      path: "/upload-service/upload",
      multipart: { files: [{ field: "file", filename: "x.fit", data: new Uint8Array([1, 2, 3]).buffer }] },
    });

    const [json, text, upload] = garmin.calls;
    expect(json!.headers.get("content-type")).toBe("application/json");
    expect(json!.body).toBe('{"a":1}');
    expect(text!.headers.get("content-type")).toBe("text/plain");
    expect(text!.body).toBe("hello");
    expect(upload!.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
    expect(upload!.body).toContain('name="file"; filename="x.fit"');
  });

  it("keeps an idle link alive on its alarm, and forgets one nobody uses", async () => {
    const account = await linked();
    garmin.refresh().profile({ ...PROFILE, displayName: "renamed-guid" });

    expect(await runDurableObjectAlarm(account)).toBe(true);
    expect(garmin.refreshCalls()).toHaveLength(1);
    const status = await account.status();
    expect(status.state).toBe("ok");
    expect(status.profile?.displayName).toBe("renamed-guid"); // picked up the changed handle

    // Unused for more than 400 days: the next alarm deletes the tokens.
    await runInDurableObject(account, async (instance: GarminAccount, state) => {
      const meta = (await state.storage.get<Record<string, unknown>>("meta"))!;
      meta.lastUsedAt = Date.now() - 401 * 86_400_000;
      await state.storage.put("meta", meta);
      (instance as unknown as { meta: unknown }).meta = undefined;
      await state.storage.setAlarm(Date.now() + 1000);
    });
    await runDurableObjectAlarm(account);
    expect((await account.status()).state).toBe("unlinked");
    await runInDurableObject(account, async (_instance: GarminAccount, state) => {
      expect(await state.storage.get("tokens")).toBeUndefined();
    });
  });

  it("also forgets a link that can no longer refresh, once it has gone unused", async () => {
    const account = await linked(fakeTokens(60));
    garmin.refresh(400);
    await account.request({ method: "GET", path: "/x-service/data" });
    expect((await account.status()).state).toBe("needs_relink");

    await runInDurableObject(account, async (instance: GarminAccount, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull(); // still scheduled for the idle check
      const meta = (await state.storage.get<Record<string, unknown>>("meta"))!;
      meta.lastUsedAt = Date.now() - 401 * 86_400_000;
      await state.storage.put("meta", meta);
      (instance as unknown as { meta: unknown }).meta = undefined;
    });
    await runDurableObjectAlarm(account);
    expect((await account.status()).state).toBe("unlinked");
  });

  it("deletes everything on unlink, and keeps working if the account is linked again", async () => {
    const account = await linked();
    await account.unlink();
    expect((await account.status()).state).toBe("unlinked");
    await runInDurableObject(account, async (_instance: GarminAccount, state) => {
      expect((await state.storage.list()).size).toBe(0);
      expect(await state.storage.getAlarm()).toBeNull();
    });
    expect(await account.auditLog()).toEqual([]);

    // Same live object, new link: writes are logged again rather than failing.
    await account.link({ userId: String(PROFILE.profileId), tokens: fakeTokens(), profile: PROFILE, domain: "garmin.com" });
    garmin.json("/weight-service/user-weight", { ok: true });
    const result = await account.request({ method: "POST", path: "/weight-service/user-weight", json: {}, tool: "add_weigh_in" });
    expect(result).toMatchObject({ ok: true, status: 200 });
    expect(await account.auditLog()).toHaveLength(1);
  });
});
