import { html, page, raw, type Raw } from "./html";

/**
 * The public home page. Its own layout (a sidebar and a wide column), in the
 * style of executor.sh, with an "Add to your agent" menu of install links.
 */

/** One way to add the server to an AI app: a link to open, text to copy, or both. */
export interface Installer {
  id: string;
  name: string;
  /** Opened in a new tab (or handed to the OS for app links). */
  href?: string;
  /** Copied to the clipboard first, then shown in the toast. */
  copy?: string;
  hint: string;
}

export function installers(mcpUrl: string): Installer[] {
  const cursorConfig = btoa(JSON.stringify({ url: mcpUrl }));
  const vscodeConfig = encodeURIComponent(JSON.stringify({ name: "garmin", type: "http", url: mcpUrl }));
  return [
    {
      id: "claude",
      name: "Claude",
      href: `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Garmin&connectorUrl=${encodeURIComponent(mcpUrl)}`,
      hint: "Opens Claude with Garmin filled in",
    },
    {
      id: "chatgpt",
      name: "ChatGPT",
      href: "https://chatgpt.com/plugins",
      copy: mcpUrl,
      hint: "Copies the URL, then Add → Add custom MCP server",
    },
    { id: "claude-code", name: "Claude Code", copy: `claude mcp add --transport http garmin ${mcpUrl}`, hint: "Copies the command" },
    { id: "codex", name: "Codex", copy: `codex mcp add garmin --url ${mcpUrl}`, hint: "Copies the command" },
    { id: "cursor", name: "Cursor", href: `cursor://anysphere.cursor-deeplink/mcp/install?name=garmin&config=${cursorConfig}`, hint: "Opens Cursor" },
    { id: "vscode", name: "VS Code", href: `vscode:mcp/install?${vscodeConfig}`, hint: "Opens VS Code" },
    { id: "url", name: "Any other app", copy: mcpUrl, hint: "Copies the URL" },
  ];
}

const icon = (path: string): Raw =>
  raw(
    `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`,
  );

const DATA: Array<[string, string]> = [
  ["Activities", '<path d="M3 12h4l3-8 4 16 3-8h4"/>'],
  ["Workouts", '<rect x="3" y="4" width="18" height="17" rx="2"/><path d="M3 9h18M8 2v4M16 2v4"/>'],
  ["Sleep", '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>'],
  ["Heart rate & HRV", '<path d="M20.8 5.6a5.5 5.5 0 0 0-7.8 0L12 6.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 22l7.8-7.6 1-1a5.5 5.5 0 0 0 0-7.8z"/>'],
  ["Training status", '<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>'],
  ["Body Battery", '<rect x="2" y="7" width="18" height="10" rx="2"/><path d="M22 11v2M6 10v4M10 10v4"/>'],
  ["Weight & body", '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'],
  ["Gear & courses", '<path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3z"/><path d="M9 3v15M15 6v15"/>'],
];

