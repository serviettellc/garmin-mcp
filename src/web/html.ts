/** HTML rendering helpers. Everything that is not a literal goes through `esc`. */

export function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** Marks a string as already-safe HTML so `html` does not escape it again. */
export class Raw {
  constructor(readonly value: string) {}
}

export const raw = (value: string) => new Raw(value);

/** Tagged template that escapes every interpolation unless it is `Raw` (or an array of them). */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Raw {
  let out = strings[0] ?? "";
  values.forEach((value, index) => {
    out += render(value) + (strings[index + 1] ?? "");
  });
  return new Raw(out);
}

function render(value: unknown): string {
  if (value instanceof Raw) return value.value;
  if (Array.isArray(value)) return value.map(render).join("");
  if (value === null || value === undefined || value === false) return "";
  return esc(value);
}

const STYLE = `
:root{color-scheme:light dark;--bg:#fafafa;--panel:#fff;--soft:#f3f3f3;--fg:#0a0a0a;--muted:#6f6f6f;--line:#e5e5e5;--strong-line:#d4d4d4;--blue:#006bff;--on-fg:#fafafa;--danger:#d92d20;--sans:"Geist",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;--mono:"Geist Mono",ui-monospace,"SF Mono",SFMono-Regular,Menlo,monospace}
@media (prefers-color-scheme:dark){:root{--bg:#0a0a0a;--panel:#111;--soft:#171717;--fg:#fafafa;--muted:#a1a1a1;--line:#ffffff1a;--strong-line:#ffffff33;--blue:#3b8bff;--on-fg:#0a0a0a;--danger:#ff6b5e}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 var(--sans);-webkit-font-smoothing:antialiased}
.top{max-width:720px;margin:0 auto;padding:18px 20px;display:flex;align-items:center;gap:18px;border-bottom:1px solid var(--strong-line)}
.top.wide{max-width:1180px}
.mark{font-weight:600;font-size:1.05rem;letter-spacing:-.02em;color:var(--fg);text-decoration:none;display:flex;align-items:center;gap:8px}
.mark span{font:500 .68rem/1 var(--mono);border:1.5px solid var(--fg);border-radius:999px;padding:3px 6px;letter-spacing:0}
.top nav{margin-left:auto;display:flex;gap:16px;font-size:.9rem}
.top nav a{color:var(--muted);text-decoration:none}
.top nav a:hover{color:var(--fg)}
main{max-width:720px;margin:0 auto;padding:44px 20px 72px}
main.wide{max-width:1180px}
.eyebrow{font:400 .8rem/1 var(--mono);color:var(--muted);margin:0 0 18px;letter-spacing:.02em}
h1{font-size:clamp(2.3rem,7vw,3.6rem);line-height:1.02;letter-spacing:-.045em;font-weight:500;margin:0 0 22px}
h2{font-size:1.35rem;letter-spacing:-.025em;font-weight:500;margin:44px 0 12px;padding-top:22px;border-top:1px solid var(--strong-line)}
h1+h2,.flush{border-top:none;padding-top:0}
p{margin:0 0 14px}
.lead{font-size:1.2rem;line-height:1.45;letter-spacing:-.01em;color:var(--muted)}
.muted{color:var(--muted)}
.small{font-size:.88rem}
a{color:var(--fg);text-decoration-color:var(--strong-line);text-underline-offset:3px}
a:hover{text-decoration-color:var(--fg)}
code,pre{font:.85rem/1.55 var(--mono)}
pre{background:var(--panel);border:1px solid var(--line);padding:14px 16px;overflow-x:auto;white-space:pre-wrap;word-break:break-all;margin:0 0 14px}
code{border:1px solid var(--line);background:var(--panel);padding:1px 5px}
pre code{border:none;background:none;padding:0}
.panel{background:var(--panel);border:1px solid var(--line);padding:24px;margin:0 0 16px}
.panel.soft{background:var(--soft)}
.panel>:last-child{margin-bottom:0}
button,.button{font:500 1rem/1.2 var(--sans);letter-spacing:-.01em;border:1px solid var(--strong-line);border-radius:0;background:var(--panel);color:var(--fg);padding:14px 20px;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:50px}
button:hover,.button:hover{border-color:var(--fg)}
button.primary,.button.primary{background:var(--fg);border-color:var(--fg);color:var(--on-fg)}
button.blue,.button.blue{background:var(--blue);border-color:var(--blue);color:#fff}
button.primary:hover,.button.primary:hover,button.blue:hover,.button.blue:hover{opacity:.88}
button.block,.button.block{width:100%;text-align:left;font-size:1.1rem;min-height:58px;justify-content:flex-start;padding:16px 22px}
button.danger{color:var(--danger)}
button.danger:hover{border-color:var(--danger)}
button.link{border:none;background:none;padding:0;min-height:0;color:var(--fg);font-weight:400;font-size:inherit;text-decoration:underline;text-decoration-color:var(--strong-line);text-underline-offset:3px}
button:disabled{opacity:.45;cursor:not-allowed}
:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:20px}
.row form{margin:0}
.stack{display:grid;gap:10px;margin:20px 0}
label{display:block;margin:0 0 6px;font:400 .78rem/1.2 var(--mono);color:var(--muted);letter-spacing:.02em}
label.check{font:inherit;color:var(--fg);display:flex;gap:12px;align-items:flex-start;margin:0 0 10px;padding:16px;border:1px solid var(--line);background:var(--panel);cursor:pointer}
label.check input{margin-top:4px;width:18px;height:18px;accent-color:var(--fg);flex:none}
input[type=text],input[type=email],input[type=password],input:not([type]),textarea,select{font:inherit;font-size:1.05rem;width:100%;padding:12px 14px;min-height:52px;border-radius:0;border:1px solid var(--strong-line);background:var(--panel);color:var(--fg);margin:0 0 16px}
input:focus,textarea:focus,select:focus{outline:2px solid var(--blue);outline-offset:-1px;border-color:var(--blue)}
input.code{font:500 1.6rem/1 var(--mono);letter-spacing:.35em;text-align:center}
.notice{background:var(--soft);border:1px solid var(--line);border-left:3px solid var(--fg);padding:14px 16px;margin:0 0 16px}
.notice.warn{border-left-color:var(--danger)}
.error{color:var(--danger)}
dl{display:grid;grid-template-columns:max-content 1fr;margin:0 0 14px;border-top:1px solid var(--line)}
dt,dd{padding:11px 0;border-bottom:1px solid var(--line)}
dt{font:400 .78rem/1.9 var(--mono);color:var(--muted);padding-right:24px}
dd{margin:0}
table{width:100%;border-collapse:collapse;font-size:.92rem;margin:0 0 14px}
th,td{text-align:left;padding:10px 8px 10px 0;border-bottom:1px solid var(--line);vertical-align:top}
th{font:400 .75rem/1.4 var(--mono);color:var(--muted)}
.table-scroll{overflow-x:auto;margin:0 0 14px}
.table-scroll table{margin:0}
ol.steps{list-style:none;padding:0;margin:0 0 14px;counter-reset:step;border-top:1px solid var(--line)}
ol.steps li{counter-increment:step;padding:14px 0 14px 44px;border-bottom:1px solid var(--line);position:relative;margin:0}
ol.steps li::before{content:counter(step,decimal-leading-zero);position:absolute;left:0;top:17px;font:400 .75rem/1 var(--mono);color:var(--muted)}
ol{padding-left:22px;margin:0 0 14px}
li{margin:0 0 8px}
details{border:1px solid var(--line);background:var(--panel);margin:0 0 16px}
details>summary{cursor:pointer;padding:16px 20px;font-weight:500;list-style:none}
details>summary::-webkit-details-marker{display:none}
details>summary::after{content:"+";float:right;font-family:var(--mono);color:var(--muted)}
details[open]>summary::after{content:"\\2212"}
details>div{padding:0 20px 20px}
details>.table-scroll{padding:0 20px 8px}
footer{max-width:720px;margin:0 auto;padding:22px 20px 40px;border-top:1px solid var(--strong-line);color:var(--muted);font:400 .75rem/1.5 var(--mono)}
footer.wide{max-width:1180px}
`;

