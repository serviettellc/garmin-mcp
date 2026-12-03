import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ALL_TOOLS } from "../../src/mcp/tools";
import { safeReturnTo } from "../../src/web/link";
import { PROFILE } from "./helpers";
import { Browser, garmin, linkGarmin, testBindings, useFreshWorld } from "./harness";

useFreshWorld();

interface RunResult {
  ok: boolean;
  text: string;
  ms: number;
}

/** A signed-in browser with the console open: what the page's script has to work with. */
async function openConsole() {
  const browser = new Browser();
  await linkGarmin(browser, "/console");
  const response = await browser.fetch("/console");
  expect(response.status).toBe(200);
  const html = await response.text();
  const csrf = /data-csrf="([^"]+)"/.exec(html)?.[1];
  expect(csrf).toBeTruthy();
  return { browser, html, csrf: csrf!, response };
}

/** POST /console/run as the page's script does, unless `headers` says otherwise. */
async function post(browser: Browser, csrf: string | null, body: unknown, headers: Record<string, string> = {}) {
  const response = await browser.fetch("/console/run", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(csrf === null ? {} : { "X-CSRF-Token": csrf }), ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: response.status, result: (await response.json()) as RunResult };
}

const WORKOUT = "/workout-service/workout";

describe("where a link attempt may end", () => {
  it("allows the signed-in pages by exact path, and authorize requests", () => {
    for (const path of ["/account", "/console", "/admin", "/authorize?client_id=abc&state=x"]) {
      expect(safeReturnTo(path), path).toBe(path);
    }
    for (const path of [
      "/console/",
      "/console?x=1",
      "/console#x",
      "/console/run",
      "/console/tools.json",
      "/admin/users",
      "/Admin",
      "/accounts",
      "//evil.example/console",
      "https://evil.example/console",
      "/authorize",
      "/authorize?next=a b",
      "/authorize?x=\\evil.example",
      "/",
      "",
      null,
      undefined,
    ]) {
      expect(safeReturnTo(path), String(path)).toBe("/account");
    }
  });
});