const STYLE = `
body{background:#fff}
@media (prefers-color-scheme:dark){body{background:var(--bg)}}
.home{display:grid;grid-template-columns:280px minmax(0,1fr);min-height:100vh}
.side{border-right:1px solid var(--line);padding:28px 24px;position:sticky;top:0;height:100vh;display:flex;flex-direction:column;gap:28px;overflow-y:auto}
.logo{display:flex;align-items:center;gap:10px;font-weight:600;letter-spacing:-.02em;color:var(--fg);text-decoration:none}
.logo i{width:26px;height:26px;border-radius:50%;background:var(--fg);display:inline-block;position:relative}
.logo i::after{content:"";position:absolute;inset:7px;border:2px solid var(--bg);border-radius:50%}
.side nav{display:grid;gap:4px}
.side nav a{color:var(--muted);text-decoration:none;font-size:1.05rem;padding:3px 0 3px 14px;border-left:1.5px solid transparent}
.side nav a:hover{color:var(--fg)}
.side nav a.on{color:var(--fg);border-left-color:var(--fg)}
.side .meta{border-top:1px solid var(--line);padding-top:20px;color:var(--muted);font-size:.9rem;display:grid;gap:8px}
.side .toc{display:grid;gap:10px;font:400 .85rem/1.2 var(--mono);color:var(--muted)}
.side .toc a{color:inherit;text-decoration:none}
.side .toc a:hover{color:var(--fg)}
.side .toc b{font-weight:400;opacity:.6;margin-right:10px}
.col{padding:88px 56px 80px;max-width:1120px}
.hero{font-size:clamp(2.4rem,5.4vw,4.4rem);line-height:1.04;letter-spacing:-.045em;font-weight:600;margin:0 0 28px;max-width:16ch}
.hero span{color:#a3a3a3}
.sub{font-size:1.3rem;line-height:1.6;color:var(--muted);max-width:44ch;margin:0 0 34px}
.cta{display:flex;flex-wrap:wrap;gap:14px;align-items:flex-start}
.cta .go{border-radius:10px;padding:16px 26px;min-height:0;font-size:1.1rem}
.add{position:relative;border:none;background:none;margin:0}
.add>summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:12px;border:1.5px dashed var(--strong-line);border-radius:10px;padding:15px 22px;font-weight:500;font-size:1.1rem;user-select:none}
.add>summary::-webkit-details-marker{display:none}
.add>summary:hover{border-color:var(--fg)}
.add>summary::after{content:"";float:none;width:7px;height:7px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:translateY(-2px) rotate(45deg);margin-left:4px;font-family:inherit}
.add[open]>summary::after{content:"";transform:translateY(2px) rotate(-135deg)}
.add>summary:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
.dots{display:flex}
.dots b{width:24px;height:24px;border-radius:50%;border:2px solid var(--panel);margin-left:-7px;display:grid;place-items:center;font:600 .6rem/1 var(--mono);color:#fff}
.dots b:first-child{margin-left:0}
.menu{position:absolute;top:calc(100% + 8px);left:0;z-index:5;min-width:320px;background:var(--panel);border:1px solid var(--line);border-radius:12px;box-shadow:0 16px 40px rgba(0,0,0,.12);padding:6px}
.menu a{display:flex;align-items:center;gap:12px;padding:11px 12px;border-radius:8px;color:var(--fg);text-decoration:none}
.menu a:hover,.menu a:focus-visible{background:var(--soft)}
.menu a span{display:grid}
.menu a small{color:var(--muted);font-size:.8rem}
.badge-icon{width:30px;height:30px;border-radius:8px;display:grid;place-items:center;font:600 .7rem/1 var(--mono);color:#fff;flex:none}
.alt{margin:22px 0 0;color:var(--muted);font-size:1.02rem}
.alt a{color:var(--fg)}
section{border-top:1px solid var(--line);margin-top:72px;padding-top:56px}
section h2{border:none;padding:0;margin:0 0 14px;font-size:1.9rem;font-weight:600;letter-spacing:-.03em}
section>p{font-size:1.15rem;line-height:1.65;color:var(--muted);max-width:60ch;margin:0 0 30px}
.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border:1px solid var(--line);border-radius:14px;overflow:hidden}
.grid>*{display:flex;align-items:center;gap:14px;padding:26px 24px;border-right:1px solid var(--line);border-bottom:1px solid var(--line);font-size:1.08rem;color:var(--fg);text-decoration:none;background:var(--panel)}
.grid>*:nth-child(4n){border-right:none}
.grid>*:nth-last-child(-n+4){border-bottom:none}
.grid a:hover{background:var(--soft)}
.grid svg{color:var(--muted)}
.facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0;border-top:1px solid var(--line)}
.facts div{padding:22px 0;border-bottom:1px solid var(--line);display:flex;gap:16px;font-size:1.08rem}
.facts div:nth-child(odd){padding-right:24px}
.facts b{font:400 .8rem/1.9 var(--mono);color:var(--muted)}
.end{margin-top:72px;color:var(--muted);font:400 .8rem/1.5 var(--mono)}
#toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);background:var(--fg);color:var(--on-fg);padding:12px 18px;border-radius:10px;font-size:.95rem;opacity:0;pointer-events:none;transition:opacity .2s;max-width:90vw}
#toast.show{opacity:1}
@media (max-width:900px){
.home{grid-template-columns:1fr}
.side{position:static;height:auto;flex-direction:row;align-items:center;justify-content:space-between;padding:16px 20px;border-right:none;border-bottom:1px solid var(--line)}
.side .meta,.side .toc{display:none}
.side nav{display:flex;gap:14px}
.side nav a{padding:0;border:none;font-size:.95rem;white-space:nowrap}
.side nav a[href="/console"],.side nav a[target]{display:none}
.logo{white-space:nowrap}
.side nav a.on{display:none}
.col{padding:44px 20px 60px}
.grid{grid-template-columns:repeat(2,minmax(0,1fr))}
.grid>*{border-right:1px solid var(--line)!important;border-bottom:1px solid var(--line)!important;padding:20px 16px}
.grid>*:nth-child(2n){border-right:none!important}
.facts{grid-template-columns:1fr}
.facts div:nth-child(odd){padding-right:0}
.menu{min-width:0;width:min(340px,calc(100vw - 40px))}
}
`;

