import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { TOOLS_BY_NAME } from "../../src/mcp/tools";
import { buildWorkout } from "../../src/mcp/workout-builder";
import { catalogueJson, consoleBody } from "../../src/web/console-page";
import { CONSOLE_SCRIPT } from "../../src/web/console-script";

/**
 * The console's browser script cannot run in the Workers test pool, and there
 * is no browser here. So it is compiled, then driven against a stand-in DOM
 * holding the elements of the real page markup, with the real catalogue behind
 * a fake fetch. That catches syntax errors, misspelt names, element ids that
 * drifted from the markup, schema shapes the form builder trips over, and
 * check sequences whose arguments the tools would reject. It says nothing
 * about layout or about what a real browser does with these elements.
 */

/** A text node, or an element with the few members the script touches. */
class FakeNode {
  parent: FakeElement | null = null;
  constructor(protected text = "") {}
  get textContent(): string {
    return this.text;
  }
  set textContent(value: string) {
    this.text = String(value);
  }
}

class FakeElement extends FakeNode {
  children: FakeNode[] = [];
  private attributes = new Map<string, string>();
  private listeners = new Map<string, Array<(event: unknown) => void>>();
  id = "";
  className = "";
  type = "";
  value = "";
  placeholder = "";
  htmlFor = "";
  step = "";
  rows = 0;
  hidden = false;
  disabled = false;
  checked = false;

  constructor(readonly tagName: string) {
    super();
  }

  override get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join("");
  }
  // Assigning text replaces every child, as in a browser.
  override set textContent(value: string) {
    for (const child of this.children) child.parent = null;
    this.children = [];
    this.text = String(value);
  }

  // Appending a node that is already somewhere moves it, as in a browser.
  appendChild(child: FakeNode): FakeNode {
    if (child.parent) child.parent.children = child.parent.children.filter((other) => other !== child);
    child.parent = this;
    this.children.push(child);
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  fire(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ preventDefault() {}, persisted: false });
  }

  scrollIntoView(): void {}
  focus(): void {}

  elements(): FakeElement[] {
    return this.children.filter((child): child is FakeElement => child instanceof FakeElement);
  }
  find(id: string): FakeElement | undefined {
    for (const child of this.elements()) {
      const found = child.id === id ? child : child.find(id);
      if (found) return found;
    }
    return undefined;
  }
}

const MARKUP = consoleBody("csrf-token", "Test Runner (abc-123-guid)").value;
const CATALOGUE = JSON.parse(catalogueJson()) as { tools: Array<{ name: string; access: string; schema: { properties?: object } }> };

type Answer = { ok: boolean; text: string; ms?: number };
type Call = { tool: string; arguments: Record<string, unknown>; allow_write: boolean; csrf: string };

const SUCCESS: Answer = { ok: true, text: '{"fine":true}', ms: 12 };