const FONTS = "https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&display=swap";

export interface PageOptions {
  title: string;
  body: Raw;
  /** Inline script, run with a per-response nonce. */
  script?: string;
  /** Extra CSS for this page only. Must be a literal, never user data. */
  style?: string;
  /** A wider layout, for pages that are tools rather than text. */
  wide?: boolean;
  /** Small monospace label above the heading, e.g. "/connect". */
  eyebrow?: string;
  /** Links in the header, for signed-in pages. */
  nav?: boolean;
  /** The body is the whole page: no shared header, main or footer (the home page has its own layout). */
  bare?: boolean;
  status?: number;
  /** Extra response headers, e.g. Set-Cookie or the consent helper's headers. */
  headers?: Headers;
  service: string;
}

function chrome(options: PageOptions, wide: string): string {
  return `<header class="top${wide}"><a class="mark" href="/">Garmin <span>MCP</span></a>${
    options.nav ? `<nav><a href="/account">Account</a><a href="/console">Console</a></nav>` : ""
  }</header>
<main class="${wide.trim()}">
${options.eyebrow ? `<p class="eyebrow">${esc(options.eyebrow)}</p>` : ""}${options.body.value}
</main>
<footer class="${options.wide ? "wide" : ""}">Not affiliated with Garmin</footer>`;
}