describe("tool console", () => {
  it("sends an unknown browser to link, and brings it back afterwards", async () => {
    const browser = new Browser();
    const response = await browser.fetch("/console");
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/link?return=%2Fconsole");

    const linked = await linkGarmin(browser, "/console");
    expect(linked.location).toBe("/console");
  });

  it("renders for a signed-in user, wide, with its script under the page's nonce", async () => {
    const { html, response, browser } = await openConsole();
    expect(html).toContain("Tool console");
    expect(html).toContain("Test Runner");
    expect(html).toContain(`${ALL_TOOLS.length} tools on`);
    expect(html).toContain("Allow changes to my Garmin data");
    expect(html).toContain(">Quick check<");
    expect(html).toContain(">Write test<");
    expect(html).toContain('<main class="wide">');

    // The allow-changes box is never sent ticked, and the catalogue is not inlined.
    expect(/<input[^>]*id="allow-write"[^>]*>/.exec(html)![0]).not.toContain("checked");
    expect(html.length).toBeLessThan(60_000);
    expect(html).not.toContain("get_first_weight");

    const csp = response.headers.get("Content-Security-Policy")!;
    const nonce = /script-src 'nonce-([0-9a-f]+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).not.toMatch(/\son[a-z]+="/); // no inline event handlers
    expect(response.headers.get("Cache-Control")).toBe("no-store");

    // Other pages keep the narrow layout; the account page links here.
    const account = await (await browser.fetch("/account")).text();
    expect(account).toContain('href="/console"');
    expect(account).not.toContain('class="wide"');
  });

  it("says so instead of offering tools when the Garmin link has gone stale", async () => {
    const { browser, csrf } = await openConsole();
    await runInDurableObject(testBindings.GARMIN_ACCOUNT.getByName(String(PROFILE.profileId)), async (instance, state) => {
      const meta = (await state.storage.get<Record<string, unknown>>("meta"))!;
      await state.storage.put("meta", { ...meta, state: "needs_relink" });
      (instance as unknown as { meta: unknown }).meta = undefined;
    });

    const page = await browser.fetch("/console");
    const html = await page.text();
    expect(html).toContain("Garmin no longer accepts the stored sign-in");
    expect(html).toContain('href="/link?return=%2Fconsole"');
    expect(html).not.toContain("<script");

    // A page that was already open gets the tool's own explanation.
    const before = garmin.calls.length;
    const { result } = await post(browser, csrf, { tool: "get_devices", arguments: {} });
    expect(result.ok).toBe(false);
    expect(result.text).toContain("link their Garmin account again");
    expect(garmin.calls.length).toBe(before);
  });

  it("serves the catalogue to a signed-in browser only", async () => {
    const anonymous = await new Browser().fetch("/console/tools.json");
    expect(anonymous.status).toBe(403);
    expect(await anonymous.text()).not.toContain("get_devices");

    const { browser } = await openConsole();
    const response = await browser.fetch("/console/tools.json");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(response.headers.get("Cache-Control")).toBe("private, max-age=300");

    const { tools } = (await response.json()) as {
      tools: Array<{
        name: string;
        title: string;
        description: string;
        toolset: string;
        access: string;
        core: boolean;
        schema: { type: string; properties?: Record<string, { type?: string; description?: string }>; required?: string[] };
      }>;
    };
    expect(tools.map((tool) => tool.name)).toEqual(ALL_TOOLS.map((tool) => tool.name));
    for (const tool of tools) {
      const source = ALL_TOOLS.find((candidate) => candidate.name === tool.name)!;
      expect(tool).toMatchObject({
        title: source.title,
        description: source.description,
        toolset: source.toolset,
        access: source.access,
        core: source.core,
      });
      expect(tool.schema.type, tool.name).toBe("object");
    }

    const byId = tools.find((tool) => tool.name === "get_workout_by_id")!;
    expect(byId.schema.required).toEqual(["workout_id"]);
    expect(byId.schema.properties!.workout_id!.description).toContain("workoutId");
    // Delete tools carry the confirm argument the page turns into a checkbox.
    const remove = tools.find((tool) => tool.name === "delete_workout")!;
    expect(remove.access).toBe("delete");
    expect(remove.schema.properties!.confirm!.type).toBe("boolean");
    expect(remove.schema.required).not.toContain("confirm");
  });

  it("runs a read tool against the user's own Garmin account and returns its output", async () => {
    const { browser, csrf } = await openConsole();
    garmin.json("/device-service/deviceregistration/devices", [{ deviceId: 31, productDisplayName: "Forerunner 265" }]);

    const { status, result } = await post(browser, csrf, { tool: "get_devices", arguments: {}, allow_write: false });
    expect(status).toBe(200);
    expect(result.ok).toBe(true);
    expect(JSON.parse(result.text)).toEqual([{ deviceId: 31, productDisplayName: "Forerunner 265" }]);
    expect(typeof result.ms).toBe("number");
    expect(garmin.apiCalls().at(-1)).toBe("GET /device-service/deviceregistration/devices");

    // Arguments are optional when the tool takes none, and the user's own identifiers are filled in.
    garmin
      .json("/userprofile-service/userprofile/user-settings", { userData: { measurementSystem: "metric" } })
      .json(`/userprofile-service/userprofile/personal-information/${PROFILE.displayName}`, { timeZone: "Europe/London" });
    const overview = await post(browser, csrf, { tool: "get_account_overview" });
    expect(JSON.parse(overview.result.text)).toEqual({
      full_name: PROFILE.fullName,
      display_name: PROFILE.displayName,
      profile_id: PROFILE.profileId,
      time_zone: "Europe/London",
      unit_system: "metric",
    });
  });

  it("refuses a run that does not come from its own page", async () => {
    const { browser, csrf } = await openConsole();
    garmin.json("/device-service/deviceregistration/devices", []);
    const request = { tool: "get_devices", arguments: {} };
    const toolRuns = () => garmin.apiCalls().filter((call) => call.includes("/device-service/")).length;

    const cases: Array<[string, Awaited<ReturnType<typeof post>>]> = [
      ["no session", await post(new Browser(), csrf, request)],
      ["no CSRF token", await post(browser, null, request)],
      ["empty CSRF token", await post(browser, "", request)],
      ["wrong CSRF token", await post(browser, `${csrf.slice(0, -2)}xx`, request)],
      ["another origin", await post(browser, csrf, request, { Origin: "https://evil.example" })],
      ["a cross-site fetch", await post(browser, csrf, request, { Origin: "null", "Sec-Fetch-Site": "cross-site" })],
    ];
    for (const [what, { status, result }] of cases) {
      expect(status, what).toBe(403);
      expect(result.ok, what).toBe(false);
      expect(result.text, what).not.toContain("deviceId");
    }
    // The token in the body or the query is not the token in the header.
    const inBody = await post(browser, null, { ...request, csrf });
    expect(inBody.status).toBe(403);
    const inQuery = await browser.fetch(`/console/run?csrf=${encodeURIComponent(csrf)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    expect(inQuery.status).toBe(403);
    // Another signed-in user's token is no use either.
    const other = new Browser();
    await linkGarmin(other, "/console", { profileId: 9001, displayName: "other-guid", fullName: "Other Person" });
    const otherCsrf = /data-csrf="([^"]+)"/.exec(await (await other.fetch("/console")).text())![1]!;
    expect(otherCsrf).not.toBe(csrf);
    expect((await post(browser, otherCsrf, request)).status).toBe(403);
    // And a GET is not a way in.
    expect((await browser.fetch("/console/run?tool=get_devices")).status).toBe(404);

    expect(toolRuns()).toBe(0);
    expect((await post(browser, csrf, request)).result.ok).toBe(true);
    expect(toolRuns()).toBe(1);
  });

  it("refuses a tool that changes data unless the request allows it", async () => {
    const { browser, csrf } = await openConsole();
    garmin.json(WORKOUT, { workoutId: 777, workoutName: "Easy run" });
    const create = {
      tool: "create_workout",
      arguments: { name: "Easy run", sport: "running", steps: [{ kind: "warmup", end: { type: "time", value: 600 } }] },
    };
    const before = garmin.calls.length;

    for (const allow of [undefined, false, "true", 1, null]) {
      const { status, result } = await post(browser, csrf, { ...create, allow_write: allow });
      expect(status, String(allow)).toBe(200);
      expect(result.ok, String(allow)).toBe(false);
      expect(result.text, String(allow)).toContain("create_workout changes Garmin data and was not run");
      expect(result.text).toContain("Allow changes to my Garmin data");
    }
    expect(garmin.calls.length).toBe(before);

    const allowed = await post(browser, csrf, { ...create, allow_write: true });
    expect(allowed.result.ok).toBe(true);
    expect(JSON.parse(allowed.result.text).workoutId).toBe(777);
    const sent = garmin.calls.find((call) => call.method === "POST" && call.url.pathname === WORKOUT)!;
    expect(JSON.parse(sent.body).workoutName).toBe("Easy run");
  });

  it("will not delete without confirm: true, and makes no Garmin request", async () => {
    const { browser, csrf } = await openConsole();
    garmin.on((call) => (call.method === "DELETE" ? new Response(null, { status: 204 }) : undefined));
    const before = garmin.calls.length;

    // Not without the page's allowance, whatever the arguments say.
    const unticked = await post(browser, csrf, { tool: "delete_workout", arguments: { workout_id: 777, confirm: true } });
    expect(unticked.result.ok).toBe(false);
    expect(unticked.result.text).toContain("was not run");

    for (const confirm of [undefined, false]) {
      const { result } = await post(browser, csrf, { tool: "delete_workout", arguments: { workout_id: 777, confirm }, allow_write: true });
      expect(result.ok).toBe(false);
      expect(result.text).toContain("confirm: true");
    }
    // confirm has to be the boolean; anything else fails validation.
    const quoted = await post(browser, csrf, { tool: "delete_workout", arguments: { workout_id: 777, confirm: "true" }, allow_write: true });
    expect(quoted.result.ok).toBe(false);
    expect(quoted.result.text).toContain("confirm");
    expect(garmin.calls.length).toBe(before);

    const done = await post(browser, csrf, { tool: "delete_workout", arguments: { workout_id: 777, confirm: true }, allow_write: true });
    expect(done.result.ok).toBe(true);
    expect(garmin.apiCalls().at(-1)).toBe(`DELETE ${WORKOUT}/777`);
  });

  it("answers an unknown tool, bad arguments and a bad body with the reason", async () => {
    const { browser, csrf } = await openConsole();
    const before = garmin.calls.length;

    const unknown = await post(browser, csrf, { tool: "get_everything", arguments: {} });
    expect(unknown.status).toBe(200);
    expect(unknown.result).toMatchObject({ ok: false });
    expect(unknown.result.text).toContain('Unknown tool "get_everything"');

    const missing = await post(browser, csrf, { tool: "get_workout_by_id", arguments: {} });
    expect(missing.result.ok).toBe(false);
    expect(missing.result.text).toContain("Invalid arguments for get_workout_by_id");
    expect(missing.result.text).toContain("workout_id");

    const wrongType = await post(browser, csrf, { tool: "get_sleep_data", arguments: { date: "yesterday" } });
    expect(wrongType.result.ok).toBe(false);
    expect(wrongType.result.text).toContain("date");

    const extra = await post(browser, csrf, { tool: "get_devices", arguments: { nope: 1 } });
    expect(extra.result.ok).toBe(false);
    expect(extra.result.text).toContain("nope");

    const notAnObject = await post(browser, csrf, { tool: "get_devices", arguments: [1] });
    expect(notAnObject.result.ok).toBe(false);

    for (const body of ["not json", "[]", '"get_devices"', JSON.stringify({ arguments: {} }), JSON.stringify({ tool: 7 })]) {
      const bad = await post(browser, csrf, body);
      expect(bad.status, body).toBe(400);
      expect(bad.result.ok, body).toBe(false);
      expect(bad.result.text.length, body).toBeGreaterThan(10);
    }
    expect(garmin.calls.length).toBe(before);
  });

  it("passes on Garmin's refusal as the tool's own message", async () => {
    const { browser, csrf } = await openConsole();
    garmin.json(`${WORKOUT}/5`, { message: "Not found" }, 404);
    const { status, result } = await post(browser, csrf, { tool: "get_workout_by_id", arguments: { workout_id: 5 } });
    expect(status).toBe(200);
    expect(result.ok).toBe(false);
    expect(result.text).toContain("Garmin has no such item");
  });

  it("carries the write test's four steps: create, read back, delete, gone", async () => {
    const { browser, csrf } = await openConsole();
    let exists = false;
    garmin.on((call) => {
      if (!call.url.hostname.startsWith("connectapi.")) return undefined;
      if (call.method === "POST" && call.url.pathname === WORKOUT) {
        exists = true;
        return Response.json({ workoutId: 4321, workoutName: JSON.parse(call.body).workoutName });
      }
      if (call.url.pathname !== `${WORKOUT}/4321`) return undefined;
      if (call.method === "DELETE") {
        exists = false;
        return new Response(null, { status: 204 });
      }
      return exists ? Response.json({ workoutId: 4321 }) : Response.json({ message: "Not found" }, { status: 404 });
    });

    // The arguments the page's script sends for its write test.
    const created = await post(browser, csrf, {
      tool: "create_workout",
      allow_write: true,
      arguments: {
        name: "garmin-mcp test (safe to delete)",
        sport: "running",
        steps: [
          { kind: "warmup", end: { type: "time", value: 300 } },
          {
            kind: "repeat",
            iterations: 2,
            steps: [
              { kind: "interval", end: { type: "distance", value: 1000 }, target: { type: "pace", min: 270, max: 290 } },
              { kind: "recovery", end: { type: "time", value: 90 } },
            ],
          },
          { kind: "cooldown", end: { type: "lap_button" } },
        ],
      },
    });
    expect(created.result.ok).toBe(true);
    const id = JSON.parse(created.result.text).workoutId;
    expect(id).toBe(4321);

    expect((await post(browser, csrf, { tool: "get_workout_by_id", arguments: { workout_id: id }, allow_write: true })).result.ok).toBe(true);
    const deleted = await post(browser, csrf, { tool: "delete_workout", arguments: { workout_id: id, confirm: true }, allow_write: true });
    expect(deleted.result.ok).toBe(true);
    const gone = await post(browser, csrf, { tool: "get_workout_by_id", arguments: { workout_id: id }, allow_write: true });
    expect(gone.result.ok).toBe(false);

    // What was changed through the console is in the account page's change log, like an app's changes.
    const account = await (await browser.fetch("/account")).text();
    expect(account).toContain("create_workout");
    expect(account).toContain("delete_workout");
  });
});
