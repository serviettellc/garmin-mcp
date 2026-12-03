import { z } from "zod";
import { TOOLSETS } from "../mcp/define";
import { ALL_TOOLS } from "../mcp/tools";
import { html, type Raw } from "./html";

/**
 * What the tool console sends to the browser besides its script: the markup,
 * its CSS and the tool catalogue. Kept apart from the request handlers so it
 * loads without the Workers runtime, which is how the unit test checks the
 * script against this exact markup and catalogue.
 */

export const ALLOW_LABEL = "Allow changes to my Garmin data";

export const CONSOLE_STYLE = `
[hidden]{display:none!important}
h3{font:400 .78rem/1.2 var(--mono);color:var(--muted);margin:22px 0 10px;letter-spacing:.02em}
#console h1{margin-bottom:12px}
#console input[type=search],#console input[type=number],#console input[type=date],#console select{font:inherit;width:100%;padding:10px 12px;min-height:48px;border-radius:0;border:1px solid var(--strong-line);background:var(--panel);color:var(--fg);margin:0 0 12px}
#console textarea{font-family:var(--mono);font-size:.88rem;resize:vertical}
.console-grid{display:grid;gap:0 32px;grid-template-columns:minmax(0,1fr)}
@media (min-width:900px){.console-grid{grid-template-columns:minmax(0,360px) minmax(0,1fr);align-items:start}}
.filters{display:grid;grid-template-columns:1fr 1fr;gap:10px}
#tool-empty{margin-top:28px}
#tool-list{list-style:none;margin:0 0 14px;padding:0;max-height:46vh;overflow-y:auto;border:1px solid var(--line);background:var(--panel)}
@media (min-width:900px){#tool-list{max-height:72vh}}
#tool-list li{margin:0;border-bottom:1px solid var(--line)}
#tool-list li:last-child{border-bottom:none}
#tool-list button{display:block;width:100%;min-height:0;text-align:left;border:none;background:none;padding:10px 14px;font-weight:400;font-size:.95rem}
#tool-list button[aria-current=true]{background:var(--fg);color:var(--on-fg)}
#tool-list button[aria-current=true] .tool-sub{color:inherit;opacity:.7}
.tool-name{display:block;font:.85rem/1.4 var(--mono);word-break:break-all}
.tool-sub{display:block;color:var(--muted);font-size:.82rem}
.badge{display:inline-block;font:500 .7rem/1.6 var(--mono);border:1px solid var(--strong-line);padding:0 6px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.badge.write,.badge.delete{color:var(--danger);border-color:var(--danger)}
.split{display:flex;justify-content:space-between;align-items:baseline;gap:12px}
.param{border-top:1px solid var(--line);padding:14px 0 0}
.param>label{display:inline;margin:0;font:500 .88rem/1.4 var(--mono);color:var(--fg);word-break:break-all}
.param-meta{color:var(--muted);font-size:.82rem;margin:2px 0}
.param-desc{font-size:.9rem;margin:0 0 8px}
.param textarea{margin-bottom:6px}
.param details{font-size:.85rem;color:var(--muted);margin:0 0 14px;border:none;background:none}
.param details>summary{padding:0;font-weight:400}
.param details>summary::after{content:none}
.param details pre{margin:8px 0 0;max-height:40vh;overflow:auto}
.json-mode .param-input{display:none}
#result-body{max-height:65vh;overflow:auto}
#check-steps{margin:0 0 10px}
#check-steps li{margin:0 0 6px}
.step-note{display:block;color:var(--muted);font-size:.85rem;word-break:break-word}
.checks{display:grid;grid-template-columns:1fr;gap:10px}
@media (min-width:700px){.checks{grid-template-columns:1fr 1fr}}
`;

/** Everything inside the card. Static: the script fills in the tool list, the form and the results. */
export function consoleBody(csrf: string, who: string): Raw {
  return html`<div id="console" data-csrf="${csrf}">
    <h1>Tool console</h1>
    <p class="lead">${ALL_TOOLS.length} tools on ${who}'s Garmin</p>
    <noscript><p class="notice">This page needs JavaScript.</p></noscript>

    <label class="check">
      <input type="checkbox" id="allow-write" autocomplete="off" />
      <span>
        ${ALLOW_LABEL}
      </span>
    </label>

    <h2>Checks</h2>
    <div class="checks">
      <button type="button" class="primary block" id="quick-check">Quick check</button>
      <button type="button" class="blue block" id="write-test">Write test</button>
    </div>
    <div id="check" hidden>
      <h3 id="check-title"></h3>
      <ol id="check-steps"></ol>
      <p id="check-summary"></p>
    </div>

    <div class="console-grid">
      <section>
        <h2>Tools</h2>
        <label for="search">Search</label>
        <input
          type="search"
          id="search"
          placeholder="Search"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
        />
        <div class="filters">
          <select id="toolset" aria-label="Area">
            <option value="">All areas</option>
            ${TOOLSETS.map((name) => html`<option value="${name}">${name}</option>`)}
          </select>
          <select id="access" aria-label="Access">
            <option value="">Any access</option>
            <option value="read">read</option>
            <option value="write">write</option>
            <option value="delete">delete</option>
          </select>
        </div>
        <p id="count" class="small muted">Loading…</p>
        <ul id="tool-list"></ul>
      </section>

      <section id="tool">
        <p id="tool-empty" class="muted">Pick a tool</p>
        <div id="tool-detail" hidden>
          <h2 id="tool-title"></h2>
          <p class="small">
            <code id="tool-name"></code> <span id="tool-access" class="badge"></span>
            <span id="tool-area" class="muted"></span>
          </p>
          <p id="tool-desc"></p>
          <p id="tool-warning" class="notice small" hidden></p>
          <form id="args" novalidate>
            <div class="split">
              <h3>Parameters</h3>
              <button type="button" class="link" id="json-toggle">Edit as JSON</button>
            </div>
            <div id="params"></div>
            <div id="json-box" hidden>
              <label for="json-input">Arguments as one JSON object</label>
              <textarea id="json-input" rows="8" autocomplete="off" autocapitalize="off" spellcheck="false"></textarea>
            </div>
            <p id="form-error" class="error small" hidden></p>
            <div class="row">
              <button type="submit" class="primary" id="run">Run tool</button>
              <span id="run-note" class="small muted"></span>
              <button type="button" class="link" id="to-allow" hidden>Go to the checkbox</button>
            </div>
          </form>
        </div>
        <div id="result" hidden>
          <div class="split">
            <h3>Result</h3>
            <button type="button" class="link" id="copy">Copy</button>
          </div>
          <p id="result-status" class="small"></p>
          <pre id="result-body"></pre>
        </div>
      </section>
    </div>
  </div>`;
}

let catalogue: string | undefined;

/** Every tool with its input schema, as the page's script reads it. The same for every user, so built once. */
export function catalogueJson(): string {
  return (catalogue ??= JSON.stringify({
    tools: ALL_TOOLS.map((tool) => {
      const { $schema: _dialect, ...schema } = z.toJSONSchema(tool.schema, { io: "input" });
      return {
        name: tool.name,
        title: tool.title,
        description: tool.description,
        toolset: tool.toolset,
        access: tool.access,
        core: tool.core,
        schema,
      };
    }),
  }));
}