/** Load the page: every element with an id in the real markup, then the script. */
async function boot(answer: (call: Call) => Answer = () => SUCCESS, hash = "") {
  const byId = new Map<string, FakeElement>();
  for (const [, tag, attributes] of MARKUP.matchAll(/<([a-z0-9]+)\b([^>]*)>/g)) {
    const id = /\bid="([^"]+)"/.exec(attributes!)?.[1];
    if (!id) continue;
    expect(byId.has(id), `id "${id}" is used twice in the page`).toBe(false);
    const element = new FakeElement(tag!);
    element.id = id;
    element.hidden = /\shidden\b/.test(attributes!);
    const csrf = /\bdata-csrf="([^"]+)"/.exec(attributes!)?.[1];
    if (csrf) element.setAttribute("data-csrf", csrf);
    byId.set(id, element);
  }

  const calls: Call[] = [];
  const fetch = async (url: string, init?: { body: string; headers: Record<string, string> }) => {
    if (url === "/console/tools.json") return { ok: true, status: 200, json: async () => JSON.parse(catalogueJson()) };
    if (url !== "/console/run" || !init) throw new Error(`unexpected fetch ${url}`);
    const call: Call = { ...JSON.parse(init.body), csrf: init.headers["X-CSRF-Token"] };
    calls.push(call);
    return { ok: true, status: 200, json: async () => answer(call) };
  };

  vm.runInNewContext(CONSOLE_SCRIPT, {
    document: {
      getElementById: (id: string) => byId.get(id) ?? null,
      createElement: (tag: string) => new FakeElement(tag),
      createTextNode: (text: string) => new FakeNode(text),
    },
    window: { addEventListener() {}, getSelection: () => null },
    location: { hash },
    history: { replaceState() {} },
    navigator: {},
    fetch,
    Blob,
    setTimeout,
  });

  const el = (id: string) => {
    const element = byId.get(id);
    if (!element) throw new Error(`no element "${id}" in the page`);
    return element;
  };
  const page = {
    el,
    calls,
    /** Let the script's pending promises run to completion. */
    settle: () => new Promise((resolve) => setTimeout(resolve, 0)),
    /** The tool buttons currently listed, by tool name. */
    listed: () => el("tool-list").elements().map((item) => item.elements()[0]!.elements()[0]!.textContent),
    pick(name: string) {
      const item = el("tool-list").elements().find((candidate) => candidate.elements()[0]!.elements()[0]!.textContent === name);
      if (!item) throw new Error(`"${name}" is not in the list`);
      item.elements()[0]!.fire("click");
    },
    /** The input the form built for one argument of the selected tool. */
    arg(name: string) {
      const input = el("params").find(`arg-${name}`);
      if (!input) throw new Error(`no input for "${name}"`);
      return input;
    },
    async run() {
      el("args").fire("submit");
      await page.settle();
    },
    allowChanges() {
      el("allow-write").checked = true;
      el("allow-write").fire("change");
    },
  };
  await page.settle();
  return page;
}

