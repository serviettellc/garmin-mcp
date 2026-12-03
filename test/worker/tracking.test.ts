import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { adminData, forgetUser, recordEvent, recordStatus, recordToolCall } from "../../src/db/tracking";
import { PROFILE } from "./helpers";
import {
  Browser,
  callTool,
  connect,
  db,
  garmin,
  linkGarmin,
  mcp,
  pkce,
  REDIRECT,
  registerClient,
  testBindings,
  trackingSettled,
  useFreshWorld,
} from "./harness";

useFreshWorld();

/** The account id the service gives the test profile. */
const USER = String(PROFILE.profileId);
const DAY_MS = 86_400_000;
const testEnv = testBindings as unknown as Record<string, unknown>;

type Row = Record<string, unknown>;

async function rows(sql: string, ...params: unknown[]): Promise<Row[]> {
  return (await db.prepare(sql).bind(...params).all<Row>()).results;
}

const users = () => rows("SELECT * FROM users ORDER BY user_id");
// In a fixed order that does not depend on timing: two events can share a millisecond.
const events = () => rows("SELECT user_id, type, detail FROM user_events ORDER BY type, detail, user_id");
const eventTypes = async () => (await events()).map((event) => event.type);

/** Today's usage row, once the writes that follow a response have landed. */
async function usage(): Promise<Row[]> {
  await trackingSettled();
  return rows("SELECT user_id, day, calls, writes, errors FROM usage_daily ORDER BY day");
}

const today = () => new Date().toISOString().slice(0, 10);

async function accountForms(browser: Browser) {
  const page = await (await browser.fetch("/account")).text();
  return {
    page,
    csrf: /name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? "",
    grant: /name="grant" value="([^"]+)"/.exec(page)?.[1] ?? "",
  };
}

/** Run the body with one binding replaced, and put it back whatever happens. */
async function withBinding(name: string, value: unknown, body: () => Promise<void>): Promise<void> {
  const previous = testEnv[name];
  if (value === undefined) delete testEnv[name];
  else testEnv[name] = value;
  try {
    await body();
  } finally {
    if (previous === undefined) delete testEnv[name];
    else testEnv[name] = previous;
  }
}