const COLORS: Record<string, string> = {
  claude: "#d97757",
  chatgpt: "#0a0a0a",
  "claude-code": "#c15f3c",
  codex: "#404040",
  cursor: "#1f1f1f",
  vscode: "#007acc",
  url: "#737373",
};
const LETTERS: Record<string, string> = { claude: "C", chatgpt: "G", "claude-code": ">_", codex: "Cx", cursor: "Cu", vscode: "VS", url: "↗" };

function installLink(item: Installer): Raw {
  return html`<a
    href="${item.href ?? "#"}"
    ${item.href && item.href.startsWith("https:") ? raw('target="_blank" rel="noopener"') : ""}
    data-copy="${item.copy ?? ""}"
    data-hint="${item.hint}"
    data-app="${item.id}"
    ><b class="badge-icon" style="background:${COLORS[item.id] ?? "#555"}">${LETTERS[item.id] ?? "•"}</b
    ><span>${item.name}<small>${item.hint}</small></span></a
  >`;
}

export const SELF_HOST_URL = "https://github.com/serviettellc/garmin-mcp";

export function homePage(service: string, origin: string, options: { billing: boolean } = { billing: false }): Response {
  const mcpUrl = `${origin}/mcp`;
  const all = installers(mcpUrl);
  return page({
    service,
    title: "Garmin for AI apps",
    bare: true,
    style: STYLE,
    script: HOME_SCRIPT,
    body: html`<div class="home">
      <aside class="side">
        <a class="logo" href="/"><i></i>Garmin MCP</a>
        <nav>
          <a class="on" href="/">Home</a>
          <a href="/account">Account</a>
          <a href="/console">Console</a>
          <a href="/link">Sign in</a>
          <a href="${SELF_HOST_URL}" target="_blank" rel="noopener">Self-host</a>
        </nav>
        <div class="meta">
          <span>362 tools, read and write</span>
          <span>Unofficial. Not affiliated with Garmin</span>
        </div>
        <div class="toc">
          <a href="#data"><b>01</b>Your data</a>
          <a href="#apps"><b>02</b>Your AI</a>
          <a href="#self-host"><b>03</b>Self-host</a>
          <a href="#private"><b>04</b>Private</a>
        </div>
      </aside>

      <div class="col">
        <h1 class="hero">Your Garmin, in every AI app. <span>Ask about training. Plan your next run.</span></h1>
        <p class="sub">Activities, sleep, HRV and workouts, in Claude, ChatGPT and any MCP app.</p>
        <div class="cta">
          <a class="button primary go" href="/link">Connect Garmin</a>
          <details class="add" id="add">
            <summary>
              <span class="dots"
                ><b style="background:${COLORS.claude}">C</b><b style="background:${COLORS.chatgpt}">G</b
                ><b style="background:${COLORS.vscode}">VS</b></span
              >
              Add to your agent
            </summary>
            <div class="menu" role="menu">${all.map(installLink)}</div>
          </details>
        </div>
        <p class="alt">${options.billing ? "3 days free, then $6/month. " : ""}Already connected? <a href="/account">Your account</a> · <a href="/console">Try the tools</a></p>

        <section id="data">
          <h2>Everything on your watch.</h2>
          <p>Your AI can read it all, and with your permission, create workouts, log weight and edit activities.</p>
          <div class="grid">${DATA.map(([name, path]) => html`<div>${icon(path)}${name}</div>`)}</div>
        </section>

        <section id="apps">
          <h2>Works with your AI.</h2>
          <p>Pick your app. Sign in with Garmin once, then tap Allow.</p>
          <div class="grid">
            ${all
              .filter((item) => item.id !== "url")
              .map(
                (item) =>
                  html`<a
                    href="${item.href ?? "#"}"
                    ${item.href && item.href.startsWith("https:") ? raw('target="_blank" rel="noopener"') : ""}
                    data-copy="${item.copy ?? ""}"
                    data-hint="${item.hint}"
                    ><b class="badge-icon" style="background:${COLORS[item.id] ?? "#555"}">${LETTERS[item.id] ?? "•"}</b
                    >${item.name}</a
                  >`,
              )}
            <a href="#" data-copy="${mcpUrl}" data-hint="Copies the URL"><b class="badge-icon" style="background:${COLORS.url}">↗</b>Copy URL</a>
          </div>
        </section>

        <section id="self-host">
          <h2>Or run your own.</h2>
          <p>Open source. Deploy it to your own Cloudflare account in a few minutes, just for you.</p>
          <a class="button go" href="${SELF_HOST_URL}" target="_blank" rel="noopener">Self-host on GitHub</a>
        </section>

        <section id="private">
          <h2>Private by default.</h2>
          <div class="facts">
            <div><b>01</b>Your password goes to Garmin once, never stored</div>
            <div><b>02</b>Tokens encrypted, one vault per person</div>
            <div><b>03</b>Read only unless you allow changes</div>
            <div><b>04</b>Disconnect deletes everything</div>
          </div>
        </section>

        <p class="end">Unofficial. Uses Garmin's app interface, which Garmin can change. Not affiliated with Garmin.</p>
      </div>
    </div>
    <div id="toast" role="status" aria-live="polite"></div>`,
  });
}

const HOME_SCRIPT = `
(function () {
  var toast = document.getElementById("toast");
  var timer;
  function say(text) {
    toast.textContent = text;
    toast.classList.add("show");
    clearTimeout(timer);
    timer = setTimeout(function () { toast.classList.remove("show"); }, 3200);
  }
  document.querySelectorAll('[data-copy]:not([data-copy=""])').forEach(function (link) {
    link.addEventListener("click", function (event) {
      var text = link.getAttribute("data-copy");
      var opens = link.getAttribute("href") && link.getAttribute("href") !== "#";
      if (!opens) event.preventDefault();
      var hint = link.getAttribute("data-hint") || "Copied";
      if (navigator.clipboard) {
        navigator.clipboard.writeText(text).then(function () { say(hint); }, function () { say(text); });
      } else {
        say(text);
      }
    });
  });
  var add = document.getElementById("add");
  document.addEventListener("click", function (event) {
    if (add.open && !add.contains(event.target)) add.open = false;
  });
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape") add.open = false;
  });
})();`;
