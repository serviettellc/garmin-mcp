/**
 * The tool console's browser script, served inline with the page's nonce.
 *
 * Plain JavaScript in a raw string: no backticks and no dollar-brace inside it.
 * It reads the catalogue from /console/tools.json, builds a form from each
 * tool's JSON Schema and posts runs to /console/run. Everything from the
 * catalogue or from a tool result reaches the page through textContent.
 *
 * test/unit/console-script.test.ts compiles it and drives it against a small
 * stand-in DOM, so a syntax error or a renamed element id fails there.
 */
export const CONSOLE_SCRIPT = String.raw`
(function () {
  "use strict";

  var DATE_PATTERN = "^\\d{4}-\\d{2}-\\d{2}$";
  var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  var SAFE_INTEGER = 9007199254740991;
  var ALLOW_HINT = "Tick \"Allow this page to change my Garmin data\" at the top of the page";
  var TEST_WORKOUT = "garmin-mcp test (safe to delete)";

  // Read tools that need no arguments, or default to today on the server.
  var QUICK_CHECK = [
    { tool: "get_account_overview", args: {} },
    { tool: "get_user_profile", args: {} },
    { tool: "get_last_activity", args: {} },
    { tool: "get_activities", args: { limit: 3 } },
    { tool: "get_sleep_data", args: {} },
    { tool: "get_user_summary", args: {} },
    { tool: "get_devices", args: {} },
    { tool: "get_workouts", args: { limit: 3 } }
  ];

  var TEST_WORKOUT_ARGS = {
    name: TEST_WORKOUT,
    sport: "running",
    steps: [
      { kind: "warmup", end: { type: "time", value: 300 } },
      {
        kind: "repeat",
        iterations: 2,
        steps: [
          { kind: "interval", end: { type: "distance", value: 1000 }, target: { type: "pace", min: 270, max: 290 } },
          { kind: "recovery", end: { type: "time", value: 90 } }
        ]
      },
      { kind: "cooldown", end: { type: "lap_button" } }
    ]
  };

  function byId(id) {
    return document.getElementById(id);
  }

  var root = byId("console");
  if (!root) return;
  var csrf = root.getAttribute("data-csrf") || "";

  var allowWrite = byId("allow-write");
  var quickButton = byId("quick-check");
  var writeButton = byId("write-test");
  var checkBox = byId("check");
  var checkTitle = byId("check-title");
  var checkSteps = byId("check-steps");
  var checkSummary = byId("check-summary");
  var search = byId("search");
  var toolset = byId("toolset");
  var access = byId("access");
  var count = byId("count");
  var toolList = byId("tool-list");
  var toolSection = byId("tool");
  var toolEmpty = byId("tool-empty");
  var toolDetail = byId("tool-detail");
  var toolTitle = byId("tool-title");
  var toolName = byId("tool-name");
  var toolAccess = byId("tool-access");
  var toolArea = byId("tool-area");
  var toolDesc = byId("tool-desc");
  var toolWarning = byId("tool-warning");
  var argsForm = byId("args");
  var jsonToggle = byId("json-toggle");
  var params = byId("params");
  var jsonBox = byId("json-box");
  var jsonInput = byId("json-input");
  var argError = byId("form-error");
  var runButton = byId("run");
  var runNote = byId("run-note");
  var toAllow = byId("to-allow");
  var result = byId("result");
  var copyButton = byId("copy");
  var resultStatus = byId("result-status");
  var resultBody = byId("result-body");

  var tools = [];
  var toolsByName = new Map();
  var current = null;
  // One entry per argument of the selected tool: { name, node, reference, read(), write(value) }.
  var fields = [];
  var jsonMode = false;
  // One request at a time, whether from Run or from a check.
  var busy = false;
  var running = "";
  var lastText = "";

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function option(value, label) {
    var node = el("option", "", label);
    node.value = value;
    return node;
  }

  function today() {
    var now = new Date();
    var two = function (n) { return (n < 10 ? "0" : "") + n; };
    return now.getFullYear() + "-" + two(now.getMonth() + 1) + "-" + two(now.getDate());
  }

  function size(text) {
    var bytes = new Blob([text]).size;
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / 1048576).toFixed(1) + " MB";
  }

  function pretty(text) {
    try {
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch (error) {
      return text;
    }
  }

  function clip(text, max) {
    return text.length > max ? text.slice(0, max) + "..." : text;
  }

  // ── Talking to the server ──────────────────────────────────────────────────

  async function callTool(name, args, allow) {
    var started = Date.now();
    var response;
    try {
      response = await fetch("/console/run", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify({ tool: name, arguments: args, allow_write: allow === true })
      });
    } catch (error) {
      return { ok: false, text: "No connection. Try again.", ms: Date.now() - started };
    }
    var data = null;
    try {
      data = await response.json();
    } catch (error) {
      // Not JSON: an error page from somewhere in between.
    }
    if (!data || typeof data.text !== "string") {
      return { ok: false, text: "The server answered HTTP " + response.status + " without a result.", ms: Date.now() - started };
    }
    return { ok: data.ok === true, text: data.text, ms: typeof data.ms === "number" ? data.ms : Date.now() - started };
  }

  // ── Tool list ──────────────────────────────────────────────────────────────

  function buildItem(tool) {
    var item = el("li");
    var button = el("button");
    button.type = "button";
    button.appendChild(el("span", "tool-name", tool.name));
    var sub = el("span", "tool-sub");
    sub.appendChild(el("span", "badge " + tool.access, tool.access));
    sub.appendChild(document.createTextNode(" " + tool.title));
    button.appendChild(sub);
    button.addEventListener("click", function () {
      selectTool(tool, true);
    });
    item.appendChild(button);
    tool.item = item;
    tool.button = button;
  }

  function renderList() {
    var words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    var shown = tools.filter(function (tool) {
      if (toolset.value && tool.toolset !== toolset.value) return false;
      if (access.value && tool.access !== access.value) return false;
      return words.every(function (word) {
        return tool.haystack.indexOf(word) !== -1;
      });
    });
    toolList.textContent = "";
    shown.forEach(function (tool) {
      toolList.appendChild(tool.item);
    });
    count.textContent = shown.length === tools.length ? tools.length + " tools" : shown.length + " of " + tools.length + " tools";
  }

  async function loadCatalogue() {
    var data;
    try {
      var response = await fetch("/console/tools.json", { credentials: "same-origin" });
      if (!response.ok) throw new Error("HTTP " + response.status);
      data = await response.json();
    } catch (error) {
      count.textContent = "Couldn't load tools. Reload.";
      count.className = "small error";
      return;
    }
    tools = data.tools;
    tools.forEach(function (tool) {
      tool.haystack = (tool.name + " " + tool.name.replace(/_/g, " ") + " " + tool.title + " " + tool.description).toLowerCase();
      toolsByName.set(tool.name, tool);
      buildItem(tool);
    });
    renderList();
    var wanted = "";
    try {
      wanted = decodeURIComponent(location.hash.slice(1));
    } catch (error) {
      // A malformed fragment selects nothing.
    }
    if (toolsByName.has(wanted)) selectTool(toolsByName.get(wanted), false);
  }

  // ── Parameters and the form ────────────────────────────────────────────────

  function isScalarOption(candidate) {
    return !!candidate && !candidate.enum && (candidate.type === "string" || candidate.type === "integer" || candidate.type === "number");
  }

  // Which input a schema gets. Anything not plainly a scalar is edited as JSON.
  function fieldKind(schema) {
    if (Array.isArray(schema.enum)) return "enum";
    if (schema.type === "boolean") return "boolean";
    if (schema.type === "integer" || schema.type === "number") return "number";
    if (schema.type === "string") return schema.pattern === DATE_PATTERN ? "date" : "text";
    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0 && schema.anyOf.every(isScalarOption)) {
      // A number or a string, as ids are: one text box covers both.
      if (schema.anyOf.some(function (candidate) { return candidate.type === "string"; })) return "id";
    }
    return "json";
  }

  function range(schema) {
    var parts = [];
    if (typeof schema.minimum === "number" && schema.minimum > -SAFE_INTEGER) parts.push("min " + schema.minimum);
    if (typeof schema.exclusiveMinimum === "number") parts.push("more than " + schema.exclusiveMinimum);
    if (typeof schema.maximum === "number" && schema.maximum < SAFE_INTEGER) parts.push("max " + schema.maximum);
    if (typeof schema.exclusiveMaximum === "number") parts.push("less than " + schema.exclusiveMaximum);
    return parts.length ? " (" + parts.join(", ") + ")" : "";
  }

  function describeType(schema) {
    if (!schema || typeof schema !== "object") return "any JSON";
    if (Array.isArray(schema.enum)) return "one of the allowed values";
    var options = schema.anyOf || schema.oneOf;
    if (Array.isArray(options)) {
      var seen = [];
      options.forEach(function (candidate) {
        var text = describeType(candidate);
        if (seen.indexOf(text) === -1) seen.push(text);
      });
      return seen.join(" or ");
    }
    if (schema.type === "array") return "array of " + describeType(schema.items);
    if (schema.type === "string") return schema.pattern === DATE_PATTERN ? "date (YYYY-MM-DD)" : "string";
    if (schema.type === "integer" || schema.type === "number") return schema.type + range(schema);
    if (typeof schema.type === "string") return schema.type;
    return "any JSON";
  }

  function plain(input) {
    input.setAttribute("autocomplete", "off");
    input.setAttribute("autocapitalize", "off");
    input.setAttribute("autocorrect", "off");
    input.setAttribute("spellcheck", "false");
  }

  var EMPTY = { empty: true };

  function makeField(tool, name, schema, isRequired, id) {
    var kind = fieldKind(schema);
    var input;
    var read;
    var write;

    if (tool.access === "delete" && name === "confirm") {
      // Never ticked for the user: every deletion is confirmed by hand.
      var wrap = el("label", "check");
      var box = el("input");
      box.type = "checkbox";
      box.id = id;
      wrap.appendChild(box);
      wrap.appendChild(el("span", "", "confirm: true. Yes, delete this permanently. It cannot be undone."));
      return {
        name: name,
        node: wrap,
        read: function () {
          return box.checked ? { value: true } : EMPTY;
        },
        write: function (value) {
          box.checked = value === true;
          return value === undefined || typeof value === "boolean";
        }
      };
    }

    if (kind === "enum") {
      input = el("select");
      input.appendChild(option("", isRequired ? "Choose" : "(not set)"));
      schema.enum.forEach(function (value, index) {
        input.appendChild(option(String(index), String(value)));
      });
      read = function () {
        return input.value === "" ? EMPTY : { value: schema.enum[Number(input.value)] };
      };
      write = function (value) {
        var index = schema.enum.indexOf(value);
        input.value = index === -1 ? "" : String(index);
        return value === undefined || index !== -1;
      };
    } else if (kind === "boolean") {
      input = el("select");
      input.appendChild(option("", isRequired ? "Choose" : "(not set)"));
      input.appendChild(option("true", "true"));
      input.appendChild(option("false", "false"));
      read = function () {
        return input.value === "" ? EMPTY : { value: input.value === "true" };
      };
      write = function (value) {
        input.value = typeof value === "boolean" ? String(value) : "";
        return value === undefined || typeof value === "boolean";
      };
    } else if (kind === "number") {
      input = el("input");
      input.type = "number";
      input.step = schema.type === "integer" ? "1" : "any";
      // The phone number pads have no minus key, so only where a value cannot be negative.
      if (schema.minimum >= 0 || schema.exclusiveMinimum >= 0) {
        input.setAttribute("inputmode", schema.type === "integer" ? "numeric" : "decimal");
      }
      read = function () {
        var text = input.value.trim();
        if (text === "") return input.validity && input.validity.badInput ? { error: name + " is not a number." } : EMPTY;
        var number = Number(text);
        return isFinite(number) ? { value: number } : { error: name + " is not a number." };
      };
      write = function (value) {
        input.value = typeof value === "number" ? String(value) : "";
        return value === undefined || typeof value === "number";
      };
    } else if (kind === "date") {
      input = el("input");
      input.type = "date";
      // A required date starts on today; an optional one stays empty and the tool picks its own default.
      if (isRequired) input.value = today();
      read = function () {
        if (input.value === "") return input.validity && input.validity.badInput ? { error: name + " is not a complete date." } : EMPTY;
        return { value: input.value };
      };
      write = function (value) {
        var fits = typeof value === "string" && DATE_RE.test(value);
        input.value = fits ? value : "";
        return value === undefined || fits;
      };
    } else if (kind === "text" || kind === "id") {
      var takesInteger = kind === "id" && schema.anyOf.some(function (candidate) { return candidate.type === "integer"; });
      input = el("input");
      input.type = "text";
      plain(input);
      if (takesInteger) input.setAttribute("inputmode", "numeric");
      read = function () {
        var text = kind === "id" ? input.value.trim() : input.value;
        if (text === "") return EMPTY;
        // Digits become a number, as an app would send an id, unless that would change them.
        if (takesInteger && /^\d+$/.test(text) && String(Number(text)) === text && Number(text) <= SAFE_INTEGER) {
          return { value: Number(text) };
        }
        return { value: text };
      };
      write = function (value) {
        var fits = typeof value === "string" || (kind === "id" && typeof value === "number");
        input.value = fits ? String(value) : "";
        return value === undefined || fits;
      };
    } else {
      input = el("textarea");
      input.rows = 4;
      plain(input);
      input.placeholder = schema.type === "array" ? "[ ]" : schema.type === "object" ? "{ }" : "JSON";
      read = function () {
        var text = input.value.trim();
        if (text === "") return EMPTY;
        try {
          return { value: JSON.parse(text) };
        } catch (error) {
          return { error: name + " is not valid JSON: " + error.message };
        }
      };
      write = function (value) {
        input.value = value === undefined ? "" : JSON.stringify(value, null, 2);
        return true;
      };
    }

    input.id = id;
    if (schema.default !== undefined && (kind === "number" || kind === "text" || kind === "id" || kind === "json")) {
      input.placeholder = "default " + (typeof schema.default === "string" ? schema.default : JSON.stringify(schema.default));
    }

    var reference = null;
    if (kind === "json") {
      // Nested shapes have no form, so show what the JSON has to look like.
      reference = el("details");
      reference.appendChild(el("summary", "", "Schema of " + name));
      reference.appendChild(el("pre", "", JSON.stringify(schema, null, 2)));
    }
    return { name: name, node: input, reference: reference, read: read, write: write };
  }

  function buildParams(tool) {
    fields = [];
    params.textContent = "";
    var properties = (tool.schema && tool.schema.properties) || {};
    var required = (tool.schema && tool.schema.required) || [];
    var names = Object.keys(properties);
    if (names.length === 0) {
      params.appendChild(el("p", "muted small", "This tool takes no arguments."));
      return;
    }
    names.forEach(function (name) {
      var schema = properties[name] || {};
      var isRequired = required.indexOf(name) !== -1;
      var id = "arg-" + name;
      var row = el("div", "param");

      var label = el("label", "", name);
      label.htmlFor = id;
      row.appendChild(label);
      var meta = describeType(schema) + (isRequired ? ", required" : ", optional");
      if (schema.default !== undefined) meta += ", default " + JSON.stringify(schema.default);
      row.appendChild(el("p", "param-meta", meta));
      if (schema.description) row.appendChild(el("p", "param-desc", schema.description));
      if (Array.isArray(schema.enum)) row.appendChild(el("p", "param-meta", "Allowed: " + schema.enum.join(", ")));

      var field = makeField(tool, name, schema, isRequired, id);
      var holder = el("div", "param-input");
      holder.appendChild(field.node);
      row.appendChild(holder);
      // Outside the holder, so it is still there when the inputs are hidden for JSON editing.
      if (field.reference) row.appendChild(field.reference);
      params.appendChild(row);
      fields.push(field);
    });
  }

  function readForm() {
    var args = {};
    for (var i = 0; i < fields.length; i++) {
      var got = fields[i].read();
      if (got.error) return { error: got.error };
      if (!got.empty) args[fields[i].name] = got.value;
    }
    return { args: args };
  }

  function readJson() {
    var text = jsonInput.value.trim();
    if (text === "") return { args: {} };
    var parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return { error: "The arguments are not valid JSON: " + error.message };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "The arguments must be one JSON object, for example {}." };
    }
    return { args: parsed };
  }

  function setArgError(message) {
    argError.textContent = message;
    argError.hidden = message === "";
  }

  function showMode(json) {
    jsonMode = json;
    params.className = json ? "json-mode" : "";
    jsonBox.hidden = !json;
    jsonToggle.textContent = json ? "Back to the form" : "Edit as JSON";
  }

  // Carry the arguments across, and stay put when they cannot be carried.
  function switchMode(json) {
    var got = json ? readForm() : readJson();
    if (got.error) {
      setArgError(got.error);
      return;
    }
    if (json) {
      jsonInput.value = JSON.stringify(got.args, null, 2);
    } else {
      var lost = Object.keys(got.args).filter(function (key) {
        return !fields.some(function (field) { return field.name === key; });
      });
      fields.forEach(function (field) {
        if (!field.write(got.args[field.name])) lost.push(field.name);
      });
      if (lost.length > 0) {
        setArgError("The form cannot show " + lost.join(", ") + ". Keep editing as JSON, or take that out.");
        return;
      }
    }
    setArgError("");
    showMode(json);
  }

  // ── The selected tool ──────────────────────────────────────────────────────

  function updateControls() {
    var blocked = !!current && current.access !== "read" && !allowWrite.checked;
    runButton.disabled = busy || !current || blocked;
    quickButton.disabled = busy;
    writeButton.disabled = busy;
    runNote.textContent = running ? "Running " + running + "." : blocked ? ALLOW_HINT + " to run this tool." : "";
    toAllow.hidden = !blocked || !!running;
  }

  function setBusy(on, name) {
    busy = on;
    running = on && name ? name : "";
    updateControls();
  }

  function selectTool(tool, scroll) {
    if (current) current.button.removeAttribute("aria-current");
    current = tool;
    tool.button.setAttribute("aria-current", "true");
    toolEmpty.hidden = true;
    toolDetail.hidden = false;
    toolTitle.textContent = tool.title;
    toolName.textContent = tool.name;
    toolAccess.textContent = tool.access;
    toolAccess.className = "badge " + tool.access;
    toolArea.textContent = tool.toolset + (tool.core ? ", core tool" : "");
    toolDesc.textContent = tool.description;
    toolWarning.hidden = tool.access === "read";
    toolWarning.textContent =
      tool.access === "delete"
        ? "Deletes data. Needs the box ticked and confirm set."
        : tool.access === "write"
          ? "Changes data. Needs the box ticked."
          : "";
    buildParams(tool);
    jsonInput.value = "";
    setArgError("");
    showMode(false);
    result.hidden = true;
    updateControls();
    try {
      history.replaceState(null, "", "#" + tool.name);
    } catch (error) {
      // The address is a convenience only.
    }
    if (scroll) toolSection.scrollIntoView({ block: "nearest" });
  }

  function showResult(label, outcome) {
    lastText = pretty(outcome.text);
    resultStatus.textContent = label + ": " + (outcome.ok ? "succeeded" : "failed") + " in " + outcome.ms + " ms, " + size(outcome.text);
    resultStatus.className = outcome.ok ? "small" : "small error";
    resultBody.textContent = lastText;
    copyButton.textContent = "Copy";
    result.hidden = false;
  }

  async function run() {
    if (!current || busy) return;
    var tool = current;
    if (tool.access !== "read" && !allowWrite.checked) return;
    var got = jsonMode ? readJson() : readForm();
    if (got.error) {
      setArgError(got.error);
      return;
    }
    setArgError("");
    setBusy(true, tool.name);
    try {
      var outcome = await callTool(tool.name, got.args, allowWrite.checked);
      showResult(tool.name, outcome);
    } finally {
      setBusy(false);
    }
    // A deletion is confirmed once; the next one has to be confirmed again.
    if (tool.access === "delete" && tool === current) {
      fields.forEach(function (field) {
        if (field.name === "confirm") field.write(undefined);
      });
    }
  }

  function copyResult() {
    function say(label) {
      copyButton.textContent = label;
      setTimeout(function () {
        copyButton.textContent = "Copy";
      }, 1500);
    }
    function selectInstead() {
      var selection = window.getSelection ? window.getSelection() : null;
      if (!selection || !selection.selectAllChildren) return;
      selection.selectAllChildren(resultBody);
      say("Selected, now copy");
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(lastText).then(function () {
        say("Copied");
      }, selectInstead);
    } else {
      selectInstead();
    }
  }

  // ── One-tap checks ─────────────────────────────────────────────────────────

  function startCheck(title) {
    checkBox.hidden = false;
    checkTitle.textContent = title;
    checkSteps.textContent = "";
    checkSummary.textContent = "";
    checkSummary.className = "";
  }

  function finishCheck(passed, summary) {
    checkSummary.textContent = summary;
    checkSummary.className = passed ? "" : "error";
  }

  // One line of a check. With expectError, the step passes when the tool refuses.
  async function step(label, tool, args, allow, expectError) {
    var item = el("li");
    var head = el("span", "", label + ": running");
    item.appendChild(head);
    checkSteps.appendChild(item);

    var outcome = await callTool(tool, args, allow);
    outcome.passed = expectError ? !outcome.ok : outcome.ok;
    var verdict = outcome.passed ? "passed" : "failed";
    if (expectError) verdict += outcome.passed ? " (it failed, as it should)" : " (it should have failed)";
    head.textContent = label + ": " + verdict + ", " + outcome.ms + " ms, " + size(outcome.text);
    head.className = outcome.passed ? "" : "error";
    // The tool's own words, when it did not succeed.
    if (!outcome.ok) item.appendChild(el("span", "step-note", clip(outcome.text, 400)));

    var show = el("button", "link", "Show result");
    show.type = "button";
    show.addEventListener("click", function () {
      showResult(tool, outcome);
      result.scrollIntoView({ block: "nearest" });
    });
    item.appendChild(document.createTextNode(" "));
    item.appendChild(show);
    return outcome;
  }

  async function quickCheck() {
    if (busy) return;
    setBusy(true);
    try {
      startCheck("Quick check: " + QUICK_CHECK.length + " read-only tools, one after another");
      var passed = 0;
      for (var i = 0; i < QUICK_CHECK.length; i++) {
        var entry = QUICK_CHECK[i];
        var given = Object.keys(entry.args).length > 0 ? " " + JSON.stringify(entry.args) : "";
        var outcome = await step(entry.tool + given, entry.tool, entry.args, false, false);
        if (outcome.passed) passed++;
      }
      finishCheck(passed === QUICK_CHECK.length, passed + " of " + QUICK_CHECK.length + " passed.");
    } finally {
      setBusy(false);
    }
  }

  function workoutId(text) {
    try {
      var id = JSON.parse(text).workoutId;
      if (typeof id === "number" || (typeof id === "string" && /^\d+$/.test(id))) return id;
    } catch (error) {
      // Not JSON, so no id.
    }
    return null;
  }

  async function writeTest() {
    if (busy) return;
    if (!allowWrite.checked) {
      startCheck("Write test");
      finishCheck(false, "Not run. " + ALLOW_HINT + " first: this test creates a workout in your library and deletes it again.");
      return;
    }
    var named = "\"" + TEST_WORKOUT + "\"";
    setBusy(true);
    try {
      startCheck("Write test: create one workout, read it back, delete it, check it is gone");
      var created = await step("create_workout " + named, "create_workout", TEST_WORKOUT_ARGS, true, false);
      if (!created.passed) {
        finishCheck(false, "Creating the workout failed, so the test stopped. If a workout named " + named + " shows up in Garmin Connect anyway, delete it there.");
        return;
      }
      var id = workoutId(created.text);
      if (id === null) {
        finishCheck(false, "The workout was created, but the result carries no workoutId, so it could not be read back or deleted. Delete " + named + " in Garmin Connect.");
        return;
      }
      var where = named + " (id " + id + ")";
      var failed = 0;
      var readBack = await step("get_workout_by_id " + id, "get_workout_by_id", { workout_id: id }, true, false);
      if (!readBack.passed) failed++;
      // Still delete after a failed read, so nothing is left behind.
      var deleted = await step("delete_workout " + id + " with confirm: true", "delete_workout", { workout_id: id, confirm: true }, true, false);
      if (!deleted.passed) failed++;
      var gone = await step("get_workout_by_id " + id + " again, which should now fail", "get_workout_by_id", { workout_id: id }, true, true);
      if (!gone.passed) failed++;

      if (failed === 0) {
        finishCheck(true, "All 4 steps passed. The test workout is gone.");
      } else if (deleted.passed && gone.passed) {
        finishCheck(false, failed + " of 4 steps failed. The test workout " + where + " was deleted.");
      } else {
        finishCheck(false, failed + " of 4 steps failed. The test workout " + where + " may still be in your Garmin library. Delete it in Garmin Connect, or run delete_workout here with workout_id " + id + ".");
      }
    } finally {
      setBusy(false);
    }
  }

  // ── Wiring ─────────────────────────────────────────────────────────────────

  search.addEventListener("input", renderList);
  toolset.addEventListener("change", renderList);
  access.addEventListener("change", renderList);
  allowWrite.addEventListener("change", updateControls);
  jsonToggle.addEventListener("click", function () {
    switchMode(!jsonMode);
  });
  argsForm.addEventListener("submit", function (event) {
    event.preventDefault();
    run();
  });
  toAllow.addEventListener("click", function () {
    allowWrite.scrollIntoView({ block: "center" });
    allowWrite.focus();
  });
  copyButton.addEventListener("click", copyResult);
  quickButton.addEventListener("click", quickCheck);
  writeButton.addEventListener("click", writeTest);

  // Changing data is opted into on every visit: browsers restore ticked boxes on
  // reload, and bring the whole page back from the back/forward cache.
  function forgetAllow() {
    allowWrite.checked = false;
    updateControls();
  }
  window.addEventListener("pageshow", function (event) {
    if (event.persisted) forgetAllow();
  });
  forgetAllow();

  loadCatalogue();
})();
`;