describe("the user list", () => {
  it("adds a user and a linked event when a Garmin account is linked", async () => {
    const before = Date.now();
    await linkGarmin(new Browser());

    const [user, ...others] = await users();
    expect(others).toEqual([]);
    expect(user).toMatchObject({
      user_id: USER,
      garmin_profile_id: PROFILE.profileId,
      garmin_domain: "garmin.com",
      display_name: PROFILE.displayName,
      full_name: PROFILE.fullName,
      status: "active",
      last_seen_at: null,
      link_count: 1,
    });
    // ISO-8601 UTC text, so it sorts as text in SQLite and parses as a timestamp in PostgreSQL.
    expect(user!.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(user!.created_at as string)).toBeGreaterThanOrEqual(before);
    expect(user!.linked_at).toBe(user!.created_at);

    expect(await events()).toEqual([{ user_id: USER, type: "linked", detail: null }]);
  });

  it("counts a second link and records it as relinked", async () => {
    await linkGarmin(new Browser());
    const [first] = await users();

    await linkGarmin(new Browser(), "/account", { ...PROFILE, fullName: "Test R. Runner" });
    const [second, ...others] = await users();
    expect(others).toEqual([]);
    expect(second).toMatchObject({ user_id: USER, link_count: 2, status: "active", full_name: "Test R. Runner" });
    expect(second!.created_at).toBe(first!.created_at);
    expect(Date.parse(second!.linked_at as string)).toBeGreaterThanOrEqual(Date.parse(first!.linked_at as string));
    expect(await eventTypes()).toEqual(["linked", "relinked"]);
  });

  it("writes nothing for an account that was never linked here", async () => {
    await linkGarmin(new Browser());
    // Same Garmin number in the other region: a different account, and nobody's.
    await recordToolCall(testBindings, `cn-${USER}`, { write: false, ok: true });
    await recordEvent(testBindings, `cn-${USER}`, "app_connected", { client: "App" });
    await recordStatus(testBindings, `cn-${USER}`, "needs_relink");
    expect((await users()).map((user) => [user.user_id, user.status])).toEqual([[USER, "active"]]);
    expect(await usage()).toEqual([]);
    expect(await eventTypes()).toEqual(["linked"]);
  });

  it("picks up an account that was linked before the database existed", async () => {
    const browser = new Browser();
    const { access_token } = await connect(browser, { write: true });
    const [original] = await users();
    await db.batch(["users", "user_events", "usage_daily"].map((table) => db.prepare(`DELETE FROM ${table}`)));

    // The first tool call finds no row, learns who this is from the account object, and is counted.
    // That takes a few round trips after the response, so wait for it rather than for one database answer.
    garmin.json("/weight-service/weight/first", { weight: 81000, date: 1 });
    await callTool(access_token, "call_tool", { name: "get_first_weight", arguments: {} });
    await vi.waitFor(async () => expect(await usage()).toEqual([{ user_id: USER, day: today(), calls: 1, writes: 0, errors: 0 }]));
    await callTool(access_token, "call_tool", { name: "get_first_weight", arguments: {} });
    expect(await usage()).toEqual([{ user_id: USER, day: today(), calls: 2, writes: 0, errors: 0 }]);

    const [adopted, ...others] = await users();
    expect(others).toEqual([]);
    expect(adopted).toMatchObject({
      user_id: USER,
      garmin_profile_id: PROFILE.profileId,
      garmin_domain: "garmin.com",
      display_name: PROFILE.displayName,
      full_name: PROFILE.fullName,
      status: "active",
      link_count: 1,
    });
    // When they linked comes from the account object, to within the moment the two clocks were read.
    expect(Math.abs(Date.parse(adopted!.linked_at as string) - Date.parse(original!.linked_at as string))).toBeLessThan(1000);
    expect(adopted!.created_at).toBe(adopted!.linked_at);
    expect(adopted!.last_seen_at).not.toBeNull();
    expect(await eventTypes()).toEqual([]); // the link itself predates the log

    // So does connecting an app.
    await db.batch(["users", "user_events", "usage_daily"].map((table) => db.prepare(`DELETE FROM ${table}`)));
    await connect(browser, { write: false });
    expect((await users()).map((user) => user.user_id)).toEqual([USER]);
    expect(await eventTypes()).toEqual(["app_connected"]);
  });
});

describe("usage counts", () => {
  it("counts read and write tool calls for the day", async () => {
    const { access_token } = await connect(new Browser(), { write: true });
    expect(await usage()).toEqual([]);

    garmin.json("/weight-service/weight/first", { weight: 81000, date: 1 });
    expect((await callTool(access_token, "call_tool", { name: "get_first_weight", arguments: {} })).isError).toBe(false);
    expect(await usage()).toEqual([{ user_id: USER, day: today(), calls: 1, writes: 0, errors: 0 }]);

    garmin.json("/weight-service/user-weight", {}, 204);
    expect((await callTool(access_token, "add_weigh_in", { weight: 70.2 })).isError).toBe(false);
    expect(await usage()).toEqual([{ user_id: USER, day: today(), calls: 2, writes: 1, errors: 0 }]);

    const [user] = await users();
    expect(Date.parse(user!.last_seen_at as string)).toBeGreaterThanOrEqual(Date.parse(user!.linked_at as string));
  });

  it("counts a failing call as an error, and a call that never ran not at all", async () => {
    const { access_token } = await connect(new Browser(), { write: true });
    garmin.on((call) => (call.method === "DELETE" ? new Response(null, { status: 204 }) : undefined));

    // None of these reach the tool: no confirmation, bad arguments, no such tool, a search of the catalogue.
    const refused = await callTool(access_token, "call_tool", { name: "delete_weigh_in", arguments: { weight_pk: 55, date: "2026-11-30" } });
    expect(refused.text).toContain("confirm: true");
    expect((await callTool(access_token, "call_tool", { name: "get_weigh_ins", arguments: { start_date: "yesterday" } })).isError).toBe(true);
    expect((await callTool(access_token, "call_tool", { name: "no_such_tool", arguments: {} })).isError).toBe(true);
    expect((await callTool(access_token, "find_tools", { query: "weight" })).isError).toBe(false);
    expect(await usage()).toEqual([]);

    garmin.json("/weight-service/weight/range/2026-11-01/2026-11-02", { message: "Weight service unavailable" }, 503);
    expect((await callTool(access_token, "get_weigh_ins", { start_date: "2026-11-01", end_date: "2026-11-02" })).isError).toBe(true);
    expect(await usage()).toEqual([{ user_id: USER, day: today(), calls: 1, writes: 0, errors: 1 }]);

    // A confirmed delete ran, and it is a write.
    const done = await callTool(access_token, "call_tool", {
      name: "delete_weigh_in",
      arguments: { weight_pk: 55, date: "2026-11-30", confirm: true },
    });
    expect(done.isError).toBe(false);
    expect(await usage()).toEqual([{ user_id: USER, day: today(), calls: 2, writes: 1, errors: 1 }]);
  });
});