describe("console script", () => {
  it("is valid JavaScript that stays inside the page's content security policy", () => {
    expect(() => new vm.Script(CONSOLE_SCRIPT)).not.toThrow();
    // Tool output and catalogue text must only ever reach the page as text.
    expect(CONSOLE_SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|<\/script|<!--/);
  });

  it("looks up only elements the page has", () => {
    const wanted = [...CONSOLE_SCRIPT.matchAll(/byId\("([^"]+)"\)/g)].map((match) => match[1]!);
    expect(wanted.length).toBeGreaterThan(20);
    for (const id of wanted) expect(MARKUP, `element "${id}"`).toContain(`id="${id}"`);
  });

  it("lists the whole catalogue and narrows it by search, area and access", async () => {
    const page = await boot();
    expect(page.listed()).toEqual(CATALOGUE.tools.map((tool) => tool.name));
    expect(page.el("count").textContent).toBe(`${CATALOGUE.tools.length} tools`);

    page.el("search").value = "Sleep  night";
    page.el("search").fire("input");
    expect(page.listed()).toContain("get_sleep_data");
    expect(page.listed().length).toBeLessThan(30);
    expect(page.el("count").textContent).toMatch(new RegExp(`^\\d+ of ${CATALOGUE.tools.length} tools$`));

    page.el("search").value = "";
    page.el("toolset").value = "workouts";
    page.el("access").value = "delete";
    page.el("access").fire("change");
    const expected = CATALOGUE.tools.filter((tool) => TOOLS_BY_NAME.get(tool.name)!.toolset === "workouts" && tool.access === "delete");
    expect(page.listed()).toEqual(expected.map((tool) => tool.name));
    expect(page.listed()).toContain("delete_workout");
  });

  it("opens the tool named in the address", async () => {
    const page = await boot(undefined, "#get_devices");
    expect(page.el("tool-detail").hidden).toBe(false);
    expect(page.el("tool-name").textContent).toBe("get_devices");
    expect((await boot(undefined, "#%E0%A4%A")).el("tool-detail").hidden).toBe(true);
  });

  it("builds a form for every tool, and carries it to JSON and back", async () => {
    const page = await boot();
    for (const tool of CATALOGUE.tools) {
      page.pick(tool.name);
      expect(page.el("tool-name").textContent).toBe(tool.name);
      expect(page.el("tool-access").textContent).toBe(tool.access);
      const names = Object.keys(tool.schema.properties ?? {});
      const rows = page.el("params").elements().filter((row) => row.className === "param");
      expect(rows.length, tool.name).toBe(names.length);
      for (const name of names) expect(page.arg(name), `${tool.name}.${name}`).toBeTruthy();

      // Nothing that changes data can be run before the user allows it.
      expect(page.el("run").disabled, tool.name).toBe(tool.access !== "read");
      expect(page.el("tool-warning").hidden, tool.name).toBe(tool.access === "read");
      if (tool.access === "delete") expect(page.arg("confirm").checked, tool.name).toBe(false);

      page.el("json-toggle").fire("click");
      expect(page.el("json-box").hidden, tool.name).toBe(false);
      const asJson = JSON.parse(page.el("json-input").value) as Record<string, unknown>;
      expect(asJson.confirm, tool.name).toBeUndefined();
      page.el("json-toggle").fire("click");
      expect(page.el("form-error").textContent, tool.name).toBe("");
      expect(page.el("json-box").hidden, tool.name).toBe(true);
    }
    expect(page.calls).toEqual([]);
  });

  it("sends what the form holds, typed as the schema asks, and leaves empty fields out", async () => {
    const page = await boot(() => ({ ok: true, text: '{"items":[1,2]}', ms: 40 }));

    page.pick("get_activities");
    await page.run();
    page.arg("limit").value = "3";
    page.arg("activity_type").value = "running";
    await page.run();
    expect(page.calls).toEqual([
      { tool: "get_activities", arguments: {}, allow_write: false, csrf: "csrf-token" },
      { tool: "get_activities", arguments: { limit: 3, activity_type: "running" }, allow_write: false, csrf: "csrf-token" },
    ]);
    expect(page.el("result").hidden).toBe(false);
    expect(page.el("result-status").textContent).toBe("get_activities: succeeded in 40 ms, 15 B");
    expect(page.el("result-body").textContent).toBe('{\n  "items": [\n    1,\n    2\n  ]\n}');

    // An id is sent as a number when it is one, and as typed when a number would change it.
    page.pick("get_workout_by_id");
    expect(page.el("result").hidden).toBe(true);
    page.arg("workout_id").value = " 777 ";
    await page.run();
    page.arg("workout_id").value = "007";
    await page.run();
    expect(page.calls.slice(2).map((call) => call.arguments)).toEqual([{ workout_id: 777 }, { workout_id: "007" }]);

    // Selects: an enum by value, a boolean as a boolean.
    page.pick("get_workouts");
    page.arg("order_seq").value = "1";
    page.arg("my_workouts_only").value = "false";
    await page.run();
    expect(page.calls.at(-1)!.arguments).toEqual({ order_seq: "DESC", my_workouts_only: false });

    // A required date starts on today; an optional one is left for the tool to default.
    page.pick("get_sleep_data");
    expect(page.arg("date").type).toBe("date");
    expect(page.arg("date").value).toBe("");
    page.pick("get_body_composition");
    expect(page.arg("start_date").value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("falls back to JSON for nested arguments and reports JSON it cannot read", async () => {
    const page = await boot();
    page.allowChanges();
    page.pick("create_workout");
    expect(page.arg("steps").tagName).toBe("textarea");
    // Its schema is shown beside the input, not inside the part that JSON editing hides.
    const stepsRow = page.el("params").elements().find((row) => row.elements()[0]!.textContent === "steps")!;
    const reference = stepsRow.elements().find((child) => child.tagName === "details")!;
    expect(reference.textContent).toContain('"lap_button"');
    expect(stepsRow.elements().find((child) => child.className === "param-input")!.find("arg-steps")).toBeTruthy();

    page.arg("name").value = "x";
    page.arg("steps").value = "[{";
    await page.run();
    expect(page.calls).toEqual([]);
    expect(page.el("form-error").hidden).toBe(false);
    expect(page.el("form-error").textContent).toContain("steps is not valid JSON");

    page.arg("steps").value = '[{"kind":"warmup","end":{"type":"lap_button"}}]';
    page.el("json-toggle").fire("click");
    expect(JSON.parse(page.el("json-input").value)).toEqual({ name: "x", steps: [{ kind: "warmup", end: { type: "lap_button" } }] });

    // Whole-arguments JSON is sent as written, and a key the form has no field for keeps the user in JSON.
    page.el("json-input").value = '{"name":"y","sport":"running","steps":[],"extra":1}';
    page.el("json-toggle").fire("click");
    expect(page.el("form-error").textContent).toContain("extra");
    expect(page.el("json-box").hidden).toBe(false);
    await page.run();
    expect(page.calls.at(-1)).toMatchObject({ tool: "create_workout", arguments: { name: "y", sport: "running", steps: [], extra: 1 }, allow_write: true });

    page.el("json-input").value = "[1]";
    await page.run();
    expect(page.el("form-error").textContent).toContain("one JSON object");
    expect(page.calls).toHaveLength(1);
  });

  it("runs nothing that changes data until allowed, and asks for confirm on every deletion", async () => {
    const page = await boot();
    page.pick("delete_workout");
    page.arg("workout_id").value = "5";
    expect(page.el("run").disabled).toBe(true);
    expect(page.el("run-note").textContent).toContain("Allow this page to change my Garmin data");
    await page.run();
    expect(page.calls).toEqual([]);

    page.allowChanges();
    expect(page.el("run").disabled).toBe(false);
    await page.run(); // without confirm: the server refuses, the page does not add it
    expect(page.calls.at(-1)).toMatchObject({ arguments: { workout_id: 5 }, allow_write: true });

    page.arg("confirm").checked = true;
    await page.run();
    expect(page.calls.at(-1)!.arguments).toEqual({ workout_id: 5, confirm: true });
    expect(page.arg("confirm").checked).toBe(false);
    await page.run();
    expect(page.calls.at(-1)!.arguments).toEqual({ workout_id: 5 });
  });

  it("shows a failed run as the tool's own message", async () => {
    const page = await boot(() => ({ ok: false, text: "Invalid arguments for get_workout_by_id: workout_id: Invalid input", ms: 3 }));
    page.pick("get_workout_by_id");
    await page.run();
    expect(page.el("result-status").textContent).toContain("get_workout_by_id: failed in 3 ms");
    expect(page.el("result-status").className).toContain("error");
    expect(page.el("result-body").textContent).toBe("Invalid arguments for get_workout_by_id: workout_id: Invalid input");
  });

  /** Every call a check makes must name a real tool and pass that tool's own validation. */
  function expectValid(call: Call) {
    const tool = TOOLS_BY_NAME.get(call.tool);
    expect(tool, call.tool).toBeTruthy();
    const parsed = tool!.schema.safeParse(call.arguments);
    expect(parsed.success, `${call.tool} ${JSON.stringify(call.arguments)}`).toBe(true);
    return { tool: tool!, args: parsed.data as Record<string, unknown> };
  }

  it("quick check: eight read tools, never with write access, reported one by one", async () => {
    const page = await boot((call) => (call.tool === "get_sleep_data" ? { ok: false, text: "Garmin has no sleep for that night.", ms: 5 } : SUCCESS));
    page.allowChanges(); // even then the quick check stays read-only
    page.el("quick-check").fire("click");
    expect(page.el("quick-check").disabled).toBe(true);
    await page.settle();

    expect(page.calls).toHaveLength(8);
    for (const call of page.calls) {
      expect(expectValid(call).tool.access).toBe("read");
      expect(call.allow_write).toBe(false);
    }
    expect(page.calls.find((call) => call.tool === "get_activities")!.arguments).toEqual({ limit: 3 });

    const steps = page.el("check-steps").elements().map((item) => item.textContent);
    expect(steps).toHaveLength(8);
    expect(steps[0]).toContain("get_account_overview: passed, 12 ms");
    expect(steps[4]).toContain("get_sleep_data: failed");
    expect(steps[4]).toContain("Garmin has no sleep for that night.");
    expect(page.el("check-summary").textContent).toBe("7 of 8 passed.");
    expect(page.el("check").hidden).toBe(false);
    expect(page.el("quick-check").disabled).toBe(false);
  });

  const created = { ok: true, text: JSON.stringify({ workoutId: 777, workoutName: "garmin-mcp test (safe to delete)" }), ms: 9 };
  const notFound = { ok: false, text: "Garmin has no such item, or no data for that date.", ms: 4 };

  it("write test: refuses to start until changes are allowed", async () => {
    const page = await boot();
    page.el("write-test").fire("click");
    await page.settle();
    expect(page.calls).toEqual([]);
    expect(page.el("check-summary").textContent).toContain("Not run.");
  });

  it("write test: creates, reads, deletes with confirm, then expects the read to fail", async () => {
    let reads = 0;
    const page = await boot((call) => (call.tool === "create_workout" ? created : call.tool === "get_workout_by_id" && ++reads === 2 ? notFound : SUCCESS));
    page.allowChanges();
    page.el("write-test").fire("click");
    await page.settle();

    expect(page.calls.map((call) => call.tool)).toEqual(["create_workout", "get_workout_by_id", "delete_workout", "get_workout_by_id"]);
    expect(page.calls.every((call) => call.allow_write)).toBe(true);
    // The workout must be one the builder turns into a Garmin payload, not just one that parses.
    const workout = expectValid(page.calls[0]!).args;
    expect(workout.name).toBe("garmin-mcp test (safe to delete)");
    expect(() => buildWorkout(workout as Parameters<typeof buildWorkout>[0])).not.toThrow();
    for (const call of page.calls.slice(1)) expectValid(call);
    expect(page.calls[1]!.arguments).toEqual({ workout_id: 777 });
    expect(page.calls[2]!.arguments).toEqual({ workout_id: 777, confirm: true });
    expect(page.el("check-summary").textContent).toBe("All 4 steps passed. The test workout is gone.");
    expect(page.el("check-summary").className).toBe("");
  });

  it("write test: says which workout is left when the cleanup fails", async () => {
    const page = await boot((call) =>
      call.tool === "create_workout" ? created : call.tool === "delete_workout" ? { ok: false, text: "Garmin refused.", ms: 2 } : SUCCESS,
    );
    page.allowChanges();
    page.el("write-test").fire("click");
    await page.settle();

    expect(page.calls).toHaveLength(4); // the delete is still attempted, and the last read still made
    const summary = page.el("check-summary").textContent;
    expect(summary).toContain("2 of 4 steps failed");
    expect(summary).toContain('"garmin-mcp test (safe to delete)" (id 777) may still be in your Garmin library');
    expect(page.el("check-summary").className).toBe("error");
  });

  it("write test: stops when nothing was created", async () => {
    const page = await boot(() => ({ ok: false, text: "Garmin is temporarily refusing requests from this service.", ms: 1 }));
    page.allowChanges();
    page.el("write-test").fire("click");
    await page.settle();
    expect(page.calls.map((call) => call.tool)).toEqual(["create_workout"]);
    expect(page.el("check-summary").textContent).toContain("Creating the workout failed");
  });
});