export function page(options: PageOptions): Response {
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const wide = options.wide ? " wide" : "";
  const document = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(options.title)} · ${esc(options.service)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="${FONTS}">
<style>${STYLE}${options.style ?? ""}</style>
</head>
<body>
${options.bare ? options.body.value : chrome(options, wide)}
${options.script ? `<script nonce="${nonce}">${options.script}</script>` : ""}
</body>
</html>`;

  const headers = new Headers(options.headers);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  // same-origin rather than no-referrer: browsers then send our own Origin on form posts.
  headers.set("Referrer-Policy", "same-origin");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  // Ignored by browsers over plain http, so local development is unaffected.
  headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  // No form-action directive: browsers apply it to the redirect that follows a
  // form post, which would block the OAuth redirect back to the client.
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'`,
  );
  return new Response(document, { status: options.status ?? 200, headers });
}

export function messagePage(service: string, title: string, message: string, status = 200, action?: { href: string; label: string }): Response {
  return page({
    service,
    title,
    status,
    body: html`<h1>${title}</h1>
      <p>${message}</p>
      ${action ? html`<div class="stack"><a class="button primary block" href="${action.href}">${action.label}</a></div>` : ""}`,
  });
}

export function redirect(location: string, headers?: Headers): Response {
  const out = new Headers(headers);
  out.set("Location", location);
  out.set("Cache-Control", "no-store");
  return new Response(null, { status: 302, headers: out });
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export function formatTime(ms: number | null | undefined): string {
  if (!ms) return "never";
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Copy button for the MCP address: the button with id "copy" copies the text of #mcp-url. */
export const COPY_SCRIPT = `
(function () {
  var button = document.getElementById("copy");
  var source = document.getElementById("mcp-url");
  if (!button || !source || !navigator.clipboard) { if (button) button.hidden = true; return; }
  button.addEventListener("click", function () {
    navigator.clipboard.writeText(source.textContent.trim()).then(function () {
      button.textContent = "Copied";
      setTimeout(function () { button.textContent = "Copy"; }, 1600);
    });
  });
})();`;