describe("events", () => {
  it("records which app was connected and whether it may change data", async () => {
    const browser = new Browser();
    await connect(browser, { write: false });
    await connect(browser, { write: true });

    expect(await events()).toEqual([
      { user_id: USER, type: "app_connected", detail: JSON.stringify({ client: "Test <b>Client</b>", write: false }) },
      { user_id: USER, type: "app_connected", detail: JSON.stringify({ client: "Test <b>Client</b>", write: true }) },
      { user_id: USER, type: "linked", detail: null },
    ]);
  });

  it("records nothing when the user declines", async () => {
    const browser = new Browser();
    await linkGarmin(browser);
    const { challenge } = await pkce();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: await registerClient(),
      redirect_uri: REDIRECT,
      scope: "garmin:read",
      state: "abc",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const handle = /name="handle" value="([^"]+)"/.exec(await (await browser.fetch(`/authorize?${query}`)).text())![1]!;
    const denied = await browser.post("/authorize", { handle, decision: "deny" });
    expect(new URL(denied.headers.get("Location")!).searchParams.get("error")).toBe("access_denied");

    expect(await eventTypes()).toEqual(["linked"]);
  });

  it("records an app being removed, once, and only for a grant that existed", async () => {
    const browser = new Browser();
    await connect(browser, { write: true });
    const { csrf, grant } = await accountForms(browser);
    expect(grant).toBeTruthy();

    expect((await browser.post("/account/revoke", { grant: "no-such-grant", csrf })).status).toBe(302);
    expect(await eventTypes()).toEqual(["app_connected", "linked"]);

    expect((await browser.post("/account/revoke", { grant, csrf })).status).toBe(302);
    expect(await events()).toContainEqual({ user_id: USER, type: "app_revoked", detail: JSON.stringify({ client: "Test <b>Client</b>" }) });

    expect((await browser.post("/account/revoke", { grant, csrf })).status).toBe(302);
    expect(await eventTypes()).toEqual(["app_connected", "app_revoked", "linked"]);
  });

  it("keeps event details short, whatever an app calls itself", async () => {
    await linkGarmin(new Browser());
    await recordEvent(testBindings, USER, "app_connected", { client: "x".repeat(5000), write: true });
    const detail = JSON.parse((await events()).find((event) => event.type === "app_connected")!.detail as string);
    expect(detail.client).toHaveLength(120);
    expect(detail.write).toBe(true);
  });

  it("notes a user who has to link again, once per change", async () => {
    await linkGarmin(new Browser());

    expect(await recordStatus(testBindings, USER, "needs_relink")).toBe(true);
    await recordStatus(testBindings, USER, "needs_relink");
    expect((await users())[0]!.status).toBe("needs_relink");
    expect(await eventTypes()).toEqual(["linked", "needs_relink"]);

    await recordStatus(testBindings, USER, "active");
    expect((await users())[0]!.status).toBe("active");
    expect(await eventTypes()).toEqual(["linked", "needs_relink"]);

    // Linking again is what normally clears it.
    await recordStatus(testBindings, USER, "needs_relink");
    await linkGarmin(new Browser());
    expect((await users())[0]).toMatchObject({ status: "active", link_count: 2 });
  });
});

describe("disconnect and delete", () => {
  it("marks the user when Garmin stops accepting their sign-in, and forgets one who has been idle for months", async () => {
    await linkGarmin(new Browser());
    const account = testBindings.GARMIN_ACCOUNT.getByName(USER);

    // Garmin refuses the renewal: the account object itself reports it to the user list.
    await runInDurableObject(account, async (instance, state) => {
      const meta = (await state.storage.get<Record<string, unknown>>("meta"))!;
      meta.lastRefreshAt = Date.now() - 60 * 60_000;
      await state.storage.put("meta", meta);
      (instance as unknown as { meta: unknown }).meta = undefined;
    });
    garmin.refresh(400);
    expect(await account.check()).toMatchObject({ state: "needs_relink" });
    expect((await users())[0]).toMatchObject({ user_id: USER, status: "needs_relink" });
    expect(await eventTypes()).toContain("needs_relink");

    // Unused for more than 400 days: the alarm deletes the tokens and the user's rows with them.
    await runInDurableObject(account, async (instance, state) => {
      const meta = (await state.storage.get<Record<string, unknown>>("meta"))!;
      meta.lastUsedAt = Date.now() - 401 * DAY_MS;
      await state.storage.put("meta", meta);
      (instance as unknown as { meta: unknown }).meta = undefined;
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await runDurableObjectAlarm(account)).toBe(true);
    expect((await account.status()).state).toBe("unlinked");
    expect(await users()).toEqual([]);
    expect(await events()).toEqual([{ user_id: null, type: "disconnected", detail: null }]);
  });

  it("removes every row about the user and leaves one anonymous event", async () => {
    const browser = new Browser();
    const { access_token } = await connect(browser, { write: true });
    garmin.json("/weight-service/weight/first", { weight: 81000, date: 1 });
    await callTool(access_token, "call_tool", { name: "get_first_weight", arguments: {} });
    expect((await usage()).length).toBe(1);

    // Somebody else, who must be left alone.
    const other = { profileId: 777, displayName: "other-guid", fullName: "Other Person" };
    await linkGarmin(new Browser(), "/account", other);

    const { csrf } = await accountForms(browser);
    const gone = await browser.post("/account/disconnect", { csrf });
    expect(gone.status).toBe(200);
    expect(await gone.text()).not.toContain("could not be deleted");

    expect((await users()).map((user) => user.user_id)).toEqual(["777"]);
    expect(await usage()).toEqual([]);
    expect(await events()).toEqual([
      { user_id: null, type: "disconnected", detail: null },
      { user_id: "777", type: "linked", detail: null },
    ]);
    // Nothing anywhere still mentions the account or the person.
    const everything = JSON.stringify([await rows("SELECT * FROM users"), await rows("SELECT * FROM user_events"), await rows("SELECT * FROM usage_daily")]);
    expect(everything).not.toContain(USER);
    expect(everything).not.toContain(PROFILE.fullName);
    expect(everything).not.toContain(PROFILE.displayName);
  });

  it("does not bring a deleted user back when a late write arrives", async () => {
    const browser = new Browser();
    await linkGarmin(browser);
    const { csrf } = await accountForms(browser);
    expect((await browser.post("/account/disconnect", { csrf })).status).toBe(200);

    // A tool call that was still running, an event, a status change from the account object.
    expect(await recordToolCall(testBindings, USER, { write: true, ok: true })).toBe(true);
    expect(await recordEvent(testBindings, USER, "app_connected", { client: "Late" })).toBe(true);
    expect(await recordStatus(testBindings, USER, "needs_relink")).toBe(true);

    expect(await users()).toEqual([]);
    expect(await usage()).toEqual([]);
    expect(await events()).toEqual([{ user_id: null, type: "disconnected", detail: null }]);
  });

  it("keeps no row for someone who disconnects while a late write is giving them one", async () => {
    await linkGarmin(new Browser());
    await db.batch(["users", "user_events", "usage_daily"].map((table) => db.prepare(`DELETE FROM ${table}`)));

    // The worst order: the account object says "linked", and the whole disconnect
    // happens before that answer is acted on.
    const real = testBindings.GARMIN_ACCOUNT.getByName(USER);
    let asked = 0;
    const racing = {
      getByName: () => ({
        status: async () => {
          const answer = await real.status();
          if (asked++ === 0) {
            await real.unlink();
            await forgetUser(testBindings, USER);
          }
          return answer;
        },
      }),
    };
    await withBinding("GARMIN_ACCOUNT", racing, async () => {
      expect(await recordToolCall(testBindings, USER, { write: false, ok: true })).toBe(true);
    });

    expect(asked).toBe(2);
    expect(await users()).toEqual([]);
    expect(await usage()).toEqual([]);
    expect(await events()).toEqual([{ user_id: null, type: "disconnected", detail: null }]);
  });
});

describe("admin page", () => {
  it("is a plain 404, the same as any unknown path, unless an admin is signed in", async () => {
    const browser = new Browser();
    await connect(browser, { write: true });

    const unknown = await browser.fetch("/no-such-page");
    expect(unknown.status).toBe(404);
    const unknownBody = await unknown.text();
    const sameAsUnknown = async (response: Response, what: string) => {
      expect(response.status, what).toBe(404);
      expect(response.headers.get("Location"), what).toBeNull();
      expect(response.headers.get("Content-Type"), what).toBe(unknown.headers.get("Content-Type"));
      const body = await response.text();
      expect(body, what).toBe(unknownBody);
      expect(body, what).not.toContain("Admin");
    };

    await sameAsUnknown(await new Browser().fetch("/admin"), "no session");
    await sameAsUnknown(await browser.fetch("/admin"), "signed in, no admins configured");
    await withBinding("ADMIN_USER_IDS", "999, cn-4242,42420", async () => {
      await sameAsUnknown(await browser.fetch("/admin"), "signed in, somebody else is admin");
      await sameAsUnknown(await browser.fetch("/admin?page=2"), "with a query");
      expect((await accountForms(browser)).page).not.toContain("/admin");
    });
    await withBinding("ADMIN_USER_IDS", ` 999 , ${USER} `, async () => {
      await sameAsUnknown(await new Browser().fetch("/admin"), "admins configured, no session");
      await sameAsUnknown(await browser.post("/admin", {}), "POST, even from an admin");
    });
  });

  it("shows an admin the totals, the users and the recent events", async () => {
    const browser = new Browser();
    const { access_token } = await connect(browser, { write: true });
    garmin.json("/weight-service/weight/first", { weight: 81000, date: 1 }).json("/weight-service/user-weight", {}, 204);
    await callTool(access_token, "call_tool", { name: "get_first_weight", arguments: {} });
    await callTool(access_token, "add_weigh_in", { weight: 70.2 });
    await trackingSettled();

    await withBinding("ADMIN_USER_IDS", ` 999 , ${USER} `, async () => {
      expect((await accountForms(browser)).page).toContain('<a href="/admin">Admin</a>');

      const response = await browser.fetch("/admin");
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
      const page = await response.text();

      const stat = (label: string) => new RegExp(`<b>([\\d,]+)</b><span>${label}</span>`).exec(page)?.[1];
      expect(stat("Users")).toBe("1");
      expect(stat("Active, last 7 days")).toBe("1");
      expect(stat("Need to link again")).toBe("0");
      expect(stat("Tool calls today")).toBe("2");
      expect(stat("Tool calls, last 7 days")).toBe("2");
      expect(stat("Write calls, last 7 days")).toBe("1");

      expect(page).toContain(`<td class="long" title="${PROFILE.fullName}">${PROFILE.fullName}</td>`);
      expect(page).toContain(`<td>${USER}</td>`);
      expect(page).toContain("<td>Active</td>");
      expect(page).toContain("App connected");
      // An app's name is whatever it claims; it is shown, never run.
      expect(page).toContain("Test &#60;b&#62;Client&#60;/b&#62; · read and change");
      expect(page).not.toContain("<b>Client</b>");
      // Read-only: nothing on the page changes anything.
      expect(page).not.toContain("<form");
      expect(page).not.toContain("<script");
    });
  });

  it("lists users 50 to a page, most recent activity first", async () => {
    const browser = new Browser();
    await linkGarmin(browser);
    const now = Date.now();
    const at = (daysAgo: number) => new Date(now - daysAgo * DAY_MS).toISOString();
    // 60 more users, each active a day earlier than the one before; the first of them has never run a tool.
    await db.batch(
      Array.from({ length: 60 }, (_, index) =>
        db
          .prepare("INSERT INTO users (user_id, display_name, full_name, status, created_at, linked_at, last_seen_at, link_count) VALUES (?, ?, ?, 'active', ?, ?, ?, 1)")
          .bind(`u${String(index).padStart(2, "0")}`, `guid-${index}`, `Person ${index}`, at(index + 1), at(index + 1), index === 0 ? null : at(index + 0.5)),
      ),
    );

    await withBinding("ADMIN_USER_IDS", USER, async () => {
      const ids = (page: string) => [...page.matchAll(/<td>(u\d\d|4242)<\/td>/g)].map((match) => match[1]);

      const first = await (await browser.fetch("/admin")).text();
      expect(ids(first)).toHaveLength(50);
      // The admin linked a moment ago; u00 linked a day ago and was never seen; u01 was seen a day and a half ago.
      expect(ids(first).slice(0, 4)).toEqual([USER, "u00", "u01", "u02"]);
      expect(first).toContain("Page 1 of 2");
      expect(first).toContain('<a href="/admin?page=2">Older</a>');
      expect(first).not.toContain("Newer");

      const second = await (await browser.fetch("/admin?page=2")).text();
      expect(ids(second)).toHaveLength(11);
      expect(ids(second).at(-1)).toBe("u59");
      expect(second).toContain("Page 2 of 2");
      expect(second).toContain('<a href="/admin?page=1">Newer</a>');
      expect(new Set([...ids(first), ...ids(second)]).size).toBe(61);

      // Nonsense in the query is page 1; a page past the end is empty, not an error.
      for (const query of ["?page=abc", "?page=0", "?page=-3", "?page=1.5"]) {
        expect(ids(await (await browser.fetch(`/admin${query}`)).text()), query).toHaveLength(50);
      }
      const beyond = await browser.fetch("/admin?page=99");
      expect(beyond.status).toBe(200);
      expect(await beyond.text()).toContain("No users on this page.");
    });
  });

  it("counts a week as the last seven UTC days", async () => {
    await linkGarmin(new Browser());
    await linkGarmin(new Browser(), "/account", { profileId: 777, displayName: "other-guid", fullName: "Other Person" });
    const now = Date.now();
    const at = (daysAgo: number) => new Date(now - daysAgo * DAY_MS).toISOString();
    const day = (daysAgo: number) => at(daysAgo).slice(0, 10);
    const insert = "INSERT INTO usage_daily (user_id, day, calls, writes, errors) VALUES (?, ?, ?, ?, 0)";
    await db.batch([
      db.prepare(insert).bind(USER, day(0), 3, 1),
      db.prepare(insert).bind(USER, day(6), 10, 2), // the oldest day still in the week
      db.prepare(insert).bind(USER, day(7), 100, 50), // just outside it
      db.prepare(insert).bind("777", day(1), 5, 0),
      db.prepare("UPDATE users SET last_seen_at = ?, linked_at = ? WHERE user_id = ?").bind(at(6.9), at(30), USER),
      db.prepare("UPDATE users SET last_seen_at = ?, linked_at = ?, status = 'needs_relink' WHERE user_id = ?").bind(at(7.1), at(2), "777"),
    ]);

    const data = (await adminData(testBindings, 1))!;
    expect(data.totals).toEqual({ users: 2, activeUsers: 1, needsRelink: 1, callsToday: 3, callsWeek: 18, writesWeek: 3 });
    expect(data.users.map((user) => [user.userId, user.status, user.callsWeek, user.callsTotal])).toEqual([
      ["777", "needs_relink", 5, 5], // linked 2 days ago, which is later than anything the other one did
      [USER, "active", 13, 113],
    ]);
    expect(data.users[0]).toMatchObject({ linkedAt: Date.parse(at(2)), lastSeenAt: Date.parse(at(7.1)), fullName: "Other Person" });
    expect(data.events.map((event) => [event.userId, event.name, event.type]).sort()).toEqual([
      [USER, PROFILE.fullName, "linked"],
      ["777", "Other Person", "linked"],
    ]);
  });

  it("shows at most the 50 most recent events, and a deleted user as nobody", async () => {
    const browser = new Browser();
    await linkGarmin(browser);
    const other = new Browser();
    await linkGarmin(other, "/account", { profileId: 777, displayName: "other-guid", fullName: "Other Person" });
    // 55 older events a minute apart, App 54 the most recent of them; then the other user leaves.
    const now = Date.now();
    await db.batch([
      db.prepare("UPDATE user_events SET created_at = ?").bind(new Date(now - 3_600_000).toISOString()),
      ...Array.from({ length: 55 }, (_, index) =>
        db
          .prepare("INSERT INTO user_events (id, user_id, type, detail, created_at) VALUES (?, ?, 'app_connected', ?, ?)")
          .bind(`seed-${index}`, USER, JSON.stringify({ client: `App ${index}`, write: false }), new Date(now - (60 - index) * 60_000).toISOString()),
      ),
    ]);
    const { csrf } = await accountForms(other);
    expect((await other.post("/account/disconnect", { csrf })).status).toBe(200);

    const data = (await adminData(testBindings, 1))!;
    expect(data.events).toHaveLength(50);
    expect(data.events[0]).toMatchObject({ userId: null, name: "", type: "disconnected", detail: "" });
    expect(data.events[1]).toMatchObject({ userId: USER, name: PROFILE.fullName, detail: JSON.stringify({ client: "App 54", write: false }) });
    expect(data.events.at(-1)!.detail).toBe(JSON.stringify({ client: "App 6", write: false }));

    await withBinding("ADMIN_USER_IDS", USER, async () => {
      const page = await (await browser.fetch("/admin")).text();
      expect(page).toContain('<td class="long" title="—">—</td>');
      expect(page).toContain("Disconnected and deleted");
      expect(page).not.toContain("Other Person");
      expect(page).toContain("App 54 · read only");
      expect(page).toContain("App 6 · read only");
      expect(page).not.toContain("App 5 ·");
    });
  });
});

describe("without a working database", () => {
  it("gives up on a database that does not answer, rather than keep a request waiting", async () => {
    const never = () => new Promise<never>(() => {});
    const silent = { prepare: () => ({ bind: () => ({ run: never, all: never }) }), batch: never };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      await withBinding("DB", silent, async () => {
        let outcome: boolean | "waiting" = "waiting";
        void recordToolCall(testBindings, USER, { write: false, ok: true }).then((result) => (outcome = result));
        await vi.advanceTimersByTimeAsync(4_900);
        expect(outcome).toBe("waiting");
        await vi.advanceTimersByTimeAsync(200);
        expect(outcome).toBe(false);
      });
    } finally {
      vi.useRealTimers();
      logged.mockRestore();
    }
  });

  it("does everything it did before when there is no DB binding, and records nothing", async () => {
    await withBinding("DB", undefined, async () => {
      const browser = new Browser();
      const { access_token } = await connect(browser, { write: true });
      garmin.json("/weight-service/weight/first", { weight: 81000, date: 1 });
      const call = await callTool(access_token, "call_tool", { name: "get_first_weight", arguments: {} });
      expect(JSON.parse(call.text)).toEqual({ weight: 81000, date: 1 });

      await withBinding("ADMIN_USER_IDS", USER, async () => {
        const admin = await browser.fetch("/admin");
        expect(admin.status).toBe(200);
        expect(await admin.text()).toContain("No database is configured");
      });
      expect(await adminData(testBindings, 1)).toBeNull();
      expect(await recordStatus(testBindings, USER, "needs_relink")).toBe(true);

      const { csrf, grant } = await accountForms(browser);
      expect((await browser.post("/account/revoke", { grant, csrf })).status).toBe(302);
      expect((await mcp(access_token, "tools/list")).status).toBe(401);
      const gone = await browser.post("/account/disconnect", { csrf });
      expect(gone.status).toBe(200);
      expect(await gone.text()).not.toContain("could not be deleted");
    });

    await trackingSettled();
    for (const table of ["users", "user_events", "usage_daily"]) expect(await rows(`SELECT * FROM ${table}`), table).toEqual([]);
  });

  it("carries on when the database fails, and says so where deletion was promised", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    // Failures are logged at most once a minute; start well clear of anything an earlier test logged.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60_000 });
    try {
      // The binding is there but the migration was never applied: every statement fails.
      await db.batch(["users", "user_events", "usage_daily"].map((table) => db.prepare(`DROP TABLE ${table}`)));

      const browser = new Browser();
      const { access_token } = await connect(browser, { write: true });
      garmin.json("/weight-service/weight/first", { weight: 81000, date: 1 });
      const call = await callTool(access_token, "call_tool", { name: "get_first_weight", arguments: {} });
      expect(JSON.parse(call.text)).toEqual({ weight: 81000, date: 1 });
      await trackingSettled();
      expect(await recordToolCall(testBindings, USER, { write: false, ok: true })).toBe(false);

      await withBinding("ADMIN_USER_IDS", USER, async () => {
        const admin = await browser.fetch("/admin");
        expect(admin.status).toBe(200);
        expect(await admin.text()).toContain("The database could not be read");
      });

      const { csrf, grant } = await accountForms(browser);
      expect((await browser.post("/account/revoke", { grant, csrf })).status).toBe(302);

      // Access and tokens are gone all the same; only the operator's entry could not be removed, and the page admits it.
      const gone = await browser.post("/account/disconnect", { csrf });
      expect(gone.status).toBe(200);
      const text = await gone.text();
      expect(text).toContain("Garmin tokens are removed");
      expect(text).toContain(`could not be deleted. Ask the operator to remove ${USER}.`);
      expect(browser.hasCookie("__Host-gmcp-session")).toBe(false);

      // Five writes failed before the deletion did. The log says so once, not five times,
      // and always names an account whose promised deletion did not happen (both tries).
      const lines = logged.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("tracking:"));
      const forget = `tracking: forget user ${USER} failed (have the migrations been applied?)`;
      expect(lines.filter((line) => line === forget)).toHaveLength(2);
      expect(lines.filter((line) => line !== forget)).toEqual(["tracking: link failed (have the migrations been applied?)"]);
      // Nothing but the database's own message is logged with it.
      expect(JSON.stringify(logged.mock.calls)).not.toContain("refresh-1");
    } finally {
      vi.useRealTimers();
      logged.mockRestore();
    }
  });
});
